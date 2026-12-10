import type { CometClient, RpcClient } from '@cosmjs/tendermint-rpc';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { RpcConnectionError } from '../../nodes/Cosmos/core/errors';
import {
	connectCometClient,
	createFetchRpcClient,
	DeadlineExceededError,
	withDeadline,
	type CometClasses,
	type FetchFn,
} from '../../nodes/Cosmos/core/rpc';

const URL_ = 'https://rpc.example.com';
const REQUEST = { jsonrpc: '2.0' as const, id: 42, method: 'status', params: {} };

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'content-type': 'application/json' },
	});
}

afterEach(() => {
	vi.useRealTimers();
});

describe('withDeadline', () => {
	it('resolves and rejects like the wrapped promise', async () => {
		await expect(withDeadline(Promise.resolve(1), 1000, 'x')).resolves.toBe(1);
		await expect(withDeadline(Promise.reject(new Error('boom')), 1000, 'x')).rejects.toThrow(
			'boom',
		);
	});

	it('rejects with DeadlineExceededError when the promise never settles', async () => {
		vi.useFakeTimers();
		const result = withDeadline(new Promise<never>(() => {}), 30_000, 'Simulation');
		const assertion = expect(result).rejects.toBeInstanceOf(DeadlineExceededError);
		await vi.advanceTimersByTimeAsync(30_000);
		await assertion;
		await expect(result).rejects.toThrow('Simulation did not respond within 30 seconds');
	});

	it('clears its timer once settled', async () => {
		vi.useFakeTimers();
		await withDeadline(Promise.resolve('ok'), 30_000, 'x');
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe('createFetchRpcClient', () => {
	it('POSTs the JSON-RPC request without following redirects and with a timeout', async () => {
		const fetchFn = vi.fn<FetchFn>(async () =>
			jsonResponse({ jsonrpc: '2.0', id: 42, result: { ok: true } }),
		);
		const client = createFetchRpcClient(URL_, 5000, fetchFn);
		await expect(client.execute(REQUEST)).resolves.toEqual({
			jsonrpc: '2.0',
			id: 42,
			result: { ok: true },
		});
		const [url, init] = fetchFn.mock.calls[0];
		expect(url).toBe(URL_);
		expect(init.method).toBe('POST');
		expect(init.redirect).toBe('error');
		expect(init.signal).toBeInstanceOf(AbortSignal);
		expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
		expect(JSON.parse(init.body as string)).toEqual(REQUEST);
	});

	it('refuses a 3xx response and a redirected response', async () => {
		const redirect = new Response(null, {
			status: 302,
			headers: { location: 'http://169.254.169.254/' },
		});
		await expect(
			createFetchRpcClient(URL_, 5000, async () => redirect).execute(REQUEST),
		).rejects.toThrow(/Redirect refused \(HTTP 302\)/);

		const followed = jsonResponse({ jsonrpc: '2.0', id: 42, result: {} });
		Object.defineProperty(followed, 'redirected', { value: true });
		await expect(
			createFetchRpcClient(URL_, 5000, async () => followed).execute(REQUEST),
		).rejects.toThrow(/Redirect refused/);
	});

	it('propagates fetch errors (fetch rejects redirects with redirect: "error")', async () => {
		const fetchFn: FetchFn = async (_url, init) =>
			init.redirect === 'error'
				? Promise.reject(new TypeError('fetch failed: unexpected redirect'))
				: jsonResponse({ jsonrpc: '2.0', id: 42, result: {} });
		await expect(createFetchRpcClient(URL_, 5000, fetchFn).execute(REQUEST)).rejects.toThrow(
			/unexpected redirect/,
		);
	});

	it('rejects HTTP errors, JSON-RPC errors and malformed responses', async () => {
		const run = (res: Response) =>
			createFetchRpcClient(URL_, 5000, async () => res).execute(REQUEST);
		await expect(run(jsonResponse({}, 503))).rejects.toThrow('Bad status on response: 503');
		await expect(
			run(jsonResponse({ jsonrpc: '2.0', id: 42, error: { code: -32603, message: 'x' } })),
		).rejects.toThrow('{"code":-32603,"message":"x"}');
		await expect(run(jsonResponse({ id: 42, result: {} }))).rejects.toThrow(/Invalid JSON-RPC/);
		await expect(run(jsonResponse({ jsonrpc: '2.0', id: 7, result: {} }))).rejects.toThrow(
			/does not match/,
		);
		await expect(run(jsonResponse({ jsonrpc: '2.0', id: 42 }))).rejects.toThrow(/no result/);
	});

	it('requires an http(s) URL', () => {
		expect(() => createFetchRpcClient('rpc.example.com')).toThrow(/missing a protocol/);
	});
});

describe('connectCometClient', () => {
	function fakeClasses(version: string | Error) {
		const created: Array<{ kind: string; rpc: RpcClient; disconnect: ReturnType<typeof vi.fn> }> =
			[];
		const make = (kind: string) => ({
			create: vi.fn((rpc: RpcClient) => {
				const client = {
					kind,
					rpc,
					disconnect: vi.fn(),
					status: vi.fn(async () => {
						if (version instanceof Error) throw version;
						return { nodeInfo: { version } };
					}),
				};
				created.push(client);
				return client as unknown as CometClient;
			}),
		});
		const classes = {
			Tendermint37Client: make('tm37'),
			Comet38Client: make('comet38'),
			Comet1Client: make('comet1'),
		} as unknown as CometClasses;
		return { classes, created };
	}

	it.each([
		['0.37.4', 'tm37'],
		['0.38.17', 'comet38'],
		['1.0.1', 'comet1'],
		['2.0.0-dev', 'tm37'],
	])('picks the client for CometBFT %s', async (version, kind) => {
		const { classes, created } = fakeClasses(version);
		const client = (await connectCometClient(URL_, { classes })) as unknown as { kind: string };
		expect(client.kind).toBe(kind);
		// The probe is disconnected when another client is used.
		expect(created[0].disconnect).toHaveBeenCalledTimes(kind === 'tm37' ? 0 : 1);
	});

	it('rejects Tendermint < 0.37 with the hint and disconnects the probe', async () => {
		const { classes, created } = fakeClasses('0.34.27');
		const error = await connectCometClient(URL_, { classes }).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RpcConnectionError);
		expect((error as Error).message).toMatch(/Tendermint\/CometBFT 0\.34\.27/);
		expect((error as Error).message).toMatch(/0\.37 or newer are supported/);
		expect(created).toHaveLength(1);
		expect(created[0].disconnect).toHaveBeenCalledTimes(1);
	});

	it('maps status failures to RpcConnectionError', async () => {
		const { classes, created } = fakeClasses(new Error('ECONNREFUSED'));
		await expect(connectCometClient(URL_, { classes })).rejects.toThrow(
			/Could not connect to the RPC endpoint: ECONNREFUSED/,
		);
		expect(created[0].disconnect).toHaveBeenCalledTimes(1);
	});

	it('builds the clients on the no-redirect fetch RPC client', async () => {
		const fetchFn = vi.fn<FetchFn>(async () =>
			jsonResponse({ jsonrpc: '2.0', id: 42, result: {} }),
		);
		const { classes, created } = fakeClasses('0.38.0');
		await connectCometClient(URL_, { classes, fetch: fetchFn, timeoutMs: 1234 });
		await created[1].rpc.execute(REQUEST);
		expect(fetchFn.mock.calls[0][1].redirect).toBe('error');
	});
});

describe('connectCometClient with the real cosmjs clients', () => {
	const status = (version: string) => ({
		node_info: {
			protocol_version: { p2p: '8', block: '11', app: '0' },
			id: 'aa'.repeat(20),
			listen_addr: 'tcp://0.0.0.0:26656',
			network: 'phoenix-1',
			version,
			channels: '40202122233038606100',
			moniker: 'node',
			other: { tx_index: 'on', rpc_address: 'tcp://0.0.0.0:26657' },
		},
		sync_info: {
			latest_block_hash: 'AB'.repeat(32),
			latest_app_hash: 'CD'.repeat(32),
			latest_block_height: '100',
			latest_block_time: '2026-12-10T10:00:00.123456789Z',
			earliest_block_hash: 'AB'.repeat(32),
			earliest_app_hash: 'CD'.repeat(32),
			earliest_block_height: '1',
			earliest_block_time: '2026-01-01T00:00:00Z',
			catching_up: false,
		},
		validator_info: {
			address: 'EF'.repeat(20),
			pub_key: { type: 'tendermint/PubKeyEd25519', value: Buffer.alloc(32).toString('base64') },
			voting_power: '0',
		},
	});

	it.each([
		['0.37.2', 'Tendermint37Client'],
		['0.38.12', 'Comet38Client'],
		['1.0.0', 'Comet1Client'],
	])('CometBFT %s → %s via create(rpcClient)', async (version, name) => {
		const fetchFn: FetchFn = async (_url, init) => {
			const { id } = JSON.parse(init.body as string) as { id: number };
			return jsonResponse({ jsonrpc: '2.0', id, result: status(version) });
		};
		const client = await connectCometClient(URL_, { fetch: fetchFn });
		expect(client.constructor.name).toBe(name);
		expect((await client.status()).nodeInfo.version).toBe(version);
		client.disconnect();
	});
});
