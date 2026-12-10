import { NodeOperationError, type INode } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { Cw20DetectionError } from '../../nodes/Cosmos/core/cw20';
import {
	ChainIdMismatchError,
	REDACTED,
	redactAndWrap,
	redactSecrets,
	SequenceMismatchError,
	TxFailedError,
	type RedactionSecrets,
} from '../../nodes/Cosmos/core/errors';

// Not a funded wallet; only used as redaction input.
const MNEMONIC = 'surround miss nominee dream gap cross assault thank captain prosper drop duty';
const WORDS = MNEMONIC.split(' ');
const PRIV_HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';
const PRIV_B64 = Buffer.from(PRIV_HEX, 'hex').toString('base64');
const TX_HASH = '9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08';

const SECRETS: RedactionSecrets = { mnemonic: MNEMONIC, privateKeyHexes: [PRIV_HEX] };

const NODE: INode = {
	id: 'node-1',
	name: 'Cosmos',
	type: 'n8n-nodes-cosmos.cosmos',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

function expectNoMnemonicWords(text: string): void {
	for (const word of WORDS.filter((w) => w.length >= 4)) {
		expect(text.toLowerCase()).not.toMatch(new RegExp(`\\b${word}\\b`));
	}
}

describe('redactSecrets', () => {
	it('redacts the full mnemonic regardless of whitespace and case', () => {
		const messy = MNEMONIC.toUpperCase().split(' ').join('\n  ');
		const out = redactSecrets(`bad phrase: ${messy}!`, SECRETS);
		expect(out).toBe(`bad phrase: ${REDACTED}!`);
	});

	it('redacts a single mnemonic word (≥ 4 chars) as a whole word, case-insensitive', () => {
		const out = redactSecrets('word "Captain" is not valid; prosper.', SECRETS);
		expect(out).toBe(`word "${REDACTED}" is not valid; ${REDACTED}.`);
	});

	it('keeps mnemonic words shorter than 4 chars and words that only contain a mnemonic word', () => {
		const out = redactSecrets('gap analysis; missing dreams', SECRETS);
		expect(out).toBe('gap analysis; missing dreams');
	});

	it('redacts every mnemonic word in a partial phrase', () => {
		const out = redactSecrets(`leaked: ${WORDS.slice(2, 8).join(' ')}`, SECRETS);
		expectNoMnemonicWords(out);
		expect(out).toContain('gap'); // 3 chars, below the threshold
	});

	it('redacts private key hex in any case and its base64 form', () => {
		const out = redactSecrets(
			`key=${PRIV_HEX} KEY=${PRIV_HEX.toUpperCase()} b64=${PRIV_B64}`,
			SECRETS,
		);
		expect(out).toBe(`key=${REDACTED} KEY=${REDACTED} b64=${REDACTED}`);
	});

	it('removes long hex/base64 blobs (tx bytes) but keeps tx hashes and addresses', () => {
		const txBytes = Buffer.alloc(300, 7).toString('base64');
		const txHex = 'ab'.repeat(150);
		const addr = 'terra1x46rqay4d3cssq8gxxvqz8xt6nwlz4td20k38v';
		const out = redactSecrets(`tx ${txBytes} hex ${txHex} hash ${TX_HASH} to ${addr}`, {});
		expect(out).toBe(`tx ${REDACTED} hex ${REDACTED} hash ${TX_HASH} to ${addr}`);
	});

	it('removes URL userinfo, query strings and fragments but keeps host and path', () => {
		const out = redactSecrets(
			'request to https://user:pa55@rpc.example.com:443/v1/status?apikey=SECRET&x=1#frag failed; ' +
				'also wss://node.example.org/websocket?token=abc, plain https://lcd.example.com/cosmos.',
			{},
		);
		expect(out).toBe(
			`request to https://${REDACTED}@rpc.example.com:443/v1/status?${REDACTED}#${REDACTED} failed; ` +
				`also wss://node.example.org/websocket?${REDACTED}, plain https://lcd.example.com/cosmos.`,
		);
		expect(out).not.toContain('SECRET');
		expect(out).not.toContain('pa55');
	});

	it('redacts extra secrets such as API keys in URL paths', () => {
		const out = redactSecrets('GET https://rpc.example.com/k3yABCD/status failed', {
			extraSecrets: ['k3yABCD', 'ab'],
		});
		expect(out).toBe(`GET https://rpc.example.com/${REDACTED}/status failed`);
	});

	it('leaves ordinary messages untouched', () => {
		const msg = `Transaction ${TX_HASH} was included in block 12 but failed with code 5: insufficient funds`;
		expect(redactSecrets(msg, SECRETS)).toBe(msg);
	});
});

describe('redactAndWrap', () => {
	it('returns a fresh NodeOperationError without cause or original stack', () => {
		const original = new Error(`derivation failed for ${MNEMONIC} with key ${PRIV_HEX}`);
		original.stack = `Error: derivation failed for ${MNEMONIC}\n    at secretFrame (wallet.ts:1:1)`;

		const wrapped = redactAndWrap(original, SECRETS, NODE, 3);

		expect(wrapped).toBeInstanceOf(NodeOperationError);
		expect(wrapped).not.toBe(original);
		expect(wrapped.message).toBe(`derivation failed for ${REDACTED} with key ${REDACTED}`);
		expect('cause' in wrapped).toBe(false);
		expect(wrapped.cause).toBeUndefined();
		expect(wrapped.stack ?? '').not.toContain('secretFrame');
		expect(wrapped.stack ?? '').not.toContain('surround');
		expect(wrapped.errorResponse).toBeUndefined();
		expect(wrapped.context.itemIndex).toBe(3);

		const serialized = JSON.stringify(wrapped) + JSON.stringify(wrapped.toJSON?.());
		expectNoMnemonicWords(serialized);
		expect(serialized).not.toContain(PRIV_HEX);
	});

	it('sanitizes a string description of the original error', () => {
		const original = Object.assign(new Error('failed'), {
			description: `phrase was ${MNEMONIC}; see https://rpc.example.com/?key=abc`,
		});
		const wrapped = redactAndWrap(original, SECRETS, NODE, 0);
		expect(wrapped.description).toBe(
			`phrase was ${REDACTED}; see https://rpc.example.com/?${REDACTED}`,
		);
	});

	it('handles thrown strings and non-error values', () => {
		expect(redactAndWrap(`oops ${WORDS[0]}`, SECRETS, NODE, 0).message).toBe(`oops ${REDACTED}`);
		expect(redactAndWrap({ secret: MNEMONIC }, SECRETS, NODE, 0).message).toBe('Unknown error');
	});

	it('redacts endpoint credentials from CW20 detection errors (U4 note)', () => {
		const original = new Cw20DetectionError(
			'Could not check whether contract "terra1abc" is a CW20 token (token_info query failed: ' +
				'request to https://rpc.example.com/?api_key=TOPSECRET failed)',
			'columbus-5',
			'terra1abc',
		);
		const wrapped = redactAndWrap(original, SECRETS, NODE, 1);
		expect(wrapped.message).not.toContain('TOPSECRET');
		expect(wrapped.message).toContain('https://rpc.example.com/?[REDACTED]');
	});

	it('keeps the details of pipeline errors readable', () => {
		const failed = new TxFailedError('deliverTx', {
			txHash: TX_HASH,
			code: 5,
			codespace: 'sdk',
			rawLog: 'insufficient funds',
			height: 42,
		});
		expect(redactAndWrap(failed, SECRETS, NODE, 0).message).toBe(
			`Transaction ${TX_HASH} was included in block 42 but failed with code 5 (sdk): insufficient funds`,
		);
		expect(
			redactAndWrap(new ChainIdMismatchError('columbus-5', 'phoenix-1'), SECRETS, NODE, 0).message,
		).toContain('"phoenix-1"');
		expect(redactAndWrap(new SequenceMismatchError(4, 12), SECRETS, NODE, 0).message).toContain(
			'4 attempts',
		);
	});
});

describe('TxFailedError', () => {
	it('carries hash, code and log for the node to format', () => {
		const err = new TxFailedError('checkTx', {
			txHash: TX_HASH,
			code: 13,
			codespace: 'sdk',
			rawLog: 'insufficient fee',
		});
		expect(err).toMatchObject({
			stage: 'checkTx',
			txHash: TX_HASH,
			code: 13,
			codespace: 'sdk',
			rawLog: 'insufficient fee',
		});
		expect(err.message).toContain('not added to the mempool');
	});
});
