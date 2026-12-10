import type { CometClient } from '@cosmjs/tendermint-rpc';
import { TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { CosmWasmClient } from '@cosmjs/cosmwasm';
import { StargateClient } from '@cosmjs/stargate';
import { createCosmjsReader } from '../../nodes/Cosmos/actions/reader';
import { resolveChain } from '../../nodes/Cosmos/core/chains';
import { createCw20Cache } from '../../nodes/Cosmos/core/cw20';
import { RpcConnectionError, SimulationError } from '../../nodes/Cosmos/core/errors';
import { movementsFromCoins } from '../../nodes/Cosmos/core/limits';
import {
	computeTxHash,
	createCosmjsConnector,
	resetWalletLocks,
	runTransaction,
	type ConnectTxClient,
	type CosmjsConnectorOptions,
	type PipelineDeps,
	type TxRequest,
} from '../../nodes/Cosmos/core/pipeline';
import {
	connectCometClient,
	DeadlineExceededError,
	type CometClasses,
	type ConnectComet,
} from '../../nodes/Cosmos/core/rpc';
import { emptyWalletSettings, type WalletSettings } from '../../nodes/Cosmos/core/settings';
import { createWallet } from '../../nodes/Cosmos/core/wallet';
import { MNEMONIC, RECIPIENT, SENDER } from '../actions/helpers';

// SigningCosmWasmClient and the tx query extension are replaced by fakes; everything else
// (BroadcastTxError, TimeoutError, ...) is the real @cosmjs code.
const fakes = vi.hoisted(() => ({
	client: undefined as unknown,
	txQuery: undefined as unknown,
	createWithSigner: undefined as unknown,
}));

vi.mock('@cosmjs/cosmwasm', async (importOriginal) => {
	const original = await importOriginal<typeof import('@cosmjs/cosmwasm')>();
	const createWithSigner = vi.fn(() => fakes.client);
	fakes.createWithSigner = createWithSigner;
	return {
		...original,
		SigningCosmWasmClient: { createWithSigner },
	};
});

vi.mock('@cosmjs/stargate', async (importOriginal) => {
	const original = await importOriginal<typeof import('@cosmjs/stargate')>();
	return {
		...original,
		QueryClient: { withExtensions: vi.fn(() => fakes.txQuery) },
	};
});

const never = <T>(): Promise<T> => new Promise<T>(() => {});

const SIGNED = TxRaw.fromPartial({
	bodyBytes: new Uint8Array([1, 2]),
	authInfoBytes: new Uint8Array([3]),
	signatures: [new Uint8Array([4, 5])],
});
const SIGNED_HASH = computeTxHash(TxRaw.encode(SIGNED).finish());

function fakeSigningClient() {
	return {
		getChainId: vi.fn(async () => 'phoenix-1'),
		getAccount: vi.fn(async (address: string) => ({
			address,
			pubkey: null,
			accountNumber: BigInt(7),
			sequence: 3,
		})),
		registry: {
			encodeAsAny: vi.fn((m: { typeUrl: string }) => ({
				typeUrl: m.typeUrl,
				value: new Uint8Array(),
			})),
		},
		sign: vi.fn(async () => SIGNED),
		broadcastTxSync: vi.fn(async () => SIGNED_HASH),
		broadcastTx: vi.fn(async () => ({
			height: 10,
			code: 0,
			transactionHash: SIGNED_HASH,
			events: [],
			rawLog: '',
			gasUsed: BigInt(90_000),
			gasWanted: BigInt(140_000),
		})),
		queryContractSmart: vi.fn(async () => ({})),
	};
}

type SimulateResult = { gasInfo: { gasUsed: bigint; gasWanted: bigint } };

function fakeTxQuery() {
	return {
		tx: {
			simulate: vi.fn<(...args: unknown[]) => Promise<SimulateResult>>(async () => ({
				gasInfo: { gasUsed: BigInt(100_000), gasWanted: BigInt(0) },
			})),
		},
	};
}

let client: ReturnType<typeof fakeSigningClient>;
let txQuery: ReturnType<typeof fakeTxQuery>;
let comet: { disconnect: ReturnType<typeof vi.fn> };
let connectComet: ReturnType<typeof vi.fn<ConnectComet>>;

beforeEach(() => {
	resetWalletLocks();
	client = fakeSigningClient();
	txQuery = fakeTxQuery();
	fakes.client = client;
	fakes.txQuery = txQuery;
	comet = { disconnect: vi.fn() };
	connectComet = vi.fn<ConnectComet>(async () => comet as unknown as CometClient);
});

function walletSettings(): WalletSettings {
	return {
		...emptyWalletSettings(),
		limits: { 'phoenix-1': { uluna: '10000000' } },
		feeCaps: { 'phoenix-1': { uluna: '100000' } },
	};
}

const chain = resolveChain('terra2', emptyWalletSettings());
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

async function connectorWith(overrides: Partial<CosmjsConnectorOptions> = {}) {
	const signer = await createWallet({
		mnemonic: MNEMONIC,
		coinType: 330,
		accountIndex: 0,
		prefix: 'terra',
	});
	return createCosmjsConnector({
		chain,
		settings: { allowPrivateEndpoints: false },
		signer,
		lookup: publicLookup,
		connectComet,
		...overrides,
	});
}

function request(overrides: Partial<TxRequest> = {}): TxRequest {
	const amount = [{ denom: 'uluna', amount: '1000000' }];
	return {
		chain,
		settings: walletSettings(),
		sender: SENDER,
		messages: [
			{
				typeUrl: '/cosmos.bank.v1beta1.MsgSend',
				value: { fromAddress: SENDER, toAddress: RECIPIENT, amount },
			},
		],
		movements: movementsFromCoins(chain.chainId, amount),
		taxableSends: amount,
		isAgentTool: false,
		simulateOnly: false,
		waitForConfirmation: false,
		...overrides,
	};
}

function pipelineDeps(connect: ConnectTxClient): PipelineDeps {
	// terra2 has a static gas price: no REST access.
	return { connect, restGet: vi.fn(), cw20Cache: createCw20Cache() };
}

describe('createCosmjsConnector wiring', () => {
	it('connects once with the deadline, builds the signing client and reuses it', async () => {
		const connector = await connectorWith({ rpcTimeoutMs: 1234 });
		const a = await connector.connect();
		const b = await connector.connect();
		expect(a).toBe(b);
		expect(connectComet).toHaveBeenCalledTimes(1);
		expect(connectComet).toHaveBeenCalledWith(chain.rpc, { timeoutMs: 1234 });
		expect(fakes.createWithSigner).toHaveBeenCalledWith(comet, expect.anything());
		connector.disconnect();
		expect(comet.disconnect).toHaveBeenCalledTimes(1);
	});

	it('rejects CometBFT < 0.37 with the hint and disconnects the client', async () => {
		const probe = {
			status: vi.fn(async () => ({ nodeInfo: { version: '0.34.28' } })),
			disconnect: vi.fn(),
		};
		const classes = {
			Tendermint37Client: { create: () => probe },
			Comet38Client: { create: vi.fn() },
			Comet1Client: { create: vi.fn() },
		} as unknown as CometClasses;
		const connector = await connectorWith({
			connectComet: (url, options) => connectCometClient(url, { ...options, classes }),
		});
		const error = await connector.connect().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RpcConnectionError);
		expect((error as Error).message).toMatch(
			/CometBFT 0\.34\.28.*Only chains running CometBFT\/Tendermint 0\.37 or newer/,
		);
		expect(probe.disconnect).toHaveBeenCalledTimes(1);
		expect(fakes.createWithSigner).not.toHaveBeenCalledWith(probe, expect.anything());
	});

	it('maps a connect failure to RpcConnectionError and retries on the next call', async () => {
		connectComet.mockRejectedValueOnce(new RpcConnectionError('ECONNREFUSED'));
		const connector = await connectorWith();
		await expect(connector.connect()).rejects.toThrow(
			/Could not connect to the RPC endpoint: ECONNREFUSED/,
		);
		// The failed connection is not cached: the next call connects again.
		await expect(connector.connect()).resolves.toBeDefined();
		expect(connectComet).toHaveBeenCalledTimes(2);
	});

	it('simulates with the explicit sequence and the signer pubkey', async () => {
		const connector = await connectorWith();
		const c = await connector.connect();
		const gas = await c.simulate(SENDER, request().messages, 'memo', 17);
		expect(gas).toBe(100_000);
		const [anyMsgs, memo, pubkey, sequence] = txQuery.tx.simulate.mock.calls[0];
		expect(anyMsgs).toEqual([{ typeUrl: '/cosmos.bank.v1beta1.MsgSend', value: new Uint8Array() }]);
		expect(memo).toBe('memo');
		expect(sequence).toBe(17);
		expect(pubkey).toMatchObject({ type: 'tendermint/PubKeySecp256k1' });
		await expect(c.simulate(RECIPIENT, [], '', 1)).rejects.toThrow(/no account for the sender/);
	});

	it('returns account number and sequence, and a clear error for a missing account', async () => {
		const connector = await connectorWith();
		const c = await connector.connect();
		await expect(c.getAccountInfo(SENDER)).resolves.toEqual({
			accountNumber: BigInt(7),
			sequence: 3,
		});
		client.getAccount.mockResolvedValueOnce(null as never);
		await expect(c.getAccountInfo(SENDER)).rejects.toThrow(
			`Account ${SENDER} does not exist on phoenix-1 yet. Send some tokens to it first.`,
		);
	});
});

