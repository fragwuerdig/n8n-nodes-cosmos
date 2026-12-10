import { describe, expect, it, vi } from 'vitest';

import { resolveChain, type ResolvedChain } from '../../nodes/Cosmos/core/chains';
import {
	checkFeeCaps,
	computeBurnTax,
	computeFee,
	FeeError,
	type ComputeFeeInput,
	type RestGet,
} from '../../nodes/Cosmos/core/fees';
import { emptyWalletSettings, type AmountMap } from '../../nodes/Cosmos/core/settings';

// Real response shapes captured from publicnode on 2026-12-10 (gas_prices list shortened).
const TERRA_TAX_PARAMS = {
	params: {
		gas_prices: [
			{ denom: 'uaud', amount: '0.950000000000000000' },
			{ denom: 'ukrw', amount: '850.000000000000000000' },
			{ denom: 'uluna', amount: '28.325000000000000000' },
			{ denom: 'usdr', amount: '0.524690000000000000' },
			{ denom: 'uusd', amount: '0.750000000000000000' },
		],
		burn_tax_rate: '0.015000000000000000',
	},
};
const OSMOSIS_BASE_FEE = { base_fee: '0.030000000000000000' };
const COSMOS_FEEMARKET = { price: { denom: 'uatom', amount: '0.005000000000000000' } };

const BIG_CAP = '1000000000000';
const CAPS: AmountMap = {
	'columbus-5': { uluna: BIG_CAP, uusd: BIG_CAP, ukrw: BIG_CAP },
	'phoenix-1': { uluna: BIG_CAP },
	'osmosis-1': { uosmo: BIG_CAP },
	'cosmoshub-4': { uatom: BIG_CAP },
	'my-chain-1': { ufoo: BIG_CAP },
};

function chain(key: string): ResolvedChain {
	const settings = emptyWalletSettings();
	settings.customChains = [
		{
			chainId: 'my-chain-1',
			name: 'Custom',
			prefix: 'foo',
			coinType: 118,
			feeDenom: 'ufoo',
			gasPrice: '0.0025',
			gasPriceSource: 'static',
			rpc: 'https://rpc.example.com',
			rest: 'https://lcd.example.com/',
		},
	];
	return resolveChain(key, settings);
}

/** RestGet that serves fixtures by path suffix and records requested URLs. */
function restStub(routes: Record<string, unknown>) {
	return vi.fn<RestGet>(async (url) => {
		for (const [suffix, body] of Object.entries(routes)) {
			if (url.endsWith(suffix)) return body;
		}
		throw new Error(`unexpected URL ${url}`);
	});
}

const terraRest = () => restStub({ '/terra/tax/v1beta1/params': TERRA_TAX_PARAMS });

function input(
	overrides: Partial<ComputeFeeInput> & Pick<ComputeFeeInput, 'chain'>,
): ComputeFeeInput {
	return {
		simulatedGas: 100000,
		settings: { feeCaps: CAPS },
		restGet: vi.fn<RestGet>(async () => {
			throw new Error('no REST expected');
		}),
		...overrides,
	};
}

async function expectFeeError(p: Promise<unknown>, code: FeeError['code'], re: RegExp) {
	const err = await p.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(FeeError);
	expect((err as FeeError).code).toBe(code);
	expect((err as FeeError).message).toMatch(re);
}

