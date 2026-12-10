import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import { toDataObject, type CosmosSession } from './shared';
import { parseTxHash } from './validation';

/** Transaction → Get (R15): status of a transaction; unknown hashes yield `found: false`. */
export async function transactionGet(
	session: CosmosSession,
	ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	const { chain, settings } = await session.resolveReadChain(itemIndex);
	const hash = parseTxHash(ctx.getNodeParameter('txHash', itemIndex), 'Transaction Hash');
	const reader = await session.reader(chain, settings);
	const tx = await reader.getTx(hash);
	if (!tx) return { found: false, txHash: hash, chainId: chain.chainId };
	return toDataObject({
		found: true,
		txHash: tx.hash,
		chainId: chain.chainId,
		status: tx.code === 0 ? 'success' : 'failed',
		height: tx.height,
		code: tx.code,
		gasWanted: Number(tx.gasWanted),
		gasUsed: Number(tx.gasUsed),
		rawLog: tx.rawLog,
		events: tx.events.map((e) => ({
			type: e.type,
			attributes: e.attributes.map((a) => ({ key: a.key, value: a.value })),
		})),
	});
}