describe('createCosmjsConnector deadlines', () => {
	it('a never-settling simulation fails under the deadline and releases the wallet lock', async () => {
		txQuery.tx.simulate.mockImplementationOnce(never);
		const connector = await connectorWith({ rpcTimeoutMs: 20 });
		const deps = pipelineDeps(connector.connect);

		const error = await runTransaction(request(), deps).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SimulationError);
		expect((error as Error).message).toMatch(/Simulation did not respond within/);
		expect(client.sign).not.toHaveBeenCalled();

		// The lock is free again: the next transaction of the same wallet runs.
		const result = await runTransaction(request(), deps);
		expect(result.status).toBe('submitted');
	});

	it('a never-settling broadcastSync yields pending with the local hash', async () => {
		client.broadcastTxSync.mockImplementationOnce(never);
		const connector = await connectorWith({ rpcTimeoutMs: 20 });
		const result = await runTransaction(request(), pipelineDeps(connector.connect));
		expect(result.status).toBe('pending');
		expect(result.txHash).toBe(SIGNED_HASH);
		expect(result.pendingReason).toMatch(/may still be included/);
	});

	it('broadcast-and-wait gets the confirmation timeout plus grace, then pending', async () => {
		client.broadcastTx.mockImplementationOnce(never);
		const connector = await connectorWith({ rpcTimeoutMs: 1000, confirmationGraceMs: 10 });
		const started = Date.now();
		const result = await runTransaction(
			request({ waitForConfirmation: true, confirmationTimeoutMs: 15, pollIntervalMs: 5 }),
			pipelineDeps(connector.connect),
		);
		expect(result.status).toBe('pending');
		expect(result.txHash).toBe(SIGNED_HASH);
		expect(Date.now() - started).toBeLessThan(900);
		expect(client.broadcastTx).toHaveBeenCalledWith(expect.any(Uint8Array), 15, 5);
	});

	it('wraps every call of the TxClient in a deadline', async () => {
		const connector = await connectorWith({ rpcTimeoutMs: 10 });
		const c = await connector.connect();
		client.getChainId.mockImplementationOnce(never);
		client.getAccount.mockImplementationOnce(never);
		client.sign.mockImplementationOnce(never);
		client.queryContractSmart.mockImplementationOnce(never);
		const fee = { amount: [], gas: '1' };
		const signerData = { accountNumber: BigInt(1), sequence: 1, chainId: 'phoenix-1' };
		await expect(c.getChainId()).rejects.toBeInstanceOf(DeadlineExceededError);
		await expect(c.getAccountInfo(SENDER)).rejects.toBeInstanceOf(DeadlineExceededError);
		await expect(c.sign(SENDER, [], fee, '', signerData)).rejects.toBeInstanceOf(
			DeadlineExceededError,
		);
		await expect(c.queryContractSmart(SENDER, {})).rejects.toBeInstanceOf(DeadlineExceededError);
	});
});

