# Testnet acceptance checklist

This is the manual acceptance test for the U8 unit of the implementation plan. It runs every write action on the Terra Classic testnet `rebel-2` and on the Osmosis testnet `osmo-test-5`, first with Simulate Only and then for real.

Fill in the [results table](#results) as you go. Keep the tx hashes so you can check them later in an explorer.

**Placeholders** are written as `<…>`. Values marked **verify** were checked on 2026-12-10, but testnet endpoints change, so check them again before you start.

## 0. Preparation

### Environment

- [ ] Start n8n with this package: `npm run build && npm run dev`, or install the packed tarball into a local n8n.
- [ ] Use Node ≥ 22.12 (`node --version`).
- [ ] Create a **fresh test mnemonic**. Never use a mainnet wallet. Note the addresses for index 0 and 1.

### Chain parameters

| | Terra Classic testnet | Osmosis testnet |
|---|---|---|
| Chain ID | `rebel-2` | `osmo-test-5` |
| Prefix / coin type | `terra` / 330 | `osmo` / 118 |
| Fee denom | `uluna` | `uosmo` |
| RPC (https) | `https://rpc.luncblaze.com` (**verify**; CometBFT 0.38.19, `tx_index: on`) | `https://rpc.osmotest5.osmosis.zone` (**verify**; CometBFT 0.38.22, `tx_index: on`) |
| REST / LCD (https) | `https://lcd.luncblaze.com` (**verify**; app v4.0.1) | `https://lcd.osmotest5.osmosis.zone` (**verify**) |
| Gas price | live `uluna` from `/terra/tax/v1beta1/params` (28.325 on 2026-12-10) | live `base_fee` from `/osmosis/txfees/v1beta1/cur_eip_base_fee` (0.03 on 2026-12-10) × surcharge |
| Burn tax rate | `0.005` on 2026-12-10 (mainnet differs; the node reads it live) | – |
| Faucet | `<rebel-2 faucet URL>` (not verified) | `https://faucet.testnet.osmosis.zone` (page reachable; not tested) |
| Explorer | `<rebel-2 explorer URL>` | `<osmo-test-5 explorer URL>` |

About the endpoints:

- The chain-registry entry `testnets/terratestnet` lists `https://rebel-rpc.luncgoblins.com` and `https://rebel-lcd.luncgoblins.com`. Neither responded on 2026-12-10. If they are back, you can use them instead.
- Quick checks before you start:
  - `curl -s <rpc>/status`: `node_info.network` must show the chain ID, and `node_info.other.tx_index` must be `on`.
  - `curl -s <rest>/terra/tax/v1beta1/params` must answer.

### Funds and contracts

- [ ] Fund index 0 on both testnets from the faucet. Also fund index 1 on rebel-2 with a little LUNA.
- [ ] **CW20 token**, needed for CW20 Send and Execute with CW20. Deploy `cw20-base` (cw-plus release wasm) on each testnet, mint to index 0, and note the addresses:
  - rebel-2 CW20: `<terra1…cw20>`
  - osmo-test-5 CW20: `<osmo1…cw20>`
- [ ] **Target contract that accepts native funds and a CW20 `receive` hook**, needed for Contract Execute (with funds) and Execute with CW20. Note the address and a valid message:
  - rebel-2 target: `<terra1…contract>`, execute msg `<{"…": {}}>`, hook msg `<{"…": {}}>`
  - osmo-test-5 target: `<osmo1…contract>`, execute msg `<…>`, hook msg `<…>`

### Credential

Use a credential like this one. Fill in the placeholders, and keep the limits small so that the rejection tests are easy.

| Field | Value |
|---|---|
| Account Index | `0` |
| Limits | `{"rebel-2": {"uluna": "10000000", "<terra1…cw20>": "1000000"}, "osmo-test-5": {"uosmo": "1000000", "<osmo1…cw20>": "1000000"}}` |
| Fee Caps | `{"rebel-2": {"uluna": "20000000"}, "osmo-test-5": {"uosmo": "50000"}}` |
| Endpoint Overrides | `{}` |
| Agent Contract Allowlist | `{"rebel-2": ["<terra1…contract>"]}` |
| Allow Private Endpoints | off |

Custom Chains:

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

- [ ] The credential test shows OK and an example address. No secret appears in the message.
- [ ] The Cosmos node's Chain list shows both custom chains, after the four presets.

## 1. Node appears in n8n (measurement i)

- [ ] In the nodes panel, search for **"Cosmos"**. The node is found.
- [ ] The node is listed under **Action in an app**.
- [ ] Its actions are grouped by resource: Bank (Send, Get Balance), Contract (Execute, Execute with CW20, Smart Query), CW20 (Send), Transaction (Get), Wallet (Get Address).

## 2. Wallet and HD index (measurement g)

- [ ] **Wallet → Get Address** on rebel-2 with index 0: the address matches Station / `terrad keys add t0 --recover`.
- [ ] Set **Account Index = 1**. The address matches `terrad keys add t1 --recover --index 1`, and the output `hdPath` is `m/44'/330'/0'/0/1`.
- [ ] Optionally, compare index 1 with Station's advanced HD path import as well.
- [ ] Same check on osmo-test-5 against Keplr or `osmosisd keys add --recover --index 1` (coin type 118).
- [ ] Set Account Index back to `0`.

## 3. Read actions

- [ ] **Bank → Get Balance** without an address returns the funded balances.
- [ ] **Bank → Get Balance** with an address and **no credential** selected:
  - works on a preset (e.g. Terra Classic `columbus-5`)
  - fails for custom chains, which need the credential
- [ ] **Contract → Smart Query** `{"token_info":{}}` on the CW20 returns name, symbol, decimals and total supply.
- [ ] **Transaction → Get** with an unknown hash returns `found: false`.

## 4. Write actions: simulate first, then send

Do this for **each chain** and each action below:

1. Run with **Simulate Only = on**. Expect `status: simulated`, `txHash: null`, a fee and a `feeBreakdown`.
2. Run again with Simulate Only off and Wait for Confirmation on. Expect `status: success`.
3. Record the tx hash, the fee breakdown (gas part and tax part) and the amount received (balance difference of the recipient).

| # | Action | rebel-2 parameters | osmo-test-5 parameters |
|---|---|---|---|
| W1 | Bank → Send | to index 1, `uluna`, `1000000` | to `<osmo1…>`, `uosmo`, `100000` |
| W2 | CW20 → Send | `<terra1…cw20>` to index 1, `1000` | `<osmo1…cw20>` to `<osmo1…>`, `1000` |
| W3 | Contract → Execute (no funds) | `<terra1…contract>`, `<msg>`, `[]` | `<osmo1…contract>`, `<msg>`, `[]` |
| W4 | Contract → Execute with funds | same, funds `[{"denom":"uluna","amount":"1000000"}]` | same, funds `[{"denom":"uosmo","amount":"100000"}]` |
| W5 | Contract → Execute with CW20 | token `<terra1…cw20>`, contract `<terra1…contract>`, `1000`, `<hook>` | analogous |

For every real send, check:

- [ ] **Transaction → Get** on the hash returns `found: true` and `status: success`.
- [ ] `reverseCharge` is `false`.
- [ ] The amount received equals the amount sent.

## 5. Terra Classic tax measurements (rebel-2)

### (a) Is burn tax charged on Contract Execute with funds?

Expected result if funds are untaxed: the node's fee for W4 has `feeBreakdown.tax = []`.

- [ ] Look at the events of W4 (output `events` or Transaction → Get) for a `tax_payment` event and its `tax_amount`.
- [ ] Check the **contract's balance difference** for `uluna`. If it is exactly 1000000, no tax was deducted from the funds.
- [ ] If the chain took tax anyway, either:
  - the tx failed for an insufficient fee, or
  - a `tax_payment` event with `reverse_charge=true` appears and the contract received less.

  Record which. If tax applies, the fee logic must add funds to the tax base (U5).

### (b) Does simulation gas already include tax?

- [ ] Simulate **Bank Send** with `1000000` uluna, then with `10000000` uluna (raise the limit temporarily if needed). Compare `gasUsed` (the simulated gas).
  - About the same gas: tax is not converted into gas, and the explicit tax part is needed.
  - Gas grows with the amount: tax is already in gas, so the node pays twice. Record both numbers.
- [ ] After the real W1 send, compare the fee paid with what was needed:
  - fee = `gasAmount` + `tax`
  - needed = `gasUsed × gasPrice` + `floor(amount × burn_tax_rate)`

  The difference should be no more than the gas multiplier margin.

### (c) No reverse charge with our fee

- [ ] W1 (and any other taxed send) has `reverseCharge: false`.
- [ ] In the raw events, look for `tax_payment` events:
  - If the chain emits `reverse_charge=false`, that is the expected "no reverse charge" marker. The node only flags `reverse_charge=true`.
  - Record any `reverse_charge=true`.

## 6. Sequence handling (measurement d)

- [ ] Feed **3 items** into Bank → Send on rebel-2 (e.g. a Code node returning 3 items), with **Wait for Confirmation = off**:
  - All three return `status: submitted`.
  - The output `sequence` values are N, N+1, N+2.
- [ ] After about 30 s, run **Transaction → Get** on all three hashes. All are `found: true` and `status: success`, with no sequence mismatch.
- [ ] Repeat with Wait for Confirmation on. All three are `success`, in order.

## 7. Rejections before signing (measurement e)

Each case must fail **before** anything is signed: no tx hash, no balance change. Run each once with Simulate Only on and once off. The error should be the same both times.

- [ ] **Limit exceeded:** Bank Send `10000001` uluna on rebel-2 fails with "Limit exceeded … limit is 10000000".
- [ ] **Default-deny token:** Bank Send of a denom without a limit (e.g. `uusd`) fails with "No limit configured …".
- [ ] **Default-deny CW20:** CW20 Send for a CW20 that is not in Limits is rejected.
- [ ] **Funds over limit:** Contract Execute with funds `[{"denom":"uluna","amount":"6000000"},{"denom":"uluna","amount":"6000000"}]` is summed to 12000000 and rejected.
- [ ] **Fee cap exceeded:** set the rebel-2 `uluna` fee cap to `"1"`. Any write fails with "Fee … exceeds the fee cap". Then restore it.
- [ ] **Fee cap missing:** remove the `osmo-test-5` fee cap entry. Any write there fails with "No fee cap configured for uosmo …". Then restore it.
- [ ] **CW20 as Contract Execute target:** Contract Execute on `<terra1…cw20>` is rejected with a pointer to CW20 Send / Execute with CW20.
- [ ] **Invalid credential JSON:** break the Limits JSON in the credential. All write actions are blocked, and the error names "Limits". Then restore it.
- [ ] **Decimal amount:** Bank Send amount `1.5` is rejected. A `osmo1…` recipient on rebel-2 is rejected for its prefix.

## 8. Chain ID mismatch (measurement f)

- [ ] Add an Endpoint Override `{"rebel-2": {"rpc": "https://rpc.osmotest5.osmosis.zone", "rest": "https://lcd.osmotest5.osmosis.zone"}}`.
- [ ] A Bank Send on rebel-2 fails with "The RPC endpoint reports chain ID "osmo-test-5", but "rebel-2" is configured … Nothing was signed."
- [ ] The read action Get Balance on rebel-2 fails with the same check.
- [ ] Remove the override.
- [ ] Optional: an override with `http://…` or `https://127.0.0.1` is rejected (the latter unless Allow Private Endpoints is on).

## 9. AI agent tool and allowlist (measurement h)

- [ ] Build an AI Agent workflow with a chat model and add the **Cosmos** node as a tool, with chain rebel-2 and Contract → Execute. The node type is `…cosmosTool`.
- [ ] Ask the agent to execute `<terra1…contract>`, which is in the allowlist. Expect success or `simulated`.
- [ ] Ask it to execute a contract that is **not** in the allowlist. Expect it to be rejected with "not in the Agent Contract Allowlist".
- [ ] Set the allowlist to `{}`. Contract Execute and Execute with CW20 are now rejected for the agent.
- [ ] Run the same node **in a normal workflow**, not as a tool. The allowlist does not apply.
- [ ] Bank Send as a tool is still bounded by Limits: ask for more than the limit and confirm it is rejected.

## 10. Pending and error paths (spot checks)

- [ ] Set **Confirmation Timeout = 1** s on a real send. The result is probably `status: pending` with a `txHash` and `pendingReason`. Transaction → Get later shows `success`.
- [ ] Contract Execute with a message the contract rejects fails in **simulation** ("Transaction simulation failed …"). Nothing is signed and no fee is charged.
- [ ] With **Continue on Fail** on, a failing item yields an error item, and the next item still runs.
- [ ] No error message contains the mnemonic or a word from it.

## 11. Optional: mainnet smoke test (columbus-5)

This is only needed if the rebel-2 tax results look different from what you expect. Use a dedicated wallet with a few LUNA, `Limits {"columbus-5": {"uluna": "1000000"}}` and a small fee cap.

- [ ] Run one Bank Send of `100000` uluna, simulated and then real.
- [ ] Record the fee breakdown and `reverseCharge`.

## Results

| ID | Check | Chain | Simulated fee (gas / tax) | Real tx hash | Fee paid (gas / tax) | Received | Result / notes |
|---|---|---|---|---|---|---|---|
| i | Node in panel / search | – | – | – | – | – | |
| g | Index 1 = terrad `--index 1` | rebel-2 | – | – | – | – | |
| g | Index 1 = osmosisd `--index 1` | osmo-test-5 | – | – | – | – | |
| W1 | Bank Send | rebel-2 | | | | | |
| W1 | Bank Send | osmo-test-5 | | | | | |
| W2 | CW20 Send | rebel-2 | | | | | |
| W2 | CW20 Send | osmo-test-5 | | | | | |
| W3 | Contract Execute | rebel-2 | | | | | |
| W3 | Contract Execute | osmo-test-5 | | | | | |
| W4 | Contract Execute + funds | rebel-2 | | | | | |
| W4 | Contract Execute + funds | osmo-test-5 | | | | | |
| W5 | Execute with CW20 | rebel-2 | | | | | |
| W5 | Execute with CW20 | osmo-test-5 | | | | | |
| a | Tax on contract funds? | rebel-2 | | | | | yes / no |
| b | Simulated gas, 1 vs 10 LUNA | rebel-2 | | – | – | – | gas₁ = , gas₁₀ = |
| b | Fee paid vs needed | rebel-2 | – | | | – | |
| c | `reverse_charge=true` seen? | rebel-2 | – | | – | – | yes / no |
| d | 3 × send, wait off: seq N..N+2 | rebel-2 | – | | – | – | N = |
| e | Limit / default-deny / fee cap / allowlist / CW20 target rejections | both | – | – | – | – | |
| f | Chain ID mismatch | rebel-2 | – | – | – | – | |
| h | Agent tool + allowlist | rebel-2 | | | | | |
| – | Pending on timeout | rebel-2 | – | | | | |

Signed off by: `<name>`, on `<date>`, with package version `<version>` and n8n version `<version>`.
