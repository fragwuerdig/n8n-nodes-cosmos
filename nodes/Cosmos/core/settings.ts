/**
 * Parses and strictly validates the operator settings stored in the Cosmos Wallet
 * credential. Any invalid field throws a SettingsError naming the field and the JSON
 * path, so callers can fail closed (block all write actions) when settings are broken.
 */

/** Machine names of the credential fields handled here (see CosmosWalletApi.credentials.ts). */
export type SettingsField =
	| 'accountIndex'
	| 'coinType'
	| 'customCoinType'
	| 'limits'
	| 'feeCaps'
	| 'endpointOverrides'
	| 'customChains'
	| 'agentContractAllowlist'
	| 'allowPrivateEndpoints';

export const SETTINGS_FIELD_LABELS: Record<SettingsField, string> = {
	accountIndex: 'Account Index',
	coinType: 'Coin Type',
	customCoinType: 'Custom Coin Type',
	limits: 'Limits',
	feeCaps: 'Fee Caps',
	endpointOverrides: 'Endpoint Overrides',
	customChains: 'Custom Chains',
	agentContractAllowlist: 'Agent Contract Allowlist',
	allowPrivateEndpoints: 'Allow Private Endpoints',
};

export class SettingsError extends Error {
	constructor(
		readonly field: SettingsField,
		readonly path: string,
		detail: string,
	) {
		super(
			`Invalid credential field "${SETTINGS_FIELD_LABELS[field]}" (${field}) at ${path}: ${detail}`,
		);
		this.name = 'SettingsError';
	}
}

/** `{ "<chainId>": { "<denom or CW20 address>": "<integer amount>" } }` */
export type AmountMap = Record<string, Record<string, string>>;

export interface EndpointOverride {
	rpc?: string;
	rest?: string;
	coinType?: number;
}

export interface CustomChain {
	chainId: string;
	name: string;
	prefix: string;
	coinType: number;
	feeDenom: string;
	/** Decimal string, price per gas unit in `feeDenom`. */
	gasPrice: string;
	/**
	 * Where the gas price comes from. Defaults to 'static' (uses `gasPrice`). Set
	 * 'terraClassicTax' for Terra Classic networks (e.g. testnet rebel-2) so the burn tax
	 * path is used; the live sources ignore `gasPrice` except as documentation.
	 */
	gasPriceSource: CustomGasPriceSource;
	rpc: string;
	rest: string;
}

export const CUSTOM_GAS_PRICE_SOURCES = [
	'static',
	'terraClassicTax',
	'osmosisEip1559',
	'cosmosFeemarket',
] as const;
export type CustomGasPriceSource = (typeof CUSTOM_GAS_PRICE_SOURCES)[number];

export interface WalletSettings {
	accountIndex: number;
	/**
	 * Credential-wide coin type for the HD path. Undefined means "chain default" (330 for
	 * Terra, 118 for Osmosis/Cosmos Hub, or the custom chain's value). A per-chain
	 * `endpointOverrides[chainId].coinType` takes precedence over this value.
	 */
	coinType?: number;
	limits: AmountMap;
	feeCaps: AmountMap;
	endpointOverrides: Record<string, EndpointOverride>;
	customChains: CustomChain[];
	agentContractAllowlist: Record<string, string[]>;
	allowPrivateEndpoints: boolean;
}

/** Raw credential values as n8n hands them over; JSON fields may be text or parsed values. */
export type RawSettings = Partial<Record<SettingsField, unknown>>;

export function emptyWalletSettings(): WalletSettings {
	return {
		accountIndex: 0,
		limits: {},
		feeCaps: {},
		endpointOverrides: {},
		customChains: [],
		agentContractAllowlist: {},
		allowPrivateEndpoints: false,
	};
}

