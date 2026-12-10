/**
 * CometBFT RPC access shared by the signing connector (pipeline.ts) and the read client
 * (actions/reader.ts):
 *
 * - createFetchRpcClient(): a cosmjs RpcClient that POSTs JSON-RPC through global fetch
 *   with `redirect: 'error'` and a per-request timeout. cosmjs' own HttpClient uses fetch
 *   with the default `redirect: 'follow'`, so a validated endpoint could bounce requests
 *   to another (e.g. private) host.
 * - connectCometClient(): the version auto-detection of cosmjs' connectComet() on top of
 *   such a client (Tendermint37Client / Comet38Client / Comet1Client via `create()`),
 *   rejecting Tendermint/CometBFT < 0.37.
 * - withDeadline(): bounds a promise in time, so no RPC call can hold the wallet lock
 *   forever.
 */

import {
	Comet1Client,
	Comet38Client,
	Tendermint37Client,
	type CometClient,
	type RpcClient,
} from '@cosmjs/tendermint-rpc';

import { errorMessageOf, RpcConnectionError } from './errors';

/** Deadline for a single RPC call (query, simulation, signing, broadcast submission). */
export const RPC_TIMEOUT_MS = 30_000;
/** Extra time on top of the confirmation timeout for broadcast-and-wait. */
export const CONFIRMATION_GRACE_MS = 15_000;

// ---------------------------------------------------------------------------
// Deadlines
// ---------------------------------------------------------------------------

/**
 * A call did not settle before its deadline. Deliberately not a BroadcastTxError or a
 * stargate TimeoutError: after a broadcast the pipeline maps it to `pending`, before the
 * broadcast it surfaces as a normal error.
 */
export class DeadlineExceededError extends Error {
	constructor(
		readonly label: string,
		readonly ms: number,
	) {
		super(`${label} did not respond within ${Math.round(ms / 1000)} seconds`);
		this.name = 'DeadlineExceededError';
	}
}

/**
 * Settles like `promise`, or rejects with DeadlineExceededError after `ms`. The timer is
 * cleared once settled and does not keep the process alive. The underlying call is not
 * cancelled (cosmjs offers no cancellation); its late result is ignored.
 */
export async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new DeadlineExceededError(label, ms)), ms);
		(timer as { unref?: () => void }).unref?.();
	});
	try {
		return await Promise.race([promise, deadline]);
	} finally {
		clearTimeout(timer);
	}
}

// ---------------------------------------------------------------------------
// RpcClient on fetch (no redirects)
// ---------------------------------------------------------------------------

type JsonRpcRequest = Parameters<RpcClient['execute']>[0];
type JsonRpcSuccessResponse = Awaited<ReturnType<RpcClient['execute']>>;

const HTTP_URL_RE = /^https?:\/\//i;
const MISSING_PROTOCOL = "Endpoint URL is missing a protocol. Expected 'https://' or 'http://'.";

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * JSON-RPC over HTTP POST like cosmjs' HttpClient, but redirects are refused and every
 * request has a timeout. Error responses reject with the JSON of the error object (same
 * as HttpClient), so cosmjs error parsing downstream keeps working.
 */
export function createFetchRpcClient(
	url: string,
	timeoutMs: number = RPC_TIMEOUT_MS,
	fetchFn: FetchFn = (input, init) => fetch(input, init),
): RpcClient {
	if (!HTTP_URL_RE.test(url)) throw new Error(MISSING_PROTOCOL);
	return {
		execute: async (request: JsonRpcRequest): Promise<JsonRpcSuccessResponse> => {
			const res = await fetchFn(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(request),
				redirect: 'error',
				signal: AbortSignal.timeout(timeoutMs),
			});
			// Defence in depth: fetch rejects redirects with `redirect: 'error'` already.
			if (res.redirected || (res.status >= 300 && res.status < 400)) {
				throw new Error(`Redirect refused (HTTP ${res.status})`);
			}
			if (res.status >= 400) throw new Error(`Bad status on response: ${res.status}`);
			const body: unknown = await res.json();
			if (!isRecord(body) || body.jsonrpc !== '2.0') {
				throw new Error('Invalid JSON-RPC response');
			}
			if (body.error !== undefined) throw new Error(JSON.stringify(body.error));
			if (body.id !== request.id) throw new Error('JSON-RPC response ID does not match request');
			if (!('result' in body)) throw new Error('JSON-RPC response has no result');
			return { jsonrpc: '2.0', id: request.id, result: body.result };
		},
		disconnect: () => {
			// Stateless HTTP: nothing to close.
		},
	};
}

// ---------------------------------------------------------------------------
// CometBFT version detection
// ---------------------------------------------------------------------------

/** Tendermint < 0.37 is not supported by cosmjs 0.39. */
export const UNSUPPORTED_VERSION_RE = /^0\.(?:[0-9]|[12][0-9]|3[0-6])\./;

/** Client classes (injectable for tests). */
export interface CometClasses {
	Tendermint37Client: { create(rpc: RpcClient): CometClient };
	Comet38Client: { create(rpc: RpcClient): CometClient };
	Comet1Client: { create(rpc: RpcClient): CometClient };
}

const COMET_CLASSES: CometClasses = { Tendermint37Client, Comet38Client, Comet1Client };

export interface ConnectCometOptions {
	timeoutMs?: number;
	fetch?: FetchFn;
	classes?: CometClasses;
}

export type ConnectComet = (url: string, options?: ConnectCometOptions) => Promise<CometClient>;

/**
 * Connects like cosmjs' connectComet(): asks a Tendermint37Client for the node version and
 * picks the matching client (0.37 → Tendermint37, 0.38 → Comet38, 1.x → Comet1, unknown →
 * Tendermint37 as in cosmjs). Rejects with RpcConnectionError on transport errors and for
 * Tendermint/CometBFT < 0.37.
 */
export const connectCometClient: ConnectComet = async (url, options = {}) => {
	const timeoutMs = options.timeoutMs ?? RPC_TIMEOUT_MS;
	const classes = options.classes ?? COMET_CLASSES;
	if (!HTTP_URL_RE.test(url)) throw new RpcConnectionError(MISSING_PROTOCOL);
	const probe = classes.Tendermint37Client.create(
		createFetchRpcClient(url, timeoutMs, options.fetch),
	);
	const status = await withDeadline(probe.status(), timeoutMs, 'RPC status').then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	if (!status.ok) {
		probe.disconnect();
		throw new RpcConnectionError(errorMessageOf(status.error));
	}
	const version = status.value.nodeInfo.version;
	if (UNSUPPORTED_VERSION_RE.test(version)) {
		probe.disconnect();
		throw new RpcConnectionError(`the node runs Tendermint/CometBFT ${version}`);
	}
	if (version.startsWith('0.38.')) {
		probe.disconnect();
		return classes.Comet38Client.create(createFetchRpcClient(url, timeoutMs, options.fetch));
	}
	if (version.startsWith('1.')) {
		probe.disconnect();
		return classes.Comet1Client.create(createFetchRpcClient(url, timeoutMs, options.fetch));
	}
	return probe;
};