describe('computeFee — Terra Classic', () => {
	it('adds gas part and burn tax in uluna, without surcharge', async () => {
		const restGet = terraRest();
		const result = await computeFee(
			input({
				chain: chain('terraClassic'),
				gasMultiplier: 1.4,
				taxableSends: [{ denom: 'uluna', amount: '1000000' }],
				restGet,
			}),
		);
		// ceil(140000 × 28.325) = 3965500 exactly; tax = floor(1000000 × 0.015) = 15000
		expect(result.fee).toEqual({ amount: [{ denom: 'uluna', amount: '3980500' }], gas: '140000' });
		expect(result.breakdown).toEqual({
			gasLimit: '140000',
			gasPrice: '28.325',
			gasAmount: { denom: 'uluna', amount: '3965500' },
			tax: [{ denom: 'uluna', amount: '15000' }],
		});
		expect(restGet).toHaveBeenCalledWith(
			'https://terra-classic-lcd.publicnode.com/terra/tax/v1beta1/params',
		);
	});

	it('ignores a surcharge on Terra Classic', async () => {
		const result = await computeFee(
			input({ chain: chain('terraClassic'), surcharge: 5, restGet: terraRest() }),
		);
		expect(result.breakdown.gasPrice).toBe('28.325');
	});

	it('produces two coins for a uusd send (gas in uluna, tax in uusd)', async () => {
		const result = await computeFee(
			input({
				chain: chain('terraClassic'),
				taxableSends: [{ denom: 'uusd', amount: '2000000' }],
				restGet: terraRest(),
			}),
		);
		expect(result.fee.amount).toEqual([
			{ denom: 'uluna', amount: '3965500' },
			{ denom: 'uusd', amount: '30000' },
		]);
		expect(result.breakdown.tax).toEqual([{ denom: 'uusd', amount: '30000' }]);
	});

	it('does not tax ibc/ denoms', async () => {
		const result = await computeFee(
			input({
				chain: chain('terraClassic'),
				taxableSends: [
					{
						denom: 'ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2',
						amount: '1000000',
					},
				],
				restGet: terraRest(),
			}),
		);
		expect(result.breakdown.tax).toEqual([]);
		expect(result.fee.amount).toEqual([{ denom: 'uluna', amount: '3965500' }]);
	});

	it('does not tax contract execute funds (caller passes no taxable sends)', async () => {
		// Assumption pending testnet confirmation: MsgExecuteContract funds are untaxed.
		const result = await computeFee(input({ chain: chain('terraClassic'), restGet: terraRest() }));
		expect(result.breakdown.tax).toEqual([]);
	});

	it('rounds the gas fee up', async () => {
		// gasLimit = ceil(100001 × 1.4) = ceil(140001.4) = 140002; 140002 × 28.325 = 3965556.65 → 3965557
		const result = await computeFee(
			input({ chain: chain('terraClassic'), simulatedGas: 100001, restGet: terraRest() }),
		);
		expect(result.breakdown.gasLimit).toBe('140002');
		expect(result.breakdown.gasAmount.amount).toBe('3965557');
	});

	it('fails without fallback when the tax params request times out', async () => {
		const restGet = vi.fn<RestGet>(async () => {
			throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
		});
		await expectFeeError(
			computeFee(input({ chain: chain('terraClassic'), restGet })),
			'unavailable',
			/Fee could not be determined for columbus-5.*timeout/,
		);
	});

	it.each([
		['non-object body', 'oops'],
		['missing params', {}],
		['gas_prices not an array', { params: { gas_prices: {}, burn_tax_rate: '0.015' } }],
		[
			'no fee denom price',
			{ params: { gas_prices: [{ denom: 'uusd', amount: '0.75' }], burn_tax_rate: '0.015' } },
		],
		[
			'duplicate fee denom price',
			{
				params: {
					gas_prices: [
						{ denom: 'uluna', amount: '28.325' },
						{ denom: 'uluna', amount: '1' },
					],
					burn_tax_rate: '0.015',
				},
			},
		],
		[
			'numeric price',
			{ params: { gas_prices: [{ denom: 'uluna', amount: 28.325 }], burn_tax_rate: '0.015' } },
		],
		[
			'negative price',
			{ params: { gas_prices: [{ denom: 'uluna', amount: '-1' }], burn_tax_rate: '0.015' } },
		],
		['missing burn_tax_rate', { params: { gas_prices: [{ denom: 'uluna', amount: '28.325' }] } }],
		[
			'burn_tax_rate > 1',
			{ params: { gas_prices: [{ denom: 'uluna', amount: '28.325' }], burn_tax_rate: '1.5' } },
		],
		[
			'too many decimals',
			{
				params: {
					gas_prices: [{ denom: 'uluna', amount: '1.0000000000000000001' }],
					burn_tax_rate: '0.015',
				},
			},
		],
	])('rejects an invalid tax params response: %s', async (_name, body) => {
		await expectFeeError(
			computeFee(input({ chain: chain('terraClassic'), restGet: async () => body })),
			'unavailable',
			/Fee could not be determined/,
		);
	});
});

