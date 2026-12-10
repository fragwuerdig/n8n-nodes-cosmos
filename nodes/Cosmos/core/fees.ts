/**
 * Fee calculation for write actions: gas limit from simulation × multiplier, gas price
 * from the chain's configured source, Terra Classic burn tax, and the fee cap check.
 *
 * Decimal math: all decimal values (gas prices, tax rate, multiplier, surcharge) are held
 * as exact scaled integers (`Dec` = value / 10^scale, value as BigInt). Multiplication is
 * exact (values multiply, scales add); rounding happens only once at the end, with an
 * explicit ceil (gas fee, gas limit) or floor (tax). No floating point is involved, so
 * e.g. 140000 × 28.325 is exactly 3965500. BigInt literals are avoided (target es2019).
 */

import type { ResolvedChain } from './chains';
import { hasOwn, type WalletSettings } from './settings';

export interface Coin {
	denom: string;
	amount: string;
}

/** Compatible with @cosmjs/stargate StdFee. */
export interface StdFee {
	amount: Coin[];
	gas: string;
}

export interface FeeBreakdown {
	/** Gas limit = ceil(simulatedGas × gasMultiplier), as integer string. */
	gasLimit: string;
	/** Effective gas price (incl. surcharge where applicable) in feeDenom, decimal string. */
	gasPrice: string;
	/** Gas part of the fee = ceil(gasLimit × gasPrice), in feeDenom. */
	gasAmount: Coin;
	/** Terra Classic burn tax parts (one coin per taxed denom); empty elsewhere. */
	tax: Coin[];
}

export interface FeeResult {
	fee: StdFee;
	breakdown: FeeBreakdown;
}

/** Fetches a REST URL and returns the parsed JSON body; must reject on any HTTP/network error. */
export type RestGet = (url: string) => Promise<unknown>;

export type FeeErrorCode = 'unavailable' | 'invalidParameter' | 'capMissing' | 'capExceeded';

export class FeeError extends Error {
	constructor(
		readonly code: FeeErrorCode,
		message: string,
	) {
		super(message);
		this.name = 'FeeError';
	}
}

export const GAS_MULTIPLIER_DEFAULT = 1.4;
export const GAS_MULTIPLIER_MIN = 1.0;
export const GAS_MULTIPLIER_MAX = 3.0;
export const SURCHARGE_DEFAULT = 1.5;
export const SURCHARGE_MIN = 1.0;
export const SURCHARGE_MAX = 5.0;
export const REST_TIMEOUT_MS = 10_000;

/** Max fractional digits accepted from any decimal input (Cosmos SDK LegacyDec precision). */
const MAX_FRACTION_DIGITS = 18;
const DECIMAL_RE = /^(\d+)(?:\.(\d+))?$/;
const INTEGER_RE = /^\d+$/;

// ---------------------------------------------------------------------------
// Exact decimal helpers
// ---------------------------------------------------------------------------

/** value / 10^scale */
interface Dec {
	value: bigint;
	scale: number;
}

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TEN = BigInt(10);

function pow10(n: number): bigint {
	return TEN ** BigInt(n);
}

/** Parses a non-negative decimal string; returns undefined if malformed. */
function parseDec(input: string): Dec | undefined {
	const m = DECIMAL_RE.exec(input);
	if (!m) return undefined;
	const frac = m[2] ?? '';
	if (frac.length > MAX_FRACTION_DIGITS) return undefined;
	return { value: BigInt(m[1] + frac), scale: frac.length };
}

function decFromNumber(n: number): Dec | undefined {
	// String() of a finite number in the allowed ranges never uses exponent notation.
	return Number.isFinite(n) && n >= 0 ? parseDec(String(n)) : undefined;
}

function mulDec(a: Dec, b: Dec): Dec {
	return { value: a.value * b.value, scale: a.scale + b.scale };
}

function mulInt(a: Dec, n: bigint): Dec {
	return { value: a.value * n, scale: a.scale };
}

function floorDec(a: Dec): bigint {
	return a.value / pow10(a.scale);
}

