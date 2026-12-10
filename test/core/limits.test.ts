import { describe, expect, it } from 'vitest';

import {
	AllowlistError,
	enforceAgentAllowlist,
	enforceLimits,
	LimitError,
	movementsFromCoins,
	type PlannedMovement,
} from '../../nodes/Cosmos/core/limits';
import { emptyWalletSettings, type WalletSettings } from '../../nodes/Cosmos/core/settings';

const CW20_X = 'terra1x46rqay4d3cssq8gxxvqz8xt6nwlz4td20k38v';
const DEX = 'terra1ccxwgew8aup6fysd7eafjzjz6hw89n40h273sgu3pl4lxrajnk5st2hvfh';
const OTHER = 'terra1fd68ah02gr2y8ze7tm9te7m70zlmc7vjyyhs6xlhsdmqqcjud4dql4wpxr';

function settings(partial: Partial<WalletSettings>): WalletSettings {
	return { ...emptyWalletSettings(), ...partial };
}

function catchError(fn: () => void): unknown {
	try {
		fn();
	} catch (error) {
		return error;
	}
	return undefined;
}

function expectLimitError(fn: () => void): LimitError {
	const err = catchError(fn);
	expect(err).toBeInstanceOf(LimitError);
	return err as LimitError;
}

function mv(chainId: string, token: string, amount: string): PlannedMovement {
	return { chainId, token, amount };
}

