import type {
	ICredentialsDecrypted,
	ICredentialTestFunctions,
	ILoadOptionsFunctions,
	INodePropertyOptions,
} from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { beforeEach, describe, expect, it } from 'vitest';

import { executeCosmos } from '../../nodes/Cosmos/actions';
import { isAgentTool } from '../../nodes/Cosmos/actions/shared';
import { Cosmos } from '../../nodes/Cosmos/Cosmos.node';
import { TxFailedError } from '../../nodes/Cosmos/core/errors';
import {
	CREDENTIAL,
	fakeContext,
	fakeDeps,
	MNEMONIC,
	RECIPIENT,
	type FakeDeps,
	type Params,
} from './helpers';

const node = new Cosmos();

describe('description', () => {
	it('exposes eight actions in five resources with the planned labels', () => {
		const operations = node.description.properties.filter((p) => p.name === 'operation');
		const actions = operations.flatMap((p) =>
			(p.options as Array<{ value: string; action?: string }>).map((o) => ({
				resource: p.displayOptions?.show?.resource?.[0],
				operation: o.value,
				action: o.action,
			})),
		);
		expect(actions).toEqual(
			expect.arrayContaining([
				{ resource: 'bank', operation: 'send', action: 'Send native tokens' },
				{ resource: 'bank', operation: 'getBalance', action: 'Get native balances' },
				{ resource: 'cw20', operation: 'send', action: 'Send CW20 tokens' },
				{ resource: 'contract', operation: 'execute', action: 'Execute contract' },
				{
					resource: 'contract',
					operation: 'executeWithCw20',
					action: 'Execute contract with CW20 tokens',
				},
				{ resource: 'contract', operation: 'query', action: 'Query contract' },
				{ resource: 'transaction', operation: 'get', action: 'Get transaction' },
				{ resource: 'wallet', operation: 'getAddress', action: 'Get wallet address' },
			]),
		);
		expect(actions).toHaveLength(8);
	});

	it('binds the optional credential with a credential test and is usable as a tool', () => {
		expect(node.description.credentials).toEqual([
			{ name: 'cosmosWalletApi', required: false, testedBy: 'cosmosWalletApiTest' },
		]);
		expect(node.description.usableAsTool).toBe(true);
	});

	it('has no endpoint or coin type parameters', () => {
		const names = node.description.properties.map((p) => p.name.toLowerCase());
		expect(names.some((n) => /rpc|rest|endpoint|cointype/.test(n))).toBe(false);
	});
});

describe('loadOptions.getChains', () => {
	const call = (getCredentials: () => Promise<unknown>) =>
		node.methods.loadOptions.getChains.call({
			getCredentials,
		} as unknown as ILoadOptionsFunctions) as Promise<INodePropertyOptions[]>;

	it('lists presets without a credential', async () => {
		const options = await call(async () => {
			throw new Error('Node does not have any credentials set');
		});
		expect(options.map((o) => o.value)).toEqual(['terraClassic', 'terra2', 'osmosis', 'cosmosHub']);
	});

	it('adds custom chains from the credential', async () => {
		const options = await call(async () => ({
			...CREDENTIAL,
			customChains: JSON.stringify([
				{
					chainId: 'rebel-2',
					name: 'Terra Classic Testnet',
					prefix: 'terra',
					coinType: 330,
					feeDenom: 'uluna',
					gasPrice: '28.325',
					rpc: 'https://rpc.example.com',
					rest: 'https://lcd.example.com',
				},
			]),
		}));
		expect(options.map((o) => o.value)).toContain('custom:rebel-2');
	});

	it('falls back to presets if the credential settings are invalid', async () => {
		const options = await call(async () => ({ ...CREDENTIAL, customChains: '{bad' }));
		expect(options).toHaveLength(4);
	});
});

describe('credentialTest.cosmosWalletApiTest', () => {
	const test = (data: Record<string, unknown>) =>
		node.methods.credentialTest.cosmosWalletApiTest.call(
			{} as ICredentialTestFunctions,
			{ id: '1', name: 'w', type: 'cosmosWalletApi', data } as ICredentialsDecrypted,
		);

	it('accepts a valid credential and shows an example address', async () => {
		const result = await test(CREDENTIAL);
		expect(result.status).toBe('OK');
		expect(result.message).toContain('terra12dazwl3yq6nwrce052ah3fudkarglsgvacyvl9');
	});

	it('rejects an invalid mnemonic without leaking it', async () => {
		const result = await test({ ...CREDENTIAL, mnemonic: 'swamp increase solar' });
		expect(result.status).toBe('Error');
		expect(result.message).not.toMatch(/swamp|increase|solar/);
	});
});

