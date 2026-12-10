import type { INodeProperties } from 'n8n-workflow';

import { BASE_UNITS_HINT, writeFields } from './common';

const showForSend = { show: { resource: ['bank'], operation: ['send'] } };
const showForGetBalance = { show: { resource: ['bank'], operation: ['getBalance'] } };

export const bankOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['bank'] } },
		options: [
			{
				name: 'Get Balance',
				value: 'getBalance',
				description: 'Get all native token balances of an address, in base units',
				action: 'Get native balances',
			},
			{
				name: 'Send',
				value: 'send',
				description: 'Send native tokens (e.g. uluna) from the wallet, amount in base units',
				action: 'Send native tokens',
			},
		],
		default: 'send',
	},
];

export const bankFields: INodeProperties[] = [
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
		displayName: 'Denom',
		name: 'denom',
		type: 'string',
		required: true,
		default: '',
		placeholder: 'uluna',
		displayOptions: showForSend,
		description: 'Native denom in base units, e.g. uluna, uosmo, uatom or ibc/…',
	},
	{
		displayName: 'Amount',
		name: 'amount',
		type: 'string',
		required: true,
		default: '',
		placeholder: '1000000',
		displayOptions: showForSend,
		description: BASE_UNITS_HINT,
	},
	...writeFields('bank', 'send'),
	{
		displayName: 'Address',
		name: 'address',
		type: 'string',
		default: '',
		placeholder: 'terra1…',
		displayOptions: showForGetBalance,
		description:
			'Address to query. Leave empty to use the wallet of the selected credential (a credential is then required).',
	},
];
