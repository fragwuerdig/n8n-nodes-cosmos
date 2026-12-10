import { describe, expect, it } from 'vitest';

import {
	emptyWalletSettings,
	parseWalletSettings,
	SettingsError,
	type RawSettings,
} from '../../nodes/Cosmos/core/settings';

const validCustomChain = {
	chainId: 'rebel-2',
	name: 'Terra Classic Testnet',
	prefix: 'terra',
	coinType: 330,
	feeDenom: 'uluna',
	gasPrice: '28.325',
	rpc: 'https://rpc.example.com',
	rest: 'https://lcd.example.com',
};

function without(obj: Record<string, unknown>, key: string): Record<string, unknown> {
	const copy = { ...obj };
	delete copy[key];
	return copy;
}

function expectSettingsError(raw: RawSettings, field: string, pathFragment: string): SettingsError {
	let caught: unknown;
	try {
		parseWalletSettings(raw);
	} catch (error) {
		caught = error;
	}
	expect(caught).toBeInstanceOf(SettingsError);
	const err = caught as SettingsError;
	expect(err.field).toBe(field);
	expect(err.path).toContain(pathFragment);
	expect(err.message).toContain(`(${field})`);
	expect(err.message).toContain(err.path);
	return err;
}

describe('parseWalletSettings', () => {
	describe('happy path', () => {
		it('returns empty defaults for missing / empty fields', () => {
			expect(parseWalletSettings({})).toEqual(emptyWalletSettings());
			expect(
				parseWalletSettings({
					limits: '',
					feeCaps: '  ',
					endpointOverrides: null,
					customChains: '',
					agentContractAllowlist: undefined,
					accountIndex: '',
				}),
			).toEqual(emptyWalletSettings());
		});

		it('parses all fields given as JSON text', () => {
			const settings = parseWalletSettings({
				accountIndex: 3,
				limits:
					'{"columbus-5": {"uluna": "5000000000", "terra14hj2tavq8fpesdwxxcu44rty3hh90vhujrvcmstl4zr3txmfvw9ssrc8au": "1000000"}}',
				feeCaps: '{"columbus-5": {"uluna": "50000000"}}',
				endpointOverrides: '{"columbus-5": {"rpc": "https://rpc.example.com", "coinType": 118}}',
				customChains: JSON.stringify([validCustomChain]),
				agentContractAllowlist:
					'{"columbus-5": ["terra14hj2tavq8fpesdwxxcu44rty3hh90vhujrvcmstl4zr3txmfvw9ssrc8au"]}',
				allowPrivateEndpoints: true,
			});
			expect(settings).toEqual({
				accountIndex: 3,
				limits: {
					'columbus-5': {
						uluna: '5000000000',
						terra14hj2tavq8fpesdwxxcu44rty3hh90vhujrvcmstl4zr3txmfvw9ssrc8au: '1000000',
					},
				},
				feeCaps: { 'columbus-5': { uluna: '50000000' } },
				endpointOverrides: { 'columbus-5': { rpc: 'https://rpc.example.com', coinType: 118 } },
				customChains: [{ ...validCustomChain, gasPriceSource: 'static' }],
				agentContractAllowlist: {
					'columbus-5': ['terra14hj2tavq8fpesdwxxcu44rty3hh90vhujrvcmstl4zr3txmfvw9ssrc8au'],
				},
				allowPrivateEndpoints: true,
			});
		});

		it('accepts gasPriceSource terraClassicTax on a custom chain (e.g. rebel-2)', () => {
			const settings = parseWalletSettings({
				customChains: [{ ...validCustomChain, gasPriceSource: 'terraClassicTax' }],
			});
			expect(settings.customChains[0].gasPriceSource).toBe('terraClassicTax');
		});

		it('rejects an unknown gasPriceSource with the JSON path', () => {
			expect(() =>
				parseWalletSettings({ customChains: [{ ...validCustomChain, gasPriceSource: 'auto' }] }),
			).toThrow(/gasPriceSource/);
		});

		it('accepts already-parsed objects', () => {
			const settings = parseWalletSettings({
				limits: { 'phoenix-1': { uluna: '10000000' } },
				customChains: [validCustomChain],
			});
			expect(settings.limits).toEqual({ 'phoenix-1': { uluna: '10000000' } });
			expect(settings.customChains).toHaveLength(1);
		});

		it('accepts IBC and factory denoms as limit keys', () => {
			const settings = parseWalletSettings({
				limits: {
					'osmosis-1': {
						'ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2': '1',
						'factory/osmo1abc/token': '2',
					},
				},
			});
			expect(Object.keys(settings.limits['osmosis-1'])).toHaveLength(2);
		});

		it('accepts a numeric gas price and a numeric-string account index', () => {
			const settings = parseWalletSettings({
				accountIndex: '2',
				customChains: [{ ...validCustomChain, gasPrice: 0.025 }],
			});
			expect(settings.accountIndex).toBe(2);
			expect(settings.customChains[0].gasPrice).toBe('0.025');
		});

		it('defaults the custom chain name to its chain ID', () => {
			expect(
				parseWalletSettings({ customChains: [without(validCustomChain, 'name')] }).customChains[0]
					.name,
			).toBe('rebel-2');
		});

		it('handles amounts beyond Number.MAX_SAFE_INTEGER as exact strings', () => {
			const big = '123456789012345678901234567890';
			expect(
				parseWalletSettings({ limits: { 'columbus-5': { uluna: big } } }).limits['columbus-5']
					.uluna,
			).toBe(big);
		});

		it('accepts a limit of "0" (explicit block)', () => {
			expect(
				parseWalletSettings({ limits: { 'columbus-5': { uluna: '0' } } }).limits['columbus-5']
					.uluna,
			).toBe('0');
		});
	});

	describe('error path', () => {
		it.each([
			['limits', 'Limits'],
			['feeCaps', 'Fee Caps'],
			['endpointOverrides', 'Endpoint Overrides'],
			['customChains', 'Custom Chains'],
			['agentContractAllowlist', 'Agent Contract Allowlist'],
		] as const)('invalid JSON in %s names the field', (field, label) => {
			const err = expectSettingsError({ [field]: '{"broken": ' }, field, '$');
			expect(err.message).toContain(label);
			expect(err.message).toContain('not valid JSON');
		});

		it.each(['1.5', 'abc', '-1', '', ' 1', '1e6'])('rejects limit amount %j', (amount) => {
			expectSettingsError(
				{ limits: { 'columbus-5': { uluna: amount } } },
				'limits',
				'$["columbus-5"].uluna',
			);
		});

		it('rejects numeric (non-string) limit amounts', () => {
			expectSettingsError(
				{ limits: { 'columbus-5': { uluna: 100 } } },
				'limits',
				'$["columbus-5"].uluna',
			);
		});

		it('rejects fee cap amounts that are not integer strings', () => {
			expectSettingsError(
				{ feeCaps: { 'columbus-5': { uluna: '0.5' } } },
				'feeCaps',
				'$["columbus-5"].uluna',
			);
		});

		it('rejects a non-object root and non-object chain entry', () => {
			expectSettingsError({ limits: '[]' }, 'limits', '$');
			expectSettingsError({ limits: { 'columbus-5': ['uluna'] } }, 'limits', '$["columbus-5"]');
		});

		it('rejects invalid chain ID and token keys, incl. prototype keys', () => {
			expectSettingsError({ limits: { 'bad chain': { uluna: '1' } } }, 'limits', '$["bad chain"]');
			expectSettingsError({ limits: '{"__proto__": {"uluna": "1"}}' }, 'limits', '__proto__');
			expectSettingsError({ limits: { 'columbus-5': { 'u luna': '1' } } }, 'limits', '"u luna"');
		});

		it('rejects a custom chain without prefix, with path', () => {
			const noPrefix = without({ ...validCustomChain, chainId: 'other-1' }, 'prefix');
			const err = expectSettingsError(
				{ customChains: [validCustomChain, noPrefix] },
				'customChains',
				'$[1].prefix',
			);
			expect(err.message).toContain('missing');
		});

		it('rejects a custom chain without chain ID, with path', () => {
			expectSettingsError(
				{ customChains: [without(validCustomChain, 'chainId')] },
				'customChains',
				'$[0].chainId',
			);
		});

		it.each([
			['coinType', -1],
			['coinType', 1.5],
			['coinType', undefined],
			['gasPrice', 'abc'],
			['gasPrice', -0.1],
			['gasPrice', undefined],
			['feeDenom', 'u'],
			['prefix', 'Terra'],
			['rpc', 'http://rpc.example.com'],
			['rest', 'not a url'],
			['name', ''],
		])('rejects custom chain %s = %j', (key, value) => {
			expectSettingsError(
				{ customChains: [{ ...validCustomChain, [key]: value }] },
				'customChains',
				`$[0].${key}`,
			);
		});

		it('rejects duplicate custom chain IDs and unknown keys', () => {
			expectSettingsError(
				{ customChains: [validCustomChain, validCustomChain] },
				'customChains',
				'$[1].chainId',
			);
			expectSettingsError(
				{ customChains: [{ ...validCustomChain, rcp: 'x' }] },
				'customChains',
				'$[0].rcp',
			);
			expectSettingsError({ customChains: { chainId: 'x' } }, 'customChains', '$');
		});

		it('rejects http:// and malformed override URLs', () => {
			expectSettingsError(
				{ endpointOverrides: { 'columbus-5': { rpc: 'http://rpc.example.com' } } },
				'endpointOverrides',
				'$["columbus-5"].rpc',
			);
			expectSettingsError(
				{ endpointOverrides: { 'columbus-5': { rest: 'ftp://x' } } },
				'endpointOverrides',
				'$["columbus-5"].rest',
			);
		});

		it('rejects invalid override coin types and unknown override keys', () => {
			expectSettingsError(
				{ endpointOverrides: { 'columbus-5': { coinType: 2 ** 31 } } },
				'endpointOverrides',
				'$["columbus-5"].coinType',
			);
			expectSettingsError(
				{ endpointOverrides: { 'columbus-5': { grpc: 'https://x' } } },
				'endpointOverrides',
				'$["columbus-5"].grpc',
			);
		});

		it('rejects malformed allowlists', () => {
			expectSettingsError(
				{ agentContractAllowlist: { 'columbus-5': 'terra1abc' } },
				'agentContractAllowlist',
				'$["columbus-5"]',
			);
			expectSettingsError(
				{ agentContractAllowlist: { 'columbus-5': ['not an address'] } },
				'agentContractAllowlist',
				'$["columbus-5"][0]',
			);
		});

		it('rejects invalid account index and non-boolean allowPrivateEndpoints', () => {
			expectSettingsError({ accountIndex: -1 }, 'accountIndex', '$');
			expectSettingsError({ accountIndex: 1.5 }, 'accountIndex', '$');
			expectSettingsError({ allowPrivateEndpoints: 'true' }, 'allowPrivateEndpoints', '$');
		});
	});
});