/** Largest non-hardened BIP32 index. */
const MAX_BIP32_INDEX = 0x7fffffff;
const AMOUNT_RE = /^\d+$/;
const DECIMAL_RE = /^\d+(\.\d+)?$/;
const CHAIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const BECH32_PREFIX_RE = /^[a-z][a-z0-9]{0,30}$/;
// Cosmos SDK denom regex: [a-zA-Z][a-zA-Z0-9/:._-]{2,127}
const DENOM_RE = /^[a-zA-Z][a-zA-Z0-9/:._-]{2,127}$/;
const BECH32_ADDRESS_RE = /^[a-z][a-z0-9]{0,30}1[02-9ac-hj-np-z]{6,}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function hasOwn(obj: object, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(obj, key);
}

function childPath(path: string, key: string | number): string {
	if (typeof key === 'number') return `${path}[${key}]`;
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
		? `${path}.${key}`
		: `${path}[${JSON.stringify(key)}]`;
}

/** True for a non-null, non-array object (JSON object shape). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a JSON credential field that may be JSON text, an already-parsed value, or empty. */
function readJsonField(field: SettingsField, raw: unknown, fallback: unknown): unknown {
	if (raw === undefined || raw === null) return fallback;
	if (typeof raw === 'string') {
		if (raw.trim() === '') return fallback;
		const parsed = tryParseJson(raw);
		if (!parsed.ok) throw new SettingsError(field, '$', 'not valid JSON');
		return parsed.value;
	}
	return raw;
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(text) as unknown };
	} catch {
		return { ok: false };
	}
}

function expectObject(field: SettingsField, path: string, value: unknown): Record<string, unknown> {
	if (!isPlainObject(value)) throw new SettingsError(field, path, 'expected a JSON object');
	return value;
}

function checkKey(field: SettingsField, path: string, key: string, re: RegExp, what: string): void {
	if (RESERVED_KEYS.has(key) || !re.test(key)) {
		throw new SettingsError(field, childPath(path, key), `invalid ${what} key`);
	}
}

function checkChainIdKey(field: SettingsField, path: string, key: string): void {
	checkKey(field, path, key, CHAIN_ID_RE, 'chain ID');
}

function parseIndex(field: SettingsField, path: string, value: unknown, what: string): number {
	const n = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
	if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > MAX_BIP32_INDEX) {
		throw new SettingsError(
			field,
			path,
			`${what} must be an integer between 0 and ${MAX_BIP32_INDEX}`,
		);
	}
	return n;
}

function parseAmountMap(field: SettingsField, raw: unknown): AmountMap {
	const root = expectObject(field, '$', readJsonField(field, raw, {}));
	const result: AmountMap = {};
	for (const [chainId, tokens] of Object.entries(root)) {
		checkChainIdKey(field, '$', chainId);
		const chainPath = childPath('$', chainId);
		const tokenMap = expectObject(field, chainPath, tokens);
		const parsed: Record<string, string> = {};
		for (const [token, amount] of Object.entries(tokenMap)) {
			// Tokens are native denoms or CW20 contract addresses.
			if (RESERVED_KEYS.has(token) || !(DENOM_RE.test(token) || BECH32_ADDRESS_RE.test(token))) {
				throw new SettingsError(
					field,
					childPath(chainPath, token),
					'invalid denom or CW20 address',
				);
			}
			if (typeof amount !== 'string' || !AMOUNT_RE.test(amount)) {
				throw new SettingsError(
					field,
					childPath(chainPath, token),
					'amount must be a string containing a non-negative integer in base units, e.g. "1000000"',
				);
			}
			parsed[token] = amount;
		}
		result[chainId] = parsed;
	}
	return result;
}

/**
 * Checks that a URL is syntactically valid and uses https. Address checks (private,
 * loopback, …) need DNS and happen in chains.ts before any network use.
 */
export function parseHttpsUrl(value: string): URL | undefined {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return undefined;
	}
	return url.protocol === 'https:' && url.hostname !== '' ? url : undefined;
}

function parseUrl(field: SettingsField, path: string, value: unknown): string {
	if (typeof value !== 'string' || parseHttpsUrl(value.trim()) === undefined) {
		throw new SettingsError(field, path, 'expected an https:// URL');
	}
	return value.trim();
}

