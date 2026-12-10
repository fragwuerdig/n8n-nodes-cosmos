import type { MsgSendEncodeObject } from '@cosmjs/stargate';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { movementsFromCoins } from '../core/limits';
import { runWriteAction, toDataObject, type CosmosSession } from './shared';
import { parseAddress, parseAmount, parseDenom } from './validation';

/** Bank → Send: MsgSend of one native coin (R9). */
export async function bankSend(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	return runWriteAction(session, ctx, itemIndex, 'Send native tokens', ({ chain, address }) => {
		const recipient = parseAddress(
			ctx.getNodeParameter('recipient', itemIndex),
			'Recipient',
			chain.prefix,
			chain.name,
		);
		const denom = parseDenom(ctx.getNodeParameter('denom', itemIndex), 'Denom');
		const amount = parseAmount(ctx.getNodeParameter('amount', itemIndex), 'Amount');
		const coins = [{ denom, amount }];
		const message: MsgSendEncodeObject = {
			typeUrl: '/cosmos.bank.v1beta1.MsgSend',
			value: { fromAddress: address, toAddress: recipient, amount: coins },
		};
		return {
			messages: [message],
			movements: movementsFromCoins(chain.chainId, coins),
			taxableSends: coins,
		};
	});
}

/**
 * Bank → Get Balance: all native balances of an address (R14). Without an address the
 * wallet's own address is used, which needs the credential; with an address it does not (R27).
 */
export async function bankGetBalance(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	const rawAddress = ctx.getNodeParameter('address', itemIndex, '') as string;
	let address: string;
	let { chain, settings } = await session.resolveReadChain(itemIndex);
	if (typeof rawAddress === 'string' && rawAddress.trim() !== '') {
		address = parseAddress(rawAddress, 'Address', chain.prefix, chain.name);
	} else {
		const wallet = await session.wallet(itemIndex, 'Get native balances of the own wallet');
		({ chain, settings, address } = wallet);
	}
	const reader = await session.reader(chain, settings);
	const balances = await reader.getAllBalances(address);
	return toDataObject({ chainId: chain.chainId, address, balances });
}
