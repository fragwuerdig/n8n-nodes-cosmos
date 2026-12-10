/**
 * Per-transaction amount limits (R18–R20, R22) and the AI-agent contract allowlist.
 *
 * Every value a write action moves out of the wallet is described as a PlannedMovement
 * and checked here before anything is signed. Default-deny: a token without a limit
 * entry for the chain is rejected. Fees and the Terra Classic burn tax are NOT movements;
 * they are checked against the fee caps in fees.ts.
 *
 * Amounts are integer strings in base units and are compared as BigInt (no BigInt
 * literals: the build targets es2019).
 */

import { hasOwn, type WalletSettings } from './settings';

export interface PlannedMovement {
	chainId: string;
	/** Native denom (e.g. `uluna`, `ibc/…`) or CW20 contract address. */
	token: string;
	/** Non-negative integer in base units. */
	amount: string;
}

export interface Coin {
	denom: string;
	amount: string;
}

export type LimitErrorReason = 'missing_limit' | 'exceeded' | 'invalid_movement' | 'invalid_limit';

/** Raised when a planned movement is not covered by the configured limits. Contains no secrets. */
export class LimitError extends Error {
	constructor(
		readonly reason: LimitErrorReason,
		message: string,
		readonly chainId?: string,
		readonly token?: string,
		/** Aggregated amount of the token in this transaction. */
		readonly amount?: string,
		readonly limit?: string,
	) {
		super(message);
		this.name = 'LimitError';
	}
}

const AMOUNT_RE = /^\d+$/;

/** Turns coins (bank send amount, contract funds) into movements on `chainId`. */
export function movementsFromCoins(
	chainId: string,
	coins: readonly Coin[] | undefined,
): PlannedMovement[] {
	return (coins ?? []).map((coin) => ({ chainId, token: coin.denom, amount: coin.amount }));
}

function validateMovement(m: PlannedMovement): void {
	if (typeof m.chainId !== 'string' || m.chainId === '') {
		throw new LimitError('invalid_movement', 'Planned movement has no chain ID.');
	}
	if (typeof m.token !== 'string' || m.token === '') {
		throw new LimitError(
			'invalid_movement',
			`Planned movement on chain "${m.chainId}" has no token.`,
			m.chainId,
		);
	}
	if (typeof m.amount !== 'string' || !AMOUNT_RE.test(m.amount)) {
		throw new LimitError(
			'invalid_movement',
			`Invalid amount for token "${m.token}" on chain "${m.chainId}": expected a non-negative integer in base units.`,
			m.chainId,
			m.token,
		);
	}
}

function lookupLimit(
	settings: Pick<WalletSettings, 'limits'>,
	chainId: string,
	token: string,
): string | undefined {
	const limits = settings.limits;
	if (!hasOwn(limits, chainId)) return undefined;
	const chainLimits = limits[chainId];
	if (!hasOwn(chainLimits, token)) return undefined;
	return chainLimits[token];
}

/**
 * Checks all planned movements of one transaction against the limits.
 * Same (chainId, token) pairs are summed first. Throws LimitError on the first violation.
 * An empty list (e.g. contract execute without funds) always passes.
 */
export function enforceLimits(
	movements: readonly PlannedMovement[],
	settings: Pick<WalletSettings, 'limits'>,
): void {
	// Keyed by chainId, then token; Map avoids prototype-key pitfalls.
	const totals = new Map<string, Map<string, bigint>>();
	for (const m of movements) {
		validateMovement(m);
		let perChain = totals.get(m.chainId);
		if (!perChain) {
			perChain = new Map<string, bigint>();
			totals.set(m.chainId, perChain);
		}
		perChain.set(m.token, (perChain.get(m.token) ?? BigInt(0)) + BigInt(m.amount));
	}

	for (const [chainId, perChain] of totals) {
		for (const [token, total] of perChain) {
			const amount = total.toString();
			const limit = lookupLimit(settings, chainId, token);
			if (limit === undefined) {
				throw new LimitError(
					'missing_limit',
					`No limit configured for token "${token}" on chain "${chainId}" (transaction moves ${amount}). ` +
						'Moving a token requires an entry in the credential field "Limits" (default-deny).',
					chainId,
					token,
					amount,
				);
			}
			if (typeof limit !== 'string' || !AMOUNT_RE.test(limit)) {
				throw new LimitError(
					'invalid_limit',
					`Configured limit for token "${token}" on chain "${chainId}" is not a non-negative integer.`,
					chainId,
					token,
					amount,
				);
			}
			if (total > BigInt(limit)) {
				const detail =
					BigInt(limit) === BigInt(0)
						? `token "${token}" is blocked on chain "${chainId}" (limit 0), transaction moves ${amount}`
						: `transaction moves ${amount} ${token} on chain "${chainId}", limit is ${limit} ${token}`;
				throw new LimitError(
					'exceeded',
					`Limit exceeded: ${detail}.`,
					chainId,
					token,
					amount,
					limit,
				);
			}
		}
	}
}

/** Raised when an AI agent tries to execute a contract that is not allowlisted. */
export class AllowlistError extends Error {
	constructor(
		message: string,
		readonly chainId: string,
		readonly contract: string,
	) {
		super(message);
		this.name = 'AllowlistError';
	}
}

export interface AllowlistCheck {
	chainId: string;
	contract: string;
	/** True when the node runs as a tool of an AI agent. */
	isAgentTool: boolean;
}

/**
 * For Contract Execute and Execute with CW20: when running as an AI tool, the target
 * contract must be listed for the chain in the agent contract allowlist. Outside tool
 * mode this is a no-op.
 */
export function enforceAgentAllowlist(
	check: AllowlistCheck,
	settings: Pick<WalletSettings, 'agentContractAllowlist'>,
): void {
	if (!check.isAgentTool) return;
	const { chainId, contract } = check;
	const allowlist = settings.agentContractAllowlist;
	const entries = hasOwn(allowlist, chainId) ? allowlist[chainId] : undefined;
	if (!Array.isArray(entries) || entries.length === 0) {
		throw new AllowlistError(
			`Contract execution for AI agents requires the credential field "Agent Contract Allowlist"; ` +
				`it has no contracts for chain "${chainId}".`,
			chainId,
			contract,
		);
	}
	if (!entries.includes(contract)) {
		throw new AllowlistError(
			`Contract "${contract}" is not in the "Agent Contract Allowlist" for chain "${chainId}". ` +
				'AI agents may only execute allowlisted contracts.',
			chainId,
			contract,
		);
	}
}
