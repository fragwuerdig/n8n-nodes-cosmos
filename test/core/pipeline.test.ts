import { sha256 } from '@cosmjs/crypto';
import type { EncodeObject } from '@cosmjs/proto-signing';
import { BroadcastTxError, TimeoutError, type SignerData } from '@cosmjs/stargate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChainConfigError, resolveChain, type ResolvedChain } from '../../nodes/Cosmos/core/chains';
import { createCw20Cache, Cw20TargetError } from '../../nodes/Cosmos/core/cw20';
import {
	ChainIdMismatchError,
	SequenceMismatchError,
	SimulationError,
	TxFailedError,
} from '../../nodes/Cosmos/core/errors';
import { FeeError, type RestGet, type StdFee } from '../../nodes/Cosmos/core/fees';
import { AllowlistError, LimitError, movementsFromCoins } from '../../nodes/Cosmos/core/limits';
import {
	computeTxHash,
	createCosmjsConnector,
	hasReverseCharge,
	MAX_SEQUENCE_RETRIES,
	parseExpectedSequence,
	resetWalletLocks,
	runTransaction,
	type DeliverResult,
	type PipelineDeps,
	type TxClient,
	type TxEvent,
	type TxRequest,
} from '../../nodes/Cosmos/core/pipeline';
import { emptyWalletSettings, type WalletSettings } from '../../nodes/Cosmos/core/settings';

const SENDER = 'terra1sender0000000000000000000000000000000';
const SENDER_B = 'terra1senderb000000000000000000000000000000';
const RECIPIENT = 'terra1recipient00000000000000000000000000';
const CONTRACT = 'terra1ccxwgew8aup6fysd7eafjzjz6hw89n40h273sgu3pl4lxrajnk5st2hvfh';

const SIM_GAS = 100_000;
// terra2 preset: static gas price 0.015 uluna; gas limit = ceil(100000 × 1.4) = 140000.
const EXPECTED_FEE: StdFee = { amount: [{ denom: 'uluna', amount: '2100' }], gas: '140000' };

function settings(partial: Partial<WalletSettings> = {}): WalletSettings {
	return {
		...emptyWalletSettings(),
		limits: { 'phoenix-1': { uluna: '10000000' }, 'columbus-5': { uluna: '10000000' } },
		feeCaps: { 'phoenix-1': { uluna: '100000' }, 'columbus-5': { uluna: '10000000' } },
		...partial,
	};
}

function sendMsg(amount: string, from = SENDER): EncodeObject {
	return {
		typeUrl: '/cosmos.bank.v1beta1.MsgSend',
		value: { fromAddress: from, toAddress: RECIPIENT, amount: [{ denom: 'uluna', amount }] },
	};
}

function sendRequest(overrides: Partial<TxRequest> = {}): TxRequest {
	const chain = overrides.chain ?? resolveChain('terra2', settings());
	const amount = [{ denom: 'uluna', amount: '1000000' }];
	return {
		chain,
		settings: settings(),
		sender: SENDER,
		messages: [sendMsg('1000000', overrides.sender ?? SENDER)],
		movements: movementsFromCoins(chain.chainId, amount),
		taxableSends: amount,
		isAgentTool: false,
		simulateOnly: false,
		waitForConfirmation: true,
		...overrides,
	};
}

function executeRequest(overrides: Partial<TxRequest> = {}): TxRequest {
	return sendRequest({
		messages: [
			{
				typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
				value: { sender: SENDER, contract: CONTRACT, msg: new Uint8Array(), funds: [] },
			},
		],
		movements: [],
		taxableSends: [],
		cw20CheckContracts: [CONTRACT],
		allowlistContracts: [CONTRACT],
		...overrides,
	});
}

function mismatch(expected: number, got: number): string {
	return `account sequence mismatch, expected ${expected}, got ${got}: incorrect account sequence`;
}

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

