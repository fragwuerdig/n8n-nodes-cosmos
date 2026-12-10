import { beforeEach, describe, expect, it } from 'vitest';

import { executeCosmos } from '../../nodes/Cosmos/actions';
import { TxFailedError } from '../../nodes/Cosmos/core/errors';
import {
	CONTRACT,
	CREDENTIAL,
	CW20,
	decodeMsg,
	fakeContext,
	fakeDeps,
	lastRequest,
	OSMO_ADDRESS,
	RECIPIENT,
	SENDER,
	type FakeDeps,
	txResult,
	type Params,
} from './helpers';

const bankSend = (overrides: Params = {}): Params => ({
	resource: 'bank',
	operation: 'send',
	chain: 'terraClassic',
	recipient: RECIPIENT,
	denom: 'uluna',
	amount: '1000000',
	simulateOnly: false,
	options: {},
	...overrides,
});

let deps: FakeDeps;
beforeEach(() => {
	deps = fakeDeps();
});

async function run(
	items: Params[],
	extra: Parameters<typeof fakeContext>[0] extends infer O ? Partial<O> : never = {},
) {
	return executeCosmos(fakeContext({ items, ...extra }), deps);
}

describe('Bank Send', () => {
	it('builds a MsgSend and passes the movement and taxable send to the pipeline', async () => {
		const [out] = await run([bankSend()]);
		const request = lastRequest(deps);
		expect(request.chain.chainId).toBe('columbus-5');
		expect(request.sender).toBe(SENDER);
		expect(request.messages).toEqual([
			{
				typeUrl: '/cosmos.bank.v1beta1.MsgSend',
				value: {
					fromAddress: SENDER,
					toAddress: RECIPIENT,
					amount: [{ denom: 'uluna', amount: '1000000' }],
				},
			},
		]);
		expect(request.movements).toEqual([
			{ chainId: 'columbus-5', token: 'uluna', amount: '1000000' },
		]);
		expect(request.taxableSends).toEqual([{ denom: 'uluna', amount: '1000000' }]);
		expect(request.cw20CheckContracts).toBeUndefined();
		expect(request.allowlistContracts).toBeUndefined();
		expect(request.isAgentTool).toBe(false);
		expect(out).toHaveLength(1);
		expect(out[0].json.status).toBe('success');
		expect(out[0].pairedItem).toEqual({ item: 0 });
	});

	it('passes defaults and options (simulate only, memo, gas, wait, timeout) to the pipeline', async () => {
		await run([bankSend()]);
		expect(lastRequest(deps)).toMatchObject({
			simulateOnly: false,
			memo: '',
			gasMultiplier: 1.4,
			surcharge: 1.5,
			waitForConfirmation: true,
			confirmationTimeoutMs: 60000,
		});

		await run([
			bankSend({
				simulateOnly: true,
				options: {
					memo: 'hello',
					gasMultiplier: 2,
					gasPriceSurcharge: 1.2,
					waitForConfirmation: false,
					confirmationTimeout: 30,
				},
			}),
		]);
		expect(lastRequest(deps)).toMatchObject({
			simulateOnly: true,
			memo: 'hello',
			gasMultiplier: 2,
			surcharge: 1.2,
			waitForConfirmation: false,
			confirmationTimeoutMs: 30000,
		});
	});

	it.each(['1.5', 'abc', '-1', '1e6', '', '0', ' 1 000'])(
		'rejects amount %j before any network call (R17)',
		async (amount) => {
			await expect(run([bankSend({ amount })])).rejects.toThrow(/Amount/);
			expect(deps.runTransaction).not.toHaveBeenCalled();
			expect(deps.connect).not.toHaveBeenCalled();
		},
	);

	it('rejects a recipient with the wrong prefix for the chain', async () => {
		await expect(run([bankSend({ recipient: OSMO_ADDRESS })])).rejects.toThrow(
			/"Recipient" has the prefix "osmo", but Terra Classic addresses start with "terra"/,
		);
		expect(deps.runTransaction).not.toHaveBeenCalled();
	});

	it('rejects an invalid bech32 recipient and an invalid denom', async () => {
		await expect(run([bankSend({ recipient: 'terra1notanaddress' })])).rejects.toThrow(
			/not a valid bech32 address/,
		);
		await expect(run([bankSend({ denom: '1x' })])).rejects.toThrow(/"Denom"/);
		expect(deps.runTransaction).not.toHaveBeenCalled();
	});

	it('rejects out-of-range options', async () => {
		await expect(run([bankSend({ options: { gasMultiplier: 5 } })])).rejects.toThrow(
			/Gas Multiplier/,
		);
		await expect(run([bankSend({ options: { gasPriceSurcharge: 10 } })])).rejects.toThrow(
			/Gas Price Surcharge/,
		);
		expect(deps.runTransaction).not.toHaveBeenCalled();
	});

	it('requires the credential', async () => {
		await expect(run([bankSend()], { credential: null })).rejects.toThrow(
			/"Send native tokens" needs a Cosmos Wallet credential/,
		);
	});

	it('blocks writes when a credential JSON field is invalid (fail closed)', async () => {
		await expect(
			run([bankSend()], { credential: { ...CREDENTIAL, limits: '{not json' } }),
		).rejects.toThrow(/Limits/);
		expect(deps.runTransaction).not.toHaveBeenCalled();
	});
});

