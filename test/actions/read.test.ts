import { beforeEach, describe, expect, it } from 'vitest';

import { executeCosmos } from '../../nodes/Cosmos/actions';
import {
	CONTRACT,
	CREDENTIAL,
	fakeContext,
	fakeDeps,
	OSMO_ADDRESS,
	RECIPIENT,
	SENDER,
	type FakeDeps,
	type Params,
} from './helpers';

let deps: FakeDeps;
beforeEach(() => {
	deps = fakeDeps();
});

const HASH = 'ab'.repeat(32);

describe('Contract Smart Query', () => {
	const query = (overrides: Params = {}): Params => ({
		resource: 'contract',
		operation: 'query',
		chain: 'terraClassic',
		contract: CONTRACT,
		query: '{"config": {}}',
		...overrides,
	});

	it('returns the contract JSON as the item and works without a credential', async () => {
		deps.reader.queryContractSmart.mockResolvedValue({ owner: 'x', fee: '0.003' });
		const ctx = fakeContext({ items: [query()], credential: null });
		const [out] = await executeCosmos(ctx, deps);
		expect(out).toEqual([{ json: { owner: 'x', fee: '0.003' }, pairedItem: { item: 0 } }]);
		expect(deps.reader.queryContractSmart).toHaveBeenCalledWith(CONTRACT, { config: {} });
		const [chain, settings] = deps.connectReaderMock.mock.calls[0];
		expect(chain.chainId).toBe('columbus-5');
		expect(chain.rpc).toBe('https://terra-classic-rpc.publicnode.com');
		expect(settings.allowPrivateEndpoints).toBe(false);
		expect(ctx.getCredentials).not.toHaveBeenCalled();
		expect(deps.reader.disconnect).toHaveBeenCalledTimes(1);
	});

	it('wraps non-object responses', async () => {
		deps.reader.queryContractSmart.mockResolvedValue(['a', 'b']);
		const [out] = await executeCosmos(fakeContext({ items: [query()], credential: null }), deps);
		expect(out[0].json).toEqual({ result: ['a', 'b'] });
	});

	it('uses the credential endpoint overrides when a credential is selected', async () => {
		const credential = {
			...CREDENTIAL,
			endpointOverrides: '{"columbus-5": {"rpc": "https://my-rpc.example.com"}}',
		};
		await executeCosmos(fakeContext({ items: [query()], credential }), deps);
		expect(deps.connectReaderMock.mock.calls[0][0].rpc).toBe('https://my-rpc.example.com');
	});

	it('rejects invalid query JSON with the field name before connecting', async () => {
		await expect(
			executeCosmos(fakeContext({ items: [query({ query: '{' })], credential: null }), deps),
		).rejects.toThrow(/Invalid JSON in "Query"/);
		expect(deps.connectReaderMock).not.toHaveBeenCalled();
	});

	it('custom chains need the credential that defines them', async () => {
		await expect(
			executeCosmos(
				fakeContext({ items: [query({ chain: 'custom:rebel-2' })], credential: null }),
				deps,
			),
		).rejects.toThrow(/Custom chain "rebel-2" is not defined/);
	});
});

describe('Bank Get Balance', () => {
	const balance = (overrides: Params = {}): Params => ({
		resource: 'bank',
		operation: 'getBalance',
		chain: 'terraClassic',
		address: RECIPIENT,
		...overrides,
	});

	it('returns all balances of the given address without a credential', async () => {
		deps.reader.getAllBalances.mockResolvedValue([
			{ denom: 'uluna', amount: '5' },
			{ denom: 'uusd', amount: '7' },
		]);
		const [out] = await executeCosmos(fakeContext({ items: [balance()], credential: null }), deps);
		expect(out[0].json).toEqual({
			chainId: 'columbus-5',
			address: RECIPIENT,
			balances: [
				{ denom: 'uluna', amount: '5' },
				{ denom: 'uusd', amount: '7' },
			],
		});
		expect(deps.reader.getAllBalances).toHaveBeenCalledWith(RECIPIENT);
	});

	it('uses the wallet address when no address is given', async () => {
		const [out] = await executeCosmos(fakeContext({ items: [balance({ address: '' })] }), deps);
		expect(out[0].json.address).toBe(SENDER);
		expect(deps.reader.getAllBalances).toHaveBeenCalledWith(SENDER);
	});

	it('without address and without credential fails with a clear message', async () => {
		await expect(
			executeCosmos(fakeContext({ items: [balance({ address: '' })], credential: null }), deps),
		).rejects.toThrow(/needs a Cosmos Wallet credential/);
	});

	it('rejects an address of another chain', async () => {
		await expect(
			executeCosmos(
				fakeContext({ items: [balance({ address: OSMO_ADDRESS })], credential: null }),
				deps,
			),
		).rejects.toThrow(/prefix "osmo"/);
	});

	it('connects once per chain for several items', async () => {
		await executeCosmos(fakeContext({ items: [balance(), balance()], credential: null }), deps);
		expect(deps.connectReaderMock).toHaveBeenCalledTimes(1);
	});
});