/**
 * In-memory chain node. Models the committed sequence (auth query) separately from the
 * CheckTx state sequence (committed + own txs in the mempool), like a Cosmos SDK node:
 * simulation and CheckTx both verify against the CheckTx state.
 */
class FakeChain implements TxClient {
	chainId = 'phoenix-1';
	accountNumber = BigInt(7);
	committedSequence = 10;
	mempool: number[] = [];
	signed: Array<{ sequence: number; bytes: Uint8Array; fee: StdFee; signerData: SignerData }> = [];
	events: TxEvent[] = [
		{ type: 'transfer', attributes: [{ key: 'amount', value: '1000000uluna' }] },
	];
	deliverCode = 0;
	deliverLog = '';
	/** Overrides broadcast behaviour when set (called after CheckTx passed). */
	onBroadcast?: (seq: number) => Promise<void> | void;
	/** Errors thrown by the next simulate calls (FIFO). */
	simulateErrors: Error[] = [];
	/** Errors thrown by the next broadcast calls before CheckTx (FIFO); functions run first. */
	broadcastErrors: Array<Error | (() => Error)> = [];
	cw20Response: unknown = { pair: {} };

	readonly calls = {
		getChainId: vi.fn(),
		getAccountInfo: vi.fn(),
		simulate: vi.fn<(seq: number) => void>(),
		sign: vi.fn(),
		broadcastSync: vi.fn(),
		broadcastAndWait: vi.fn(),
		queryContractSmart: vi.fn(),
	};

	get checkSequence(): number {
		return this.committedSequence + this.mempool.length;
	}

	async getChainId(): Promise<string> {
		this.calls.getChainId();
		return this.chainId;
	}

	async getAccountInfo(address: string) {
		this.calls.getAccountInfo(address);
		return { accountNumber: this.accountNumber, sequence: this.committedSequence };
	}

	async simulate(
		_address: string,
		_messages: readonly EncodeObject[],
		_memo: string,
		sequence: number,
	) {
		this.calls.simulate(sequence);
		const err = this.simulateErrors.shift();
		if (err) throw err;
		if (sequence !== this.checkSequence) {
			throw new Error(`Query failed with (32): ${mismatch(this.checkSequence, sequence)}`);
		}
		return SIM_GAS;
	}

	async sign(
		_address: string,
		_messages: readonly EncodeObject[],
		fee: StdFee,
		memo: string,
		signerData: SignerData,
	): Promise<Uint8Array> {
		this.calls.sign(signerData);
		const bytes = new TextEncoder().encode(
			`tx|${signerData.chainId}|${signerData.accountNumber}|${signerData.sequence}|${JSON.stringify(fee)}|${memo}|${this.signed.length}`,
		);
		this.signed.push({ sequence: signerData.sequence, bytes, fee, signerData });
		return bytes;
	}

	private sequenceOf(tx: Uint8Array): number {
		const entry = this.signed.find((s) => s.bytes === tx);
		if (!entry) throw new Error('unknown tx');
		return entry.sequence;
	}

	private async checkTx(tx: Uint8Array): Promise<number> {
		const err = this.broadcastErrors.shift();
		if (err) throw typeof err === 'function' ? err() : err;
		const seq = this.sequenceOf(tx);
		if (seq !== this.checkSequence) {
			throw new BroadcastTxError(32, 'sdk', mismatch(this.checkSequence, seq));
		}
		this.mempool.push(seq);
		await this.onBroadcast?.(seq);
		return seq;
	}

	async broadcastSync(tx: Uint8Array): Promise<string> {
		this.calls.broadcastSync(tx);
		await this.checkTx(tx);
		return computeTxHash(tx);
	}