describe('CW20 Send', () => {
	it('builds a transfer on the token contract; the movement is on the CW20 address', async () => {
		await run([
			{
				resource: 'cw20',
				operation: 'send',
				chain: 'terraClassic',
				cw20Contract: CW20,
				recipient: RECIPIENT,
				amount: '2500',
				simulateOnly: false,
				options: {},
			},
		]);
		const request = lastRequest(deps);
		expect(request.messages).toHaveLength(1);
		const [message] = request.messages;
		expect(message.typeUrl).toBe('/cosmwasm.wasm.v1.MsgExecuteContract');
		expect(message.value.sender).toBe(SENDER);
		expect(message.value.contract).toBe(CW20);
		expect(message.value.funds).toEqual([]);
		expect(message.value.msg).toBeInstanceOf(Uint8Array);
		expect(decodeMsg(message.value.msg)).toEqual({
			transfer: { recipient: RECIPIENT, amount: '2500' },
		});
		expect(request.movements).toEqual([{ chainId: 'columbus-5', token: CW20, amount: '2500' }]);
		expect(request.taxableSends).toBeUndefined();
		expect(request.allowlistContracts).toBeUndefined();
		expect(request.cw20CheckContracts).toBeUndefined();
	});
});

describe('Contract Execute', () => {
	const execute = (overrides: Params = {}): Params => ({
		resource: 'contract',
		operation: 'execute',
		chain: 'terraClassic',
		contract: CONTRACT,
		message: '{"claim": {}}',
		funds: '[{"denom": "uusd", "amount": "5"}, {"denom": "uluna", "amount": "100"}]',
		simulateOnly: true,
		options: {},
		...overrides,
	});

	it('passes funds as movements and requests CW20 detection and the allowlist check', async () => {
		await run([execute()]);
		const request = lastRequest(deps);
		const [message] = request.messages;
		expect(message.value.contract).toBe(CONTRACT);
		expect(decodeMsg(message.value.msg)).toEqual({ claim: {} });
		// sorted by denom, as the chain requires
		expect(message.value.funds).toEqual([
			{ denom: 'uluna', amount: '100' },
			{ denom: 'uusd', amount: '5' },
		]);
		expect(request.movements).toEqual([
			{ chainId: 'columbus-5', token: 'uluna', amount: '100' },
			{ chainId: 'columbus-5', token: 'uusd', amount: '5' },
		]);
		expect(request.cw20CheckContracts).toEqual([CONTRACT]);
		expect(request.allowlistContracts).toEqual([CONTRACT]);
		expect(request.taxableSends).toBeUndefined();
		expect(request.simulateOnly).toBe(true);
	});

	it('without funds produces no movements; message objects from expressions are accepted', async () => {
		await run([execute({ funds: '[]', message: { claim: {} } })]);
		const request = lastRequest(deps);
		expect(request.movements).toEqual([]);
		expect(request.messages[0].value.funds).toEqual([]);
	});

	it('sums duplicate fund denoms', async () => {
		await run([
			execute({ funds: '[{"denom":"uluna","amount":"60"},{"denom":"uluna","amount":"60"}]' }),
		]);
		expect(lastRequest(deps).movements).toEqual([
			{ chainId: 'columbus-5', token: 'uluna', amount: '120' },
		]);
	});

	it('reports invalid JSON in the message with the field name before any network call', async () => {
		await expect(run([execute({ message: '{"claim": ' })])).rejects.toThrow(
			/Invalid JSON in "Message"/,
		);
		await expect(run([execute({ message: '[1]' })])).rejects.toThrow(
			/"Message" must be a JSON object/,
		);
		await expect(run([execute({ funds: '{"denom":"uluna"}' })])).rejects.toThrow(
			/"Funds" must be a JSON array/,
		);
		await expect(run([execute({ funds: '[{"denom":"uluna","amount":"1.5"}]' })])).rejects.toThrow(
			/"Funds\[0\]\.amount"/,
		);
		expect(deps.runTransaction).not.toHaveBeenCalled();
		expect(deps.connect).not.toHaveBeenCalled();
		expect(deps.connectReaderMock).not.toHaveBeenCalled();
	});

	it('rejects a contract address with the wrong prefix', async () => {
		await expect(run([execute({ contract: OSMO_ADDRESS })])).rejects.toThrow(
			/"Contract" has the prefix "osmo"/,
		);
	});
});

