/**
 * Input validation for node parameters. Everything here is pure and runs before any
 * network call, so a malformed amount, address or JSON field never reaches a chain.
 */

import { fromBech32, toBech32 } from '@cosmjs/encoding';

import type { Coin } from '../core/fees';

/** A node parameter is invalid. The message names the field (by its display name). */
export class InputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'InputError';
	}
}

const AMOUNT_RE = /^\d+$/;
/** Cosmos SDK denom regex (sdk.Coin): letter first, 3–128 chars. */
const DENOM_RE = /^[a-zA-Z][a-zA-Z0-9/:._-]{2,127}$/;
const TX_HASH_RE = /^[0-9a-fA-F]{64}$/;

function describeValue(value: unknown): string {
	if (typeof value === 'string') return `"${value}"`;
	if (value === undefined || value === null) return 'nothing';
	if (typeof value === 'number' || typeof value === 'boolean') return String(value);
	return typeof value;
}

/**
 * Amount in base units (R17): a positive integer string such as "1000000" (1 LUNA).
 * Safe integer numbers are accepted too (expressions may produce numbers); decimals,
 * signs, exponents and anything else are rejected. Leading zeros are removed.
 */
export function parseAmount(value: unknown, field: string): string {
	let text: string | undefined;
	if (typeof value === 'string') text = value.trim();
	else if (typeof value === 'number' && Number.isSafeInteger(value)) text = String(value);
	if (text === undefined || !AMOUNT_RE.test(text)) {
		throw new InputError(
			`"${field}" must be a whole number in base units (e.g. 1000000 for 1 LUNA), got ${describeValue(value)}`,
		);
	}
	const normalized = BigInt(text).toString();
	if (normalized === '0') throw new InputError(`"${field}" must be greater than 0`);
	return normalized;
}

/** Native denom such as `uluna` or `ibc/…`. */
export function parseDenom(value: unknown, field: string): string {
	const text = typeof value === 'string' ? value.trim() : '';
	if (!DENOM_RE.test(text)) {
		throw new InputError(
			`"${field}" must be a native denom in base units such as "uluna" or "ibc/…", got ${describeValue(value)}`,
		);
	}
	return text;
}

/**
 * Bech32 address that must use the chain's prefix. Returns the canonical lowercase form,
 * so later comparisons (e.g. the agent allowlist) are not fooled by letter case.
 */
export function parseAddress(
	value: unknown,
	field: string,
	prefix: string,
	chainName: string,
): string {
	const text = typeof value === 'string' ? value.trim() : '';
	if (text === '') throw new InputError(`"${field}" is required`);
	const decoded = tryDecodeBech32(text);
	if (!decoded) throw new InputError(`"${field}" is not a valid bech32 address: "${text}"`);
	if (decoded.prefix !== prefix) {
		throw new InputError(
			`"${field}" has the prefix "${decoded.prefix}", but ${chainName} addresses start with "${prefix}"`,
		);
	}
	return toBech32(prefix, decoded.data, BECH32_LIMIT);
}

/**
 * Max. bech32 string length. Passed explicitly: cosmjs 0.39 defaults to Infinity, which
 * @scure/base ≥ 2 rejects ("limit: expected safe integer"). 90 is the BIP173 limit;
 * contract addresses (32 bytes) need ~65 characters.
 */
const BECH32_LIMIT = 128;

function tryDecodeBech32(text: string): { prefix: string; data: Uint8Array } | undefined {
	try {
		return fromBech32(text, BECH32_LIMIT);
	} catch {
		return undefined;
	}
}

/** Parses JSON text; on failure returns the parser message instead of throwing. */
function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false; reason: string } {
	try {
		return { ok: true, value: JSON.parse(text) as unknown };
	} catch (error) {
		return { ok: false, reason: (error as Error).message };
	}
}

function parseJsonText(text: string, field: string): unknown {
	const result = tryParseJson(text);
	if (!result.ok) throw new InputError(`Invalid JSON in "${field}": ${result.reason}`);
	return result.value;
}

/** JSON parameter (string or an object produced by an expression) that must be a JSON object. */
export function parseJsonObject(value: unknown, field: string): Record<string, unknown> {
	let parsed: unknown = value;
	if (typeof value === 'string') {
		if (value.trim() === '') throw new InputError(`"${field}" is required`);
		parsed = parseJsonText(value, field);
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		throw new InputError(`"${field}" must be a JSON object, e.g. {"transfer": {…}}`);
	}
	return parsed as Record<string, unknown>;
}

/**
 * Funds JSON: an array of `{"denom": "...", "amount": "..."}` in base units. Empty input
 * means no funds. Duplicate denoms are summed and the result is sorted by denom, as the
 * chain requires for MsgExecuteContract funds.
 */
export function parseFunds(value: unknown, field: string): Coin[] {
	let parsed: unknown = value;
	if (value === undefined || value === null) return [];
	if (typeof value === 'string') {
		if (value.trim() === '') return [];
		parsed = parseJsonText(value, field);
	}
	if (!Array.isArray(parsed)) {
		throw new InputError(
			`"${field}" must be a JSON array like [{"denom": "uluna", "amount": "1000000"}]`,
		);
	}
	const totals = new Map<string, bigint>();
	parsed.forEach((entry: unknown, index) => {
		if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
			throw new InputError(`"${field}"[${index}] must be an object with "denom" and "amount"`);
		}
		const coin = entry as Record<string, unknown>;
		const denom = parseDenom(coin.denom, `${field}[${index}].denom`);
		const amount = parseAmount(coin.amount, `${field}[${index}].amount`);
		totals.set(denom, (totals.get(denom) ?? BigInt(0)) + BigInt(amount));
	});
	return [...totals.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([denom, amount]) => ({ denom, amount: amount.toString() }));
}

/** Transaction hash: 64 hex characters; returned uppercase. */
export function parseTxHash(value: unknown, field: string): string {
	const text = typeof value === 'string' ? value.trim().replace(/^0x/i, '') : '';
	if (!TX_HASH_RE.test(text)) {
		throw new InputError(`"${field}" must be a 64-character hex transaction hash`);
	}
	return text.toUpperCase();
}

/** Number option within [min, max]. */
export function parseNumberInRange(
	value: unknown,
	field: string,
	min: number,
	max: number,
): number {
	const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
	if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max) {
		throw new InputError(`"${field}" must be a number between ${min} and ${max}`);
	}
	return n;
}