	async broadcastAndWait(
		tx: Uint8Array,
		timeoutMs: number,
		pollIntervalMs: number,
	): Promise<DeliverResult> {
		this.calls.broadcastAndWait(tx, timeoutMs, pollIntervalMs);
		await this.checkTx(tx);
		// Include the block.
		this.mempool.shift();
		this.committedSequence += 1;
		return {
			height: 1234,
			code: this.deliverCode,
			transactionHash: computeTxHash(tx),
			events: this.events,
			rawLog: this.deliverLog,
			gasUsed: BigInt(95_000),
			gasWanted: BigInt(140_000),
		};
	}

	async queryContractSmart(contract: string, msg: Record<string, unknown>): Promise<unknown> {
		this.calls.queryContractSmart(contract, msg);
		return this.cw20Response;
	}
}

function depsFor(
	client: TxClient,
	restGet: RestGet = vi.fn<RestGet>(),
): PipelineDeps & {
	connect: ReturnType<typeof vi.fn>;
} {
	const connect = vi.fn(async () => client);
	return { connect, restGet, cw20Cache: createCw20Cache() };
}

beforeEach(() => resetWalletLocks());
afterEach(() => vi.restoreAllMocks());

describe('helpers', () => {
	it('parses the expected sequence from simulate and CheckTx errors', () => {
		expect(parseExpectedSequence(`Query failed with (32): ${mismatch(12, 11)}`)).toBe(12);
		expect(parseExpectedSequence('account sequence mismatch expected 3, got 9')).toBe(3);
		expect(
			parseExpectedSequence('insufficient fees; got: 10uluna required: 20uluna'),
		).toBeUndefined();
	});

	it('computes the tx hash as uppercase hex sha256 of the bytes', () => {
		const bytes = new Uint8Array([1, 2, 3]);
		expect(computeTxHash(bytes)).toBe(Buffer.from(sha256(bytes)).toString('hex').toUpperCase());
		expect(computeTxHash(bytes)).toMatch(/^[0-9A-F]{64}$/);
	});

	it('detects reverse_charge only when the attribute value is "true"', () => {
		const tax = (value: string) => [
			{ type: 'tax_payment', attributes: [{ key: 'reverse_charge', value }] },
		];
		expect(hasReverseCharge(tax('true'))).toBe(true);
		expect(hasReverseCharge(tax('false'))).toBe(false);
		expect(hasReverseCharge([{ type: 'reverse_charge', attributes: [] }])).toBe(false);
		expect(hasReverseCharge([])).toBe(false);
	});
});

describe('runTransaction: checks before the lock', () => {
	it('AE6: simulate-only over the limit fails with the same limit error, without client calls', async () => {
		const chain = new FakeChain();
		const deps = depsFor(chain);
		const over = sendRequest({
			movements: movementsFromCoins('phoenix-1', [{ denom: 'uluna', amount: '10000001' }]),
		});

		const simulated = await runTransaction({ ...over, simulateOnly: true }, deps).catch(
			(e: unknown) => e,
		);
		const real = await runTransaction(over, deps).catch((e: unknown) => e);

		expect(simulated).toBeInstanceOf(LimitError);
		expect((simulated as LimitError).reason).toBe('exceeded');
		expect((simulated as Error).message).toBe((real as Error).message);
		expect(deps.connect).not.toHaveBeenCalled();
	});

	it('rejects a non-allowlisted contract in agent mode before connecting', async () => {
		const deps = depsFor(new FakeChain());
		await expect(
			runTransaction(executeRequest({ isAgentTool: true }), deps),
		).rejects.toBeInstanceOf(AllowlistError);
		expect(deps.connect).not.toHaveBeenCalled();
	});

	it('allowlist does not apply outside agent mode', async () => {
		const chain = new FakeChain();
		const result = await runTransaction(executeRequest(), depsFor(chain));
		expect(result.status).toBe('success');
		expect(chain.calls.queryContractSmart).toHaveBeenCalledWith(CONTRACT, { token_info: {} });
	});

	it('rejects Contract Execute on a CW20 token before limits and without signing (R21)', async () => {
		const chain = new FakeChain();
		chain.cw20Response = { name: 'T', symbol: 'TST', decimals: 6, total_supply: '1' };
		const request = executeRequest({
			// Would also fail the limit check: CW20 detection must come first.
			movements: movementsFromCoins('phoenix-1', [{ denom: 'uatom', amount: '1' }]),
		});
		await expect(runTransaction(request, depsFor(chain))).rejects.toBeInstanceOf(Cw20TargetError);
		expect(chain.calls.getChainId).not.toHaveBeenCalled();
		expect(chain.calls.sign).not.toHaveBeenCalled();
	});

	it('connects only once when CW20 detection already connected', async () => {
		const chain = new FakeChain();
		const deps = depsFor(chain);
		await runTransaction(executeRequest(), deps);
		expect(deps.connect).toHaveBeenCalledTimes(1);
	});
});

