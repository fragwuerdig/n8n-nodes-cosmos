import type { INodeProperties } from 'n8n-workflow';

export const transactionOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['transaction'] } },
		options: [
			{
				name: 'Get',
				value: 'get',
				description: 'Get status, height and events of a transaction by its hash',
				action: 'Get transaction',
			},
		],
		default: 'get',
	},
];

export const transactionFields: INodeProperties[] = [
	{
		displayName: 'Transaction Hash',
		name: 'txHash',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['transaction'], operation: ['get'] } },
		description: 'Hash of the transaction (64 hex characters)',
	},
];