describe('Transaction Get', () => {
	const get = (txHash = HASH): Params => ({
		resource: 'transaction',
		operation: 'get',
		chain: 'terraClassic',
		txHash,
	});

	it('returns status, height and events', async () => {
		deps.reader.getTx.mockResolvedValue({
			hash: HASH.toUpperCase(),
			height: 42,
			code: 0,
			events: [{ type: 'transfer', attributes: [{ key: 'amount', value: '1uluna' }] }],
			rawLog: '',
			gasUsed: BigInt(1000),
			gasWanted: BigInt(2000),
		});
		const [out] = await executeCosmos(fakeContext({ items: [get()], credential: null }), deps);
		expect(deps.reader.getTx).toHaveBeenCalledWith(HASH.toUpperCase());
		expect(out[0].json).toEqual({
			found: true,
			txHash: HASH.toUpperCase(),
			chainId: 'columbus-5',
			status: 'success',
			height: 42,
			code: 0,
			gasWanted: 2000,
			gasUsed: 1000,
			rawLog: '',
			events: [{ type: 'transfer', attributes: [{ key: 'amount', value: '1uluna' }] }],
		});
	});

	it('reports failed transactions as status failed (not an error)', async () => {
		deps.reader.getTx.mockResolvedValue({
			hash: HASH.toUpperCase(),
			height: 42,
			code: 5,
			events: [],
			rawLog: 'insufficient funds',
			gasUsed: 1,
			gasWanted: 2,
		});
		const [out] = await executeCosmos(fakeContext({ items: [get()], credential: null }), deps);
		expect(out[0].json).toMatchObject({ found: true, status: 'failed', code: 5 });
	});

	it('returns found: false for an unknown hash', async () => {
		const [out] = await executeCosmos(fakeContext({ items: [get()], credential: null }), deps);
		expect(out[0].json).toEqual({
			found: false,
			txHash: HASH.toUpperCase(),
			chainId: 'columbus-5',
		});
	});

	it('rejects a malformed hash before connecting', async () => {
		await expect(
			executeCosmos(fakeContext({ items: [get('xyz')], credential: null }), deps),
		).rejects.toThrow(/"Transaction Hash" must be a 64-character hex/);
		expect(deps.connectReaderMock).not.toHaveBeenCalled();
	});
});

describe('Wallet Get Address', () => {
	it('returns the address for the chain and coin type', async () => {
		const [out] = await executeCosmos(
			fakeContext({
				items: [{ resource: 'wallet', operation: 'getAddress', chain: 'terraClassic' }],
			}),
			deps,
		);
		expect(out[0].json).toMatchObject({
			address: SENDER,
			chainId: 'columbus-5',
			prefix: 'terra',
			coinType: 330,
			accountIndex: 0,
			hdPath: "m/44'/330'/0'/0/0",
		});
	});

	it('uses coin type 118 and the osmo prefix on Osmosis', async () => {
		const [out] = await executeCosmos(
			fakeContext({ items: [{ resource: 'wallet', operation: 'getAddress', chain: 'osmosis' }] }),
			deps,
		);
		expect(out[0].json).toMatchObject({ address: OSMO_ADDRESS, coinType: 118 });
	});

	it('requires the credential', async () => {
		await expect(
			executeCosmos(
				fakeContext({
					items: [{ resource: 'wallet', operation: 'getAddress', chain: 'terraClassic' }],
					credential: null,
				}),
				deps,
			),
		).rejects.toThrow(/"Get wallet address" needs a Cosmos Wallet credential/);
	});
});