describe('runTransaction: happy paths', () => {
	it('simulate only within limits returns gas and fee without signing or broadcasting', async () => {
		const chain = new FakeChain();
		const result = await runTransaction(sendRequest({ simulateOnly: true }), depsFor(chain));

		expect(result).toMatchObject({
			status: 'simulated',
			txHash: null,
			gasUsed: SIM_GAS,
			gasWanted: 140_000,
			fee: EXPECTED_FEE,
			feeBreakdown: { gasLimit: '140000', gasPrice: '0.015', tax: [] },
			chainId: 'phoenix-1',
			sender: SENDER,
			sequence: 10,
		});
		expect(chain.calls.sign).not.toHaveBeenCalled();
		expect(chain.calls.broadcastSync).not.toHaveBeenCalled();
		expect(chain.calls.broadcastAndWait).not.toHaveBeenCalled();

		// A simulation does not reserve the sequence.
		const real = await runTransaction(sendRequest(), depsFor(chain));
		expect(real.sequence).toBe(10);
	});

	it('broadcast + inclusion with code 0 returns success with all result fields', async () => {
		const chain = new FakeChain();
		const result = await runTransaction(sendRequest({ memo: 'hi' }), depsFor(chain));

		const signed = chain.signed[0];
		expect(signed.signerData).toEqual({
			accountNumber: BigInt(7),
			sequence: 10,
			chainId: 'phoenix-1',
		});
		expect(signed.fee).toEqual(EXPECTED_FEE);
		expect(result).toEqual({
			status: 'success',
			txHash: computeTxHash(signed.bytes),
			height: 1234,
			gasWanted: 140_000,
			gasUsed: 95_000,
			fee: EXPECTED_FEE,
			feeBreakdown: {
				gasLimit: '140000',
				gasPrice: '0.015',
				gasAmount: { denom: 'uluna', amount: '2100' },
				tax: [],
			},
			code: 0,
			rawLog: '',
			events: [{ type: 'transfer', attributes: [{ key: 'amount', value: '1000000uluna' }] }],
			reverseCharge: false,
			chainId: 'phoenix-1',
			sender: SENDER,
			sequence: 10,
		});
		expect(chain.calls.broadcastAndWait).toHaveBeenCalledWith(signed.bytes, 60_000, 3_000);
		expect(JSON.parse(JSON.stringify(result))).toEqual(result); // n8n-serializable
	});

	it('passes a custom confirmation timeout and poll interval', async () => {
		const chain = new FakeChain();
		await runTransaction(
			sendRequest({ confirmationTimeoutMs: 5_000, pollIntervalMs: 500 }),
			depsFor(chain),
		);
		expect(chain.calls.broadcastAndWait).toHaveBeenCalledWith(expect.any(Uint8Array), 5_000, 500);
	});

	it('wait off returns submitted with the local hash', async () => {
		const chain = new FakeChain();
		const result = await runTransaction(
			sendRequest({ waitForConfirmation: false }),
			depsFor(chain),
		);
		expect(result.status).toBe('submitted');
		expect(result.txHash).toBe(computeTxHash(chain.signed[0].bytes));
		expect(result.height).toBeNull();
		expect(chain.calls.broadcastAndWait).not.toHaveBeenCalled();
	});

	it('a tax_payment event with reverse_charge=true sets reverseCharge: true', async () => {
		const chain = new FakeChain();
		chain.events = [
			{ type: 'transfer', attributes: [] },
			{ type: 'tax_payment', attributes: [{ key: 'reverse_charge', value: 'true' }] },
		];
		const result = await runTransaction(sendRequest(), depsFor(chain));
		expect(result.reverseCharge).toBe(true);
	});

	it('a tax_payment event with reverse_charge=false keeps reverseCharge: false', async () => {
		const chain = new FakeChain();
		chain.events = [
			{ type: 'tax_payment', attributes: [{ key: 'reverse_charge', value: 'false' }] },
		];
		const result = await runTransaction(sendRequest(), depsFor(chain));
		expect(result.reverseCharge).toBe(false);
	});

	it('Terra Classic: burn tax on bank sends is added to the fee', async () => {
		const chain = new FakeChain();
		chain.chainId = 'columbus-5';
		const restGet = vi.fn<RestGet>(async () => ({
			params: {
				gas_prices: [{ denom: 'uluna', amount: '28.325' }],
				burn_tax_rate: '0.005',
			},
		}));
		const result = await runTransaction(
			sendRequest({ chain: resolveChain('terraClassic', settings()) }),
			depsFor(chain, restGet),
		);
		// gas 140000 × 28.325 = 3965500; tax floor(1000000 × 0.005) = 5000.
		expect(result.fee).toEqual({ amount: [{ denom: 'uluna', amount: '3970500' }], gas: '140000' });
		expect(result.feeBreakdown.tax).toEqual([{ denom: 'uluna', amount: '5000' }]);
	});
});

