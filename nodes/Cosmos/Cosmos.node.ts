import {
	NodeConnectionTypes,
	type ICredentialsDecrypted,
	type ICredentialTestFunctions,
	type IExecuteFunctions,
	type ILoadOptionsFunctions,
	type INodeCredentialTestResult,
	type INodeExecutionData,
	type INodePropertyOptions,
	type INodeType,
	type INodeTypeDescription,
} from 'n8n-workflow';

import { executeCosmos } from './actions';
import { CREDENTIAL_NAME } from './actions/shared';
import { listChainOptions } from './core/chains';
import { parseWalletSettings, type RawSettings, type WalletSettings } from './core/settings';
import { testWalletCredential, type RawWalletCredential } from './core/wallet';
import { bankFields, bankOperations } from './descriptions/BankDescription';
import { chainField } from './descriptions/common';
import { contractFields, contractOperations } from './descriptions/ContractDescription';
import { cw20Fields, cw20Operations } from './descriptions/Cw20Description';
import { transactionFields, transactionOperations } from './descriptions/TransactionDescription';
import { walletOperations } from './descriptions/WalletDescription';

/**
 * Cosmos node: send native and CW20 tokens, execute and query CosmWasm contracts and read
 * balances and transactions on Terra Classic, Terra 2, Osmosis, Cosmos Hub and custom chains.
 *
 * Programmatic style: write actions need local signing, a multi-step transaction pipeline
 * (limits, wallet lock, simulation, fee, broadcast, confirmation) and RPC clients, none of
 * which a declarative HTTP description can express.
 *
 * The credential is optional at the node level so read actions work without it (R27);
 * write actions, Wallet → Get Address and Bank → Get Balance without an address require it
 * and fail with a clear error otherwise.
 */
export class Cosmos implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Cosmos',
		name: 'cosmos',
		icon: { light: 'file:cosmos.svg', dark: 'file:cosmos.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'Send tokens and execute or query CosmWasm contracts on Cosmos SDK chains (amounts in base units)',
		defaults: {
			name: 'Cosmos',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'cosmosWalletApi',
				required: false,
				testedBy: 'cosmosWalletApiTest',
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Bank', value: 'bank' },
					{ name: 'Contract', value: 'contract' },
					{ name: 'CW20', value: 'cw20' },
					{ name: 'Transaction', value: 'transaction' },
					{ name: 'Wallet', value: 'wallet' },
				],
				default: 'bank',
			},
			...bankOperations,
			...contractOperations,
			...cw20Operations,
			...transactionOperations,
			...walletOperations,
			chainField,
			...bankFields,
			...contractFields,
			...cw20Fields,
			...transactionFields,
		],
	};

	methods = {
		loadOptions: {
			/** Presets plus the credential's custom chains; presets only if no (valid) credential. */
			async getChains(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				let settings: WalletSettings | undefined;
				try {
					const raw = await this.getCredentials(CREDENTIAL_NAME);
					settings = parseWalletSettings(raw as RawSettings);
				} catch {
					settings = undefined;
				}
				return listChainOptions(settings);
			},
		},
		credentialTest: {
			async cosmosWalletApiTest(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				return testWalletCredential((credential.data ?? {}) as RawWalletCredential);
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		return executeCosmos(this);
	}
}