describe('Contract Execute with CW20', () => {
	it('builds send with a base64 hook message on the token contract', async () => {
		await run([
			{
				resource: 'contract',
				operation: 'executeWithCw20',
				chain: 'terraClassic',
				cw20Contract: CW20,
				contract: CONTRACT,
				amount: '777',
				hookMessage: '{"swap": {"max_spread": "0.01"}}',
				simulateOnly: false,
				options: {},
			},
		]);
		const request = lastRequest(deps);
		const [message] = request.messages;
		expect(message.typeUrl).toBe('/cosmwasm.wasm.v1.MsgExecuteContract');
		expect(message.value.contract).toBe(CW20);
		expect(message.value.funds).toEqual([]);
		const body = decodeMsg(message.value.msg) as {
			send: { contract: string; amount: string; msg: string };
		};
		expect(body.send.contract).toBe(CONTRACT);
		expect(body.send.amount).toBe('777');
		expect(JSON.parse(Buffer.from(body.send.msg, 'base64').toString('utf8'))).toEqual({
			swap: { max_spread: '0.01' },
		});
		expect(request.movements).toEqual([{ chainId: 'columbus-5', token: CW20, amount: '777' }]);
		// The allowlist covers the destination contract; no CW20 detection on the token itself.
		expect(request.allowlistContracts).toEqual([CONTRACT]);
		expect(request.cw20CheckContracts).toBeUndefined();
	});

	it('reports invalid hook JSON with the field name', async () => {
		await expect(
			run([
				{
					resource: 'contract',
					operation: 'executeWithCw20',
					chain: 'terraClassic',
					cw20Contract: CW20,
					contract: CONTRACT,
					amount: '1',
					hookMessage: 'nope',
					simulateOnly: false,
					options: {},
				},
			]),
		).rejects.toThrow(/Invalid JSON in "Hook Message"/);
		expect(deps.runTransaction).not.toHaveBeenCalled();
	});
});

describe('Tool mode', () => {
	const execute: Params = {
		resource: 'contract',
		operation: 'execute',
		chain: 'terraClassic',
		contract: CONTRACT,
		message: '{"claim": {}}',
		funds: '[]',
		simulateOnly: false,
		options: {},
	};

	it('passes isAgentTool=true when running as the tool variant of the node', async () => {
		await run([execute], { nodeType: 'n8n-nodes-cosmos.cosmosTool' });
		expect(lastRequest(deps).isAgentTool).toBe(true);
	});

	it('passes isAgentTool=true when the context reports a tool execution', async () => {
		await run([execute], { isToolExecution: () => true });
		expect(lastRequest(deps).isAgentTool).toBe(true);
	});

	it('passes isAgentTool=false in normal workflow runs', async () => {
		await run([execute], { isToolExecution: () => false });
		expect(lastRequest(deps).isAgentTool).toBe(false);
	});
});

