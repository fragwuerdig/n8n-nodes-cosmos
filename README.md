# n8n-nodes-cosmos

An n8n community node for Cosmos SDK chains. It signs transactions locally with a hot-wallet mnemonic and can:

- send native tokens and CW20 tokens
- execute CosmWasm contracts, optionally with funds or with CW20 tokens
- run smart queries, read balances and look up transactions

Every write is checked first against per-chain, per-token amount limits and fee caps. Both are default-deny.

Supported: Terra Classic, Terra 2, Osmosis, Cosmos Hub, and any CosmWasm chain you define yourself (for example a testnet).

> **This is a hot wallet.** The mnemonic is stored in n8n and used without any confirmation step. Only fund it with amounts you can afford to lose. Read [Security model](#security-model) before you use it.

- [Supported chains](#supported-chains)
- [Installation](#installation)
- [Credentials](#credentials)
- [Actions](#actions)
- [Output and statuses](#output-and-statuses)
- [Security model](#security-model)
- [HD path and account index](#hd-path-and-account-index)
- [Terra Classic burn tax](#terra-classic-burn-tax)
- [Wallet lock and concurrency](#wallet-lock-and-concurrency)
- [Chain and endpoint requirements](#chain-and-endpoint-requirements)
- [Development](#development)
- [License](#license)

## Supported chains

| Preset | Chain ID | Coin type | Prefix | Fee denom | Gas price source |
|---|---|---|---|---|---|
| Terra Classic | `columbus-5` | 330 | `terra` | `uluna` | Live from REST `/terra/tax/v1beta1/params` (`gas_prices`, no surcharge) plus `burn_tax_rate` |
| Terra 2 | `phoenix-1` | 330 | `terra` | `uluna` | Static `0.015` from the preset |
| Osmosis | `osmosis-1` | 118 | `osmo` | `uosmo` | Live from REST `/osmosis/txfees/v1beta1/cur_eip_base_fee` × surcharge |
| Cosmos Hub | `cosmoshub-4` | 118 | `cosmos` | `uatom` | Live from REST `/feemarket/v1/gas_price/uatom` × surcharge |
| Custom | from credential | from credential | from credential | from credential | `gasPriceSource` from the credential: `static` (default, uses `gasPrice`), `terraClassicTax`, `osmosisEip1559` or `cosmosFeemarket` |

- **Default endpoints:** every preset uses the public publicnode.com RPC and REST endpoints. You can replace them per chain ID in the credential.
- **Gas:** the gas limit is always `ceil(simulated gas × gas multiplier)`. There is no fixed gas limit and no `fee: "auto"`.
- **Failed price lookups:** if a live gas price cannot be read, the node stops before signing. It never falls back to a static price.

## Installation

Requirements:

- A self-hosted n8n instance. The package is not verified by n8n and does not run on n8n Cloud.
- **Node.js ≥ 22.12** in the n8n runtime. The `@cosmjs` crypto dependencies are ESM and need `require(esm)`. To check a Docker image:
  ```sh
  docker run --rm --entrypoint node n8nio/n8n --version
  ```

### Option A: n8n UI (Settings → Community Nodes)

1. Allow unverified community packages. The default is `false`:
   ```sh
   N8N_UNVERIFIED_PACKAGES_ENABLED=true
   ```
   `N8N_COMMUNITY_PACKAGES_ENABLED` must also be `true`, which is the default.
2. Sign in as the instance **owner or an admin**.
3. Go to **Settings → Community Nodes → Install**, enter `n8n-nodes-cosmos`, accept the risk notice and install.
4. **Docker:** n8n installs packages into `~/.n8n/nodes` (`/home/node/.n8n/nodes` in the official image). Keep `/home/node/.n8n` on a volume, or the package is gone after the container is recreated.
5. **Queue mode:** every worker that runs Cosmos nodes needs the package too. A UI install on the main instance is not enough. Use Option B for all containers, or follow n8n's docs on installing community nodes in queue mode. n8n ≥ 2.21 can also manage packages with `N8N_COMMUNITY_PACKAGES_MANAGED_BY_ENV` / `N8N_COMMUNITY_PACKAGES`.

To update, use **Settings → Community Nodes → Update**.

### Option B: bake it into a custom Docker image

Build the package in a builder stage and copy it into a directory of its own. Then point `N8N_CUSTOM_EXTENSIONS` at that directory.

Do **not** put it under `/home/node/.n8n`. That path is usually a volume or bind mount and would hide whatever the image put there.

```dockerfile
# Builder: build from the tagged source (the npm tarball has no lockfile, so `npm ci` needs the repo)
FROM node:22-alpine AS cosmos
ARG COSMOS_VERSION=0.1.0
RUN apk add --no-cache git
WORKDIR /src
RUN git clone --depth 1 --branch "v${COSMOS_VERSION}" https://github.com/fragwuerdig/n8n-nodes-cosmos.git . \
 && npm ci --ignore-scripts \
 && npm run build \
 && npm ci --omit=dev --ignore-scripts \
 # n8n provides n8n-workflow itself; n8n's own installer also strips peer dependencies
 && rm -rf node_modules/n8n-workflow

FROM n8nio/n8n:<version>
COPY --from=cosmos /src/package.json /opt/n8n-custom/n8n-nodes-cosmos/package.json
COPY --from=cosmos /src/dist         /opt/n8n-custom/n8n-nodes-cosmos/dist
COPY --from=cosmos /src/node_modules /opt/n8n-custom/n8n-nodes-cosmos/node_modules
ENV N8N_CUSTOM_EXTENSIONS=/opt/n8n-custom
```

Notes:

- **Same image everywhere:** use this image for the main instance and for all queue-mode workers.
- **Different node type name:** nodes loaded from a custom extensions directory are registered under the `CUSTOM` package, so the node type is `CUSTOM.cosmos`, not `n8n-nodes-cosmos.cosmos`. Workflows therefore cannot be moved as-is between an Option A and an Option B instance. Pick one method per instance.
- **Updating:** rebuild the image with a new `COSMOS_VERSION`.

## Credentials

Credential type: **Cosmos Wallet API**. It holds the mnemonic and every setting that affects security or the target chain. None of these can be set from node parameters, so neither a workflow editor nor an AI agent can change them.

The credential is checked strictly:

- **Invalid field:** if any JSON field is invalid, **all write actions are blocked** (fail closed), and the error names the field and its JSON path.
- **Credential test:** checks the mnemonic and all fields, then shows an example Terra Classic address. The mnemonic never appears in any message.
- **Amounts:** limits and caps are always **integer strings in base units**, e.g. `"1000000"` = 1 LUNA (6 decimals). They are compared as BigInt.

| Field | Type | Default | Purpose |
|---|---|---|---|
| Mnemonic | password | – | BIP39 seed phrase (12–24 words). Whitespace and line breaks are normalised. |
| Account Index | number | `0` | Last segment of the HD path (see [HD path](#hd-path-and-account-index)) |
| Coin Type | options | Chain Default | `Chain Default`, `330 (Terra)`, `118 (Cosmos Hub, Osmosis, …)` or `Custom`; applies to every chain used with this credential |
| Custom Coin Type | number | `118` | Only when Coin Type is `Custom` |
| Limits | JSON | `{}` | Maximum amount **per transaction** per chain ID and token. Missing entry = denied. |
| Fee Caps | JSON | `{}` | Maximum fee (gas + tax) per transaction per chain ID and fee coin denom. Missing entry = denied. |
| Endpoint Overrides | JSON | `{}` | Replace RPC/REST URLs or the coin type per chain ID |
| Custom Chains | JSON | `[]` | Extra chains; they appear in the node's chain list |
| Agent Contract Allowlist | JSON | `{}` | Contracts an AI agent may execute, per chain ID |
| Allow Private Endpoints | boolean | `false` | Allow endpoints on private/loopback/link-local addresses (e.g. your own LAN node) |

### Limits

Keys are a chain ID, then a native denom (`uluna`, `ibc/…`) or a CW20 contract address:

```json
{
  "columbus-5": {
    "uluna": "5000000000",
    "terra1<cw20-token-contract>": "1000000"
  },
  "phoenix-1": { "uluna": "10000000" },
  "osmosis-1": { "uosmo": "2000000" }
}
```

- **Token missing:** a token without an entry cannot be sent. `"0"` blocks a token explicitly.
- **What is counted:**
  - Bank Send: the amount
  - Contract Execute: each coin in Funds; the same denom is summed
  - CW20 Send and Execute with CW20: the CW20 amount, keyed by the token contract
- **What is not counted:** fees and Terra Classic tax. They are checked by Fee Caps.
- **Per transaction only:** a limit applies to one transaction, not to a time period.

### Fee Caps

```json
{
  "columbus-5": { "uluna": "50000000", "uusd": "1000000" },
  "phoenix-1": { "uluna": "100000" },
  "osmosis-1": { "uosmo": "100000" },
  "cosmoshub-4": { "uatom": "50000" }
}
```

Every coin of the final fee is checked against its cap. On Terra Classic, sending a non-LUNA native denom such as `uusd` adds the tax in that denom to the fee, so that denom needs a fee cap too.

### Endpoint Overrides

```json
{
  "columbus-5": {
    "rpc": "https://rpc.example.com",
    "rest": "https://lcd.example.com"
  },
  "osmosis-1": { "coinType": 118 }
}
```

- **Allowed keys:** `rpc`, `rest`, `coinType`.
- **https only.**
- **Address checks:** hosts that are or resolve to private, loopback, link-local, CGNAT or multicast addresses are rejected unless **Allow Private Endpoints** is on. The check runs after DNS resolution. It cannot stop DNS rebinding.
- **No redirects:** RPC and REST requests do not follow redirects.
- **Chain ID check:** the RPC endpoint must report the configured chain ID (see [Security model](#security-model)).

### Custom Chains

Each custom chain picks a gas price source with `gasPriceSource`:

- `static` (default): uses `gasPrice`.
- `terraClassicTax`: Terra Classic networks. Live price plus burn tax, as on `columbus-5`.
- `osmosisEip1559` / `cosmosFeemarket`: live base price × surcharge.

Example for the Terra Classic testnet `rebel-2` and the Osmosis testnet `osmo-test-5`:

```json
[
  {
    "chainId": "rebel-2",
    "name": "Terra Classic Testnet",
    "prefix": "terra",
    "coinType": 330,
    "feeDenom": "uluna",
    "gasPrice": "28.325",
    "gasPriceSource": "terraClassicTax",
    "rpc": "https://rpc.luncblaze.com",
    "rest": "https://lcd.luncblaze.com"
  },
  {
    "chainId": "osmo-test-5",
    "name": "Osmosis Testnet",
    "prefix": "osmo",
    "coinType": 118,
    "feeDenom": "uosmo",
    "gasPrice": "0.05",
    "gasPriceSource": "osmosisEip1559",
    "rpc": "https://rpc.osmotest5.osmosis.zone",
    "rest": "https://lcd.osmotest5.osmosis.zone"
  }
]
```

- **Required fields:** all except `name` and `gasPriceSource`. `gasPrice` is a decimal string in `feeDenom`; it is required even with a live source but is then not used (no fallback). Unknown keys and duplicate chain IDs are rejected.
- **Live sources need REST:** the `rest` endpoint must serve the matching route (`/terra/tax/v1beta1/params`, `/osmosis/txfees/v1beta1/cur_eip_base_fee` or `/feemarket/v1/gas_price/<feeDenom>`).
- **Endpoints:** the ones above were reachable on 2026-12-10. Check them before use; public testnet endpoints change often.
- **Overrides still apply:** Endpoint Overrides for the same chain ID also apply to custom chains.

### Agent Contract Allowlist

```json
{
  "columbus-5": ["terra1<contract-a>", "terra1<contract-b>"]
}
```

- **Agent runs only:** applies only when this Cosmos node is itself attached to an AI agent as a tool (its tool variant), and only to **Contract Execute** and **Execute with CW20**. For Execute with CW20 the destination contract is checked.
- **Empty list:** if a chain has no entry or an empty list, agents cannot execute contracts on it.
- **Normal workflow runs:** these ignore the allowlist. That includes a regular Cosmos node in a sub-workflow that an agent calls (for example via the *Call n8n Workflow* tool) and a node fed by agent output: it runs as a normal node and is bounded only by the limits and fee caps. Don't expose such sub-workflows to agents, or keep their credential's limits tight.

### Allow Private Endpoints

Off by default. Turn it on only if you run your own node on a private network. It removes the address checks for every endpoint in this credential. The https-only rule stays.

## Actions

| Resource | Action | Credential | Parameters |
|---|---|---|---|
| Bank | **Send** (`Send native tokens`) | required | Recipient, Denom, Amount |
| Bank | **Get Balance** (`Get native balances`) | optional | Address (empty = own wallet, then the credential is required) |
| CW20 | **Send** (`Send CW20 tokens`) | required | CW20 Contract, Recipient, Amount |
| Contract | **Execute** (`Execute contract`) | required | Contract, Message (JSON), Funds (JSON array, default `[]`) |
| Contract | **Execute with CW20** (`Execute contract with CW20 tokens`) | required | CW20 Contract, Contract, Amount, Hook Message (JSON, base64-encoded automatically) |
| Contract | **Smart Query** (`Query contract`) | optional | Contract, Query (JSON) |
| Transaction | **Get** (`Get transaction`) | optional | Transaction Hash (64 hex chars) |
| Wallet | **Get Address** (`Get wallet address`) | required | – |

All actions also have a **Chain** selector: presets plus the custom chains from the selected credential.

Input checks:

- **Amounts:** whole numbers in **base units**. `1.5`, `abc` and `0` are rejected.
- **Addresses:** must use the selected chain's prefix.
- **JSON:** JSON parameters are validated before any network call.

**Read actions without a credential** use only the preset endpoints. With a credential, overrides and custom chains apply.

**Contract Execute refuses CW20 token contracts.**

- **Why:** a raw `{"transfer": …}` would bypass the CW20 limit. Use CW20 Send or Execute with CW20 instead.
- **How it's detected:** with the query `{"token_info":{}}`.
- **Unclear answers:** a query error that does not clearly mean "unknown query variant" (for example a network error) also rejects the execute.

**Write action parameters** (all write actions):

| Parameter | Default | Meaning |
|---|---|---|
| Simulate Only | off | Run all checks (allowlist, CW20 detection, limits, chain ID, simulation, fee and fee cap) without signing or broadcasting |
| Options → Gas Multiplier | 1.4 | Gas limit = simulated gas × factor (1.0–3.0) |
| Options → Gas Price Surcharge | 1.5 | Factor on the live base price (1.0–5.0). Only used with the `osmosisEip1559` and `cosmosFeemarket` sources (Osmosis and Cosmos Hub presets, or custom chains using them). |
| Options → Memo | empty | Max. 256 characters |
| Options → Wait for Confirmation | on | Wait until the tx is in a block |
| Options → Confirmation Timeout (Seconds) | 60 | 1–600. When it expires, the status is `pending`. |

Item handling:

- **Order:** items run one after another, in order.
- **Pairing:** each output item is paired with its input item.
- **Continue on Fail:** supported. An error item contains `error`, `description` and, for on-chain failures, `txHash`, `code`, `codespace` and `height`.

## Output and statuses

Write actions return:

| Field | Meaning |
|---|---|
| `status` | `simulated`, `submitted`, `pending` or `success` (see below) |
| `txHash` | Hash computed locally from the signed bytes, before broadcasting (uppercase hex). `null` for simulations. |
| `height`, `code`, `rawLog`, `events` | From the included transaction (`success` only) |
| `gasWanted`, `gasUsed` | Gas limit and gas used. For `simulated`, `gasUsed` is the simulated gas. |
| `fee` | `{ amount: [{denom, amount}], gas }` as signed |
| `feeBreakdown` | `gasLimit`, `gasPrice` (effective), `gasAmount`, `tax` (Terra Classic coins, otherwise `[]`) |
| `reverseCharge` | `true` if the chain reported a Terra Classic reverse charge (see [burn tax](#terra-classic-burn-tax)) |
| `chainId`, `sender`, `sequence` | Chain, signer address, account sequence used |
| `pendingReason` | Only for `pending`: timeout or transport error |

| Status | Meaning |
|---|---|
| `simulated` | Simulate Only. Nothing was signed or sent. |
| `submitted` | Wait for Confirmation was off. The node accepted the tx into its mempool. Inclusion is not confirmed. |
| `pending` | The tx was signed and probably sent, but the outcome is unknown. Either confirmation timed out or the broadcast/confirmation request failed. |
| `success` | Included in a block with code 0. |
| error | CheckTx rejected the tx (not in the mempool, no fee charged), or it was included with code ≠ 0 (fee charged). Both carry `txHash` and `code`. |

**`pending` is not a failure, and you must not blindly re-send.**

- **Why:** the transaction may still be included. After signing, the node never throws for transport errors or timeouts, so n8n's *Retry on Fail* cannot pay twice.
- **What to do:** check the hash later with **Transaction → Get**.
  - `found: true` with `status: success` or `failed`: the transaction is settled.
  - `found: false`: it is not indexed yet, or it was dropped. Only re-send after you are sure it was dropped. The account sequence has moved on, or the tx has expired from the mempool.

**Several items and *Retry on Fail*.** Items run one after another. n8n's *Retry on Fail* re-runs the whole node with all items, so a failing later item would re-send the items before it. To prevent that:

- **Before any broadcast:** if an item fails and no earlier item of this run reached the broadcast, the node fails as usual (or returns an error item with *Continue On Fail*).
- **After a broadcast:** once an item of this run returned `submitted`, `pending` or `success`, or failed with a CheckTx/DeliverTx error, the node no longer fails for later items. A failing item becomes an error item `{error, description, txHash?, code?, …}` paired with its input, and the remaining items still run. This applies even without *Continue On Fail*.
- **What to do:** check the output for items with an `error` field (for example with an IF node) instead of relying on the node failing.
- **Timeouts:** every RPC call has a deadline (30 seconds; for *Wait for Confirmation* the confirmation timeout plus 15 seconds). A deadline hit before the broadcast is an error; after the broadcast it gives `pending`.

Read actions:

- **Bank → Get Balance:** `{chainId, address, balances: [{denom, amount}]}`. Native tokens only. For CW20 balances use a Smart Query `{"balance": {"address": "…"}}`.
- **Contract → Smart Query:** the contract's JSON response. Non-object responses are wrapped as `{result}`.
- **Transaction → Get:** `{found, txHash, chainId, status: success|failed, height, code, gasWanted, gasUsed, rawLog, events}`. Returns `{found: false, …}` for unknown hashes.
- **Wallet → Get Address:** `{address, chainId, chain, prefix, coinType, accountIndex, hdPath}`.

## Security model

**Hot wallet.**

- **Where the mnemonic lives:** encrypted in n8n's credential store under n8n's encryption key.
- **Who can use it:** anyone who can edit workflows with this credential can send within the limits. Anyone who has n8n's encryption key and database can read the mnemonic.
- **What to do:** use a dedicated wallet with a small balance and refill it as needed. Never use a wallet that holds significant funds.

**Default-deny limits and fee caps.**

- **Limits:** a token without a limit cannot be moved.
- **Fee caps:** a fee coin without a cap cannot be paid.
- **Timing:** both are checked before signing. Simulate Only runs exactly the same checks.

**Limits are per transaction, not per period.**

- **What that means:** a workflow or agent that sends in a loop can drain the wallet one transaction at a time.
- **No rate limit:** the node has none. Control frequency in the workflow (schedule, IF and Limit nodes), and keep the balance small.

**Fees and Terra Classic tax are outside the limits.** They are bounded by the fee caps only.

**AI agents.**

- **Tool use:** the node can be used as a tool (`usableAsTool`).
- **What protects you:** an agent can only choose node parameters. Limits, fee caps, endpoints, custom chains and the contract allowlist live in the credential, out of the agent's reach.
- **Contracts:** an agent may execute only allowlisted contracts, and only when the Cosmos node itself is the agent's tool. A Cosmos node in a sub-workflow the agent calls (*Call n8n Workflow* tool), or one that receives agent output, is a normal node: the allowlist does not apply and only limits and fee caps protect the wallet. Don't expose such sub-workflows to agents, or keep their limits tight.
- **Sends:** Bank Send and CW20 Send are not allowlisted. For agents, they are bounded only by the limits.
- **Loops:** an agent can call a tool many times in one run. Size limits with that in mind, or keep agents on read actions.

**Chain data is untrusted input.**

- **Where it comes from:** smart query results, transaction events, memos, token names, balances and error logs all come from the chain or its endpoint. Anyone can write some of them, for example via memos or contract state.
- **The risk:** if that output reaches an AI agent, it is a prompt-injection channel. Treat it like any other untrusted web content.
- **Safeguards:** don't give an agent both read access to attacker-controlled data and unconstrained write tools. Keep limits tight.

**Mnemonic in process memory.**

- **During a run:** the mnemonic and the derived key are in the n8n process (main instance or worker) memory while the node runs. The wallet is derived per execution, not cached globally.
- **What can read it:** anything that can read that process's memory, such as other code in the same process or core dumps.

**Error redaction.**

- **What is removed:** every error passes a redactor before it leaves the node. It removes:
  - the mnemonic and each of its words with ≥ 4 characters
  - private key hex/base64
  - long base64/hex blobs, such as signed tx bytes
  - endpoint URLs from the credential, plus userinfo and query strings of all URLs
- **What is kept:** the n8n error has no `cause` and no original stack.

**No telemetry.** The package only talks to these:

- the chain endpoints you configure, or the preset endpoints
- the REST gas-price/tax endpoints of those chains

It sends nothing anywhere else.

**Endpoint safety.**

- **Transport:** https only.
- **Address checks:** no private, loopback or link-local addresses unless you allow them.
- **No redirects:** RPC and REST redirects are refused.
- **Chain ID check:**
  - **Write actions:** after connecting, the RPC's chain ID must match the configured chain ID before simulation. A wrong or malicious endpoint therefore cannot reuse another chain's limits.
  - **Read actions:** they check the chain ID as well.
- **Fee caps as backstop:** they limit the damage a manipulated gas price source can do.

**Supply chain.**

- **Dependencies:** the `@cosmjs` packages are pinned to exact versions. The lockfile is committed, CI uses `npm ci`, and Dependabot is enabled.
- **Releases:** published from GitHub Actions with npm provenance.

## HD path and account index

The node derives keys with:

```
m/44'/<coinType>'/0'/0/<accountIndex>
```

- `coinType` comes from the chain by default: 330 for Terra Classic and Terra 2, 118 for Osmosis and Cosmos Hub (custom chains: their own `coinType`).
  - The credential's **Coin Type** field replaces it for every chain (e.g. `118` to match an old Terra Classic wallet created with coin type 118).
  - A per-chain `coinType` in **Endpoint Overrides** wins over the credential-wide value.
  - Precedence: Endpoint Overrides (per chain) > Coin Type (credential) > chain default.
- `accountIndex` is the credential's **Account Index**, the last path segment.

| Tool | Equivalent |
|---|---|
| `terrad` | `terrad keys add <name> --recover --index <accountIndex>` (with the default `--account 0`) |
| Station | Index 0 is the default account. For other indexes, use the advanced HD path option on import. |
| Keplr | The default account is index 0. Keplr's advanced "Account" field is the third (hardened) segment, **not** this index. |

Notes:

- **Index 0:** matches the default account of Station, `terrad` and Keplr.
- **Index > 0: verify before you fund it.** Check the address from **Wallet → Get Address** (it also returns `hdPath`) against your wallet.
- **Coin type:** the same mnemonic gives different addresses for coin type 330 and coin type 118.

## Terra Classic burn tax

On `columbus-5`, and on custom chains with `"gasPriceSource": "terraClassicTax"` such as testnet `rebel-2`, the node handles the burn tax itself:

1. It reads `gas_prices` and `burn_tax_rate` from `/terra/tax/v1beta1/params` at runtime.
2. For **Bank Send** it adds `floor(amount × burn_tax_rate)` per coin to the fee, in the sent denom:
   - `ibc/…` denoms are exempt.
   - The recipient receives the full amount.
3. **Contract Execute funds and CW20 transfers** are treated as tax-free. This is still being confirmed on testnet; see [docs/testnet-checklist.md](docs/testnet-checklist.md).
4. The fee can therefore contain several coins, such as gas in `uluna` plus tax in `uusd`. Each coin needs a fee cap.
5. `feeBreakdown.tax` shows the tax part.

Caveats:

- **Reverse charge:** if the fee does not cover the tax, the chain takes it from the sent amount instead (the recipient receives less). It then emits a `tax_payment` event with `reverse_charge=true`, and the node sets `reverseCharge: true`. With correct tax in the fee this should not happen. If you see it, report it.
- **Tax exemptions:** exemptions from the chain's tax-exemption module are not considered. The node may pay tax where none is due.
- **Custom chains:** a custom chain gets tax handling only with `"gasPriceSource": "terraClassicTax"`. With the default `static` source, no tax is added.

## Wallet lock and concurrency

Within one n8n process, write actions for the same (chain ID, address) run one at a time:

- **Lock:** held until a final status is known, including while waiting for the block.
- **Sequence:** the lock tracks the last sequence used. The next tx uses `max(chain sequence, last + 1)`, so consecutive items don't fail while the previous tx is still in the mempool.
- **Retries:** on an `account sequence mismatch`, the node retries up to 3 times with the sequence the chain expects.

Limits of this lock:

- **It is per process.** In **queue mode** with several workers, or with several n8n instances, two workers can sign with the same sequence. One tx then fails or needs retries.
- **Other tools** that use the same wallet, such as `terrad` cron scripts, bots or Station, are invisible to it.
- **Fix:** give every tool and every worker group its own **account index**. That is a separate address from the same mnemonic.

## Chain and endpoint requirements

- **CometBFT ≥ 0.37.** `@cosmjs` 0.39 dropped Tendermint 0.34. Older nodes fail with a clear error.
- **Tx indexing on the RPC node** (`tx_index` enabled) is needed for confirmations and for **Transaction → Get**. Without it, *Wait for Confirmation* always ends with `pending`, and Transaction → Get returns `found: false`.
- **REST (LCD) endpoint:** needed for gas prices and tax on presets with a live price source.
- **Public endpoints:** they can be rate-limited or down. For production use, set Endpoint Overrides to endpoints you trust. There is no failover yet.

## Development

```sh
npm ci
npm run build       # n8n-node build
npm run dev         # n8n with this node, hot reload
npm run lint        # n8n community node lint rules
npm run lint:fix
npm test            # vitest unit tests
npm run release     # release via release-it, see docs/release.md
```

- **Manual testnet acceptance:** [docs/testnet-checklist.md](docs/testnet-checklist.md)
- **Publishing:** [docs/release.md](docs/release.md)

## License

[MIT](LICENSE.md)
