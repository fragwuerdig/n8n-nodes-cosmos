import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';

import type { INodePropertyOptions } from 'n8n-workflow';

import { hasOwn, parseHttpsUrl, type WalletSettings } from './settings';

/** Where the gas price for a chain comes from (see fees.ts). */
export type GasPriceSource = 'static' | 'terraClassicTax' | 'osmosisEip1559' | 'cosmosFeemarket';

export type PresetKey = 'terraClassic' | 'terra2' | 'osmosis' | 'cosmosHub';

export interface ChainConfig {
	chainId: string;
	name: string;
	prefix: string;
	coinType: number;
	feeDenom: string;
	/**
	 * Static gas price (decimal string, in feeDenom). Used only when gasPriceSource is
	 * 'static'; live sources never fall back to it.
	 */
	gasPrice: string;
	gasPriceSource: GasPriceSource;
	rpc: string;
	rest: string;
}

export interface ResolvedChain extends ChainConfig {
	/** The key the chain was selected by (preset key or `custom:<chainId>`). */
	key: string;
	isCustom: boolean;
}

/**
 * Built-in presets. Static gas prices follow cosmos/chain-registry `fee_tokens`
 * (fixed_min_gas_price, or low_gas_price where no fixed minimum exists; checked
 * 2026-12-10) and must be re-checked when presets are maintained. Only Terra 2 uses
 * its static price at runtime; the others read the price live (see gasPriceSource).
 */
export const CHAIN_PRESETS: Readonly<Record<PresetKey, Readonly<ChainConfig>>> = {
	terraClassic: {
		chainId: 'columbus-5',
		name: 'Terra Classic',
		prefix: 'terra',
		coinType: 330,
		feeDenom: 'uluna',
		gasPrice: '28.325',
		gasPriceSource: 'terraClassicTax',
		rpc: 'https://terra-classic-rpc.publicnode.com',
		rest: 'https://terra-classic-lcd.publicnode.com',
	},
	terra2: {
		chainId: 'phoenix-1',
		name: 'Terra 2',
		prefix: 'terra',
		coinType: 330,
		feeDenom: 'uluna',
		gasPrice: '0.015',
		gasPriceSource: 'static',
		rpc: 'https://terra-rpc.publicnode.com',
		rest: 'https://terra-rest.publicnode.com',
	},
	osmosis: {
		chainId: 'osmosis-1',
		name: 'Osmosis',
		prefix: 'osmo',
		coinType: 118,
		feeDenom: 'uosmo',
		gasPrice: '0.03', // chain-registry fixed_min_gas_price
		gasPriceSource: 'osmosisEip1559',
		rpc: 'https://osmosis-rpc.publicnode.com',
		rest: 'https://osmosis-rest.publicnode.com',
	},
	cosmosHub: {
		chainId: 'cosmoshub-4',
		name: 'Cosmos Hub',
		prefix: 'cosmos',
		coinType: 118,
		feeDenom: 'uatom',
		gasPrice: '0.005',
		gasPriceSource: 'cosmosFeemarket',
		rpc: 'https://cosmos-rpc.publicnode.com',
		rest: 'https://cosmos-rest.publicnode.com',
	},
};

export const CUSTOM_CHAIN_KEY_PREFIX = 'custom:';

export class ChainConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ChainConfigError';
	}
}

function isPresetKey(key: string): key is PresetKey {
	return hasOwn(CHAIN_PRESETS, key);
}

/**
 * Resolves a chain selection (preset key or `custom:<chainId>`) into a full config,
 * applying the credential's endpoint/coin type overrides for that chain ID.
 */
export function resolveChain(chainKey: string, settings: WalletSettings): ResolvedChain {
	let base: ChainConfig;
	let isCustom: boolean;
	if (isPresetKey(chainKey)) {
		base = { ...CHAIN_PRESETS[chainKey] };
		isCustom = false;
	} else if (chainKey.startsWith(CUSTOM_CHAIN_KEY_PREFIX)) {
		const chainId = chainKey.slice(CUSTOM_CHAIN_KEY_PREFIX.length);
		const custom = settings.customChains.find((c) => c.chainId === chainId);
		if (!custom) {
			throw new ChainConfigError(
				`Custom chain "${chainId}" is not defined in the credential's Custom Chains field`,
			);
		}
		base = { ...custom };
		isCustom = true;
	} else {
		throw new ChainConfigError(`Unknown chain "${chainKey}"`);
	}

	const override = hasOwn(settings.endpointOverrides, base.chainId)
		? settings.endpointOverrides[base.chainId]
		: undefined;
	return {
		...base,
		rpc: override?.rpc ?? base.rpc,
		rest: override?.rest ?? base.rest,
		// Precedence: per-chain override > credential-wide coin type > chain default.
		coinType: override?.coinType ?? settings.coinType ?? base.coinType,
		key: chainKey,
		isCustom,
	};
}

