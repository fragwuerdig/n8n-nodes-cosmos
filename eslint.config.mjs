import { configWithoutCloudSupport } from '@n8n/node-cli/eslint';

export default [
	...configWithoutCloudSupport,
	{
		// This package signs transactions with @cosmjs, which cannot reasonably be bundled
		// (its crypto deps are ESM-only). It is intentionally NOT eligible for n8n Cloud
		// verification and ships runtime dependencies instead.
		files: ['package.json'],
		rules: {
			'@n8n/community-nodes/no-runtime-dependencies': 'off',
		},
	},
];
