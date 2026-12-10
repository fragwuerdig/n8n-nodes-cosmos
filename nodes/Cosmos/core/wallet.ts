import { EnglishMnemonic, stringToPath, type HdPath } from '@cosmjs/crypto';
import { DirectSecp256k1HdWallet } from '@cosmjs/proto-signing';

import { ChainConfigError, resolveChain } from './chains';
import { parseWalletSettings, SettingsError, type RawSettings } from './settings';

const MAX_BIP32_INDEX = 0x7fffffff;
const VALID_WORD_COUNTS = [12, 15, 18, 21, 24];

/** Error for an invalid mnemonic. Its message never contains any mnemonic words. */
export class MnemonicError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'MnemonicError';
	}
}

/** Trims, collapses all whitespace (incl. newlines) to single spaces and lowercases. */
export function normalizeMnemonic(raw: string): string {
	return raw.trim().split(/\s+/).join(' ').toLowerCase();
}

/** Normalizes and validates a mnemonic (BIP39 English wordlist + checksum). Returns the normalized phrase. */
export function validateMnemonic(raw: unknown): string {
	if (typeof raw !== 'string' || raw.trim() === '') {
		throw new MnemonicError('Mnemonic is missing');
	}
	const mnemonic = normalizeMnemonic(raw);
	const wordCount = mnemonic.split(' ').length;
	if (!VALID_WORD_COUNTS.includes(wordCount)) {
		throw new MnemonicError(
			`Invalid mnemonic: expected 12, 15, 18, 21 or 24 words, got ${wordCount}`,
		);
	}
	if (!isValidBip39(mnemonic)) {
		throw new MnemonicError(
			'Invalid mnemonic: it contains a word outside the BIP39 English wordlist or the checksum does not match',
		);
	}
	return mnemonic;
}

/** BIP39 English wordlist + checksum check. Library errors are dropped so no words can leak. */
function isValidBip39(mnemonic: string): boolean {
	try {
		new EnglishMnemonic(mnemonic);
		return true;
	} catch {
		return false;
	}
}

function assertIndex(value: number, what: string): void {
	if (!Number.isInteger(value) || value < 0 || value > MAX_BIP32_INDEX) {
		throw new RangeError(`${what} must be an integer between 0 and ${MAX_BIP32_INDEX}`);
	}
}

/** HD path `m/44'/<coinType>'/0'/0/<accountIndex>` (same scheme as Station and cosmjs). */
export function makeHdPath(coinType: number, accountIndex: number): HdPath {
	assertIndex(coinType, 'Coin type');
	assertIndex(accountIndex, 'Account index');
	return stringToPath(`m/44'/${coinType}'/0'/0/${accountIndex}`);
}

export interface WalletOptions {
	mnemonic: string;
	coinType: number;
	accountIndex: number;
	prefix: string;
}

/** Creates a fresh signer for one execution. Never cached globally. */
export async function createWallet(options: WalletOptions): Promise<DirectSecp256k1HdWallet> {
	const mnemonic = validateMnemonic(options.mnemonic);
	const hdPath = makeHdPath(options.coinType, options.accountIndex);
	// Library errors are not propagated: they could echo the input.
	const wallet = await DirectSecp256k1HdWallet.fromMnemonic(mnemonic, {
		hdPaths: [hdPath],
		prefix: options.prefix,
	}).catch(() => undefined);
	if (!wallet) throw new MnemonicError('Could not derive a wallet from the mnemonic');
	return wallet;
}

/** Address of the wallet's (single) account. */
export async function getAddress(wallet: DirectSecp256k1HdWallet): Promise<string> {
	const [account] = await wallet.getAccounts();
	return account.address;
}

export async function deriveAddress(options: WalletOptions): Promise<string> {
	return getAddress(await createWallet(options));
}

export interface CredentialTestResult {
	status: 'OK' | 'Error';
	message: string;
}

/** Raw credential data: mnemonic plus all settings fields. */
export type RawWalletCredential = RawSettings & { mnemonic?: unknown };

/**
 * Pure credential check used by the node's credentialTest method: validates the mnemonic
 * and all settings fields, then derives an example Terra Classic address.
 * Messages never contain the mnemonic.
 */
export async function testWalletCredential(
	credential: RawWalletCredential,
): Promise<CredentialTestResult> {
	try {
		const mnemonic = validateMnemonic(credential.mnemonic);
		const settings = parseWalletSettings(credential);
		const chain = resolveChain('terraClassic', settings);
		const address = await deriveAddress({
			mnemonic,
			coinType: chain.coinType,
			accountIndex: settings.accountIndex,
			prefix: chain.prefix,
		});
		return {
			status: 'OK',
			message: `Credential is valid. Example address (${chain.name}, coin type ${chain.coinType}, index ${settings.accountIndex}): ${address}`,
		};
	} catch (error) {
		const known =
			error instanceof MnemonicError ||
			error instanceof SettingsError ||
			error instanceof ChainConfigError ||
			error instanceof RangeError;
		return {
			status: 'Error',
			message: known ? (error as Error).message : 'Credential check failed',
		};
	}
}
