/**
 * Transaction pipeline shared by all write actions (see the plan's pipeline diagram):
 *
 *   allowlist (agent mode) → CW20 detection (Contract Execute) → limits
 *   → wallet lock → connect + chain ID check → sequence → simulate → fee (+ cap)
 *   → [simulate only: stop] → sign → local tx hash → broadcast → wait → result
 *
 * Safety after the broadcast: once signed bytes may have left the process, the pipeline
 * only throws for an unambiguous rejection (CheckTx code ≠ 0) or an included transaction
 * with code ≠ 0. Transport errors and wait timeouts return `pending` with the locally
 * computed hash, so n8n's "Retry on Fail" cannot send a payment twice.
 *
 * Chain access goes through the narrow TxClient interface; createCosmjsConnector() builds
 * the production implementation on @cosmjs.
 */

import { sha256 } from '@cosmjs/crypto';
import type { EncodeObject, OfflineDirectSigner } from '@cosmjs/proto-signing';
import { SigningCosmWasmClient } from '@cosmjs/cosmwasm';
import {
	BroadcastTxError,
	QueryClient,
	setupTxExtension,
	TimeoutError,
	type SignerData,
	type TxExtension,
} from '@cosmjs/stargate';
import type { CometClient } from '@cosmjs/tendermint-rpc';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';

import { validateChainEndpoints, type LookupFn, type ResolvedChain } from './chains';
import { assertNotCw20ForExecute, type Cw20Cache } from './cw20';
import {
	ChainIdMismatchError,
	errorMessageOf,
	SequenceMismatchError,
	SimulationError,
	TxFailedError,
} from './errors';
import { computeFee, type Coin, type FeeBreakdown, type RestGet, type StdFee } from './fees';
import { enforceAgentAllowlist, enforceLimits, type PlannedMovement } from './limits';
import {
	CONFIRMATION_GRACE_MS,
	connectCometClient,
	RPC_TIMEOUT_MS,
	withDeadline,
	type ConnectComet,
} from './rpc';
import type { WalletSettings } from './settings';

// ---------------------------------------------------------------------------
// Client interface
// ---------------------------------------------------------------------------

export interface AccountInfo {
	accountNumber: bigint;
	/** Committed sequence of the account. */
	sequence: number;
}

/** Event as returned by the chain (CometBFT ≥ 0.37: string attributes). */
export interface TxEvent {
	readonly type: string;
	readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: string }>;
}

/** Subset of @cosmjs/stargate DeliverTxResponse the pipeline reads. */
export interface DeliverResult {
	readonly height: number;
	readonly code: number;
	readonly transactionHash: string;
	readonly events: readonly TxEvent[];
	readonly rawLog?: string;
	readonly gasUsed: bigint | number;
	readonly gasWanted: bigint | number;
}

/**
 * Narrow chain client. Error contract (matches @cosmjs):
 * - broadcastSync / broadcastAndWait reject with BroadcastTxError on CheckTx code ≠ 0,
 *   broadcastAndWait rejects with TimeoutError when the tx is not found in time; every
 *   other rejection is treated as a transport failure.
 * - broadcastAndWait resolves for included transactions, whatever their code.
 */
export interface TxClient {
	getChainId(): Promise<string>;
	getAccountInfo(address: string): Promise<AccountInfo>;
	/** Simulates with an explicit sequence; resolves to gas used. */
	simulate(
		address: string,
		messages: readonly EncodeObject[],
		memo: string,
		sequence: number,
	): Promise<number>;
	/** Signs with explicit signer data and returns the serialized TxRaw bytes. */
	sign(
		address: string,
		messages: readonly EncodeObject[],
		fee: StdFee,
		memo: string,
		signerData: SignerData,
	): Promise<Uint8Array>;
	broadcastSync(tx: Uint8Array): Promise<string>;
	broadcastAndWait(
		tx: Uint8Array,
		timeoutMs: number,
		pollIntervalMs: number,
	): Promise<DeliverResult>;
	queryContractSmart(contract: string, msg: Record<string, unknown>): Promise<unknown>;
}

/** Lazily connects; the same client may be reused across calls. */
export type ConnectTxClient = () => Promise<TxClient>;

