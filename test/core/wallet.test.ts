import { describe, expect, it } from 'vitest';

import {
	createWallet,
	deriveAddress,
	getAddress,
	MnemonicError,
	normalizeMnemonic,
	testWalletCredential,
	validateMnemonic,
} from '../../nodes/Cosmos/core/wallet';

/*
 * Golden vectors — sources:
 *
 * [cosmjs] cosmos/cosmjs v0.39.0, packages/proto-signing/src/directsecp256k1hdwallet.spec.ts
 *   https://raw.githubusercontent.com/cosmos/cosmjs/v0.39.0/packages/proto-signing/src/directsecp256k1hdwallet.spec.ts
 *   - "special sign fit …" at m/44'/118'/0'/0/0 -> cosmos1jhg0e7s6gn44tfc5k37kr04sznyhedtc9rzys5
 *   - "economy stock theory …" at m/44'/118'/0'/0/{0..4} (makeCosmoshubPath) -> wasm1… (from
 *     wasmd's generate_addresses.js per the spec comment); used here for the account index.
 *
 * [terra.js] terra-money/terra.js main, src/key/MnemonicKey.spec.ts ("multisig" test)
 *   https://raw.githubusercontent.com/terra-money/terra.js/main/src/key/MnemonicKey.spec.ts
 *   MnemonicKey defaults to m/44'/330'/0'/0/0 (src/key/MnemonicKey.ts: coinType 330, account 0, index 0).
 *   - "swamp increase solar …" -> terra12dazwl3yq6nwrce052ah3fudkarglsgvacyvl9
 *   - "service frozen keen …" -> terra1jqw25580qljucyy2xkpp7j02kd4mwx69wvfgf9
 *
 * [independent] No published coin-type-330 vector for index 1 / prefix osmo was found. These
 *   values were computed with a separate stdlib-only Python implementation of BIP39 seed +
 *   BIP32 secp256k1 + bech32 (written for this check, not using cosmjs), which reproduces all
 *   [cosmjs] and [terra.js] vectors above. A manual cross-check against Station /
 *   `terrad keys add --recover --index 1` is still outstanding.
 *   - "swamp increase solar …" m/44'/330'/0'/0/1 -> terra1y8unua8dqwhmex3ftslmwptdzndclaupyey5gk
 *   - "swamp increase solar …" m/44'/118'/0'/0/0, prefix osmo -> osmo1gknfqc7lr2djyf0ttzp6mmdvq3wp5gf09qe58q
 */
const COSMJS_DEFAULT =
	'special sign fit simple patrol salute grocery chicken wheat radar tonight ceiling';
const COSMJS_MULTI =
	'economy stock theory fatal elder harbor betray wasp final emotion task crumble siren bottom lizard educate guess current outdoor pair theory focus wife stone';
const TERRA_A1 =
	'swamp increase solar renew twelve easily possible pig ostrich harvest more indicate lion denial kind target small dumb mercy under proud arrive gentle field';
const TERRA_A2 =
	'service frozen keen unveil luggage initial surge name conduct mesh soup escape weather gas clown brand holiday result protect chat plug false pitch little';

function expectNoWordsLeaked(message: string, mnemonic: string): void {
	const lower = message.toLowerCase();
	for (const word of normalizeMnemonic(mnemonic).split(' ')) {
		// Word-boundary match: short words like "add" must not appear as standalone words.
		expect(new RegExp(`\\b${word}\\b`).test(lower), `message leaks "${word}": ${message}`).toBe(
			false,
		);
	}
}

describe('golden address vectors', () => {
	it('[cosmjs] coin type 118, index 0, prefix cosmos', async () => {
		expect(
			await deriveAddress({
				mnemonic: COSMJS_DEFAULT,
				coinType: 118,
				accountIndex: 0,
				prefix: 'cosmos',
			}),
		).toBe('cosmos1jhg0e7s6gn44tfc5k37kr04sznyhedtc9rzys5');
	});

	it.each([
		[0, 'wasm1pkptre7fdkl6gfrzlesjjvhxhlc3r4gm32kke3'],
		[1, 'wasm10dyr9899g6t0pelew4nvf4j5c3jcgv0r5d3a5l'],
		[2, 'wasm1xy4yqngt0nlkdcenxymg8tenrghmek4n3u2lwa'],
		[3, 'wasm142u9fgcjdlycfcez3lw8x6x5h7rfjlnfaallkd'],
		[4, 'wasm1hsm76p4ahyhl5yh3ve9ur49r5kemhp2r93f89d'],
	])('[cosmjs] account index %i is the last path segment', async (accountIndex, address) => {
		expect(
			await deriveAddress({ mnemonic: COSMJS_MULTI, coinType: 118, accountIndex, prefix: 'wasm' }),
		).toBe(address);
	});

	it.each([
		[TERRA_A1, 'terra12dazwl3yq6nwrce052ah3fudkarglsgvacyvl9'],
		[TERRA_A2, 'terra1jqw25580qljucyy2xkpp7j02kd4mwx69wvfgf9'],
	])('[terra.js] coin type 330, index 0, prefix terra', async (mnemonic, address) => {
		expect(await deriveAddress({ mnemonic, coinType: 330, accountIndex: 0, prefix: 'terra' })).toBe(
			address,
		);
	});

	it('[independent] coin type 330, index 1, prefix terra', async () => {
		expect(
			await deriveAddress({ mnemonic: TERRA_A1, coinType: 330, accountIndex: 1, prefix: 'terra' }),
		).toBe('terra1y8unua8dqwhmex3ftslmwptdzndclaupyey5gk');
	});

	it('[independent] same mnemonic with coin type 118 and prefix osmo gives a different address', async () => {
		const osmo = await deriveAddress({
			mnemonic: TERRA_A1,
			coinType: 118,
			accountIndex: 0,
			prefix: 'osmo',
		});
		expect(osmo).toBe('osmo1gknfqc7lr2djyf0ttzp6mmdvq3wp5gf09qe58q');
		// Same key under coin type 330 with prefix osmo would differ in the bech32 payload.
		const osmo330 = await deriveAddress({
			mnemonic: TERRA_A1,
			coinType: 330,
			accountIndex: 0,
			prefix: 'osmo',
		});
		expect(osmo330).not.toBe(osmo);
	});
});

