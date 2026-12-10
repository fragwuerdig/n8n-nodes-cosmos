/**
 * Per-execution state and helpers shared by all action handlers: credential loading,
 * chain resolution, wallet derivation, client reuse, tool-mode detection, write-action
 * plumbing and error formatting.
 */

import type { EncodeObject, OfflineDirectSigner } from '@cosmjs/proto-signing';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { resolveChain, type ResolvedChain } from '../core/chains';
import { createCw20Cache, type Cw20Cache } from '../core/cw20';
import { TxFailedError, type RedactionSecrets } from '../core/errors';
import {
	createFetchRestGet,
	GAS_MULTIPLIER_DEFAULT,
	GAS_MULTIPLIER_MAX,
	GAS_MULTIPLIER_MIN,
	SURCHARGE_DEFAULT,
	SURCHARGE_MAX,
	SURCHARGE_MIN,
	type Coin,
	type RestGet,
} from '../core/fees';
import type { PlannedMovement } from '../core/limits';
import {
	createCosmjsConnector,
	DEFAULT_CONFIRMATION_TIMEOUT_MS,
	runTransaction,
	type CosmjsConnector,
	type CosmjsConnectorOptions,
	type PipelineDeps,
	type TxRequest,
	type TxResult,
} from '../core/pipeline';
import {
	emptyWalletSettings,
	parseWalletSettings,
	type RawSettings,
	type WalletSettings,
} from '../core/settings';
import { createWallet, type WalletOptions } from '../core/wallet';
import { connectCosmjsReader, type ChainReader, type ConnectReader } from './reader';
import { InputError, parseNumberInRange } from './validation';

export const CREDENTIAL_NAME = 'cosmosWalletApi';

// ---------------------------------------------------------------------------
// Dependencies (injectable for tests)
// ---------------------------------------------------------------------------

export interface CosmosDeps {
	runTransaction(request: TxRequest, deps: PipelineDeps): Promise<TxResult>;
	createConnector(options: CosmjsConnectorOptions): CosmjsConnector;
	createSigner(options: WalletOptions): Promise<OfflineDirectSigner>;
	connectReader: ConnectReader;
	restGet: RestGet;
}

export const defaultDeps: CosmosDeps = {
	runTransaction,
	createConnector: createCosmjsConnector,
	createSigner: createWallet,
	connectReader: connectCosmjsReader,
	restGet: createFetchRestGet(),
};

// ---------------------------------------------------------------------------
// Tool mode
// ---------------------------------------------------------------------------

type ToolModeContext = Pick<IExecuteFunctions, 'getNode'> & {
	isToolExecution?: () => boolean;
};

/**
 * True when the node runs as a tool of an AI agent.
 *
 * Two signals, either one is enough:
 * 1. `this.isToolExecution()` (n8n-workflow ≥ 2.x execute context): the engine's own flag.
 * 2. The node type: n8n registers a `usableAsTool` node a second time as `<name>Tool`
 *    (here `n8n-nodes-cosmos.cosmosTool`), and agents only ever run that variant. This
 *    is the same rule as n8n-workflow's `isToolType()` and covers runtimes that do not
 *    implement `isToolExecution` yet. The regular node type (`cosmos`) never matches.
 */