function ceilDec(a: Dec): bigint {
	const d = pow10(a.scale);
	const q = a.value / d;
	return a.value % d === ZERO ? q : q + ONE;
}

function compareDec(a: Dec, b: Dec): number {
	const scale = Math.max(a.scale, b.scale);
	const av = a.value * pow10(scale - a.scale);
	const bv = b.value * pow10(scale - b.scale);
	return av < bv ? -1 : av > bv ? 1 : 0;
}

/** Canonical decimal string without trailing fractional zeros. */
function formatDec(a: Dec): string {
	if (a.scale === 0) return a.value.toString();
	const s = a.value.toString().padStart(a.scale + 1, '0');
	const int = s.slice(0, s.length - a.scale);
	const frac = s.slice(s.length - a.scale).replace(/0+$/, '');
	return frac === '' ? int : `${int}.${frac}`;
}

// ---------------------------------------------------------------------------
// REST access
// ---------------------------------------------------------------------------

/**
 * Production RestGet using global fetch with a timeout. Redirects are refused so a
 * validated endpoint cannot bounce the request to another (e.g. private) host.
 */
export function createFetchRestGet(timeoutMs = REST_TIMEOUT_MS): RestGet {
	return async (url) => {
		const res = await fetch(url, {
			method: 'GET',
			headers: { accept: 'application/json' },
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return (await res.json()) as unknown;
	};
}

function joinUrl(base: string, path: string): string {
	return `${base.replace(/\/+$/, '')}${path}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unavailable(chain: ResolvedChain, detail: string): FeeError {
	return new FeeError(
		'unavailable',
		`Fee could not be determined for ${chain.chainId}: ${detail}. The transaction was not signed.`,
	);
}

async function fetchJson(chain: ResolvedChain, restGet: RestGet, path: string): Promise<unknown> {
	const url = joinUrl(chain.rest, path);
	try {
		return await restGet(url);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw unavailable(chain, `request to ${url} failed (${reason})`);
	}
}

function readDecField(chain: ResolvedChain, value: unknown, what: string): Dec {
	const dec = typeof value === 'string' ? parseDec(value) : undefined;
	if (!dec) throw unavailable(chain, `invalid ${what} in REST response`);
	return dec;
}

// ---------------------------------------------------------------------------
// Gas price sources
// ---------------------------------------------------------------------------

interface TerraClassicTaxParams {
	gasPrice: Dec;
	burnTaxRate: Dec;
}

/**
 * GET /terra/tax/v1beta1/params →
 * `{"params":{"gas_prices":[{"denom":"uluna","amount":"28.325…"},…],"burn_tax_rate":"0.015…"}}`.
 * The burn tax rate is taken from the same response (it is the value the separate
 * /terra/tax/v1beta1/burn_tax_rate query returns as `tax_rate`), so price and rate come
 * from one consistent read.
 */
async function fetchTerraClassicTax(
	chain: ResolvedChain,
	restGet: RestGet,
): Promise<TerraClassicTaxParams> {
	const body = await fetchJson(chain, restGet, '/terra/tax/v1beta1/params');
	const params = isObject(body) ? body.params : undefined;
	if (!isObject(params) || !Array.isArray(params.gas_prices)) {
		throw unavailable(chain, 'unexpected tax params response shape');
	}
	const matches = params.gas_prices.filter(
		(entry): entry is Record<string, unknown> => isObject(entry) && entry.denom === chain.feeDenom,
	);
	if (matches.length !== 1) {
		throw unavailable(chain, `tax params contain no unique gas price for ${chain.feeDenom}`);
	}
	const gasPrice = readDecField(chain, matches[0].amount, `gas price for ${chain.feeDenom}`);
	const burnTaxRate = readDecField(chain, params.burn_tax_rate, 'burn_tax_rate');
	if (compareDec(burnTaxRate, { value: ONE, scale: 0 }) > 0) {
		throw unavailable(chain, 'burn_tax_rate is greater than 1');
	}
	return { gasPrice, burnTaxRate };
}

/** GET /osmosis/txfees/v1beta1/cur_eip_base_fee → `{"base_fee":"0.03…"}` */
async function fetchOsmosisBaseFee(chain: ResolvedChain, restGet: RestGet): Promise<Dec> {
	const body = await fetchJson(chain, restGet, '/osmosis/txfees/v1beta1/cur_eip_base_fee');
	if (!isObject(body)) throw unavailable(chain, 'unexpected base fee response shape');
	return readDecField(chain, body.base_fee, 'base_fee');
}

/** GET /feemarket/v1/gas_price/{denom} → `{"price":{"denom":"uatom","amount":"0.005…"}}` */
async function fetchFeemarketPrice(chain: ResolvedChain, restGet: RestGet): Promise<Dec> {
	const body = await fetchJson(chain, restGet, `/feemarket/v1/gas_price/${chain.feeDenom}`);
	const price = isObject(body) ? body.price : undefined;
	if (!isObject(price)) throw unavailable(chain, 'unexpected feemarket response shape');
	if (price.denom !== chain.feeDenom) {
		throw unavailable(chain, `feemarket price denom does not match ${chain.feeDenom}`);
	}
	return readDecField(chain, price.amount, 'feemarket price');
}

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

function checkRange(name: string, value: number, min: number, max: number): Dec {
	const dec = decFromNumber(value);
	if (dec === undefined || value < min || value > max) {
		throw new FeeError(
			'invalidParameter',
			`${name} ${String(value)} is outside the allowed range ${min.toFixed(1)}–${max.toFixed(1)}`,
		);
	}
	return dec;
}

function parseSimulatedGas(simulatedGas: number | string): bigint {
	const ok =
		typeof simulatedGas === 'number'
			? Number.isSafeInteger(simulatedGas) && simulatedGas > 0
			: INTEGER_RE.test(simulatedGas) && BigInt(simulatedGas) > ZERO;
	if (!ok) {
		throw new FeeError(
			'invalidParameter',
			`Simulated gas must be a positive integer, got ${String(simulatedGas)}`,
		);
	}
	return BigInt(simulatedGas);
}

// ---------------------------------------------------------------------------
// Fee computation
// ---------------------------------------------------------------------------

/**
 * Terra Classic burn tax: floor(amount × rate) per coin, `ibc/…` denoms exempt, summed
 * per denom. Computed per coin (not on the per-denom sum), matching the chain's ante
 * handler, which truncates each coin's tax separately.
 */
export function computeBurnTax(taxableSends: Coin[], burnTaxRate: string): Coin[] {
	const rate = parseDec(burnTaxRate);
	if (!rate) throw new FeeError('invalidParameter', `Invalid burn tax rate "${burnTaxRate}"`);
	const totals = new Map<string, bigint>();
	for (const coin of taxableSends) {
		if (!INTEGER_RE.test(coin.amount)) {
			throw new FeeError(
				'invalidParameter',
				`Invalid coin amount "${coin.amount}" for ${coin.denom}`,
			);
		}
		if (coin.denom.startsWith('ibc/')) continue;
		const tax = floorDec(mulInt(rate, BigInt(coin.amount)));
		if (tax === ZERO) continue;
		totals.set(coin.denom, (totals.get(coin.denom) ?? ZERO) + tax);
	}
	return [...totals].map(([denom, amount]) => ({ denom, amount: amount.toString() }));
}

function mergeCoins(coins: Coin[]): Coin[] {
	const totals = new Map<string, bigint>();
	for (const c of coins) totals.set(c.denom, (totals.get(c.denom) ?? ZERO) + BigInt(c.amount));
	return [...totals]
		.filter(([, amount]) => amount > ZERO)
		.map(([denom, amount]) => ({ denom, amount: amount.toString() }));
}

/** Rejects unless every fee coin has a cap for (chainId, denom) and stays within it. */
export function checkFeeCaps(
	chainId: string,
	coins: Coin[],
	settings: Pick<WalletSettings, 'feeCaps'>,
): void {
	const caps = hasOwn(settings.feeCaps, chainId) ? settings.feeCaps[chainId] : undefined;
	for (const coin of coins) {
		const cap = caps && hasOwn(caps, coin.denom) ? caps[coin.denom] : undefined;
		if (cap === undefined) {
			throw new FeeError(
				'capMissing',
				`No fee cap configured for ${coin.denom} on ${chainId} (fee would be ${coin.amount} ${coin.denom}). ` +
					`Add it to the credential's Fee Caps field, e.g. {"${chainId}": {"${coin.denom}": "<max>"}}.`,
			);
		}
		if (BigInt(coin.amount) > BigInt(cap)) {
			throw new FeeError(
				'capExceeded',
				`Fee ${coin.amount} ${coin.denom} exceeds the fee cap of ${cap} ${coin.denom} for ${chainId}`,
			);
		}
	}
}