describe('isAgentTool', () => {
	const ctx = (type: string, isToolExecution?: () => boolean) =>
		({ getNode: () => ({ type }), isToolExecution }) as Parameters<typeof isAgentTool>[0];

	it.each([
		['n8n-nodes-cosmos.cosmos', undefined, false],
		['n8n-nodes-cosmos.cosmosTool', undefined, true],
		['n8n-nodes-cosmos.cosmos', () => true, true],
		['n8n-nodes-cosmos.cosmos', () => false, false],
		[
			'n8n-nodes-cosmos.cosmos',
			() => {
				throw new Error('not implemented');
			},
			false,
		],
	])('type %s / isToolExecution %s → %s', (type, fn, expected) => {
		expect(isAgentTool(ctx(type, fn))).toBe(expected);
	});
});

describe('error handling', () => {
	let deps: FakeDeps;
	beforeEach(() => {
		deps = fakeDeps();
	});

	const send: Params = {
		resource: 'bank',
		operation: 'send',
		chain: 'terraClassic',
		recipient: RECIPIENT,
		denom: 'uluna',
		amount: '1',
		simulateOnly: false,
		options: {},
	};

	it('throws a NodeOperationError with the item index', async () => {
		deps.runTransaction.mockRejectedValueOnce(new Error('boom'));
		const error = await executeCosmos(fakeContext({ items: [send, send] }), deps).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(NodeOperationError);
		expect((error as NodeOperationError).context.itemIndex).toBe(0);
		expect((error as NodeOperationError).message).toBe('boom');
	});

	it('redacts the mnemonic and credential endpoint URLs', async () => {
		const credential = {
			...CREDENTIAL,
			endpointOverrides: '{"columbus-5": {"rpc": "https://rpc.example.com/apikey-SECRET123"}}',
		};
		deps.runTransaction.mockRejectedValueOnce(
			new Error(`failed with ${MNEMONIC} at https://rpc.example.com/apikey-SECRET123 (renew)`),
		);
		const error = (await executeCosmos(fakeContext({ items: [send], credential }), deps).catch(
			(e: unknown) => e,
		)) as NodeOperationError;
		expect(error.message).not.toMatch(/swamp|renew|SECRET123/);
		expect(error.message).toContain('[REDACTED]');
		expect(error.cause).toBeUndefined();
	});

	it('formats TxFailedError with hash, code and raw log', async () => {
		const failure = new TxFailedError('deliverTx', {
			txHash: 'CD'.repeat(32),
			code: 5,
			codespace: 'sdk',
			rawLog: 'insufficient funds',
			height: 77,
			gasWanted: 200,
			gasUsed: 150,
		});
		deps.runTransaction.mockRejectedValueOnce(failure);
		const error = (await executeCosmos(fakeContext({ items: [send] }), deps).catch(
			(e: unknown) => e,
		)) as NodeOperationError;
		expect(error.description).toContain(`Transaction hash: ${'CD'.repeat(32)}`);
		expect(error.description).toContain('Code: 5 (codespace sdk)');
		expect(error.description).toContain('Raw log: insufficient funds');

		deps.runTransaction.mockRejectedValueOnce(failure);
		const [out] = await executeCosmos(fakeContext({ items: [send], continueOnFail: true }), deps);
		expect(out[0].json).toMatchObject({
			txHash: 'CD'.repeat(32),
			code: 5,
			codespace: 'sdk',
			height: 77,
		});
		expect(out[0].json.error).toMatch(/failed with code 5/);
		expect(out[0].pairedItem).toEqual({ item: 0 });
	});

	it('rejects unknown operations', async () => {
		await expect(
			executeCosmos(
				fakeContext({ items: [{ resource: 'bank', operation: 'burn', chain: 'terraClassic' }] }),
				deps,
			),
		).rejects.toThrow(/Unsupported operation "burn"/);
	});
});