// ---------------------------------------------------------------------------
// Request / result
// ---------------------------------------------------------------------------

export const DEFAULT_CONFIRMATION_TIMEOUT_MS = 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 3_000;
/** Retries after a sequence mismatch (so at most MAX_SEQUENCE_RETRIES + 1 attempts). */
export const MAX_SEQUENCE_RETRIES = 3;

export interface TxRequest {
	chain: ResolvedChain;
	settings: Pick<WalletSettings, 'limits' | 'feeCaps' | 'agentContractAllowlist'>;
	/** Signer address (derived from the credential). */
	sender: string;
	messages: readonly EncodeObject[];
	memo?: string;
	/** Everything the transaction moves out of the wallet (bank coins, funds, CW20 amounts). */
	movements: readonly PlannedMovement[];
	/** Coins of bank MsgSend messages only (Terra Classic burn tax base). */
	taxableSends?: readonly Coin[];
	/** Contracts targeted by Contract Execute: must not be CW20 tokens (R21). */
	cw20CheckContracts?: readonly string[];
	/** Contracts subject to the agent allowlist (Contract Execute, Execute with CW20). */
	allowlistContracts?: readonly string[];
	/** True when the node runs as an AI agent tool. */
	isAgentTool: boolean;
	simulateOnly: boolean;
	waitForConfirmation: boolean;
	confirmationTimeoutMs?: number;
	pollIntervalMs?: number;
	gasMultiplier?: number;
	surcharge?: number;
}

export interface PipelineDeps {
	connect: ConnectTxClient;
	restGet: RestGet;
	cw20Cache: Cw20Cache;
}

export type TxStatus = 'simulated' | 'submitted' | 'pending' | 'success';

export interface TxResult {
	status: TxStatus;
	/** Locally computed hash (uppercase hex); null for simulations. */
	txHash: string | null;
	height: number | null;
	gasWanted: number | null;
	gasUsed: number | null;
	fee: StdFee;
	feeBreakdown: FeeBreakdown;
	code: number | null;
	rawLog: string | null;
	events: TxEvent[];
	reverseCharge: boolean;
	chainId: string;
	sender: string;
	/** Account sequence the transaction was (or would be) signed with. */
	sequence: number;
	/** Why the status is pending (transport error or timeout); absent otherwise. */
	pendingReason?: string;
}

// ---------------------------------------------------------------------------
// Wallet lock (module level, per process)
// ---------------------------------------------------------------------------

interface WalletLockState {
	tail: Promise<void>;
	/** Last sequence used for a transaction the chain may have accepted. */
	lastSequence?: number;
}

const walletLocks = new Map<string, WalletLockState>();

function lockKey(chainId: string, address: string): string {
	return `${chainId}\u0000${address}`;
}

async function withWalletLock<T>(
	key: string,
	fn: (state: WalletLockState) => Promise<T>,
): Promise<T> {
	let state = walletLocks.get(key);
	if (!state) {
		state = { tail: Promise.resolve() };
		walletLocks.set(key, state);
	}
	const previous = state.tail;
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	state.tail = previous.then(() => current);
	await previous;
	try {
		return await fn(state);
	} finally {
		release();
	}
}