describe('enforceLimits', () => {
	it('AE1: rejects a token without a limit entry (default-deny)', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '1000000000' } } });
		const err = expectLimitError(() => enforceLimits([mv('columbus-5', 'uusd', '1000')], s));
		expect(err.reason).toBe('missing_limit');
		expect(err.message).toContain('uusd');
		expect(err.message).toContain('columbus-5');
		expect(err.message).toContain('Limits');
	});

	it('rejects when the chain has no limits at all', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '100' } } });
		const err = expectLimitError(() => enforceLimits([mv('phoenix-1', 'uluna', '1')], s));
		expect(err.reason).toBe('missing_limit');
		expect(err.message).toContain('phoenix-1');
	});

	it('rejects with empty limits settings', () => {
		expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', '1')], emptyWalletSettings()));
	});

	it('AE2: limits are per chain ID', () => {
		const s = settings({
			limits: {
				'columbus-5': { uluna: '5000000000' },
				'phoenix-1': { uluna: '10000000' },
			},
		});
		const err = expectLimitError(() => enforceLimits([mv('phoenix-1', 'uluna', '50000000')], s));
		expect(err.reason).toBe('exceeded');
		expect(err.message).toContain('uluna');
		expect(err.message).toContain('50000000');
		expect(err.message).toContain('10000000');
		expect(err.message).toContain('phoenix-1');
		expect(() => enforceLimits([mv('columbus-5', 'uluna', '50000000')], s)).not.toThrow();
	});

	it('AE3: rejects a CW20 movement above the CW20 limit', () => {
		const s = settings({ limits: { 'columbus-5': { [CW20_X]: '1000000' } } });
		const err = expectLimitError(() => enforceLimits([mv('columbus-5', CW20_X, '2000000')], s));
		expect(err.reason).toBe('exceeded');
		expect(err.token).toBe(CW20_X);
		expect(err.amount).toBe('2000000');
		expect(err.limit).toBe('1000000');
		expect(err.message).toContain(CW20_X);
		expect(() => enforceLimits([mv('columbus-5', CW20_X, '1000000')], s)).not.toThrow();
	});

	it('AE5: no movements (execute without funds) passes even without any limits', () => {
		expect(() => enforceLimits([], emptyWalletSettings())).not.toThrow();
		expect(() =>
			enforceLimits(movementsFromCoins('columbus-5', []), emptyWalletSettings()),
		).not.toThrow();
		expect(() =>
			enforceLimits(movementsFromCoins('columbus-5', undefined), emptyWalletSettings()),
		).not.toThrow();
	});

	it('AE5: funds are checked coin by coin', () => {
		const funds = [
			{ denom: 'uluna', amount: '100' },
			{ denom: 'uusd', amount: '5' },
		];
		const movements = movementsFromCoins('columbus-5', funds);
		expect(movements).toEqual([mv('columbus-5', 'uluna', '100'), mv('columbus-5', 'uusd', '5')]);

		// uusd has no limit -> rejected although uluna is fine.
		const onlyLuna = settings({ limits: { 'columbus-5': { uluna: '100' } } });
		const err = expectLimitError(() => enforceLimits(movements, onlyLuna));
		expect(err.token).toBe('uusd');

		// uusd over its limit -> rejected.
		const smallUsd = settings({ limits: { 'columbus-5': { uluna: '100', uusd: '4' } } });
		expect(expectLimitError(() => enforceLimits(movements, smallUsd)).token).toBe('uusd');

		const both = settings({ limits: { 'columbus-5': { uluna: '100', uusd: '5' } } });
		expect(() => enforceLimits(movements, both)).not.toThrow();
	});

	it('AE6: the same check yields the same error regardless of caller (simulate or real run)', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '10' } } });
		const a = expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', '11')], s));
		const b = expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', '11')], s));
		expect(a.message).toBe(b.message);
	});

	it('an amount exactly equal to the limit is allowed, limit + 1 is not', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '1000' } } });
		expect(() => enforceLimits([mv('columbus-5', 'uluna', '1000')], s)).not.toThrow();
		expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', '1001')], s));
	});

	it('sums the same token within one transaction before checking', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '100' } } });
		const funds = [
			{ denom: 'uluna', amount: '60' },
			{ denom: 'uluna', amount: '60' },
		];
		const err = expectLimitError(() => enforceLimits(movementsFromCoins('columbus-5', funds), s));
		expect(err.amount).toBe('120');
		expect(err.limit).toBe('100');
		expect(err.message).toContain('120');
	});

	it('sums across separate movements (e.g. send amount + funds) but not across chains', () => {
		const s = settings({
			limits: { 'columbus-5': { uluna: '100' }, 'phoenix-1': { uluna: '100' } },
		});
		expect(() =>
			enforceLimits([mv('columbus-5', 'uluna', '100'), mv('phoenix-1', 'uluna', '100')], s),
		).not.toThrow();
		expectLimitError(() =>
			enforceLimits([mv('columbus-5', 'uluna', '50'), mv('columbus-5', 'uluna', '51')], s),
		);
	});

	it('a limit of "0" explicitly blocks the token', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '0' } } });
		const err = expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', '1')], s));
		expect(err.reason).toBe('exceeded');
		expect(err.limit).toBe('0');
		expect(err.message).toContain('blocked');
	});

	it('compares amounts beyond Number.MAX_SAFE_INTEGER exactly via BigInt', () => {
		// 2^53 + 1 and 2^53 are equal as Numbers.
		const limit = '9007199254740992';
		const over = '9007199254740993';
		const s = settings({ limits: { 'columbus-5': { uluna: limit } } });
		expect(() => enforceLimits([mv('columbus-5', 'uluna', limit)], s)).not.toThrow();
		expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', over)], s));

		const huge = '340282366920938463463374607431768211455'; // u128 max
		const big = settings({ limits: { 'columbus-5': { uluna: huge } } });
		expect(() =>
			enforceLimits([mv('columbus-5', 'uluna', huge), mv('columbus-5', 'uluna', '0')], big),
		).not.toThrow();
		const err = expectLimitError(() =>
			enforceLimits([mv('columbus-5', 'uluna', huge), mv('columbus-5', 'uluna', '1')], big),
		);
		expect(err.amount).toBe('340282366920938463463374607431768211456');
	});

	it.each(['', ' 1', '1.5', '-1', '1e6', '0x10', 'abc', '١٢'])(
		'rejects a malformed movement amount %j',
		(amount) => {
			const s = settings({ limits: { 'columbus-5': { uluna: '1000000' } } });
			const err = expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', amount)], s));
			expect(err.reason).toBe('invalid_movement');
		},
	);

	it('rejects a non-string amount defensively', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '1000000' } } });
		const bad = { chainId: 'columbus-5', token: 'uluna', amount: 5 } as unknown as PlannedMovement;
		expect(expectLimitError(() => enforceLimits([bad], s)).reason).toBe('invalid_movement');
	});

	it('rejects movements with an empty chain ID or token', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '1000000' } } });
		expectLimitError(() => enforceLimits([mv('', 'uluna', '1')], s));
		expectLimitError(() => enforceLimits([mv('columbus-5', '', '1')], s));
	});

	it('rejects a malformed configured limit defensively (fail closed)', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '1.5' } } });
		expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', '1')], s));
	});

	it('does not treat prototype keys as limit entries', () => {
		const s = settings({ limits: {} });
		expect(expectLimitError(() => enforceLimits([mv('constructor', 'uluna', '1')], s)).reason).toBe(
			'missing_limit',
		);
		const s2 = settings({ limits: { 'columbus-5': {} } });
		expect(
			expectLimitError(() => enforceLimits([mv('columbus-5', 'toString', '1')], s2)).reason,
		).toBe('missing_limit');
	});

	it('error messages contain no settings beyond the offending entry', () => {
		const s = settings({ limits: { 'columbus-5': { uluna: '10', uusd: '777777' } } });
		const err = expectLimitError(() => enforceLimits([mv('columbus-5', 'uluna', '11')], s));
		expect(err.message).not.toContain('777777');
	});
});