describe('computeFee — Osmosis and Cosmos Hub', () => {
	it('multiplies the Osmosis EIP-1559 base fee by the surcharge', async () => {
		const restGet = restStub({ '/osmosis/txfees/v1beta1/cur_eip_base_fee': OSMOSIS_BASE_FEE });
		const result = await computeFee(input({ chain: chain('osmosis'), surcharge: 1.5, restGet }));
		expect(result.breakdown.gasPrice).toBe('0.045');
		// 140000 × 0.045 = 6300
		expect(result.fee).toEqual({ amount: [{ denom: 'uosmo', amount: '6300' }], gas: '140000' });
		expect(restGet).toHaveBeenCalledWith(
			'https://osmosis-rest.publicnode.com/osmosis/txfees/v1beta1/cur_eip_base_fee',
		);
	});

	it('uses surcharge 1.5 by default', async () => {
		const restGet = restStub({ '/cur_eip_base_fee': OSMOSIS_BASE_FEE });
		const result = await computeFee(input({ chain: chain('osmosis'), restGet }));
		expect(result.breakdown.gasPrice).toBe('0.045');
	});

	it('ignores taxable sends outside Terra Classic', async () => {
		const restGet = restStub({ '/cur_eip_base_fee': OSMOSIS_BASE_FEE });
		const result = await computeFee(
			input({
				chain: chain('osmosis'),
				taxableSends: [{ denom: 'uosmo', amount: '1000000' }],
				restGet,
			}),
		);
		expect(result.breakdown.tax).toEqual([]);
	});

	it('reads the Cosmos Hub feemarket price and applies the surcharge', async () => {
		const restGet = restStub({ '/feemarket/v1/gas_price/uatom': COSMOS_FEEMARKET });
		const result = await computeFee(
			input({ chain: chain('cosmosHub'), simulatedGas: 123457, surcharge: 2, restGet }),
		);
		// gasLimit = ceil(123457 × 1.4) = ceil(172839.8) = 172840; price 0.01; fee = 1728.4 → 1729
		expect(result.breakdown).toEqual({
			gasLimit: '172840',
			gasPrice: '0.01',
			gasAmount: { denom: 'uatom', amount: '1729' },
			tax: [],
		});
		expect(restGet).toHaveBeenCalledWith(
			'https://cosmos-rest.publicnode.com/feemarket/v1/gas_price/uatom',
		);
	});

	it.each([
		['missing base_fee', {}],
		['numeric base_fee', { base_fee: 0.03 }],
		['garbage base_fee', { base_fee: '0.03abc' }],
		['array body', [OSMOSIS_BASE_FEE]],
		['null body', null],
	])('rejects an invalid Osmosis response: %s', async (_name, body) => {
		await expectFeeError(
			computeFee(input({ chain: chain('osmosis'), restGet: async () => body })),
			'unavailable',
			/Fee could not be determined for osmosis-1/,
		);
	});

	it.each([
		['missing price', {}],
		['wrong denom', { price: { denom: 'uosmo', amount: '0.005' } }],
		['bad amount', { price: { denom: 'uatom', amount: '' } }],
	])('rejects an invalid feemarket response: %s', async (_name, body) => {
		await expectFeeError(
			computeFee(input({ chain: chain('cosmosHub'), restGet: async () => body })),
			'unavailable',
			/Fee could not be determined for cosmoshub-4/,
		);
	});

	it('fails on HTTP errors without falling back to the static price', async () => {
		const restGet = vi.fn<RestGet>(async () => {
			throw new Error('HTTP 503');
		});
		await expectFeeError(
			computeFee(input({ chain: chain('osmosis'), restGet })),
			'unavailable',
			/HTTP 503/,
		);
	});
});