function rejectUnknownKeys(
	field: SettingsField,
	path: string,
	obj: Record<string, unknown>,
	allowed: readonly string[],
): void {
	for (const key of Object.keys(obj)) {
		if (!allowed.includes(key)) {
			throw new SettingsError(
				field,
				childPath(path, key),
				`unknown key (allowed: ${allowed.join(', ')})`,
			);
		}
	}
}

function parseEndpointOverrides(raw: unknown): Record<string, EndpointOverride> {
	const field: SettingsField = 'endpointOverrides';
	const root = expectObject(field, '$', readJsonField(field, raw, {}));
	const result: Record<string, EndpointOverride> = {};
	for (const [chainId, value] of Object.entries(root)) {
		checkChainIdKey(field, '$', chainId);
		const path = childPath('$', chainId);
		const obj = expectObject(field, path, value);
		rejectUnknownKeys(field, path, obj, ['rpc', 'rest', 'coinType']);
		const override: EndpointOverride = {};
		if (obj.rpc !== undefined) override.rpc = parseUrl(field, childPath(path, 'rpc'), obj.rpc);
		if (obj.rest !== undefined) override.rest = parseUrl(field, childPath(path, 'rest'), obj.rest);
		if (obj.coinType !== undefined) {
			override.coinType = parseIndex(field, childPath(path, 'coinType'), obj.coinType, 'coinType');
		}
		result[chainId] = override;
	}
	return result;
}

const CUSTOM_CHAIN_KEYS = [
	'chainId',
	'name',
	'prefix',
	'coinType',
	'feeDenom',
	'gasPrice',
	'gasPriceSource',
	'rpc',
	'rest',
] as const;

function requireString(field: SettingsField, path: string, value: unknown, key: string): string {
	if (value === undefined)
		throw new SettingsError(field, childPath(path, key), 'missing required value');
	if (typeof value !== 'string' || value.trim() === '') {
		throw new SettingsError(field, childPath(path, key), 'expected a non-empty string');
	}
	return value.trim();
}

function parseCustomChains(raw: unknown): CustomChain[] {
	const field: SettingsField = 'customChains';
	const root = readJsonField(field, raw, []);
	if (!Array.isArray(root)) throw new SettingsError(field, '$', 'expected a JSON array');
	const seen = new Set<string>();
	return root.map((entry, i) => {
		const path = childPath('$', i);
		const obj = expectObject(field, path, entry);
		rejectUnknownKeys(field, path, obj, CUSTOM_CHAIN_KEYS);

		const chainId = requireString(field, path, obj.chainId, 'chainId');
		if (!CHAIN_ID_RE.test(chainId) || RESERVED_KEYS.has(chainId)) {
			throw new SettingsError(field, childPath(path, 'chainId'), 'invalid chain ID');
		}
		if (seen.has(chainId)) {
			throw new SettingsError(field, childPath(path, 'chainId'), `duplicate chain ID "${chainId}"`);
		}
		seen.add(chainId);

		const prefix = requireString(field, path, obj.prefix, 'prefix');
		if (!BECH32_PREFIX_RE.test(prefix)) {
			throw new SettingsError(
				field,
				childPath(path, 'prefix'),
				'invalid bech32 prefix (lowercase letters/digits)',
			);
		}
		const feeDenom = requireString(field, path, obj.feeDenom, 'feeDenom');
		if (!DENOM_RE.test(feeDenom)) {
			throw new SettingsError(field, childPath(path, 'feeDenom'), 'invalid denom');
		}
		if (obj.coinType === undefined) {
			throw new SettingsError(field, childPath(path, 'coinType'), 'missing required value');
		}
		const coinType = parseIndex(field, childPath(path, 'coinType'), obj.coinType, 'coinType');

		const gasPriceRaw = obj.gasPrice;
		if (gasPriceRaw === undefined) {
			throw new SettingsError(field, childPath(path, 'gasPrice'), 'missing required value');
		}
		const gasPrice =
			typeof gasPriceRaw === 'number' && Number.isFinite(gasPriceRaw) && gasPriceRaw >= 0
				? String(gasPriceRaw)
				: gasPriceRaw;
		if (typeof gasPrice !== 'string' || !DECIMAL_RE.test(gasPrice.trim())) {
			throw new SettingsError(
				field,
				childPath(path, 'gasPrice'),
				'expected a non-negative decimal number, e.g. "0.025"',
			);
		}

		const gasPriceSourceRaw = obj.gasPriceSource ?? 'static';
		if (
			typeof gasPriceSourceRaw !== 'string' ||
			!(CUSTOM_GAS_PRICE_SOURCES as readonly string[]).includes(gasPriceSourceRaw)
		) {
			throw new SettingsError(
				field,
				childPath(path, 'gasPriceSource'),
				`expected one of ${CUSTOM_GAS_PRICE_SOURCES.join(', ')}`,
			);
		}
		const gasPriceSource = gasPriceSourceRaw as CustomGasPriceSource;

		return {
			chainId,
			name: obj.name === undefined ? chainId : requireString(field, path, obj.name, 'name'),
			prefix,
			coinType,
			feeDenom,
			gasPrice: gasPrice.trim(),
			gasPriceSource,
			rpc: parseUrl(field, childPath(path, 'rpc'), obj.rpc),
			rest: parseUrl(field, childPath(path, 'rest'), obj.rest),
		};
	});
}

