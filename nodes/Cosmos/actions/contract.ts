import { toBase64, toUtf8 } from '@cosmjs/encoding';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { movementsFromCoins } from '../core/limits';
import { executeContractMessage } from './cw20';
import { runWriteAction, toDataObject, type CosmosSession } from './shared';
import { parseAddress, parseAmount, parseFunds, parseJsonObject } from './validation';

/**
 * Contract → Execute (R11, R12): MsgExecuteContract with optional funds. Funds are
 * movements checked against the limits; the target must not be a CW20 token (R21) and,
 * in agent mode, must be on the allowlist.
 */
export async function contractExecute(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	return runWriteAction(session, ctx, itemIndex, 'Execute contract', ({ chain, address }) => {
		const contract = parseAddress(
			ctx.getNodeParameter('contract', itemIndex),
			'Contract',
			chain.prefix,
			chain.name,
		);
		const msg = parseJsonObject(ctx.getNodeParameter('message', itemIndex), 'Message');
		const funds = parseFunds(ctx.getNodeParameter('funds', itemIndex, '[]'), 'Funds');
		return {
			messages: [executeContractMessage(address, contract, msg, funds)],
			movements: movementsFromCoins(chain.chainId, funds),
			cw20CheckContracts: [contract],
			allowlistContracts: [contract],
		};
	});
}

/**
 * Contract → Execute with CW20 (R11): CW20 `send` on the token contract, which transfers
 * the tokens to the destination contract and calls it with the base64-encoded hook message.
 * The movement is the CW20 amount; the agent allowlist applies to the destination contract
 * (the contract whose logic runs). No CW20 detection: the token contract is a CW20 by design.
 */
export async function contractExecuteWithCw20(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	return runWriteAction(
		session,
		ctx,
		itemIndex,
		'Execute contract with CW20 tokens',
		({ chain, address }) => {
			const token = parseAddress(
				ctx.getNodeParameter('cw20Contract', itemIndex),
				'CW20 Contract',
				chain.prefix,
				chain.name,
			);
			const contract = parseAddress(
				ctx.getNodeParameter('contract', itemIndex),
				'Contract',
				chain.prefix,
				chain.name,
			);
			const amount = parseAmount(ctx.getNodeParameter('amount', itemIndex), 'Amount');
			const hook = parseJsonObject(ctx.getNodeParameter('hookMessage', itemIndex), 'Hook Message');
			const send = { contract, amount, msg: toBase64(toUtf8(JSON.stringify(hook))) };
			return {
				messages: [executeContractMessage(address, token, { send })],
				movements: [{ chainId: chain.chainId, token, amount }],
				allowlistContracts: [contract],
			};
		},
	);
}

/** Contract → Smart Query (R13): read-only, works without a credential. */
export async function contractQuery(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	const { chain, settings } = await session.resolveReadChain(itemIndex);
	const contract = parseAddress(
		ctx.getNodeParameter('contract', itemIndex),
		'Contract',
		chain.prefix,
		chain.name,
	);
	const query = parseJsonObject(ctx.getNodeParameter('query', itemIndex), 'Query');
	const reader = await session.reader(chain, settings);
	const response = await reader.queryContractSmart(contract, query);
	// Objects become the item as-is; other JSON values (arrays, scalars) are wrapped.
	if (typeof response === 'object' && response !== null && !Array.isArray(response)) {
		return toDataObject(response);
	}
	return toDataObject({ result: response ?? null });
}
