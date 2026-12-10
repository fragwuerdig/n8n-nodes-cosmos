import type { INodeProperties } from 'n8n-workflow';

import { BASE_UNITS_HINT, writeFields } from './common';

const showForSend = { show: { resource: ['cw20'], operation: ['send'] } };

export const cw20Operations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['cw20'] } },
		options: [
			{
				name: 'Send',
				value: 'send',
				description: 'Transfer CW20 tokens to an address, amount in base units',
				action: 'Send CW20 tokens',
			},
		],
		default: 'send',
	},
];

export const cw20Fields: INodeProperties[] = [
	{
		displayName: 'CW20 Contract',
		name: 'cw20Contract',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'terra1…',
		displayOptions: showForSend,
		description: 'Address of the CW20 token contract',
	},
	{
		displayName: 'Recipient',
		name: 'recipient',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'terra1…',
		displayOptions: showForSend,
		description: 'Bech32 address of the recipient; must use the prefix of the selected chain',
	},
	{
		displayName: 'Amount',
		name: 'amount',
		type: 'string',
		required: true,
		default: '',
		placeholder: '1000000',
		displayOptions: showForSend,
		description: `${BASE_UNITS_HINT} Use the decimals of the token`,
	},
	...writeFields('cw20', 'send'),
];