describe('computeFee — static prices', () => {
	it('uses the Terra 2 preset price without REST and without surcharge', async () => {
		const result = await computeFee(input({ chain: chain('terra2'), surcharge: 3 }));
		// 140000 × 0.015 = 2100
		expect(result.breakdown.gasPrice).toBe('0.015');
		expect(result.fee).toEqual({ amount: [{ denom: 'uluna', amount: '2100' }], gas: '140000' });
	});

	it('uses the custom chain price', async () => {
		const result = await computeFee(
			input({ chain: chain('custom:my-chain-1'), simulatedGas: 77777, gasMultiplier: 1 }),
		);
		// 77777 × 0.0025 = 194.4425 → 195
		expect(result.fee).toEqual({ amount: [{ denom: 'ufoo', amount: '195' }], gas: '77777' });
	});

	it('avoids float drift (0.1 × 3 style values)', async () => {
		const c = { ...chain('custom:my-chain-1'), gasPrice: '0.1' };
		const result = await computeFee(input({ chain: c, simulatedGas: 30, gasMultiplier: 1 }));
		// float 30 × 0.1 = 3.0000000000000004 would ceil to 4
		expect(result.breakdown.gasAmount.amount).toBe('3');
	});

	it('accepts simulated gas as an integer string', async () => {
		const result = await computeFee(input({ chain: chain('terra2'), simulatedGas: '100000' }));
		expect(result.fee.gas).toBe('140000');
	});
});

describe('computeFee — parameter ranges', () => {
	it.each([5, 0.99, 3.01, Number.NaN, Number.POSITIVE_INFINITY])(
		'rejects gas multiplier %s',
		async (gasMultiplier) => {
			await expectFeeError(
				computeFee(input({ chain: chain('terra2'), gasMultiplier })),
				'invalidParameter',
				/Gas multiplier .* outside the allowed range 1\.0–3\.0/,
			);
		},
	);

	it.each([10, 0.5, 5.01])('rejects surcharge %s', async (surcharge) => {
		await expectFeeError(
			computeFee(input({ chain: chain('osmosis'), surcharge })),
			'invalidParameter',
			/surcharge .* outside the allowed range 1\.0–5\.0/,
		);
	});

	it('accepts the range bounds', async () => {
		const restGet = restStub({ '/cur_eip_base_fee': OSMOSIS_BASE_FEE });
		await expect(
			computeFee(input({ chain: chain('osmosis'), gasMultiplier: 3, surcharge: 5, restGet })),
		).resolves.toMatchObject({ breakdown: { gasLimit: '300000', gasPrice: '0.15' } });
		await expect(
			computeFee(input({ chain: chain('osmosis'), gasMultiplier: 1, surcharge: 1, restGet })),
		).resolves.toMatchObject({ breakdown: { gasLimit: '100000', gasPrice: '0.03' } });
	});

	it.each([0, -1, 1.5, '12a', ''])('rejects simulated gas %s', async (simulatedGas) => {
		await expectFeeError(
			computeFee(input({ chain: chain('terra2'), simulatedGas })),
			'invalidParameter',
			/Simulated gas/,
		);
	});

	it('validates parameters before any REST request', async () => {
		const restGet = terraRest();
		await expect(
			computeFee(input({ chain: chain('terraClassic'), gasMultiplier: 5, restGet })),
		).rejects.toBeInstanceOf(FeeError);
		expect(restGet).not.toHaveBeenCalled();
	});
});