/** Options for the node's chain selector: presets first, then custom chains from the credential. */
export function listChainOptions(settings?: WalletSettings): INodePropertyOptions[] {
	const presets = (Object.keys(CHAIN_PRESETS) as PresetKey[]).map((key) => ({
		name: `${CHAIN_PRESETS[key].name} (${CHAIN_PRESETS[key].chainId})`,
		value: key,
	}));
	const custom = (settings?.customChains ?? []).map((c) => ({
		name: `${c.name} (${c.chainId}, custom)`,
		value: `${CUSTOM_CHAIN_KEY_PREFIX}${c.chainId}`,
	}));
	return [...presets, ...custom];
}

// ---------------------------------------------------------------------------
// Endpoint validation
// ---------------------------------------------------------------------------

export type LookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = async (hostname) =>
	dns.lookup(hostname, { all: true, verbatim: true });

function buildBlockList(): BlockList {
	const list = new BlockList();
	const v4: Array<[string, number]> = [
		['0.0.0.0', 8], // "this network", incl. 0.0.0.0
		['10.0.0.0', 8], // private
		['100.64.0.0', 10], // carrier-grade NAT (shared address space)
		['127.0.0.0', 8], // loopback
		['169.254.0.0', 16], // link-local (incl. cloud metadata 169.254.169.254)
		['172.16.0.0', 12], // private
		['192.168.0.0', 16], // private
		['224.0.0.0', 4], // multicast
		['240.0.0.0', 4], // reserved, incl. broadcast
	];
	for (const [net, bits] of v4) list.addSubnet(net, bits, 'ipv4');
	const v6: Array<[string, number]> = [
		['::', 128], // unspecified
		['::1', 128], // loopback
		['fc00::', 7], // unique local
		['fe80::', 10], // link-local
		['ff00::', 8], // multicast
	];
	for (const [net, bits] of v6) list.addSubnet(net, bits, 'ipv6');
	// IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are matched against the IPv4 rules by BlockList.
	return list;
}

const BLOCKED = buildBlockList();

/** True if the literal IP address is loopback, private, link-local, unique-local or otherwise non-public. */
export function isNonPublicIp(address: string): boolean {
	const family = isIP(address);
	if (family === 0) throw new ChainConfigError(`Not an IP address: ${address}`);
	return BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

export interface EndpointCheckOptions {
	allowPrivateEndpoints: boolean;
	/** Injectable DNS lookup (defaults to dns.promises.lookup with all: true). */
	lookup?: LookupFn;
}

/**
 * Validates an endpoint URL before network use: https only, and (unless private
 * endpoints are allowed) the host must not be or resolve to a non-public address.
 * Note: the check cannot stop a later DNS answer from differing (DNS rebinding).
 */
export async function validateEndpoint(url: string, options: EndpointCheckOptions): Promise<URL> {
	const parsed = parseHttpsUrl(url);
	if (!parsed) throw new ChainConfigError(`Endpoint must be an https:// URL: ${url}`);
	if (options.allowPrivateEndpoints) return parsed;

	// URL.hostname keeps brackets around IPv6 literals.
	const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
	const privateHint = 'enable "Allow Private Endpoints" in the credential to use LAN nodes';
	if (isIP(host) !== 0) {
		if (isNonPublicIp(host)) {
			throw new ChainConfigError(
				`Endpoint ${parsed.origin} is a non-public address; ${privateHint}`,
			);
		}
		return parsed;
	}

	const addresses = await (options.lookup ?? defaultLookup)(host).catch(() => undefined);
	if (!addresses || addresses.length === 0)
		throw new ChainConfigError(`Could not resolve endpoint host ${host}`);
	for (const { address } of addresses) {
		if (isIP(address) === 0 || isNonPublicIp(address)) {
			throw new ChainConfigError(
				`Endpoint host ${host} resolves to a non-public address (${address}); ${privateHint}`,
			);
		}
	}
	return parsed;
}

/** Validates both RPC and REST endpoints of a resolved chain. */
export async function validateChainEndpoints(
	chain: ChainConfig,
	settings: Pick<WalletSettings, 'allowPrivateEndpoints'>,
	lookup?: LookupFn,
): Promise<void> {
	const options = { allowPrivateEndpoints: settings.allowPrivateEndpoints, lookup };
	await validateEndpoint(chain.rpc, options);
	await validateEndpoint(chain.rest, options);
}