describe('Sequential items and continue on fail', () => {
	it('processes three Bank Send items; item 2 fails and item 3 still runs', async () => {
		const [out] = await run(
			[bankSend({ amount: '1' }), bankSend({ amount: '1.5' }), bankSend({ amount: '3' })],
			{ continueOnFail: true },
		);
		expect(out).toHaveLength(3);
		expect(out.map((o) => o.pairedItem)).toEqual([{ item: 0 }, { item: 1 }, { item: 2 }]);
		expect(out[0].json.status).toBe('success');
		expect(out[1].json.error).toMatch(/"Amount" must be a whole number/);
		expect(out[2].json.status).toBe('success');
		expect(deps.runTransaction.mock.calls.map(([r]) => r.movements[0].amount)).toEqual(['1', '3']);
	});

	it('does not fail the node after an earlier item was broadcast (Retry On Fail safety)', async () => {
		deps.runTransaction.mockResolvedValueOnce(txResult({ status: 'success' }));
		deps.runTransaction.mockRejectedValueOnce(new Error('simulation failed: out of gas'));
		const [out] = await run([bankSend(), bankSend(), bankSend()], { continueOnFail: false });
		expect(out).toHaveLength(3);
		expect(out.map((o) => o.pairedItem)).toEqual([{ item: 0 }, { item: 1 }, { item: 2 }]);
		expect(out[0].json.status).toBe('success');
		expect(out[1].json.error).toMatch(/out of gas/);
		expect(out[1].json.status).toBeUndefined();
		expect(out[2].json.status).toBe('success');
		expect(deps.runTransaction).toHaveBeenCalledTimes(3);
	});

	it.each(['pending', 'submitted'] as const)(
		'treats status %s as broadcast for later items',
		async (status) => {
			deps.runTransaction.mockResolvedValueOnce(txResult({ status }));
			const [out] = await run([bankSend(), bankSend({ amount: '1.5' })]);
			expect(out[0].json.status).toBe(status);
			expect(out[1].json.error).toMatch(/"Amount" must be a whole number/);
		},
	);

	it('treats a TxFailedError as broadcast: later errors become error items', async () => {
		deps.runTransaction.mockRejectedValueOnce(
			new TxFailedError('checkTx', { txHash: 'EF'.repeat(32), code: 13, rawLog: 'fee' }),
		);
		// The failing item itself still throws (nothing was broadcast before it).
		await expect(run([bankSend()])).rejects.toThrow(/code 13/);

		deps.runTransaction.mockResolvedValueOnce(txResult());
		deps.runTransaction.mockRejectedValueOnce(
			new TxFailedError('deliverTx', { txHash: 'EF'.repeat(32), code: 5, height: 9 }),
		);
		deps.runTransaction.mockRejectedValueOnce(new Error('boom'));
		const [out] = await run([bankSend(), bankSend(), bankSend()]);
		expect(out[1].json).toMatchObject({ txHash: 'EF'.repeat(32), code: 5, height: 9 });
		expect(out[1].json.description).toMatch(/fee was charged/);
		expect(out[2].json.error).toBe('boom');
	});

	it('simulations do not count as broadcast', async () => {
		deps.runTransaction.mockResolvedValueOnce(txResult({ status: 'simulated', txHash: null }));
		await expect(run([bankSend(), bankSend({ amount: '1.5' })])).rejects.toThrow(
			/"Amount" must be a whole number/,
		);
	});

	it('still throws when an item fails before any broadcast (no Continue On Fail)', async () => {
		deps.runTransaction.mockRejectedValueOnce(new Error('connection refused'));
		await expect(
			run([bankSend(), bankSend(), bankSend()], { continueOnFail: false }),
		).rejects.toThrow(/connection refused/);
		expect(deps.runTransaction).toHaveBeenCalledTimes(1);
	});

	it('runs items one after another (no overlap)', async () => {
		let active = 0;
		let maxActive = 0;
		deps.runTransaction.mockImplementation(async (request) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((resolve) => setTimeout(resolve, 5));
			active--;
			return { ...(await fakeDeps().runTransaction(request)) };
		});
		const [out] = await run([bankSend(), bankSend(), bankSend()]);
		expect(out).toHaveLength(3);
		expect(maxActive).toBe(1);
	});

	it('reuses one connector per chain and wallet and disconnects at the end', async () => {
		await run([bankSend(), bankSend()]);
		expect(deps.createConnector).toHaveBeenCalledTimes(1);
		const connector = (
			deps.createConnector as unknown as {
				mock: { results: Array<{ value: { disconnect: { mock: { calls: unknown[] } } } }> };
			}
		).mock.results[0].value;
		expect(connector.disconnect.mock.calls).toHaveLength(1);
	});
});