describe('parseWalletSettings — coin type', () => {
	it('defaults to the chain default (undefined) when not set or "default"', () => {
		expect(parseWalletSettings({}).coinType).toBeUndefined();
		expect(parseWalletSettings({ coinType: 'default' }).coinType).toBeUndefined();
		expect(parseWalletSettings({ coinType: '' }).coinType).toBeUndefined();
	});

	it('accepts 330 and 118', () => {
		expect(parseWalletSettings({ coinType: '330' }).coinType).toBe(330);
		expect(parseWalletSettings({ coinType: '118' }).coinType).toBe(118);
	});

	it('uses the custom coin type when mode is "custom"', () => {
		expect(parseWalletSettings({ coinType: 'custom', customCoinType: 529 }).coinType).toBe(529);
	});

	it('rejects custom mode without a value or with an invalid value', () => {
		expect(() => parseWalletSettings({ coinType: 'custom' })).toThrow(/Custom Coin Type/);
		expect(() => parseWalletSettings({ coinType: 'custom', customCoinType: -1 })).toThrow(
			/Custom Coin Type/,
		);
		expect(() => parseWalletSettings({ coinType: 'custom', customCoinType: 1.5 })).toThrow(
			/Custom Coin Type/,
		);
	});

	it('rejects unknown modes', () => {
		expect(() => parseWalletSettings({ coinType: '60' })).toThrow(/Coin Type/);
	});

	it('ignores customCoinType unless mode is "custom"', () => {
		expect(parseWalletSettings({ coinType: '330', customCoinType: 118 }).coinType).toBe(330);
		expect(parseWalletSettings({ customCoinType: 118 }).coinType).toBeUndefined();
	});
});
