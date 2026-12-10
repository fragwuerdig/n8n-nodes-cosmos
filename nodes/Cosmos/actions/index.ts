import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';

import { redactAndWrap, TxFailedError } from '../core/errors';
import { hasOwn } from '../core/settings';
import { bankGetBalance, bankSend } from './bank';
import { contractExecute, contractExecuteWithCw20, contractQuery } from './contract';
import { cw20Send } from './cw20';
import { CosmosSession, defaultDeps, describeError, errorDetails, type CosmosDeps } from './shared';
import { transactionGet } from './transaction';
import { InputError } from './validation';
import { walletGetAddress } from './wallet';

type ActionHandler = (
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
) => Promise<IDataObject>;

/** Handlers by `<resource>.<operation>`. */
export const ACTIONS: Readonly<Record<string, ActionHandler>> = {
	'bank.send': bankSend,
	'bank.getBalance': bankGetBalance,
	'cw20.send': cw20Send,
	'contract.execute': contractExecute,
	'contract.executeWithCw20': contractExecuteWithCw20,
	'contract.query': contractQuery,
	'transaction.get': transactionGet,
	'wallet.getAddress': walletGetAddress,
};

/**
 * Runs the node: items one after another (so write actions of one wallet are signed in
 * order), each output paired with its input item. Every error is redacted (mnemonic,
 * credential endpoint URLs) before it is thrown or returned as an error item.
 *
 * Retry safety across items: once an item of this execution may have put a transaction on
 * the chain (status submitted/pending/success, or a TxFailedError), a later item's error
 * no longer fails the node. Failing it would let n8n's "Retry On Fail" re-run the whole
 * execution and send the earlier items again. The error becomes an error item instead and
 * the remaining items still run. Before any broadcast, errors throw as usual unless
 * "Continue On Fail" is set.
 */
export async function executeCosmos(
	ctx: IExecuteFunctions,
	deps: CosmosDeps = defaultDeps,
): Promise<INodeExecutionData[][]> {
	const items = ctx.getInputData();
	const returnData: INodeExecutionData[] = [];
	const session = new CosmosSession(ctx, deps);
	try {
		for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
			const broadcastBefore = session.broadcastReached;
			try {
				const resource = ctx.getNodeParameter('resource', itemIndex) as string;
				const operation = ctx.getNodeParameter('operation', itemIndex) as string;
				const key = `${resource}.${operation}`;
				const handler = hasOwn(ACTIONS, key) ? ACTIONS[key] : undefined;
				if (!handler) {
					throw new InputError(`Unsupported operation "${operation}" for resource "${resource}"`);
				}
				const json = await handler(session, ctx, itemIndex);
				returnData.push({ json, pairedItem: { item: itemIndex } });
			} catch (error) {
				if (error instanceof TxFailedError) session.noteBroadcast();
				const wrapped = redactAndWrap(
					describeError(error),
					session.redactionSecrets(),
					ctx.getNode(),
					itemIndex,
				);
				if (ctx.continueOnFail() || broadcastBefore) {
					returnData.push({
						json: {
							error: wrapped.message,
							...(wrapped.description ? { description: wrapped.description } : {}),
							...errorDetails(error),
						},
						pairedItem: { item: itemIndex },
					});
					continue;
				}
				throw wrapped;
			}
		}
	} finally {
		await session.close();
	}
	return [returnData];
}