describe('createWallet / getAddress', () => {
	it('creates a fresh wallet per call (no caching) with a single account', async () => {
		const opts = { mnemonic: TERRA_A1, coinType: 330, accountIndex: 0, prefix: 'terra' };
		const a = await createWallet(opts);
		const b = await createWallet(opts);
		expect(a).not.toBe(b);
		expect(await a.getAccounts()).toHaveLength(1);
		expect(await getAddress(a)).toBe(await getAddress(b));
	});

	it.each([
		[-1, 0],
		[330, -1],
		[330, 2 ** 31],
		[1.5, 0],
	])('rejects invalid coin type %d / index %d', async (coinType, accountIndex) => {
		await expect(
			createWallet({ mnemonic: TERRA_A1, coinType, accountIndex, prefix: 'terra' }),
		).rejects.toThrow(RangeError);
	});
});

describe('normalizeMnemonic / validateMnemonic', () => {
	it('collapses double spaces, newlines and tabs, trims and lowercases', () => {
		const messy = `  ${TERRA_A1.split(' ').slice(0, 12).join('  ')}\n${TERRA_A1.split(' ').slice(12).join('\t ')}\n `;
		expect(normalizeMnemonic(messy)).toBe(TERRA_A1);
		expect(normalizeMnemonic(TERRA_A1.toUpperCase())).toBe(TERRA_A1);
	});

	it('accepts a messy mnemonic and derives the same address', async () => {
		const messy = `\n${TERRA_A1.replace(/ /g, '   ').replace('twelve', 'TWELVE\n')}  `;
		expect(validateMnemonic(messy)).toBe(TERRA_A1);
		expect(
			await deriveAddress({ mnemonic: messy, coinType: 330, accountIndex: 0, prefix: 'terra' }),
		).toBe('terra12dazwl3yq6nwrce052ah3fudkarglsgvacyvl9');
	});

	it('rejects a wrong checksum word without leaking any words', () => {
		const words = TERRA_A1.split(' ');
		words[23] = words[23] === 'abandon' ? 'zoo' : 'abandon';
		const bad = words.join(' ');
		let caught: unknown;
		try {
			validateMnemonic(bad);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(MnemonicError);
		expectNoWordsLeaked((caught as Error).message, bad);
	});

	it('rejects a non-wordlist word without leaking it', () => {
		const bad = TERRA_A1.replace('ostrich', 'ostrichx');
		expect(() => validateMnemonic(bad)).toThrow(MnemonicError);
		try {
			validateMnemonic(bad);
		} catch (error) {
			expectNoWordsLeaked((error as Error).message, bad);
		}
	});

	it.each([undefined, '', '   ', 42])('rejects missing mnemonic %j', (value) => {
		expect(() => validateMnemonic(value)).toThrow(MnemonicError);
	});

	it('rejects a wrong word count and reports only the count', () => {
		const eleven = TERRA_A1.split(' ').slice(0, 11).join(' ');
		expect(() => validateMnemonic(eleven)).toThrow(/got 11/);
	});
});

describe('testWalletCredential', () => {
	it('returns OK with an example Terra Classic address', async () => {
		const result = await testWalletCredential({ mnemonic: TERRA_A1, accountIndex: 1 });
		expect(result.status).toBe('OK');
		expect(result.message).toContain('terra1y8unua8dqwhmex3ftslmwptdzndclaupyey5gk');
		expectNoWordsLeaked(result.message.replace(/terra1\w+/, ''), TERRA_A1);
	});

	it('honours a coin type override for columbus-5', async () => {
		const result = await testWalletCredential({
			mnemonic: TERRA_A1,
			endpointOverrides: '{"columbus-5": {"coinType": 118}}',
		});
		expect(result.status).toBe('OK');
		expect(result.message).toContain('coin type 118');
	});

	it('reports an invalid mnemonic without leaking words', async () => {
		const bad = TERRA_A1.replace('field', 'abandon');
		const result = await testWalletCredential({ mnemonic: bad });
		expect(result.status).toBe('Error');
		expectNoWordsLeaked(result.message, bad);
	});

	it('reports invalid settings with field name and path', async () => {
		const result = await testWalletCredential({
			mnemonic: TERRA_A1,
			limits: '{"columbus-5": {"uluna": "1.5"}}',
		});
		expect(result).toEqual({
			status: 'Error',
			message: expect.stringContaining('"Limits" (limits) at $["columbus-5"].uluna'),
		});
	});

	it('reports invalid JSON in a field', async () => {
		const result = await testWalletCredential({ mnemonic: TERRA_A1, customChains: '[{' });
		expect(result.status).toBe('Error');
		expect(result.message).toContain('Custom Chains');
	});
});
