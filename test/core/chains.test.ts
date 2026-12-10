import { describe, expect, it, vi } from 'vitest';

import {
	CHAIN_PRESETS,
	ChainConfigError,
	isNonPublicIp,
	listChainOptions,
	resolveChain,
	validateChainEndpoints,
	validateEndpoint,
	type LookupFn,
} from '../../nodes/Cosmos/core/chains';
import { emptyWalletSettings, parseWalletSettings } from '../../nodes/Cosmos/core/settings';

const customChain = {
	chainId: 'rebel-2',
	name: 'Terra Classic Testnet',
	prefix: 'terra',
	coinType: 330,
	feeDenom: 'uluna',
	gasPrice: '28.325',
	rpc: 'https://rpc.example.com',
	rest: 'https://lcd.example.com',
};

const publicLookup: LookupFn = async () => [{ address: '104.18.24.117', family: 4 }];

describe('resolveChain', () => {
	it('resolves Terra Classic without overrides', () => {
		const chain = resolveChain('terraClassic', emptyWalletSettings());
		expect(chain).toMatchObject({
			chainId: 'columbus-5',
			prefix: 'terra',
			coinType: 330,
			feeDenom: 'uluna',
			gasPriceSource: 'terraClassicTax',
			rpc: 'https://terra-classic-rpc.publicnode.com',
			rest: 'https://terra-classic-lcd.publicnode.com',
			isCustom: false,
			key: 'terraClassic',
		});
	});

	it.each([
		['terra2', 'phoenix-1', 330, 'terra', 'uluna', 'static'],
		['osmosis', 'osmosis-1', 118, 'osmo', 'uosmo', 'osmosisEip1559'],
		['cosmosHub', 'cosmoshub-4', 118, 'cosmos', 'uatom', 'cosmosFeemarket'],
	])('resolves preset %s', (key, chainId, coinType, prefix, feeDenom, source) => {
		expect(resolveChain(key, emptyWalletSettings())).toMatchObject({
			chainId,
			coinType,
			prefix,
			feeDenom,
			gasPriceSource: source,
		});
	});

	it('every preset has https endpoints and a decimal static gas price', () => {
		for (const preset of Object.values(CHAIN_PRESETS)) {
			expect(preset.rpc).toMatch(/^https:\/\//);
			expect(preset.rest).toMatch(/^https:\/\//);
			expect(preset.gasPrice).toMatch(/^\d+(\.\d+)?$/);
		}
	});

	it('an RPC override for columbus-5 replaces only the RPC', () => {
		const settings = parseWalletSettings({
			endpointOverrides: { 'columbus-5': { rpc: 'https://my-rpc.example.com' } },
		});
		const chain = resolveChain('terraClassic', settings);
		expect(chain.rpc).toBe('https://my-rpc.example.com');
		expect(chain.rest).toBe(CHAIN_PRESETS.terraClassic.rest);
		expect(chain.coinType).toBe(330);
		// Overrides keyed by chain ID do not leak into other presets.
		expect(resolveChain('terra2', settings).rpc).toBe(CHAIN_PRESETS.terra2.rpc);
	});

	it('applies a coin type override 118 for columbus-5', () => {
		const settings = parseWalletSettings({
			endpointOverrides: { 'columbus-5': { coinType: 118 } },
		});
		expect(resolveChain('terraClassic', settings).coinType).toBe(118);
	});

	it('does not mutate the presets', () => {
		const settings = parseWalletSettings({
			endpointOverrides: { 'columbus-5': { rpc: 'https://x.example.com', coinType: 1 } },
		});
		resolveChain('terraClassic', settings);
		expect(CHAIN_PRESETS.terraClassic.rpc).toBe('https://terra-classic-rpc.publicnode.com');
		expect(CHAIN_PRESETS.terraClassic.coinType).toBe(330);
	});

	it('lists and resolves a custom chain from the credential', () => {
		const settings = parseWalletSettings({ customChains: [customChain] });
		const options = listChainOptions(settings);
		const option = options.find((o) => o.value === 'custom:rebel-2');
		expect(option).toBeDefined();
		const chain = resolveChain(option!.value as string, settings);
		expect(chain).toMatchObject({ ...customChain, gasPriceSource: 'static', isCustom: true });
	});

	it('a custom chain can use the Terra Classic tax price source (testnet rebel-2)', () => {
		const settings = parseWalletSettings({
			customChains: [{ ...customChain, gasPriceSource: 'terraClassicTax' }],
		});
		expect(resolveChain('custom:rebel-2', settings).gasPriceSource).toBe('terraClassicTax');
	});

	it('applies overrides to custom chains too', () => {
		const settings = parseWalletSettings({
			customChains: [customChain],
			endpointOverrides: { 'rebel-2': { rest: 'https://other.example.com' } },
		});
		expect(resolveChain('custom:rebel-2', settings).rest).toBe('https://other.example.com');
	});

	it('lists presets first, without credential', () => {
		expect(listChainOptions().map((o) => o.value)).toEqual([
			'terraClassic',
			'terra2',
			'osmosis',
			'cosmosHub',
		]);
	});

	it.each(['unknown', 'custom:missing', 'toString', '__proto__', 'columbus-5'])(
		'rejects unknown chain key %j',
		(key) => {
			expect(() => resolveChain(key, emptyWalletSettings())).toThrow(ChainConfigError);
		},
	);
});

describe('resolveChain — coin type precedence', () => {
	it('uses the chain default when the credential has no coin type', () => {
		const settings = parseWalletSettings({});
		expect(resolveChain('terraClassic', settings).coinType).toBe(330);
		expect(resolveChain('osmosis', settings).coinType).toBe(118);
	});

	it('applies the credential-wide coin type to every chain', () => {
		const settings = parseWalletSettings({ coinType: '118' });
		expect(resolveChain('terraClassic', settings).coinType).toBe(118);
		expect(resolveChain('terra2', settings).coinType).toBe(118);
		expect(resolveChain('osmosis', settings).coinType).toBe(118);
	});

	it('lets a per-chain override win over the credential-wide coin type', () => {
		const settings = parseWalletSettings({
			coinType: '118',
			endpointOverrides: { 'columbus-5': { coinType: 330 } },
		});
		expect(resolveChain('terraClassic', settings).coinType).toBe(330);
		expect(resolveChain('terra2', settings).coinType).toBe(118);
	});

	it('applies the credential-wide coin type to custom chains too', () => {
		const settings = parseWalletSettings({
			coinType: 'custom',
			customCoinType: 529,
			customChains: [customChain],
		});
		expect(resolveChain('custom:rebel-2', settings).coinType).toBe(529);
	});
});

describe('isNonPublicIp', () => {
	it.each([
		'127.0.0.1',
		'127.255.0.1',
		'10.0.0.5',
		'172.16.0.1',
		'172.31.255.255',
		'192.168.1.1',
		'169.254.169.254',
		'0.0.0.0',
		'100.64.0.1',
		'::1',
		'::',
		'fe80::1',
		'fc00::1',
		'fd12:3456::1',
		'::ffff:127.0.0.1',
		'::ffff:7f00:1',
		'::ffff:10.0.0.5',
	])('flags %s', (ip) => {
		expect(isNonPublicIp(ip)).toBe(true);
	});

	it.each(['8.8.8.8', '172.32.0.1', '104.18.24.117', '2606:4700:10::6814:1875', '::ffff:8.8.8.8'])(
		'allows public %s',
		(ip) => {
			expect(isNonPublicIp(ip)).toBe(false);
		},
	);
});

describe('validateEndpoint', () => {
	const deny = { allowPrivateEndpoints: false, lookup: publicLookup };
	const allow = { allowPrivateEndpoints: true, lookup: publicLookup };

	it('accepts a public https host', async () => {
		const url = await validateEndpoint('https://rpc.example.com', deny);
		expect(url.hostname).toBe('rpc.example.com');
	});

	it('rejects http:// even with private endpoints allowed', async () => {
		await expect(validateEndpoint('http://rpc.example.com', deny)).rejects.toThrow(/https/);
		await expect(validateEndpoint('http://rpc.example.com', allow)).rejects.toThrow(/https/);
	});

	it.each([
		'https://127.0.0.1',
		'https://10.0.0.5',
		'https://192.168.0.10:26657',
		'https://[::1]',
		'https://[fe80::1]',
		'https://[fd00::1]',
		'https://0.0.0.0',
		'https://2130706433', // 127.0.0.1 in integer notation, normalized by URL
	])('rejects literal %s unless private endpoints are allowed', async (url) => {
		const lookup = vi.fn(publicLookup);
		await expect(validateEndpoint(url, { allowPrivateEndpoints: false, lookup })).rejects.toThrow(
			/non-public/,
		);
		await expect(
			validateEndpoint(url, { allowPrivateEndpoints: true, lookup }),
		).resolves.toBeInstanceOf(URL);
		expect(lookup).not.toHaveBeenCalled();
	});

	it('rejects a hostname resolving to a private address (any of several)', async () => {
		const lookup: LookupFn = async () => [
			{ address: '104.18.24.117', family: 4 },
			{ address: '192.168.1.20', family: 4 },
		];
		await expect(
			validateEndpoint('https://lan.example.com', { allowPrivateEndpoints: false, lookup }),
		).rejects.toThrow(/resolves to a non-public address/);
		await expect(
			validateEndpoint('https://lan.example.com', { allowPrivateEndpoints: true, lookup }),
		).resolves.toBeInstanceOf(URL);
	});

	it('rejects localhost via DNS result', async () => {
		const lookup: LookupFn = async () => [{ address: '::1', family: 6 }];
		await expect(
			validateEndpoint('https://localhost', { allowPrivateEndpoints: false, lookup }),
		).rejects.toThrow(ChainConfigError);
	});

	it('rejects when DNS fails or returns nothing', async () => {
		const failing: LookupFn = async () => {
			throw new Error('ENOTFOUND');
		};
		await expect(
			validateEndpoint('https://nx.example.com', { allowPrivateEndpoints: false, lookup: failing }),
		).rejects.toThrow(/Could not resolve/);
		await expect(
			validateEndpoint('https://nx.example.com', {
				allowPrivateEndpoints: false,
				lookup: async () => [],
			}),
		).rejects.toThrow(/Could not resolve/);
	});

	it('passes the bare hostname to the lookup', async () => {
		const lookup = vi.fn(publicLookup);
		await validateEndpoint('https://rpc.example.com:443/path', {
			allowPrivateEndpoints: false,
			lookup,
		});
		expect(lookup).toHaveBeenCalledWith('rpc.example.com');
	});
});

describe('validateChainEndpoints', () => {
	it('checks both RPC and REST of a resolved chain', async () => {
		const settings = parseWalletSettings({
			endpointOverrides: { 'columbus-5': { rest: 'https://10.0.0.5' } },
		});
		const chain = resolveChain('terraClassic', settings);
		await expect(validateChainEndpoints(chain, settings, publicLookup)).rejects.toThrow(
			/non-public/,
		);
		await expect(
			validateChainEndpoints(chain, { allowPrivateEndpoints: true }, publicLookup),
		).resolves.toBeUndefined();
	});
});
