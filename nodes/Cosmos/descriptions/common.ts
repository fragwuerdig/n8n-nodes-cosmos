import type { INodeProperties } from 'n8n-workflow';

/** Chain selector shown for every action: presets plus custom chains from the credential. */
export const chainField: INodeProperties = {
	displayName: 'Chain Name or ID',
	name: 'chain',
	type: 'options',
	typeOptions: { loadOptionsMethod: 'getChains' },
	default: 'terraClassic',
	required: true,
	description:
		'Chain to use. Custom chains come from the selected credential. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
};

/** "Simulate Only" and the options collection for one write action. */
export function writeFields(resource: string, operation: string): INodeProperties[] {
	const displayOptions = { show: { resource: [resource], operation: [operation] } };
	return [
		{
			displayName: 'Simulate Only',
			name: 'simulateOnly',
			type: 'boolean',
			default: false,
			displayOptions,
			description:
				'Whether to only run all checks, simulate the transaction and compute the fee, without signing or broadcasting it',
		},
		{
			displayName: 'Options',
			name: 'options',
			type: 'collection',
			placeholder: 'Add Option',
			default: {},
			displayOptions,
			options: [
				{
					displayName: 'Confirmation Timeout (Seconds)',
					name: 'confirmationTimeout',
					type: 'number',
					typeOptions: { minValue: 1, maxValue: 600 },
					default: 60,
					description:
						'How long to wait for the transaction to be included in a block. On timeout the result has status "pending" (no error).',
				},
				{
					displayName: 'Gas Multiplier',
					name: 'gasMultiplier',
					type: 'number',
					typeOptions: { minValue: 1, maxValue: 3, numberPrecision: 2 },
					default: 1.4,
					description: 'Gas limit = simulated gas × this factor (1.0–3.0)',
				},
				{
					displayName: 'Gas Price Surcharge',
					name: 'gasPriceSurcharge',
					type: 'number',
					typeOptions: { minValue: 1, maxValue: 5, numberPrecision: 2 },
					default: 1.5,
					description:
						'Factor applied to the dynamic base gas price (1.0–5.0). Only used on Osmosis and Cosmos Hub.',
				},
				{
					displayName: 'Memo',
					name: 'memo',
					type: 'string',
					default: '',
					description: 'Transaction memo (max. 256 characters).',
				},
				{
					displayName: 'Wait for Confirmation',
					name: 'waitForConfirmation',
					type: 'boolean',
					default: true,
					description:
						'Whether to wait until the transaction is included in a block. If disabled, the result has status "submitted".',
				},
			],
		},
	];
}

export const BASE_UNITS_HINT =
	'Amount in base units as a whole number, e.g. 1000000 for 1 LUNA (6 decimals). Decimals are rejected.';