function parseAllowlist(raw: unknown): Record<string, string[]> {
	const field: SettingsField = 'agentContractAllowlist';
	const root = expectObject(field, '$', readJsonField(field, raw, {}));
	const result: Record<string, string[]> = {};
	for (const [chainId, list] of Object.entries(root)) {
		checkChainIdKey(field, '$', chainId);
		const path = childPath('$', chainId);
		if (!Array.isArray(list))
			throw new SettingsError(field, path, 'expected an array of contract addresses');
		result[chainId] = list.map((addr, i) => {
			if (typeof addr !== 'string' || !BECH32_ADDRESS_RE.test(addr)) {
				throw new SettingsError(field, childPath(path, i), 'expected a bech32 contract address');
			}
			return addr;
		});
	}
	return result;
}

/**
 * Credential "Coin Type" option: 'default' (or empty) → chain default; '330' / '118' →
 * that value; 'custom' → the "Custom Coin Type" number field.
 */
function parseCoinType(mode: unknown, custom: unknown): number | undefined {
	if (mode === undefined || mode === null || mode === '' || mode === 'default') return undefined;
	if (mode === 'custom') {
		if (custom === undefined || custom === null || custom === '') {
			throw new SettingsError('customCoinType', '$', 'missing required value');
		}
		return parseIndex('customCoinType', '$', custom, 'Custom coin type');
	}
	if (mode === '330' || mode === '118' || mode === 330 || mode === 118) return Number(mode);
	throw new SettingsError('coinType', '$', 'expected "default", "330", "118" or "custom"');
}

function parseBoolean(field: SettingsField, raw: unknown): boolean {
	if (raw === undefined || raw === null) return false;
	if (typeof raw !== 'boolean') throw new SettingsError(field, '$', 'expected true or false');
	return raw;
}

/** Parses all settings fields. Throws SettingsError on the first invalid field. */
export function parseWalletSettings(raw: RawSettings): WalletSettings {
	return {
		accountIndex:
			raw.accountIndex === undefined || raw.accountIndex === null || raw.accountIndex === ''
				? 0
				: parseIndex('accountIndex', '$', raw.accountIndex, 'Account index'),
		...(() => {
			const coinType = parseCoinType(raw.coinType, raw.customCoinType);
			return coinType === undefined ? {} : { coinType };
		})(),
		limits: parseAmountMap('limits', raw.limits),
		feeCaps: parseAmountMap('feeCaps', raw.feeCaps),
		endpointOverrides: parseEndpointOverrides(raw.endpointOverrides),
		customChains: parseCustomChains(raw.customChains),
		agentContractAllowlist: parseAllowlist(raw.agentContractAllowlist),
		allowPrivateEndpoints: parseBoolean('allowPrivateEndpoints', raw.allowPrivateEndpoints),
	};
}
