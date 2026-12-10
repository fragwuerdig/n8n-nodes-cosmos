/**
 * CW20 detection for R21: Contract Execute must not target CW20 token contracts, because
 * a raw `{"transfer": …}` would move tokens without the CW20 limit check. Such moves have
 * to go through "CW20 Send" or "Execute with CW20".
 *
 * Detection sends the smart query `{"token_info":{}}`:
 * - CW20-shaped response (symbol, integer decimals, total_supply string) → CW20.
 * - Successful response without any CW20 field (null, scalar, array, unrelated object)
 *   → not CW20: the contract answered something, but not a CW20 token_info.
 * - Response with some CW20 fields in an unexpected shape → ambiguous → fail closed.
 * - Error that clearly says the query variant is unknown → not CW20.
 * - Any other error (network, HTTP status, timeouts, generic ABCI errors, "no such
 *   contract", VM errors) → Cw20DetectionError (fail closed).
 *
 * Note: a malicious contract can always pretend not to be a CW20. That is out of scope:
 * R21 protects against accidentally bypassing CW20 limits on real token contracts.
 */

/** Smart query against a contract, e.g. CosmWasmClient.queryContractSmart. */
export type SmartQuery = (contract: string, msg: Record<string, unknown>) => Promise<unknown>;

/** Detection cache keyed by (chainId, contract). Lifetime: one node execution. */
export type Cw20Cache = Map<string, boolean>;

export function createCw20Cache(): Cw20Cache {
	return new Map<string, boolean>();
}

/** Detection could not decide whether the contract is a CW20 token. */
export class Cw20DetectionError extends Error {
	constructor(
		message: string,
		readonly chainId: string,
		readonly contract: string,
	) {
		super(message);
		this.name = 'Cw20DetectionError';
	}
}

/** Contract Execute targets a CW20 token contract. */
export class Cw20TargetError extends Error {
	constructor(
		readonly chainId: string,
		readonly contract: string,
	) {
		super(
			`Contract "${contract}" on chain "${chainId}" is a CW20 token. Contract Execute cannot be used ` +
				'on CW20 token contracts; use "CW20 Send" to transfer tokens or "Execute with CW20" to send ' +
				'tokens to another contract, so the CW20 limit applies.',
		);
		this.name = 'Cw20TargetError';
	}
}

/**
 * Error substrings that unambiguously mean "the contract does not know the token_info
 * query variant". Matched case-insensitively against the error message.
 *
 * Deliberately NOT included:
 * - "unknown request" / "invalid request": wasmd appends these SDK error codes to every
 *   failed contract query ("…: query wasm contract failed: unknown request"), including
 *   out-of-gas and contract panics, so they say nothing about the query variant.
 * - "not found" / "no such contract": the address is not a contract; execute would fail
 *   anyway, and rejecting early is the safe outcome.
 */
const UNKNOWN_VARIANT_MARKERS: readonly string[] = [
	// serde's enum error for an unrecognised variant, as produced by serde-json-wasm in
	// cosmwasm-std's from_json: "unknown variant `token_info`, expected one of …".
	'unknown variant',
	// cosmwasm-std StdError::ParseErr display ("Error parsing into type <QueryMsg>: …"),
	// raised when the contract cannot deserialize the query message into its QueryMsg.
	// For `{"token_info":{}}` this means the contract's QueryMsg has no matching variant
	// (or one with a different, non-CW20 signature). Also covers Sylvia contracts, whose
	// custom deserializer error ("Unsupported message received: …") is wrapped this way.
	'error parsing into type',
];

function isUnknownVariantError(error: unknown): boolean {
	if (!(error instanceof Error) || typeof error.message !== 'string') return false;
	const message = error.message.toLowerCase();
	return UNKNOWN_VARIANT_MARKERS.some((marker) => message.includes(marker));
}

type ResponseShape = 'cw20' | 'not_cw20' | 'ambiguous';

const CW20_FIELDS = ['symbol', 'decimals', 'total_supply'] as const;

function classifyResponse(response: unknown): ResponseShape {
	if (typeof response !== 'object' || response === null || Array.isArray(response)) {
		return 'not_cw20';
	}
	const obj = response as Record<string, unknown>;
	const present = CW20_FIELDS.filter((key) => Object.prototype.hasOwnProperty.call(obj, key));
	if (present.length === 0) return 'not_cw20';
	// `name` is part of the CW20 spec but not required here: erring toward "CW20" means
	// erring toward rejection.
	const isCw20 =
		typeof obj.symbol === 'string' &&
		typeof obj.decimals === 'number' &&
		Number.isInteger(obj.decimals) &&
		obj.decimals >= 0 &&
		typeof obj.total_supply === 'string' &&
		/^\d+$/.test(obj.total_supply);
	return isCw20 ? 'cw20' : 'ambiguous';
}

function cacheKey(chainId: string, contract: string): string {
	return `${chainId}\u0000${contract}`;
}

/**
 * Returns whether `contract` on `chainId` is a CW20 token. Results (not errors) are cached
 * in `cache`. Throws Cw20DetectionError when the answer cannot be determined.
 */
export async function detectCw20(
	query: SmartQuery,
	chainId: string,
	contract: string,
	cache: Cw20Cache,
): Promise<boolean> {
	const key = cacheKey(chainId, contract);
	const cached = cache.get(key);
	if (cached !== undefined) return cached;

	let response: unknown;
	let queryError: { error: unknown } | undefined;
	try {
		response = await query(contract, { token_info: {} });
	} catch (error) {
		queryError = { error };
	}

	if (queryError !== undefined) {
		const { error } = queryError;
		if (isUnknownVariantError(error)) {
			cache.set(key, false);
			return false;
		}
		const detail = error instanceof Error && error.message ? error.message : String(error);
		throw new Cw20DetectionError(
			`Could not check whether contract "${contract}" on chain "${chainId}" is a CW20 token ` +
				`(token_info query failed: ${detail}). Contract Execute is blocked until the check succeeds.`,
			chainId,
			contract,
		);
	}

	const shape = classifyResponse(response);
	if (shape === 'ambiguous') {
		throw new Cw20DetectionError(
			`Contract "${contract}" on chain "${chainId}" answered token_info with a partial or ` +
				'unexpected CW20 response. Contract Execute is blocked because it may be a CW20 token.',
			chainId,
			contract,
		);
	}
	const isCw20 = shape === 'cw20';
	cache.set(key, isCw20);
	return isCw20;
}

/** Throws Cw20TargetError if the target is a CW20 token; propagates Cw20DetectionError. */
export async function assertNotCw20ForExecute(
	query: SmartQuery,
	chainId: string,
	contract: string,
	cache: Cw20Cache,
): Promise<void> {
	if (await detectCw20(query, chainId, contract, cache)) {
		throw new Cw20TargetError(chainId, contract);
	}
}