export interface ComputeFeeInput {
	chain: ResolvedChain;
	/** Gas used as reported by simulation. */
	simulatedGas: number | string;
	/**
	 * Coins subject to Terra Classic burn tax: the coins of bank MsgSend messages only.
	 * Contract funds (MsgExecuteContract) are not passed here — assumed untaxed, pending
	 * testnet confirmation. Ignored on chains other than Terra Classic.
	 */
	taxableSends?: Coin[];
	/** Default 1.4, allowed 1.0–3.0. */
	gasMultiplier?: number;
	/** Applied only to Osmosis and Cosmos Hub live prices. Default 1.5, allowed 1.0–5.0. */
	surcharge?: number;
	settings: Pick<WalletSettings, 'feeCaps'>;
	restGet: RestGet;
}

/**
 * Computes the explicit fee for a transaction and checks it against the fee caps.
 * Throws FeeError on invalid parameters, unavailable/invalid price sources (no
 * fallback to static prices), or a missing/exceeded cap.
 */
export async function computeFee(input: ComputeFeeInput): Promise<FeeResult> {
	const { chain, restGet, settings } = input;
	const multiplier = checkRange(
		'Gas multiplier',
		input.gasMultiplier ?? GAS_MULTIPLIER_DEFAULT,
		GAS_MULTIPLIER_MIN,
		GAS_MULTIPLIER_MAX,
	);
	const surcharge = checkRange(
		'Gas price surcharge',
		input.surcharge ?? SURCHARGE_DEFAULT,
		SURCHARGE_MIN,
		SURCHARGE_MAX,
	);
	const gasLimit = ceilDec(mulInt(multiplier, parseSimulatedGas(input.simulatedGas)));

	let gasPrice: Dec;
	let tax: Coin[] = [];
	switch (chain.gasPriceSource) {
		case 'terraClassicTax': {
			const params = await fetchTerraClassicTax(chain, restGet);
			gasPrice = params.gasPrice; // no surcharge
			tax = computeBurnTax(input.taxableSends ?? [], formatDec(params.burnTaxRate));
			break;
		}
		case 'osmosisEip1559':
			gasPrice = mulDec(await fetchOsmosisBaseFee(chain, restGet), surcharge);
			break;
		case 'cosmosFeemarket':
			gasPrice = mulDec(await fetchFeemarketPrice(chain, restGet), surcharge);
			break;
		case 'static': {
			const parsed = parseDec(chain.gasPrice);
			if (!parsed) throw unavailable(chain, `invalid static gas price "${chain.gasPrice}"`);
			gasPrice = parsed;
			break;
		}
		default:
			throw unavailable(chain, `unknown gas price source "${String(chain.gasPriceSource)}"`);
	}

	const gasAmount: Coin = {
		denom: chain.feeDenom,
		amount: ceilDec(mulInt(gasPrice, gasLimit)).toString(),
	};
	const amount = mergeCoins([gasAmount, ...tax]);
	checkFeeCaps(chain.chainId, amount, settings);

	return {
		fee: { amount, gas: gasLimit.toString() },
		breakdown: { gasLimit: gasLimit.toString(), gasPrice: formatDec(gasPrice), gasAmount, tax },
	};
}