describe('runTransaction: errors before the broadcast', () => {
	it('rejects when the RPC reports another chain ID, without simulating or signing', async () => {
		const chain = new FakeChain();
		chain.chainId = 'phoenix-1';
		const request = sendRequest({ chain: resolveChain('terraClassic', settings()) });
		const error = await runTransaction(request, depsFor(chain)).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ChainIdMismatchError);
		expect(error).toMatchObject({ expected: 'columbus-5', actual: 'phoenix-1' });
		expect(chain.calls.simulate).not.toHaveBeenCalled();
		expect(chain.calls.sign).not.toHaveBeenCalled();
	});

	it('a non-sequence simulation error becomes SimulationError', async () => {
		const chain = new FakeChain();
		chain.simulateErrors = [new Error('Query failed with (5): insufficient funds')];
		const error = await runTransaction(sendRequest(), depsFor(chain)).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SimulationError);
		expect((error as Error).message).toContain('insufficient funds');
		expect(chain.calls.sign).not.toHaveBeenCalled();
	});

	it('a fee cap violation is rejected before signing', async () => {
		const chain = new FakeChain();
		const request = sendRequest({
			settings: settings({ feeCaps: { 'phoenix-1': { uluna: '2000' } } }),
		});
		await expect(runTransaction(request, depsFor(chain))).rejects.toBeInstanceOf(FeeError);
		expect(chain.calls.sign).not.toHaveBeenCalled();
	});

	it('a CheckTx rejection (code ≠ 0, not sequence) throws TxFailedError and does not use the sequence', async () => {
		const chain = new FakeChain();
		chain.broadcastErrors = [new BroadcastTxError(13, 'sdk', 'insufficient fee')];
		const error = await runTransaction(sendRequest(), depsFor(chain)).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(TxFailedError);
		expect(error).toMatchObject({
			stage: 'checkTx',
			code: 13,
			codespace: 'sdk',
			rawLog: 'insufficient fee',
			txHash: computeTxHash(chain.signed[0].bytes),
		});

		const next = await runTransaction(sendRequest(), depsFor(chain));
		expect(next.sequence).toBe(10);
	});
});

