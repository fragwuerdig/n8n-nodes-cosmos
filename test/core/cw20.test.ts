import { describe, expect, it, vi } from 'vitest';

import {
	assertNotCw20ForExecute,
	createCw20Cache,
	Cw20DetectionError,
	Cw20TargetError,
	detectCw20,
	type SmartQuery,
} from '../../nodes/Cosmos/core/cw20';

const CW20_CONTRACT = 'terra1x46rqay4d3cssq8gxxvqz8xt6nwlz4td20k38v';
const DEX = 'terra1ccxwgew8aup6fysd7eafjzjz6hw89n40h273sgu3pl4lxrajnk5st2hvfh';

const TOKEN_INFO = {
	name: 'Test Token',
	symbol: 'TST',
	decimals: 6,
	total_supply: '1000000000000',
};

function answering(response: unknown) {
	return vi.fn<SmartQuery>(async () => response);
}

function failing(message: string) {
	return vi.fn<SmartQuery>(async () => {
		throw new Error(message);
	});
}

// Realistic error strings as surfaced by @cosmjs/cosmwasm queryContractSmart.
const UNKNOWN_VARIANT_ERRORS = [
	// CosmWasm 1.x/2.x contract (cw-std StdError::ParseErr), wrapped by wasmd and cosmjs.
	'Query failed with (6): rpc error: code = Unknown desc = Error parsing into type astroport::pair::QueryMsg: unknown variant `token_info`, expected one of `pair`, `pool`, `config`, `share`, `simulation`: query wasm contract failed: unknown request',
	// Same without the "Error parsing into type" wrapper (e.g. other std versions).
	'Query failed with (18): unknown variant `token_info`, expected one of `config`, `state`: query wasm contract failed: invalid request',
	// Sylvia-generated contracts: custom deserializer message inside the parse error.
	'Query failed with (6): Error parsing into type my_contract::contract::sv::ContractQueryMsg: Unsupported message received: {"token_info":{}}. Messages supported by this contract: config, state: query wasm contract failed: unknown request',
];