/** Test helper: forgets all locks and locally tracked sequences. */
export function resetWalletLocks(): void {
	walletLocks.clear();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SEQUENCE_MISMATCH_RE = /account sequence mismatch,?\s*expected\s+(\d+)/i;

/** Extracts N from "account sequence mismatch, expected N, got M". */
export function parseExpectedSequence(message: string): number | undefined {
	const m = SEQUENCE_MISMATCH_RE.exec(message);
	if (!m) return undefined;
	const n = Number(m[1]);
	return Number.isSafeInteger(n) ? n : undefined;
}

/** sha256 of the signed TxRaw bytes, uppercase hex: the CometBFT transaction hash. */
export function computeTxHash(txBytes: Uint8Array): string {
	return Buffer.from(sha256(txBytes)).toString('hex').toUpperCase();
}

/**
 * True if the chain reports a reverse charge. classic-terra/core (x/tax keeper) emits a
 * `tax_payment` event with attribute `reverse_charge` on taxed txs, set to "true" only when
 * the tax was deducted from the sent amount; "false" otherwise. So the value must be checked.
 */
export function hasReverseCharge(events: readonly TxEvent[]): boolean {
	return events.some((e) =>
		e.attributes.some(
			(a) => a.key === 'reverse_charge' && String(a.value).trim().toLowerCase() === 'true',
		),
	);
}

function plainEvents(events: readonly TxEvent[]): TxEvent[] {
	return events.map((e) => ({
		type: e.type,
		attributes: e.attributes.map((a) => ({ key: a.key, value: a.value })),
	}));
}

function toNumber(value: bigint | number): number {
	return typeof value === 'bigint' ? Number(value) : value;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Resolves to the outcome instead of rejecting, so failures are handled outside catch blocks. */
async function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
	return promise.then(
		(value): Settled<T> => ({ ok: true, value }),
		(error: unknown): Settled<T> => ({ ok: false, error }),
	);
}

/** Thrown inside an attempt to restart it with the sequence the chain expects. */
class RetryWithSequence extends Error {
	constructor(readonly expected: number) {
		super(`Account sequence mismatch, retrying with sequence ${expected}`);
		this.name = 'RetryWithSequence';
	}
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

/**
 * Runs one write transaction. Throws for every pre-broadcast failure (nothing was sent),
 * for CheckTx rejections and for included transactions with code ≠ 0 (TxFailedError).
 */
export async function runTransaction(request: TxRequest, deps: PipelineDeps): Promise<TxResult> {
	const { chain, settings } = request;
	const chainId = chain.chainId;

	// 1. Agent allowlist (pure).
	for (const contract of request.allowlistContracts ?? []) {
		enforceAgentAllowlist({ chainId, contract, isAgentTool: request.isAgentTool }, settings);
	}

	// Connect at most once per run, only when actually needed.
	let clientPromise: Promise<TxClient> | undefined;
	const client = (): Promise<TxClient> => (clientPromise ??= deps.connect());

	// 2. CW20 detection for Contract Execute targets (needs a query).
	const cw20Targets = request.cw20CheckContracts ?? [];
	if (cw20Targets.length > 0) {
		const c = await client();
		const query = (contract: string, msg: Record<string, unknown>) =>
			c.queryContractSmart(contract, msg);
		for (const contract of cw20Targets) {
			await assertNotCw20ForExecute(query, chainId, contract, deps.cw20Cache);
		}
	}

	// 3. Limits (pure, default-deny).
	enforceLimits(request.movements, settings);

	// 4. Everything from here runs under the wallet lock until a final status is known.
	return withWalletLock(lockKey(chainId, request.sender), async (lock) => {
		const c = await client();
		const actualChainId = await c.getChainId();
		if (actualChainId !== chainId) throw new ChainIdMismatchError(chainId, actualChainId);

		const account = await c.getAccountInfo(request.sender);
		let sequence =
			lock.lastSequence === undefined
				? account.sequence
				: Math.max(account.sequence, lock.lastSequence + 1);

		let lastExpected: number | undefined;
		for (let attempt = 0; attempt <= MAX_SEQUENCE_RETRIES; attempt++) {
			const outcome = await settle(attemptTransaction(request, deps, c, lock, account, sequence));
			if (outcome.ok) return outcome.value;
			if (!(outcome.error instanceof RetryWithSequence)) throw outcome.error;
			lastExpected = outcome.error.expected;
			sequence = outcome.error.expected;
		}
		throw new SequenceMismatchError(MAX_SEQUENCE_RETRIES + 1, lastExpected);
	});
}

async function attemptTransaction(
	request: TxRequest,
	deps: PipelineDeps,
	c: TxClient,
	lock: WalletLockState,
	account: AccountInfo,
	sequence: number,
): Promise<TxResult> {
	const { chain, sender } = request;
	const memo = request.memo ?? '';

	// Simulate with our sequence: the node simulates against its CheckTx state, which
	// already counts our own mempool transactions.
	const simulation = await settle(c.simulate(sender, request.messages, memo, sequence));
	if (!simulation.ok) {
		const message = errorMessageOf(simulation.error);
		const expected = parseExpectedSequence(message);
		if (expected !== undefined) throw new RetryWithSequence(expected);
		throw new SimulationError(message);
	}
	const simulatedGas = simulation.value;

	const { fee, breakdown } = await computeFee({
		chain,
		simulatedGas,
		taxableSends: [...(request.taxableSends ?? [])],
		gasMultiplier: request.gasMultiplier,
		surcharge: request.surcharge,
		settings: request.settings,
		restGet: deps.restGet,
	});

	const base = {
		fee,
		feeBreakdown: breakdown,
		chainId: chain.chainId,
		sender,
		sequence,
	};

	if (request.simulateOnly) {
		return {
			...base,
			status: 'simulated',
			txHash: null,
			height: null,
			gasWanted: Number(fee.gas),
			gasUsed: simulatedGas,
			code: null,
			rawLog: null,
			events: [],
			reverseCharge: false,
		};
	}

	const txBytes = await c.sign(sender, request.messages, fee, memo, {
		accountNumber: account.accountNumber,
		sequence,
		chainId: chain.chainId,
	});
	const txHash = computeTxHash(txBytes);

	const unconfirmed = (status: 'submitted' | 'pending', pendingReason?: string): TxResult => ({
		...base,
		status,
		txHash,
		height: null,
		gasWanted: Number(fee.gas),
		gasUsed: null,
		code: null,
		rawLog: null,
		events: [],
		reverseCharge: false,
		...(pendingReason === undefined ? {} : { pendingReason }),
	});

	// --- Bytes may leave the process from here on: only unambiguous rejections throw. ---
	const timeoutMs = request.confirmationTimeoutMs ?? DEFAULT_CONFIRMATION_TIMEOUT_MS;
	const pollIntervalMs = request.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const broadcast = request.waitForConfirmation
		? await settle(c.broadcastAndWait(txBytes, timeoutMs, pollIntervalMs))
		: await settle(c.broadcastSync(txBytes).then(() => undefined));

	if (!broadcast.ok) {
		const error = broadcast.error;
		if (error instanceof BroadcastTxError) {
			// CheckTx rejected the tx: it is not in the mempool, the sequence is unused.
			const expected = parseExpectedSequence(error.log ?? error.message);
			if (expected !== undefined) throw new RetryWithSequence(expected);
			throw new TxFailedError('checkTx', {
				txHash,
				code: error.code,
				codespace: error.codespace || undefined,
				rawLog: error.log,
			});
		}
		// Timeout or transport/HTTP/parse failure: the tx may be on its way. Never throw.
		lock.lastSequence = sequence;
		const reason =
			error instanceof TimeoutError
				? 'Transaction was not found in a block before the timeout'
				: 'Broadcast or confirmation request failed; the transaction may still be included';
		return unconfirmed('pending', reason);
	}

	lock.lastSequence = sequence;
	const delivered = broadcast.value;
	if (delivered === undefined) return unconfirmed('submitted');

	const events = plainEvents(delivered.events ?? []);
	if (delivered.code !== 0) {
		throw new TxFailedError('deliverTx', {
			txHash,
			code: delivered.code,
			rawLog: delivered.rawLog,
			height: delivered.height,
			gasWanted: toNumber(delivered.gasWanted),
			gasUsed: toNumber(delivered.gasUsed),
		});
	}
	return {
		...base,
		status: 'success',
		txHash,
		height: delivered.height,
		gasWanted: toNumber(delivered.gasWanted),
		gasUsed: toNumber(delivered.gasUsed),
		code: delivered.code,
		rawLog: delivered.rawLog ?? '',
		events,
		reverseCharge: hasReverseCharge(events),
	};
}

// ---------------------------------------------------------------------------
// Production client (@cosmjs)
// ---------------------------------------------------------------------------

type SimulatePubkey = Parameters<TxExtension['tx']['simulate']>[2];

export interface CosmjsConnectorOptions {
	chain: ResolvedChain;
	settings: Pick<WalletSettings, 'allowPrivateEndpoints'>;
	signer: OfflineDirectSigner;
	/** Injectable DNS lookup for endpoint validation. */
	lookup?: LookupFn;
	/** Injectable CometBFT connect (tests); defaults to connectCometClient. */
	connectComet?: ConnectComet;
	/** Deadline per RPC call; defaults to RPC_TIMEOUT_MS. */
	rpcTimeoutMs?: number;
	/** Extra time for broadcast-and-wait on top of its timeout; defaults to CONFIRMATION_GRACE_MS. */
	confirmationGraceMs?: number;
}

export interface CosmjsConnector {
	/** Validates the endpoints and connects once; later calls reuse the client. */
	connect: ConnectTxClient;
	disconnect(): void;
}

/**
 * Builds TxClients on @cosmjs: CometBFT auto-detection over a no-redirect RPC client
 * (rpc.ts), SigningCosmWasmClient for signing, broadcasting and queries, and a separate tx
 * query extension for simulation with an explicit sequence (SigningCosmWasmClient.simulate
 * always uses the committed sequence, which fails while our previous tx is in the mempool).
 *
 * Every call has a deadline (the pipeline holds the wallet lock meanwhile). A deadline
 * error is not a BroadcastTxError, so for broadcasts the pipeline reports `pending`.
 */
export function createCosmjsConnector(options: CosmjsConnectorOptions): CosmjsConnector {
	let comet: CometClient | undefined;
	let pending: Promise<TxClient> | undefined;
	const rpcMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
	const graceMs = options.confirmationGraceMs ?? CONFIRMATION_GRACE_MS;
	const connectComet = options.connectComet ?? connectCometClient;

	const open = async (): Promise<TxClient> => {
		const { chain, signer } = options;
		await validateChainEndpoints(chain, options.settings, options.lookup);

		// Rejects with RpcConnectionError (transport, unsupported version) and disconnects itself.
		comet = await connectComet(chain.rpc, { timeoutMs: rpcMs });

		const client = SigningCosmWasmClient.createWithSigner(comet, signer);
		const txQuery = QueryClient.withExtensions(comet, setupTxExtension);
		const timed = <T>(promise: Promise<T>, label: string, ms = rpcMs): Promise<T> =>
			withDeadline(promise, ms, label);

		return {
			getChainId: () => timed(client.getChainId(), 'Chain ID query'),
			getAccountInfo: async (address) => {
				const account = await timed(client.getAccount(address), 'Account query');
				if (!account) {
					throw new Error(
						`Account ${address} does not exist on ${chain.chainId} yet. ` +
							'Send some tokens to it first. The transaction was not signed.',
					);
				}
				return { accountNumber: account.accountNumber, sequence: account.sequence };
			},
			simulate: async (address, messages, memo, sequence) => {
				const account = (await signer.getAccounts()).find((a) => a.address === address);
				if (!account) throw new Error('Signer has no account for the sender address');
				const pubkey: SimulatePubkey = {
					type: 'tendermint/PubKeySecp256k1',
					value: Buffer.from(account.pubkey).toString('base64'),
				};
				const anyMsgs = messages.map((m) => client.registry.encodeAsAny(m));
				const { gasInfo } = await timed(
					txQuery.tx.simulate(anyMsgs, memo, pubkey, sequence),
					'Simulation',
				);
				if (!gasInfo) throw new Error('Simulation returned no gas info');
				return Number(gasInfo.gasUsed);
			},
			sign: async (address, messages, fee, memo, signerData) =>
				TxRaw.encode(
					await timed(client.sign(address, messages, fee, memo, signerData), 'Signing'),
				).finish(),
			broadcastSync: (tx) => timed(client.broadcastTxSync(tx), 'Broadcast'),
			broadcastAndWait: (tx, timeoutMs, pollIntervalMs) =>
				timed(
					client.broadcastTx(tx, timeoutMs, pollIntervalMs),
					'Broadcast and confirmation',
					timeoutMs + graceMs,
				),
			queryContractSmart: (contract, msg) =>
				timed(client.queryContractSmart(contract, msg), 'Contract query'),
		};
	};

	return {
		connect: () => {
			pending ??= open().catch((error: unknown) => {
				pending = undefined;
				comet?.disconnect();
				comet = undefined;
				throw error;
			});
			return pending;
		},
		disconnect: () => {
			comet?.disconnect();
			comet = undefined;
			pending = undefined;
		},
	};
}