describe('runTransaction: after the broadcast', () => {
	it('included with code 5 throws TxFailedError with rawLog and txHash (R25)', async () => {
		const chain = new FakeChain();
		chain.deliverCode = 5;
		chain.deliverLog = 'failed to execute message; message index: 0: insufficient funds';
		const error = await runTransaction(sendRequest(), depsFor(chain)).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(TxFailedError);
		expect(error).toMatchObject({
			stage: 'deliverTx',
			code: 5,
			rawLog: chain.deliverLog,
			txHash: computeTxHash(chain.signed[0].bytes),
			height: 1234,
			gasUsed: 95_000,
		});
		expect((error as Error).message).toContain(chain.deliverLog);

		// The failed tx consumed its sequence.
		chain.deliverCode = 0;
		const next = await runTransaction(sendRequest(), depsFor(chain));
		expect(next.sequence).toBe(11);
	});

	it('a wait timeout returns pending with the hash, no error', async () => {
		const chain = new FakeChain();
		chain.onBroadcast = () => {
			throw new TimeoutError('not yet found', 'ABC');
		};
		const result = await runTransaction(sendRequest(), depsFor(chain));
		expect(result.status).toBe('pending');
		expect(result.txHash).toBe(computeTxHash(chain.signed[0].bytes));
		expect(result.pendingReason).toMatch(/timeout/i);
	});

	it.each([true, false])(
		'a network error from the broadcast call returns pending with the precomputed hash (wait=%s)',
		async (waitForConfirmation) => {
			const chain = new FakeChain();
			chain.broadcastErrors = [new TypeError('fetch failed')];
			const result = await runTransaction(sendRequest({ waitForConfirmation }), depsFor(chain));

			expect(result.status).toBe('pending');
			const bytes = chain.signed[0].bytes;
			expect(result.txHash).toBe(Buffer.from(sha256(bytes)).toString('hex').toUpperCase());
			expect(result.pendingReason).toBeDefined();
		},
	);

	it('an error while polling for inclusion (e.g. no tx index) returns pending', async () => {
		const chain = new FakeChain();
		chain.onBroadcast = () => {
			throw new Error('Request failed with status code 500');
		};
		const result = await runTransaction(sendRequest(), depsFor(chain));
		expect(result.status).toBe('pending');
	});

	it('after a pending tx that never reached the mempool, the next tx recovers via "expected N"', async () => {
		const chain = new FakeChain();
		chain.broadcastErrors = [new Error('socket hang up')];
		const first = await runTransaction(sendRequest({ waitForConfirmation: false }), depsFor(chain));
		expect(first).toMatchObject({ status: 'pending', sequence: 10 });

		// Local sequence says 11, but the chain still expects 10.
		const second = await runTransaction(
			sendRequest({ waitForConfirmation: false }),
			depsFor(chain),
		);
		expect(second).toMatchObject({ status: 'submitted', sequence: 10 });
		expect(chain.calls.simulate.mock.calls.map(([s]) => s)).toEqual([10, 11, 10]);
	});
});

