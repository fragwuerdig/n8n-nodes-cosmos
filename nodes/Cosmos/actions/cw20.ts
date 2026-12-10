import { toUtf8 } from '@cosmjs/encoding';
import type { MsgExecuteContractEncodeObject } from '@cosmjs/cosmwasm';
import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { runWriteAction, type CosmosSession } from './shared';
import { parseAddress, parseAmount } from './validation';

/** MsgExecuteContract with the JSON message encoded as UTF-8 bytes, as cosmjs expects. */
export function executeContractMessage(
	sender: string,
	contract: string,
	msg: Record<string, unknown>,
	funds: Array<{ denom: string; amount: string }> = [],
): MsgExecuteContractEncodeObject {
	return {
		typeUrl: '/cosmwasm.wasm.v1.MsgExecuteContract',
		value: { sender, contract, msg: toUtf8(JSON.stringify(msg)), funds },
	};
}

/** CW20 → Send: `{"transfer": {recipient, amount}}` on the token contract (R10). */
export async function cw20Send(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	return runWriteAction(session, ctx, itemIndex, 'Send CW20 tokens', ({ chain, address }) => {
		const token = parseAddress(
			ctx.getNodeParameter('cw20Contract', itemIndex),
			'CW20 Contract',
			chain.prefix,
			chain.name,
		);
		const recipient = parseAddress(
			ctx.getNodeParameter('recipient', itemIndex),
			'Recipient',
			chain.prefix,
			chain.name,
		);
		const amount = parseAmount(ctx.getNodeParameter('amount', itemIndex), 'Amount');
		return {
			messages: [executeContractMessage(address, token, { transfer: { recipient, amount } })],
			// The CW20 limit is keyed by the token contract address.
			movements: [{ chainId: chain.chainId, token, amount }],
		};
	});
}
