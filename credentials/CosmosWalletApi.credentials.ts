import type { ICredentialType, INodeProperties } from 'n8n-workflow';

/**
 * Cosmos Wallet credential. Holds the mnemonic and every operator setting that affects
 * security or the target chain, so neither workflow editors nor AI agents can change them
 * through node parameters. All JSON fields are parsed strictly by nodes/Cosmos/core/settings.ts;
 * if any field is invalid, all write actions are blocked.
 *
 * Credential check: the Cosmos node tests this credential via `testedBy` (no HTTP request).
 */
export class CosmosWalletApi implements ICredentialType {
	name = 'cosmosWalletApi';

	displayName = 'Cosmos Wallet API';

	documentationUrl = 'https://www.npmjs.com/package/n8n-nodes-cosmos';

	icon = {
		light: 'file:../nodes/Cosmos/cosmos.svg',
		dark: 'file:../nodes/Cosmos/cosmos.dark.svg',
	} as const;

	properties: INodeProperties[] = [
		// eslint-disable-next-line @n8n/community-nodes/credential-unnecessary-password -- a mnemonic is the wallet's master secret
		{
			displayName: 'Mnemonic',
			name: 'mnemonic',
			type: 'string',
			typeOptions: { password: true, rows: 3 },
			required: true,
			default: '',
			description:
				'BIP39 seed phrase (12–24 words) of the hot wallet. Only fund this wallet with amounts you can afford to lose.',
		},
		{
			displayName: 'Account Index',
			name: 'accountIndex',
			type: 'number',
			typeOptions: { minValue: 0, numberPrecision: 0 },
			default: 0,
			description:
				"Last segment of the HD path m/44'/<coinType>'/0'/0/<index>, as used by Station and terrad --index",
		},
		{
			displayName: 'Coin Type',
			name: 'coinType',
			type: 'options',
			options: [
				{
					name: 'Chain Default',
					value: 'default',
					description: '330 for Terra Classic / Terra 2, 118 for Osmosis / Cosmos Hub',
				},
				{ name: '330 (Terra)', value: '330' },
				{ name: '118 (Cosmos Hub, Osmosis, Most Cosmos Chains)', value: '118' },
				{ name: 'Custom', value: 'custom' },
			],
			default: 'default',
			description:
				"Second segment of the HD path m/44'/<coinType>'/0'/0/<index>. Applies to every chain used with this credential; a per-chain coinType in Endpoint Overrides wins. Only change it to match an existing wallet created with a non-default coin type (e.g. an old Terra Classic wallet on 118).",
		},
		{
			displayName: 'Custom Coin Type',
			name: 'customCoinType',
			type: 'number',
			typeOptions: { minValue: 0, numberPrecision: 0 },
			default: 118,
			displayOptions: { show: { coinType: ['custom'] } },
			description: 'SLIP-44 coin type used in the HD path',
		},
		{
			displayName: 'Limits',
			name: 'limits',
			type: 'json',
			default: '{}',
			description:
				'Maximum amount per transaction, per chain ID and token, in base units as integer strings. Tokens without an entry cannot be sent (default deny). Fees and Terra Classic tax are not counted. Example: {"columbus-5": {"uluna": "5000000000", "terra1…cw20": "1000000"}, "phoenix-1": {"uluna": "10000000"}}.',
		},
		{
			displayName: 'Fee Caps',
			name: 'feeCaps',
			type: 'json',
			default: '{}',
			description:
				'Maximum total fee (gas plus tax) per transaction, per chain ID and fee denom, in base units as integer strings. Transactions whose fee coin has no entry are rejected. Example: {"columbus-5": {"uluna": "50000000"}, "osmosis-1": {"uosmo": "100000"}}.',
		},
		{
			displayName: 'Endpoint Overrides',
			name: 'endpointOverrides',
			type: 'json',
			default: '{}',
			description:
				'Replace RPC/REST endpoints or the coin type per chain ID. https only; private and loopback addresses are rejected unless allowed below. Example: {"columbus-5": {"rpc": "https://rpc.example.com", "rest": "https://lcd.example.com", "coinType": 118}}.',
		},
		{
			displayName: 'Custom Chains',
			name: 'customChains',
			type: 'json',
			default: '[]',
			description:
				'Additional chains, each a full definition; they appear in the node\'s chain list. Example: [{"chainId": "rebel-2", "name": "Terra Classic Testnet", "prefix": "terra", "coinType": 330, "feeDenom": "uluna", "gasPrice": "28.325", "gasPriceSource": "terraClassicTax", "rpc": "https://rpc.example.com", "rest": "https://lcd.example.com"}]. gasPriceSource: static (default), terraClassicTax, osmosisEip1559 or cosmosFeemarket.',
		},
		{
			displayName: 'Agent Contract Allowlist',
			name: 'agentContractAllowlist',
			type: 'json',
			default: '{}',
			description:
				'Contracts an AI agent may call via Contract Execute / Execute with CW20, per chain ID. Empty means agents cannot execute contracts. Does not apply to normal workflow runs. Example: {"columbus-5": ["terra1…contract"]}.',
		},
		{
			displayName: 'Allow Private Endpoints',
			name: 'allowPrivateEndpoints',
			type: 'boolean',
			default: false,
			description:
				'Whether endpoints may point to private, loopback or link-local addresses, e.g. your own node in the LAN',
		},
	];
}
