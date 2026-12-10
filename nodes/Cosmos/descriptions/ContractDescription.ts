import type { INodeProperties } from 'n8n-workflow';

import { BASE_UNITS_HINT, writeFields } from './common';

const show = (operation: string[]) => ({ show: { resource: ['contract'], operation } });

export const contractOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['contract'] } },
		options: [
			{
				name: 'Execute',
				value: 'execute',
				description:
					'Execute a CosmWasm contract, optionally with native funds in base units (not on CW20 token contracts)',
				action: 'Execute contract',
			},
			{
				name: 'Execute with CW20',
				value: 'executeWithCw20',
				description: 'Send CW20 tokens (base units) to a contract and call it with a hook message',
				action: 'Execute contract with CW20 tokens',
			},
			{
				name: 'Smart Query',
				value: 'query',
				description: 'Run a read-only smart query against a contract',
				action: 'Query contract',
			},
		],
		default: 'execute',
	},
];

export const contractFields: INodeProperties[] = [
	{
		displayName: 'CW20 Contract',
		name: 'cw20Contract',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'terra1…',
		displayOptions: show(['executeWithCw20']),
		description: 'Address of the CW20 token contract whose tokens are sent',
	},
	{
		displayName: 'Contract',
		name: 'contract',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'terra1…',
		displayOptions: show(['execute', 'query']),
		description: 'Address of the contract',
	},
	{
		displayName: 'Contract',
		name: 'contract',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'terra1…',
		displayOptions: show(['executeWithCw20']),
		description: 'Address of the contract that receives the tokens and the hook message',
	},
	{
		displayName: 'Message',
		name: 'message',
		type: 'json',
		required: true,
		default: '{}',
		displayOptions: show(['execute']),
		description: 'Execute message as JSON object, e.g. {"claim": {}}',
	},
	{
		displayName: 'Funds',
		name: 'funds',
		type: 'json',
		default: '[]',
		displayOptions: show(['execute']),
		description:
			'Native coins to attach, in base units, e.g. [{"denom": "uluna", "amount": "1000000"}]. Leave [] for none.',
	},
	{
		displayName: 'Amount',
		name: 'amount',
		type: 'string',
		required: true,
		default: '',
		placeholder: '1000000',
		displayOptions: show(['executeWithCw20']),
		description: `${BASE_UNITS_HINT} Use the decimals of the token`,
	},
	{
		displayName: 'Hook Message',
		name: 'hookMessage',
		type: 'json',
		required: true,
		default: '{}',
		displayOptions: show(['executeWithCw20']),
		description:
			'Message for the receiving contract as JSON object, e.g. {"swap": {}}. It is base64-encoded automatically.',
	},
	{
		displayName: 'Query',
		name: 'query',
		type: 'json',
		required: true,
		default: '{}',
		displayOptions: show(['query']),
		description: 'Smart query as JSON object, e.g. {"config": {}}',
	},
	...writeFields('contract', 'execute'),
	...writeFields('contract', 'executeWithCw20'),
];
