import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// n8n loads community nodes as CommonJS. This test makes sure the pinned @cosmjs
// packages (CJS, with ESM-only noble/scure deps) can be require()d on this Node version.
const require = createRequire(__filename);

const TEST_MNEMONIC =
	'notice oak worry limit wrap speak medal online prefer cluster roof addict wrist behave treat actual wasp year salad speed social layer crew genius';

describe('cosmjs CommonJS smoke test', () => {
	it('requires all pinned @cosmjs packages', () => {
		for (const pkg of [
			'@cosmjs/proto-signing',
			'@cosmjs/stargate',
			'@cosmjs/cosmwasm',
			'@cosmjs/crypto',
		]) {
			expect(require(pkg)).toBeTypeOf('object');
		}
	});

	it('derives a cosmos address from a mnemonic via require()', async () => {
		const { DirectSecp256k1HdWallet } = require('@cosmjs/proto-signing');
		const { stringToPath } = require('@cosmjs/crypto');
		const wallet = await DirectSecp256k1HdWallet.fromMnemonic(TEST_MNEMONIC, {
			hdPaths: [stringToPath("m/44'/118'/0'/0/0")],
			prefix: 'cosmos',
		});
		const [account] = await wallet.getAccounts();
		// Golden address vectors are verified in test/core/wallet.test.ts (U3).
		expect(account.address).toMatch(/^cosmos1[02-9ac-hj-np-z]{38}$/);
	});
});
