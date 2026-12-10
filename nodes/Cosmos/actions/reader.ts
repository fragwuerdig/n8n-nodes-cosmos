/**
 * Read-only chain access for Bank Get Balance, Contract Smart Query and Transaction Get.
 * Works without a wallet credential: endpoints come from the preset (or the credential's
 * overrides when one is selected) and are validated before connecting.
 */

import { CosmWasmClient } from '@cosmjs/cosmwasm';
import { StargateClient } from '@cosmjs/stargate';
import type { CometClient } from '@cosmjs/tendermint-rpc';

import { validateChainEndpoints, type ResolvedChain } from '../core/chains';
import { ChainIdMismatchError } from '../core/errors';
import type { Coin } from '../core/fees';
import type { TxEvent } from '../core/pipeline';
import { connectCometClient, RPC_TIMEOUT_MS, withDeadline, type ConnectComet } from '../core/rpc';
import type { WalletSettings } from '../core/settings';

/** Subset of @cosmjs IndexedTx the node outputs. */
export interface IndexedTxInfo {
	readonly hash: string;
	readonly height: number;
	readonly code: number;
	readonly events: readonly TxEvent[];
	readonly rawLog: string;
	readonly gasUsed: bigint | number;
	readonly gasWanted: bigint | number;
}

export interface ChainReader {
	getAllBalances(address: string): Promise<readonly Coin[]>;
	/** Resolves to null when the chain does not know the hash. */
	getTx(hash: string): Promise<IndexedTxInfo | null>;
	queryContractSmart(contract: string, msg: Record<string, unknown>): Promise<unknown>;
	disconnect(): void;
}

export type ConnectReader = (
	chain: ResolvedChain,
	settings: Pick<WalletSettings, 'allowPrivateEndpoints'>,
) => Promise<ChainReader>;

export interface CosmjsReaderOptions {
	/** Injectable CometBFT connect (tests); defaults to connectCometClient. */
	connectComet?: ConnectComet;
	/** Deadline per RPC call; defaults to RPC_TIMEOUT_MS. */
	rpcTimeoutMs?: number;
}

/**
 * Reader on @cosmjs: validated endpoints, CometBFT auto-detection over a no-redirect RPC
 * client, chain ID check, and a deadline on every call.
 */
export function createCosmjsReader(options: CosmjsReaderOptions = {}): ConnectReader {
	const connectComet = options.connectComet ?? connectCometClient;
	const rpcMs = options.rpcTimeoutMs ?? RPC_TIMEOUT_MS;
	return async (chain, settings) => {
		await validateChainEndpoints(chain, settings);
		// Rejects with RpcConnectionError (transport, unsupported version).
		const comet = await connectComet(chain.rpc, { timeoutMs: rpcMs });
		const opened = openReader(comet, chain, rpcMs);
		opened.catch(() => comet.disconnect());
		return opened;
	};
}

/** Production reader. */
export const connectCosmjsReader: ConnectReader = createCosmjsReader();

async function openReader(
	comet: CometClient,
	chain: ResolvedChain,
	rpcMs: number,
): Promise<ChainReader> {
	const timed = <T>(promise: Promise<T>, label: string): Promise<T> =>
		withDeadline(promise, rpcMs, label);
	const bank = StargateClient.create(comet);
	const wasm = CosmWasmClient.create(comet);
	const actual = await timed(bank.getChainId(), 'Chain ID query');
	if (actual !== chain.chainId) throw new ChainIdMismatchError(chain.chainId, actual);

	return {
		getAllBalances: async (address) => timed(bank.getAllBalances(address), 'Balance query'),
		getTx: async (hash) => timed(bank.getTx(hash), 'Transaction query'),
		queryContractSmart: async (contract, msg) =>
			timed(wasm.queryContractSmart(contract, msg), 'Contract query'),
		disconnect: () => comet.disconnect(),
	};
}