describe('fee caps', () => {
	it('rejects when no cap exists for columbus-5/uluna', async () => {
		await expectFeeError(
			computeFee(
				input({ chain: chain('terraClassic'), settings: { feeCaps: {} }, restGet: terraRest() }),
			),
			'capMissing',
			/No fee cap configured for uluna on columbus-5/,
		);
	});

	it('rejects when the chain has caps but not for the tax denom', async () => {
		await expectFeeError(
			computeFee(
				input({
					chain: chain('terraClassic'),
					taxableSends: [{ denom: 'uusd', amount: '1000000' }],
					settings: { feeCaps: { 'columbus-5': { uluna: BIG_CAP } } },
					restGet: terraRest(),
				}),
			),
			'capMissing',
			/uusd on columbus-5/,
		);
	});

	it('rejects a fee above the cap, naming fee and cap', async () => {
		await expectFeeError(
			computeFee(
				input({
					chain: chain('terraClassic'),
					taxableSends: [{ denom: 'uluna', amount: '1000000' }],
					settings: { feeCaps: { 'columbus-5': { uluna: '3980499' } } },
					restGet: terraRest(),
				}),
			),
			'capExceeded',
			/Fee 3980500 uluna exceeds the fee cap of 3980499 uluna for columbus-5/,
		);
	});

	it('accepts a fee exactly at the cap (cap applies to gas + tax)', async () => {
		const result = await computeFee(
			input({
				chain: chain('terraClassic'),
				taxableSends: [{ denom: 'uluna', amount: '1000000' }],
				settings: { feeCaps: { 'columbus-5': { uluna: '3980500' } } },
				restGet: terraRest(),
			}),
		);
		expect(result.fee.amount).toEqual([{ denom: 'uluna', amount: '3980500' }]);
	});

	it('does not consult prototype keys', () => {
		expect(() =>
			checkFeeCaps('constructor', [{ denom: 'toString', amount: '1' }], { feeCaps: {} }),
		).toThrow(/No fee cap configured/);
	});

	it('compares large amounts as integers', () => {
		expect(() =>
			checkFeeCaps('c-1', [{ denom: 'uluna', amount: '9007199254740993' }], {
				feeCaps: { 'c-1': { uluna: '9007199254740992' } },
			}),
		).toThrow(/exceeds/);
	});
});

describe('computeBurnTax', () => {
	it('floors per coin and merges the same denom', () => {
		expect(
			computeBurnTax(
				[
					{ denom: 'uluna', amount: '1099' }, // 16.485 → 16
					{ denom: 'uusd', amount: '100' }, // 1.5 → 1
					{ denom: 'uluna', amount: '1099' }, // 16
				],
				'0.015',
			),
		).toEqual([
			{ denom: 'uluna', amount: '32' },
			{ denom: 'uusd', amount: '1' },
		]);
	});

	it('yields no tax for tiny amounts', () => {
		expect(computeBurnTax([{ denom: 'uluna', amount: '66' }], '0.015')).toEqual([]);
	});

	it('yields no tax at rate 0', () => {
		expect(computeBurnTax([{ denom: 'uluna', amount: '1000000' }], '0')).toEqual([]);
	});

	it('handles amounts beyond the float range exactly', () => {
		expect(
			computeBurnTax([{ denom: 'uluna', amount: '123456789012345678901' }], '0.015000000000000000'),
		).toEqual([{ denom: 'uluna', amount: '1851851835185185183' }]);
	});

	it('rejects malformed amounts', () => {
		expect(() => computeBurnTax([{ denom: 'uluna', amount: '1.5' }], '0.015')).toThrow(FeeError);
	});

	it('merges uluna tax with the uluna gas part in the fee', async () => {
		const result = await computeFee(
			input({
				chain: chain('terraClassic'),
				taxableSends: [
					{ denom: 'uluna', amount: '500000' },
					{ denom: 'ukrw', amount: '1000' },
					{ denom: 'uluna', amount: '500000' },
				],
				restGet: terraRest(),
			}),
		);
		expect(result.fee.amount).toEqual([
			{ denom: 'uluna', amount: '3980500' },
			{ denom: 'ukrw', amount: '15' },
		]);
	});
});