describe('detectCw20', () => {
	it('AE4: a valid token_info response identifies a CW20 contract', async () => {
		const query = answering(TOKEN_INFO);
		await expect(detectCw20(query, 'columbus-5', CW20_CONTRACT, createCw20Cache())).resolves.toBe(
			true,
		);
		expect(query).toHaveBeenCalledWith(CW20_CONTRACT, { token_info: {} });
	});

	it('treats a CW20 response without name as CW20 (fail toward rejection)', async () => {
		const { name: _omit, ...noName } = TOKEN_INFO;
		void _omit;
		await expect(
			detectCw20(answering(noName), 'columbus-5', CW20_CONTRACT, createCw20Cache()),
		).resolves.toBe(true);
	});

	it.each(UNKNOWN_VARIANT_ERRORS)('an unknown-variant error means not CW20: %s', async (msg) => {
		await expect(detectCw20(failing(msg), 'columbus-5', DEX, createCw20Cache())).resolves.toBe(
			false,
		);
	});

	it('caches a "not CW20" result per (chainId, contract)', async () => {
		const cache = createCw20Cache();
		const query = failing(UNKNOWN_VARIANT_ERRORS[0]);
		await expect(detectCw20(query, 'columbus-5', DEX, cache)).resolves.toBe(false);
		await expect(detectCw20(query, 'columbus-5', DEX, cache)).resolves.toBe(false);
		expect(query).toHaveBeenCalledTimes(1);
	});

	it('caches a CW20 result', async () => {
		const cache = createCw20Cache();
		const query = answering(TOKEN_INFO);
		await detectCw20(query, 'columbus-5', CW20_CONTRACT, cache);
		await detectCw20(query, 'columbus-5', CW20_CONTRACT, cache);
		expect(query).toHaveBeenCalledTimes(1);
	});

	it('does not share cache entries between chain IDs or contracts', async () => {
		const cache = createCw20Cache();
		const query = answering(TOKEN_INFO);
		await detectCw20(query, 'columbus-5', CW20_CONTRACT, cache);
		await detectCw20(query, 'rebel-2', CW20_CONTRACT, cache);
		await detectCw20(query, 'columbus-5', DEX, cache);
		expect(query).toHaveBeenCalledTimes(3);
	});

	it.each([
		['network error', 'fetch failed'],
		['connection refused', 'connect ECONNREFUSED 127.0.0.1:26657'],
		['HTTP 429', 'Bad status on response: 429'],
		['HTTP 500', 'Bad status on response: 500'],
		['timeout', 'Request timed out after 15000 ms'],
		[
			'generic ABCI error',
			'Query failed with (6): rpc error: code = Unknown desc = Generic error: Querier system error: out of gas: query wasm contract failed: unknown request',
		],
		['no such contract', 'Query failed with (22): no such contract: terra1abc: not found'],
		[
			'contract panic',
			'Query failed with (6): Error calling the VM: Error executing Wasm: Wasmer runtime error: RuntimeError: Aborted: panicked at ...',
		],
		['empty message', ''],
	])('fails closed on %s', async (_label, msg) => {
		const cache = createCw20Cache();
		const query = failing(msg);
		const err = await detectCw20(query, 'columbus-5', DEX, cache).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Cw20DetectionError);
		expect((err as Error).message).toContain(DEX);
		expect((err as Error).message).toContain('columbus-5');
		// Errors are not cached: the next call queries again.
		await detectCw20(query, 'columbus-5', DEX, cache).catch(() => undefined);
		expect(query).toHaveBeenCalledTimes(2);
	});

	it('fails closed when the query rejects with a non-Error value', async () => {
		const query = vi.fn<SmartQuery>(async () => {
			throw 'unknown variant'; // a bare string is not a recognisable query error
		});
		await expect(detectCw20(query, 'columbus-5', DEX, createCw20Cache())).rejects.toBeInstanceOf(
			Cw20DetectionError,
		);
	});

	it.each([
		['null', null],
		['a string', 'ok'],
		['an empty object', {}],
		['an unrelated object', { pair_info: { contract_addr: DEX } }],
		['an array', [1, 2]],
	])('a successful non-CW20 response (%s) means not CW20', async (_label, response) => {
		await expect(
			detectCw20(answering(response), 'columbus-5', DEX, createCw20Cache()),
		).resolves.toBe(false);
	});

	it.each([
		['decimals as string', { ...TOKEN_INFO, decimals: '6' }],
		['non-integer decimals', { ...TOKEN_INFO, decimals: 6.5 }],
		['numeric total_supply', { ...TOKEN_INFO, total_supply: 1000 }],
		['missing symbol', { decimals: 6, total_supply: '1' }],
		['only total_supply', { total_supply: '1' }],
	])('an ambiguous partial CW20 shape (%s) fails closed', async (_label, response) => {
		await expect(
			detectCw20(answering(response), 'columbus-5', DEX, createCw20Cache()),
		).rejects.toBeInstanceOf(Cw20DetectionError);
	});
});

describe('assertNotCw20ForExecute', () => {
	it('AE4: rejects a CW20 target with a hint to CW20 Send / Execute with CW20', async () => {
		const err = await assertNotCw20ForExecute(
			answering(TOKEN_INFO),
			'columbus-5',
			CW20_CONTRACT,
			createCw20Cache(),
		).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Cw20TargetError);
		expect((err as Error).message).toContain('CW20 Send');
		expect((err as Error).message).toContain('Execute with CW20');
		expect((err as Error).message).toContain(CW20_CONTRACT);
	});

	it('passes for a non-CW20 contract', async () => {
		await expect(
			assertNotCw20ForExecute(
				failing(UNKNOWN_VARIANT_ERRORS[0]),
				'columbus-5',
				DEX,
				createCw20Cache(),
			),
		).resolves.toBeUndefined();
	});

	it('propagates detection failures (fail closed)', async () => {
		await expect(
			assertNotCw20ForExecute(failing('fetch failed'), 'columbus-5', DEX, createCw20Cache()),
		).rejects.toBeInstanceOf(Cw20DetectionError);
	});
});
