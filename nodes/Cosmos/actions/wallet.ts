import type { IDataObject, IExecuteFunctions } from 'n8n-workflow';

import type { CosmosSession } from './shared';

/** Wallet → Get Address (R16): address for the selected chain, derived locally. */
export async function walletGetAddress(
	session: CosmosSession,
	_ctx: IExecuteFunctions,
	itemIndex: number,
): Promise<IDataObject> {
	const { chain, settings, address } = await session.wallet(itemIndex, 'Get wallet address');
	return {
		address,
		chainId: chain.chainId,
		chain: chain.name,
		prefix: chain.prefix,
		coinType: chain.coinType,
		accountIndex: settings.accountIndex,
		hdPath: `m/44'/${chain.coinType}'/0'/0/${settings.accountIndex}`,
	};
}
