import type { IExecuteFunctions, INode } from 'n8n-workflow';
import { vi } from 'vitest';

import type { ChainReader } from '../../nodes/Cosmos/actions/reader';
import type { CosmosDeps } from '../../nodes/Cosmos/actions/shared';
import type { TxRequest, TxResult } from '../../nodes/Cosmos/core/pipeline';
import { createWallet } from '../../nodes/Cosmos/core/wallet';

export const MNEMONIC =
	'swamp increase solar renew twelve easily possible pig ostrich harvest more indicate lion denial kind target small dumb mercy under proud arrive gentle field';
/** MNEMONIC, coin type 330, index 0. */
export const SENDER = 'terra12dazwl3yq6nwrce052ah3fudkarglsgvacyvl9';
export const RECIPIENT = 'terra1jqw25580qljucyy2xkpp7j02kd4mwx69wvfgf9';
export const OSMO_ADDRESS = 'osmo1gknfqc7lr2djyf0ttzp6mmdvq3wp5gf09qe58q';
export const CONTRACT = 'terra1ccxwgew8aup6fysd7eafjzjz6hw89n40h273sgu3pl4lxrajnk5st2hvfh';
export const CW20 = 'terra1x46rqay4d3cssq8gxxvqz8xt6nwlz4td20k38v';

export const CREDENTIAL = {
	mnemonic: MNEMONIC,
	accountIndex: 0,
	limits: '{"columbus-5": {"uluna": "1000000000"}}',
	feeCaps: '{"columbus-5": {"uluna": "100000000"}}',
	endpointOverrides: '{}',
	customChains: '[]',
	agentContractAllowlist: '{}',
	allowPrivateEndpoints: false,
};

export type Params = Record<string, unknown>;

export interface FakeContextOptions {
	/** Parameters per item (one entry per input item). */
	items: Params[];
	credential?: Record<string, unknown> | null;
	continueOnFail?: boolean;
	nodeType?: string;
	isToolExecution?: () => boolean;
}

export function fakeContext(options: FakeContextOptions): IExecuteFunctions {
	const credential = options.credential === undefined ? CREDENTIAL : options.credential;
	const node: INode = {
		id: 'node-1',
		name: 'Cosmos',
		type: options.nodeType ?? 'n8n-nodes-cosmos.cosmos',
		typeVersion: 1,
		position: [0, 0],
		parameters: {},
		...(credential ? { credentials: { cosmosWalletApi: { id: '1', name: 'Wallet' } } } : {}),
	};
	const ctx = {
		getInputData: () => options.items.map((_, i) => ({ json: { i } })),
		getNode: () => node,
		getNodeParameter: (name: string, itemIndex: number, fallback?: unknown) => {
			const params = options.items[itemIndex];
			if (params && name in params) return params[name];
			if (fallback !== undefined) return fallback;
			throw new Error(`Parameter "${name}" not set in test`);
		},
		getCredentials: vi.fn(async () => {
			if (!credential) throw new Error('Node does not have any credentials set');
			return credential;
		}),
		continueOnFail: () => options.continueOnFail ?? false,
		...(options.isToolExecution ? { isToolExecution: options.isToolExecution } : {}),
	};
	return ctx as unknown as IExecuteFunctions;
}

export function txResult(overrides: Partial<TxResult> = {}): TxResult {
	return {
		status: 'success',
		txHash: 'AB'.repeat(32),
		height: 100,
		gasWanted: 140000,
		gasUsed: 90000,
		fee: { amount: [{ denom: 'uluna', amount: '4000000' }], gas: '140000' },
		feeBreakdown: { gas: [{ denom: 'uluna', amount: '4000000' }], tax: [] },
		code: 0,
		rawLog: '',
		events: [],
		reverseCharge: false,
		chainId: 'columbus-5',
		sender: SENDER,
		sequence: 1,
		...overrides,
	} as TxResult;
}

export interface FakeDeps extends CosmosDeps {
	runTransaction: ReturnType<typeof vi.fn<(r: TxRequest) => Promise<TxResult>>> &
		CosmosDeps['runTransaction'];
	reader: { [K in keyof ChainReader]: ReturnType<typeof vi.fn> };
	connectReaderMock: ReturnType<typeof vi.fn>;
	connect: ReturnType<typeof vi.fn>;
	restGetMock: ReturnType<typeof vi.fn>;
}

/** Deps with a mocked pipeline and reader; the signer is real (local derivation only). */
export function fakeDeps(): FakeDeps {
	const reader = {
		getAllBalances: vi.fn(async () => [{ denom: 'uluna', amount: '123' }]),
		getTx: vi.fn(async () => null),
		queryContractSmart: vi.fn(async () => ({ ok: true })),
		disconnect: vi.fn(),
	};
	const connect = vi.fn(async () => {
		throw new Error('network must not be used in tests');
	});
	const connectReaderMock = vi.fn(async () => reader);
	const restGetMock = vi.fn(async () => {
		throw new Error('network must not be used in tests');
	});
	const runTransaction = vi.fn(async (request: TxRequest) =>
		txResult({ sender: request.sender, chainId: request.chain.chainId }),
	);
	return {
		runTransaction,
		createConnector: vi.fn(() => ({ connect, disconnect: vi.fn() })),
		createSigner: createWallet,
		connectReader: connectReaderMock,
		restGet: restGetMock,
		reader,
		connectReaderMock,
		connect,
		restGetMock,
	} as unknown as FakeDeps;
}

export function lastRequest(deps: FakeDeps): TxRequest {
	const calls = deps.runTransaction.mock.calls;
	return calls[calls.length - 1][0];
}

export function decodeMsg(bytes: unknown): unknown {
	return JSON.parse(Buffer.from(bytes as Uint8Array).toString('utf8'));
}
