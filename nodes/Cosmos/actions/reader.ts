/**
 * Read-only chain access for Bank Get Balance, Contract Smart Query and Transaction Get.
 * Works without a wallet credential: endpoints come from the preset (or the credential's
 * overrides when one is selected) and are validated before connecting.
 */

import { CosmWasmClient } from '@cosmjs/cosmwasm';
import { StargateClient } from '@cosmjs/stargate';
import { connectComet, type CometClient } from '@cosmjs/tendermint-rpc';

import { validateChainEndpoints, type ResolvedChain } from '../core/chains';
import { ChainIdMismatchError, errorMessageOf, RpcConnectionError } from '../core/errors';
import type { Coin } from '../core/fees';
import type { TxEvent } from '../core/pipeline';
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

/** Tendermint < 0.37 is not supported by cosmjs 0.39. */
const UNSUPPORTED_VERSION_RE = /^0\.(?:[0-9]|[12][0-9]|3[0-6])\./;

/** Production reader on @cosmjs: validated endpoints, CometBFT auto-detection, chain ID check. */
export const connectCosmjsReader: ConnectReader = async (chain, settings) => {
	await validateChainEndpoints(chain, settings);

	const comet: CometClient = await connectComet(chain.rpc).catch((error: unknown) =>
		Promise.reject(new RpcConnectionError(errorMessageOf(error))),
	);
	const opened = openReader(comet, chain);
	opened.catch(() => comet.disconnect());
	return opened;
};

async function openReader(comet: CometClient, chain: ResolvedChain): Promise<ChainReader> {
	const status = await comet
		.status()
		.catch((error: unknown) => Promise.reject(new RpcConnectionError(errorMessageOf(error))));
	const version = status.nodeInfo.version;
	if (UNSUPPORTED_VERSION_RE.test(version)) {
		throw new RpcConnectionError(`the node runs Tendermint/CometBFT ${version}`);
	}
	const bank = StargateClient.create(comet);
	const wasm = CosmWasmClient.create(comet);
	const actual = await bank.getChainId();
	if (actual !== chain.chainId) throw new ChainIdMismatchError(chain.chainId, actual);

	return {
		getAllBalances: async (address) => bank.getAllBalances(address),
		getTx: async (hash) => bank.getTx(hash),
		queryContractSmart: async (contract, msg) => wasm.queryContractSmart(contract, msg),
		disconnect: () => comet.disconnect(),
	};
}