describe('runTransaction: sequence management', () => {
	it('three bank sends with wait off use N, N+1, N+2 without mismatch', async () => {
		const chain = new FakeChain();
		const deps = depsFor(chain);
		const results = [];
		for (let i = 0; i < 3; i++) {
			results.push(await runTransaction(sendRequest({ waitForConfirmation: false }), deps));
		}
		expect(results.map((r) => r.status)).toEqual(['submitted', 'submitted', 'submitted']);
		expect(chain.signed.map((s) => s.sequence)).toEqual([10, 11, 12]);
		expect(chain.calls.simulate.mock.calls.map(([s]) => s)).toEqual([10, 11, 12]);
		expect(chain.mempool).toEqual([10, 11, 12]);
		expect(new Set(results.map((r) => r.txHash)).size).toBe(3);
	});

	it('uses the chain sequence when it is ahead of the local one (external sends)', async () => {
		const chain = new FakeChain();
		await runTransaction(sendRequest(), depsFor(chain)); // local 10, committed 11
		chain.committedSequence = 20;
		const result = await runTransaction(sendRequest(), depsFor(chain));
		expect(result.sequence).toBe(20);
	});

	it('a mismatch "expected 12" in simulation retries with 12 and succeeds', async () => {
		const chain = new FakeChain();
		chain.simulateErrors = [new Error(`Query failed with (32): ${mismatch(12, 10)}`)];
		chain.committedSequence = 10;
		chain.mempool = [10, 11]; // another process' txs: CheckTx state expects 12
		const result = await runTransaction(
			sendRequest({ waitForConfirmation: false }),
			depsFor(chain),
		);
		expect(result).toMatchObject({ status: 'submitted', sequence: 12 });
		expect(chain.calls.simulate.mock.calls.map(([s]) => s)).toEqual([10, 12]);
		expect(chain.calls.sign).toHaveBeenCalledTimes(1);
		expect(chain.signed[0].signerData.sequence).toBe(12);
	});

	it('a mismatch in CheckTx re-simulates, re-signs with the expected sequence and succeeds', async () => {
		const chain = new FakeChain();
		// Simulation passes with 10, but by the time of CheckTx another process used 10–13.
		chain.broadcastErrors = [
			() => {
				chain.committedSequence = 14;
				return new BroadcastTxError(32, 'sdk', mismatch(14, 10));
			},
		];
		const result = await runTransaction(
			sendRequest({ waitForConfirmation: false }),
			depsFor(chain),
		);
		expect(result).toMatchObject({ status: 'submitted', sequence: 14 });
		expect(chain.calls.simulate.mock.calls.map(([s]) => s)).toEqual([10, 14]);
		expect(chain.signed.map((s) => s.sequence)).toEqual([10, 14]);
		expect(result.txHash).toBe(computeTxHash(chain.signed[1].bytes));
	});

	it(`four mismatches in a row fail after ${MAX_SEQUENCE_RETRIES} retries`, async () => {
		const chain = new FakeChain();
		chain.simulateErrors = [9, 8, 7, 6].map(
			(n) => new Error(`Query failed with (32): ${mismatch(n + 10, 10)}`),
		);
		const error = await runTransaction(sendRequest(), depsFor(chain)).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SequenceMismatchError);
		expect(error).toMatchObject({ attempts: 4, lastExpected: 16 });
		expect(chain.calls.simulate).toHaveBeenCalledTimes(4);
		expect(chain.calls.sign).not.toHaveBeenCalled();
	});

	it('three mismatches followed by success still succeeds', async () => {
		const chain = new FakeChain();
		chain.simulateErrors = [1, 2, 3].map((n) => new Error(mismatch(10, 10 + n)));
		const result = await runTransaction(sendRequest(), depsFor(chain));
		expect(result.status).toBe('success');
		expect(chain.calls.simulate).toHaveBeenCalledTimes(4);
	});
});