describe('createCosmjsReader', () => {
	it('uses the injected connect, checks the chain ID and puts deadlines on queries', async () => {
		const bank = {
			getChainId: vi.fn(async () => 'phoenix-1'),
			getAllBalances: vi.fn(never),
			getTx: vi.fn(async () => null),
		};
		const wasm = { queryContractSmart: vi.fn(never) };
		vi.spyOn(StargateClient, 'create').mockReturnValue(bank as unknown as StargateClient);
		vi.spyOn(CosmWasmClient, 'create').mockReturnValue(wasm as unknown as CosmWasmClient);

		const connect = createCosmjsReader({ connectComet, rpcTimeoutMs: 10 });
		const reader = await connect(chain, { allowPrivateEndpoints: true });
		expect(connectComet).toHaveBeenCalledWith(chain.rpc, { timeoutMs: 10 });
		await expect(reader.getTx('AB')).resolves.toBeNull();
		await expect(reader.getAllBalances(SENDER)).rejects.toBeInstanceOf(DeadlineExceededError);
		await expect(reader.queryContractSmart(SENDER, {})).rejects.toBeInstanceOf(
			DeadlineExceededError,
		);
		reader.disconnect();
		expect(comet.disconnect).toHaveBeenCalledTimes(1);
		vi.restoreAllMocks();
	});

	it('disconnects when the chain ID does not match', async () => {
		vi.spyOn(StargateClient, 'create').mockReturnValue({
			getChainId: async () => 'columbus-5',
		} as unknown as StargateClient);
		vi.spyOn(CosmWasmClient, 'create').mockReturnValue({} as unknown as CosmWasmClient);
		const connect = createCosmjsReader({ connectComet });
		await expect(connect(chain, { allowPrivateEndpoints: true })).rejects.toThrow(/columbus-5/);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(comet.disconnect).toHaveBeenCalledTimes(1);
		vi.restoreAllMocks();
	});
});