export function isAgentTool(ctx: ToolModeContext): boolean {
	if (typeof ctx.isToolExecution === 'function') {
		try {
			if (ctx.isToolExecution()) return true;
		} catch {
			// Fall through to the node type check.
		}
	}
	const type = ctx.getNode().type ?? '';
	const last = type.split('.').pop() ?? '';
	return last.endsWith('Tool');
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

export interface LoadedCredential {
	mnemonic: string;
	settings: WalletSettings;
}

export interface WalletContext {
	chain: ResolvedChain;
	settings: WalletSettings;
	signer: OfflineDirectSigner;
	address: string;
}

const URL_IN_TEXT_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'\\]+/gi;

function stringify(value: unknown): string {
	if (typeof value === 'string') return value;
	try {
		return JSON.stringify(value) ?? '';
	} catch {
		return '';
	}
}

/** Endpoint URLs (and their paths, which may embed API keys) the operator put into the credential. */
function endpointSecretsOf(raw: Record<string, unknown>): string[] {
	const text = [stringify(raw.endpointOverrides), stringify(raw.customChains)].join('\n');
	const secrets = new Set<string>();
	for (const url of text.match(URL_IN_TEXT_RE) ?? []) {
		secrets.add(url);
		try {
			const { pathname, search } = new URL(url);
			if (pathname.length > 1) secrets.add(pathname);
			if (search.length > 1) secrets.add(search.slice(1));
		} catch {
			// Not a parsable URL: the literal string is redacted already.
		}
	}
	return [...secrets];
}

/** State for one node execution. Clients are reused across items and closed at the end. */
export class CosmosSession {
	readonly cw20Cache: Cw20Cache = createCw20Cache();
	readonly isAgentTool: boolean;
	/**
	 * True once a transaction of this execution may have reached the chain (broadcast
	 * attempted). executeCosmos then turns later item errors into error items instead of
	 * failing the node, so "Retry On Fail" cannot re-send earlier items.
	 */
	broadcastReached = false;

	private credentialPromise?: Promise<LoadedCredential | undefined>;
	private secrets: RedactionSecrets = {};
	private readonly signers = new Map<
		string,
		Promise<{ signer: OfflineDirectSigner; address: string }>
	>();
	private readonly connectors = new Map<string, CosmjsConnector>();
	private readonly readers = new Map<string, Promise<ChainReader>>();

	constructor(
		private readonly ctx: IExecuteFunctions,
		readonly deps: CosmosDeps,
	) {
		this.isAgentTool = isAgentTool(ctx);
	}

	/** Whether a Cosmos Wallet credential is selected on the node. */
	hasCredential(): boolean {
		const credentials = this.ctx.getNode().credentials;
		return credentials !== undefined && credentials[CREDENTIAL_NAME] !== undefined;
	}

	/** Loads and parses the credential once; undefined when none is selected. */
	loadCredential(itemIndex: number): Promise<LoadedCredential | undefined> {
		this.credentialPromise ??= this.readCredential(itemIndex);
		return this.credentialPromise;
	}

	private async readCredential(itemIndex: number): Promise<LoadedCredential | undefined> {
		if (!this.hasCredential()) return undefined;
		const raw = (await this.ctx.getCredentials(CREDENTIAL_NAME, itemIndex)) as Record<
			string,
			unknown
		>;
		const mnemonic = typeof raw.mnemonic === 'string' ? raw.mnemonic : '';
		// Collect secrets before parsing, so even settings errors are redacted.
		this.secrets = { mnemonic, extraSecrets: endpointSecretsOf(raw) };
		const settings = parseWalletSettings(raw as RawSettings);
		return { mnemonic, settings };
	}

	/** Credential for write actions and own-wallet reads; a clear error when none is selected. */
	async requireCredential(itemIndex: number, action: string): Promise<LoadedCredential> {
		const credential = await this.loadCredential(itemIndex);
		if (!credential) {
			throw new InputError(
				`"${action}" needs a Cosmos Wallet credential. Select one under "Credential to connect with".`,
			);
		}
		return credential;
	}

	/** Records that signed bytes may have left the process in this execution. */
	noteBroadcast(): void {
		this.broadcastReached = true;
	}

	/** Secrets to redact from every error of this execution. */
	redactionSecrets(): RedactionSecrets {
		return this.secrets;
	}

	chainKey(itemIndex: number): string {
		return this.ctx.getNodeParameter('chain', itemIndex) as string;
	}

	/** Chain for read actions: credential settings when selected, otherwise presets only. */
	async resolveReadChain(
		itemIndex: number,
	): Promise<{ chain: ResolvedChain; settings: WalletSettings }> {
		const credential = await this.loadCredential(itemIndex);
		const settings = credential?.settings ?? emptyWalletSettings();
		return { chain: resolveChain(this.chainKey(itemIndex), settings), settings };
	}

	/** Chain plus a signer derived from the credential (local only, no network). */
	async wallet(itemIndex: number, action: string): Promise<WalletContext> {
		const { mnemonic, settings } = await this.requireCredential(itemIndex, action);
		const chain = resolveChain(this.chainKey(itemIndex), settings);
		const key = `${chain.key}\u0000${chain.coinType}\u0000${chain.prefix}`;
		let entry = this.signers.get(key);
		if (!entry) {
			entry = (async () => {
				const signer = await this.deps.createSigner({
					mnemonic,
					coinType: chain.coinType,
					accountIndex: settings.accountIndex,
					prefix: chain.prefix,
				});
				const [account] = await signer.getAccounts();
				return { signer, address: account.address };
			})();
			entry.catch(() => this.signers.delete(key));
			this.signers.set(key, entry);
		}
		const { signer, address } = await entry;
		return { chain, settings, signer, address };
	}

	/** Read-only client for a chain, connected once per execution. */
	reader(chain: ResolvedChain, settings: WalletSettings): Promise<ChainReader> {
		let reader = this.readers.get(chain.key);
		if (!reader) {
			reader = this.deps.connectReader(chain, settings);
			reader.catch(() => this.readers.delete(chain.key));
			this.readers.set(chain.key, reader);
		}
		return reader;
	}

	/** Signing connector for (chain, sender), connected lazily by the pipeline. */
	connector(wallet: WalletContext): CosmjsConnector {
		const key = `${wallet.chain.key}\u0000${wallet.address}`;
		let connector = this.connectors.get(key);
		if (!connector) {
			connector = this.deps.createConnector({
				chain: wallet.chain,
				settings: wallet.settings,
				signer: wallet.signer,
			});
			this.connectors.set(key, connector);
		}
		return connector;
	}

	/** Disconnects every client opened during this execution. */
	async close(): Promise<void> {
		for (const connector of this.connectors.values()) connector.disconnect();
		this.connectors.clear();
		for (const pending of this.readers.values()) {
			const reader = await pending.catch(() => undefined);
			reader?.disconnect();
		}
		this.readers.clear();
	}
}

// ---------------------------------------------------------------------------
// Write actions
// ---------------------------------------------------------------------------

/** What an action contributes to a transaction; everything else comes from the session. */
export interface WriteSpec {
	messages: EncodeObject[];
	movements: PlannedMovement[];
	taxableSends?: Coin[];
	cw20CheckContracts?: string[];
	allowlistContracts?: string[];
}

interface WriteOptions {
	gasMultiplier?: number;
	gasPriceSurcharge?: number;
	memo?: string;
	waitForConfirmation?: boolean;
	confirmationTimeout?: number;
}

const MAX_MEMO_LENGTH = 256;
const MAX_CONFIRMATION_TIMEOUT_S = 600;

/** Reads "Simulate Only" and the "Options" collection of a write action. */
export function readWriteOptions(
	ctx: IExecuteFunctions,
	itemIndex: number,
): Pick<
	TxRequest,
	| 'simulateOnly'
	| 'memo'
	| 'gasMultiplier'
	| 'surcharge'
	| 'waitForConfirmation'
	| 'confirmationTimeoutMs'
> {
	const simulateOnly = ctx.getNodeParameter('simulateOnly', itemIndex, false) as boolean;
	const options = ctx.getNodeParameter('options', itemIndex, {}) as WriteOptions;
	const memo = typeof options.memo === 'string' ? options.memo : '';
	if (memo.length > MAX_MEMO_LENGTH) {
		throw new InputError(`"Memo" must be at most ${MAX_MEMO_LENGTH} characters`);
	}
	const gasMultiplier = parseNumberInRange(
		options.gasMultiplier ?? GAS_MULTIPLIER_DEFAULT,
		'Gas Multiplier',
		GAS_MULTIPLIER_MIN,
		GAS_MULTIPLIER_MAX,
	);
	const surcharge = parseNumberInRange(
		options.gasPriceSurcharge ?? SURCHARGE_DEFAULT,
		'Gas Price Surcharge',
		SURCHARGE_MIN,
		SURCHARGE_MAX,
	);
	const timeoutSeconds = parseNumberInRange(
		options.confirmationTimeout ?? DEFAULT_CONFIRMATION_TIMEOUT_MS / 1000,
		'Confirmation Timeout',
		1,
		MAX_CONFIRMATION_TIMEOUT_S,
	);
	return {
		simulateOnly: simulateOnly === true,
		memo,
		gasMultiplier,
		surcharge,
		waitForConfirmation: options.waitForConfirmation !== false,
		confirmationTimeoutMs: Math.round(timeoutSeconds * 1000),
	};
}

/**
 * Runs a write action: derives the wallet, lets `build` validate input and build the
 * messages (no network), then hands everything to the transaction pipeline.
 */
export async function runWriteAction(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
	action: string,
	build: (wallet: WalletContext) => WriteSpec,
): Promise<IDataObject> {
	const wallet = await session.wallet(itemIndex, action);
	const spec = build(wallet);
	const options = readWriteOptions(ctx, itemIndex);
	const connector = session.connector(wallet);
	const result = await session.deps.runTransaction(
		{
			chain: wallet.chain,
			settings: wallet.settings,
			sender: wallet.address,
			messages: spec.messages,
			movements: spec.movements,
			taxableSends: spec.taxableSends,
			cw20CheckContracts: spec.cw20CheckContracts,
			allowlistContracts: spec.allowlistContracts,
			isAgentTool: session.isAgentTool,
			...options,
		},
		{ connect: connector.connect, restGet: session.deps.restGet, cw20Cache: session.cw20Cache },
	);
	if (BROADCAST_STATUSES.has(result.status)) session.noteBroadcast();
	return toDataObject(result);
}

/** Pipeline statuses after which the transaction may be on the chain. */
const BROADCAST_STATUSES: ReadonlySet<TxResult['status']> = new Set<TxResult['status']>([
	'submitted',
	'pending',
	'success',
]);

/** Converts a value to plain JSON data (bigint → string, drops undefined). */
export function toDataObject(value: unknown): IDataObject {
	return JSON.parse(
		JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
	) as IDataObject;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Adds a description with the on-chain details to TxFailedError, so the n8n error view
 * shows hash, code and raw log. Other errors pass through unchanged. The result still goes
 * through redactAndWrap.
 */
export function describeError(error: unknown): unknown {
	if (!(error instanceof TxFailedError)) return error;
	const lines = [
		`Transaction hash: ${error.txHash}`,
		`Code: ${error.code}${error.codespace ? ` (codespace ${error.codespace})` : ''}`,
	];
	if (error.height !== undefined) lines.push(`Height: ${error.height}`);
	if (error.gasUsed !== undefined)
		lines.push(`Gas used: ${error.gasUsed} of ${error.gasWanted ?? '?'}`);
	if (error.rawLog) lines.push(`Raw log: ${error.rawLog}`);
	lines.push(
		error.stage === 'deliverTx'
			? 'The transaction was included in a block and the fee was charged.'
			: 'The transaction was rejected before entering the mempool; no fee was charged.',
	);
	const described = new Error(error.message) as Error & { description: string };
	described.description = lines.join('\n');
	return described;
}

/** Extra fields for continue-on-fail error items (no secrets: chain data only). */
export function errorDetails(error: unknown): IDataObject {
	if (!(error instanceof TxFailedError)) return {};
	return {
		txHash: error.txHash,
		code: error.code,
		...(error.codespace ? { codespace: error.codespace } : {}),
		...(error.height !== undefined ? { height: error.height } : {}),
	};
}