describe('runTransaction: wallet lock', () => {
	it('serializes two concurrent runs for the same wallet', async () => {
		const chain = new FakeChain();
		const gate = deferred<void>();
		let broadcasts = 0;
		chain.onBroadcast = async () => {
			broadcasts++;
			if (broadcasts === 1) await gate.promise;
		};
		const deps = depsFor(chain);

		const first = runTransaction(sendRequest(), deps);
		const second = runTransaction(sendRequest(), deps);
		await vi.waitFor(() => expect(broadcasts).toBe(1));
		// Second run waits for the lock: it has not even checked the chain ID yet.
		await new Promise((r) => setImmediate(r));
		expect(chain.calls.getChainId).toHaveBeenCalledTimes(1);
		expect(chain.calls.simulate).toHaveBeenCalledTimes(1);

		gate.resolve();
		const [a, b] = await Promise.all([first, second]);
		expect([a.sequence, b.sequence]).toEqual([10, 11]);
		expect(a.status).toBe('success');
		expect(b.status).toBe('success');
	});

	it('runs two different wallets in parallel', async () => {
		const chainA = new FakeChain();
		const chainB = new FakeChain();
		const gate = deferred<void>();
		chainA.onBroadcast = () => gate.promise;
		chainB.onBroadcast = () => gate.promise;

		const a = runTransaction(sendRequest(), depsFor(chainA));
		const b = runTransaction(sendRequest({ sender: SENDER_B }), depsFor(chainB));
		// Both reach the broadcast while the other one is still waiting for its block.
		await vi.waitFor(() => {
			expect(chainA.calls.broadcastAndWait).toHaveBeenCalledTimes(1);
			expect(chainB.calls.broadcastAndWait).toHaveBeenCalledTimes(1);
		});
		gate.resolve();
		await expect(Promise.all([a, b])).resolves.toHaveLength(2);
	});

	it('the same address on different chains uses separate locks', async () => {
		const terra2 = new FakeChain();
		const classic = new FakeChain();
		classic.chainId = 'columbus-5';
		const gate = deferred<void>();
		terra2.onBroadcast = () => gate.promise;
		const restGet = vi.fn<RestGet>(async () => ({
			params: { gas_prices: [{ denom: 'uluna', amount: '28.325' }], burn_tax_rate: '0' },
		}));

		const a = runTransaction(sendRequest(), depsFor(terra2));
		const b = runTransaction(
			sendRequest({ chain: resolveChain('terraClassic', settings()) }),
			depsFor(classic, restGet),
		);
		await expect(b).resolves.toMatchObject({ status: 'success' });
		gate.resolve();
		await a;
	});

	it('releases the lock when a step before the broadcast throws', async () => {
		const chain = new FakeChain();
		chain.simulateErrors = [new Error('boom')];
		const deps = depsFor(chain);
		await expect(runTransaction(sendRequest(), deps)).rejects.toBeInstanceOf(SimulationError);
		await expect(runTransaction(sendRequest(), deps)).resolves.toMatchObject({ status: 'success' });
	});

	it('releases the lock when connecting fails', async () => {
		const chain = new FakeChain();
		const deps = depsFor(chain);
		deps.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
		await expect(runTransaction(sendRequest(), deps)).rejects.toThrow('ECONNREFUSED');
		await expect(runTransaction(sendRequest(), deps)).resolves.toMatchObject({ status: 'success' });
	});

	it('releases the lock after a deliver failure', async () => {
		const chain = new FakeChain();
		chain.deliverCode = 5;
		const deps = depsFor(chain);
		await expect(runTransaction(sendRequest(), deps)).rejects.toBeInstanceOf(TxFailedError);
		chain.deliverCode = 0;
		await expect(runTransaction(sendRequest(), deps)).resolves.toMatchObject({ status: 'success' });
	});
});

describe('createCosmjsConnector', () => {
	it('validates endpoints before any network use', async () => {
		const chain: ResolvedChain = {
			...resolveChain('terra2', settings()),
			rpc: 'https://127.0.0.1:26657',
			rest: 'https://127.0.0.1:1317',
		};
		const connector = createCosmjsConnector({
			chain,
			settings: { allowPrivateEndpoints: false },
			signer: {
				getAccounts: async () => [],
				signDirect: async () => Promise.reject(new Error('no')),
			},
		});
		await expect(connector.connect()).rejects.toBeInstanceOf(ChainConfigError);
		// A failed connect is not cached.
		await expect(connector.connect()).rejects.toBeInstanceOf(ChainConfigError);
		connector.disconnect();
	});
});
