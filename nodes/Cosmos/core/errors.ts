/**
 * Error types of the transaction pipeline and the secret redactor every error passes
 * through before it leaves the node.
 *
 * redactAndWrap() builds a NEW NodeOperationError from a sanitized message only: no
 * `cause`, no original stack, no error response object. Anything that could carry the
 * mnemonic, a private key, signed tx bytes or endpoint credentials is removed first.
 */

import { NodeOperationError, type INode } from 'n8n-workflow';

// ---------------------------------------------------------------------------
// Pipeline error types (formatted by the node, U7)
// ---------------------------------------------------------------------------

export type TxFailureStage = 'checkTx' | 'deliverTx';

export interface TxFailureDetails {
	/** Locally computed hash of the signed transaction (uppercase hex). */
	txHash: string;
	code: number;
	codespace?: string;
	rawLog?: string;
	/** Block height (deliverTx only). */
	height?: number;
	gasWanted?: number;
	gasUsed?: number;
}

/**
 * The chain rejected the transaction with a code ≠ 0 (R25):
 * - `checkTx`: rejected on submission; the transaction is not in the mempool.
 * - `deliverTx`: included in a block but failed; the fee (and sequence) was consumed.
 */
export class TxFailedError extends Error {
	readonly txHash: string;
	readonly code: number;
	readonly codespace?: string;
	readonly rawLog?: string;
	readonly height?: number;
	readonly gasWanted?: number;
	readonly gasUsed?: number;

	constructor(
		readonly stage: TxFailureStage,
		details: TxFailureDetails,
	) {
		const where =
			stage === 'checkTx'
				? 'was rejected by the node and not added to the mempool'
				: `was included in block ${details.height ?? '?'} but failed`;
		const space = details.codespace ? ` (${details.codespace})` : '';
		const log = details.rawLog ? `: ${details.rawLog}` : '';
		super(`Transaction ${details.txHash} ${where} with code ${details.code}${space}${log}`);
		this.name = 'TxFailedError';
		this.txHash = details.txHash;
		this.code = details.code;
		this.codespace = details.codespace;
		this.rawLog = details.rawLog;
		this.height = details.height;
		this.gasWanted = details.gasWanted;
		this.gasUsed = details.gasUsed;
	}
}

/** The RPC endpoint serves a different chain than the one configured. Nothing was signed. */
export class ChainIdMismatchError extends Error {
	constructor(
		readonly expected: string,
		readonly actual: string,
	) {
		super(
			`The RPC endpoint reports chain ID "${actual}", but "${expected}" is configured. ` +
				'Check the endpoint overrides in the credential. Nothing was signed.',
		);
		this.name = 'ChainIdMismatchError';
	}
}

/** Sequence mismatch persisted after all retries. Nothing was accepted by the chain. */
export class SequenceMismatchError extends Error {
	constructor(
		readonly attempts: number,
		readonly lastExpected?: number,
	) {
		super(
			`Account sequence mismatch persisted after ${attempts} attempts` +
				(lastExpected === undefined ? '' : ` (chain last expected ${lastExpected})`) +
				'. Another process may be sending from the same wallet. The transaction was not sent.',
		);
		this.name = 'SequenceMismatchError';
	}
}

/** Connecting to the RPC endpoint failed or the endpoint runs an unsupported version. */
export class RpcConnectionError extends Error {
	constructor(detail: string) {
		super(
			`Could not connect to the RPC endpoint: ${detail}. ` +
				'Only chains running CometBFT/Tendermint 0.37 or newer are supported.',
		);
		this.name = 'RpcConnectionError';
	}
}

