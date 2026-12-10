import type { INodeProperties } from 'n8n-workflow';

export const walletOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['wallet'] } },
		options: [
			{
				name: 'Get Address',
				value: 'getAddress',
				description: 'Get the wallet address of the credential for the selected chain',
				action: 'Get wallet address',
			},
		],
		default: 'getAddress',
	},
];