describe('movementsFromCoins', () => {
	it('maps coins to movements and keeps order and duplicates', () => {
		expect(
			movementsFromCoins('osmosis-1', [
				{ denom: 'uosmo', amount: '1' },
				{ denom: 'ibc/ABC', amount: '2' },
				{ denom: 'uosmo', amount: '3' },
			]),
		).toEqual([
			mv('osmosis-1', 'uosmo', '1'),
			mv('osmosis-1', 'ibc/ABC', '2'),
			mv('osmosis-1', 'uosmo', '3'),
		]);
	});
});

describe('enforceAgentAllowlist', () => {
	const allowlist = settings({ agentContractAllowlist: { 'columbus-5': [DEX] } });

	it('allows an allowlisted contract when running as AI tool', () => {
		expect(() =>
			enforceAgentAllowlist({ chainId: 'columbus-5', contract: DEX, isAgentTool: true }, allowlist),
		).not.toThrow();
	});

	it('rejects a contract that is not on the allowlist when running as AI tool', () => {
		const err = catchError(() =>
			enforceAgentAllowlist(
				{ chainId: 'columbus-5', contract: OTHER, isAgentTool: true },
				allowlist,
			),
		);
		expect(err).toBeInstanceOf(AllowlistError);
		expect((err as Error).message).toContain(OTHER);
		expect((err as Error).message).toContain('columbus-5');
		expect((err as Error).message).toContain('Agent Contract Allowlist');
	});

	it('allowlist entries are per chain ID', () => {
		const err = catchError(() =>
			enforceAgentAllowlist({ chainId: 'phoenix-1', contract: DEX, isAgentTool: true }, allowlist),
		);
		expect(err).toBeInstanceOf(AllowlistError);
	});

	it('an empty or missing allowlist blocks contract execution for agents', () => {
		for (const s of [
			emptyWalletSettings(),
			settings({ agentContractAllowlist: { 'columbus-5': [] } }),
		]) {
			const err = catchError(() =>
				enforceAgentAllowlist({ chainId: 'columbus-5', contract: DEX, isAgentTool: true }, s),
			);
			expect(err).toBeInstanceOf(AllowlistError);
			expect((err as Error).message).toMatch(/AI agents requires .*Agent Contract Allowlist/);
		}
	});

	it('does not match prototype keys as chain entries', () => {
		const err = catchError(() =>
			enforceAgentAllowlist(
				{ chainId: 'constructor', contract: DEX, isAgentTool: true },
				allowlist,
			),
		);
		expect(err).toBeInstanceOf(AllowlistError);
	});

	it('does not apply outside AI tool mode', () => {
		expect(() =>
			enforceAgentAllowlist(
				{ chainId: 'columbus-5', contract: OTHER, isAgentTool: false },
				emptyWalletSettings(),
			),
		).not.toThrow();
	});
});