/** Gas simulation failed (before signing). */
export class SimulationError extends Error {
	constructor(detail: string) {
		super(`Transaction simulation failed: ${detail}. The transaction was not signed.`);
		this.name = 'SimulationError';
	}
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

export interface RedactionSecrets {
	/** The wallet mnemonic (any whitespace/case). Every word with ≥ 4 chars is redacted. */
	mnemonic?: string;
	/** Derived private keys as hex. Redacted as hex (any case) and as base64. */
	privateKeyHexes?: readonly string[];
	/** Further literal secrets, e.g. API keys embedded in endpoint URL paths. */
	extraSecrets?: readonly string[];
}

export const REDACTED = '[REDACTED]';

/** Minimum length of a mnemonic word or extra secret to be redacted on its own. */
const MIN_SECRET_WORD_LENGTH = 4;
/** Long base64/hex runs (signed tx bytes, keys in other encodings). */
const BLOB_RE = /[A-Za-z0-9+/]{200,}={0,2}/g;
/** URLs with any scheme, up to whitespace, quotes or closing brackets. */
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`)\]}]+/gi;

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function replaceAllInsensitive(text: string, secret: string): string {
	if (secret === '') return text;
	return text.replace(new RegExp(escapeRegExp(secret), 'gi'), REDACTED);
}

/** Removes userinfo, query string and fragment from one URL, keeping scheme, host and path. */
function redactUrl(match: string): string {
	// Sentence punctuation directly after a URL is not part of it.
	const trailing = /[.,;:!?]+$/.exec(match)?.[0] ?? '';
	const url = match.slice(0, match.length - trailing.length);
	return (
		url
			.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@\s]*@/i, `$1${REDACTED}@`)
			.replace(/\?[^#]*/, `?${REDACTED}`)
			.replace(/#.*$/, `#${REDACTED}`) + trailing
	);
}

function hexToBase64(hex: string): string | undefined {
	return /^(?:[0-9a-fA-F]{2})+$/.test(hex) ? Buffer.from(hex, 'hex').toString('base64') : undefined;
}

/** Returns `text` with all secrets, long blobs and URL credentials/query strings removed. */
export function redactSecrets(text: string, secrets: RedactionSecrets): string {
	let out = text;

	// Full mnemonic first (words separated by any whitespace), then the single words.
	const words =
		typeof secrets.mnemonic === 'string'
			? secrets.mnemonic.trim().split(/\s+/).filter(Boolean)
			: [];
	if (words.length > 0) {
		out = out.replace(new RegExp(words.map(escapeRegExp).join('\\s+'), 'gi'), REDACTED);
	}

	for (const hex of secrets.privateKeyHexes ?? []) {
		if (typeof hex !== 'string' || hex === '') continue;
		out = replaceAllInsensitive(out, hex);
		const b64 = hexToBase64(hex);
		if (b64) out = out.split(b64).join(REDACTED);
	}

	// Longest first, so a secret containing another one is removed as a whole.
	const extras = [...(secrets.extraSecrets ?? [])]
		.filter((s): s is string => typeof s === 'string' && s.length >= MIN_SECRET_WORD_LENGTH)
		.sort((a, b) => b.length - a.length);
	for (const secret of extras) out = replaceAllInsensitive(out, secret);

	out = out.replace(BLOB_RE, REDACTED);
	out = out.replace(URL_RE, redactUrl);

	const uniqueWords = new Set(
		words.map((w) => w.toLowerCase()).filter((w) => w.length >= MIN_SECRET_WORD_LENGTH),
	);
	for (const word of uniqueWords) {
		// Whole word only: letters/digits directly adjacent mean it is part of another word.
		out = out.replace(
			new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(word)}(?=$|[^A-Za-z0-9])`, 'gi'),
			`$1${REDACTED}`,
		);
	}
	return out;
}

/** Best-effort message of an unknown thrown value, without touching nested objects. */
export function errorMessageOf(error: unknown): string {
	if (error instanceof Error) return error.message || error.name || 'Unknown error';
	if (typeof error === 'string') return error;
	return 'Unknown error';
}

/**
 * Turns any error into a fresh NodeOperationError for `itemIndex` that contains only
 * sanitized text: message and (if the original had a string `description`) description.
 * The original error is not attached in any form (no `cause`, no stack, no response).
 */
export function redactAndWrap(
	error: unknown,
	secrets: RedactionSecrets,
	node: INode,
	itemIndex: number,
): NodeOperationError {
	const message = redactSecrets(errorMessageOf(error), secrets);
	const rawDescription =
		typeof error === 'object' && error !== null && 'description' in error
			? (error as { description?: unknown }).description
			: undefined;
	const description =
		typeof rawDescription === 'string' && rawDescription !== ''
			? redactSecrets(rawDescription, secrets)
			: undefined;

	// A string (not the original error) is passed, so n8n builds its own inner error from
	// the sanitized message; that inner `cause` is dropped as well.
	const wrapped = new NodeOperationError(node, message, { itemIndex, description, level: 'error' });
	delete (wrapped as { cause?: unknown }).cause;
	return wrapped;
}
