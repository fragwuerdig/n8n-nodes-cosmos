---
title: "feat: Cosmos-Wallet-Credential und Cosmos-Node"
type: feat
date: 2026-12-10
origin: docs/brainstorms/2026-12-10-cosmos-wallet-node-requirements.md
---

# feat: Cosmos-Wallet-Credential und Cosmos-Node

**Target repo:** `n8n-nodes-cosmos`, ein neues, eigenes Git-Repo neben `n8n-nodes`. Alle Pfade unten beziehen sich auf dieses Repo, sofern nicht anders angegeben.

## Summary

Ein neues Community-Paket `n8n-nodes-cosmos` mit einem Wallet-Credential und einer Node **Cosmos**. Das Credential enthält die Betreiber-Einstellungen: Seedphrase, Account-Index, Betragslimits, Gebühren-Obergrenzen, Endpunkt-Overrides, Custom-Chains und die Contract-Allowlist für AI-Agents. Die Node hat acht Actions für Terra Classic, Terra 2, Osmosis, Cosmos Hub und Custom-Chains. Signiert wird mit `@cosmjs` 0.39. Gas kommt immer aus der Simulation × Gas-Multiplikator. Den Gas-Preis und bei Terra Classic die Burn-Tax berechnet die Node selbst. Schreibende Actions laufen über eine gemeinsame Pipeline: Limit-Prüfung, Wallet-Lock, Chain-ID-Abgleich, Simulation, Gebühr mit Obergrenze, Broadcast und Ergebnis.

---

## Problem Frame

Viele Cronjobs und Monitoring-Bots arbeiten über `terrad` bzw. eigene Skripte auf mehreren Cosmos-Chains. Jeder bringt eigene Logik für Signieren und Gebühren mit, und es fehlt eine zentrale Begrenzung dafür, wie viel aus der Hot Wallet bewegt werden kann (see origin: docs/brainstorms/2026-12-10-cosmos-wallet-node-requirements.md). Ein brauchbares Community-Paket gibt es nicht: `@velocity-bpa/n8n-nodes-cosmos-hub` signiert nicht selbst, kann nur Cosmos Hub und steht unter BSL.

---

## Requirements

Alle Requirements stammen aus dem Origin-Dokument. Hier sind sie nur mit ihren IDs zitiert.

**Credential:** R1 Seedphrase verdeckt, R2 Account-Index, R3 Limits je Chain-ID und Token, R4 ungültige Seedphrase fällt früh auf.

**Chains:** R5 Presets, R6 Endpunkt überschreibbar, R7 Custom-Chain, R8 Terra-Classic-Burn-Tax.

**Actions:** R9 Bank Send, R10 CW20 Send, R11 Contract Execute (CW20), R12 Contract Execute mit optionalen Funds, R13 Smart Query, R14 Bank Query, R15 Tx-Status, R16 Wallet-Adresse, R17 nur Basiseinheiten.

**Limits:** R18 Prüfung vor dem Signieren, R19 Default-deny, R20 Ablehnung bei Überschreitung mit klarer Meldung, R21 Contract Execute lehnt CW20-Contracts ab, R22 Limit pro Transaktion, ohne Gebühren und Tax.

**Simulation und Ergebnis:** R23 „Nur simulieren“, R24 Ergebnisfelder, R25 Code ≠ 0 gilt als Fehler, „Continue on Fail“ wird unterstützt.

**n8n-Integration:** R26 Actions nach Resource gruppiert, R27 Lese-Actions ohne Credential.

**Veröffentlichung:** R28 eigenes Paket, R29 auf npm installierbar, R30 GitHub Actions mit Provenance, R31 MIT, R32 README mit Sicherheitsmodell.

Origin-Acceptance-Examples AE1–AE6 und Flow F1 gelten unverändert. Die Test-Szenarien unten verweisen darauf.

Zwei Schutzmaßnahmen kommen über das Origin-Dokument hinaus dazu und wurden nach dem Plan-Review bestätigt: eine Obergrenze für Gebühren und eine Contract-Allowlist für AI-Agents.

---

## Key Technical Decisions

**Bibliothek und Wallet**

- **`@cosmjs` 0.39.0, alle Pakete auf exakt dieselbe Version gepinnt** (`proto-signing`, `stargate`, `cosmwasm`, `crypto`): Die Pakete sind CommonJS und passen zum `commonjs`-Build des Scaffolds. Ihre noble/scure-Abhängigkeiten sind ESM und brauchen Node ≥ 22.12 (`require(esm)`). Das Paket setzt `engines.node >= 22.12`. `@cosmjs/cosmwasm-stargate` ist veraltet. Unterstützt werden nur Chains mit CometBFT ≥ 0.37, weil cosmjs 0.39 Tendermint 0.34 entfernt hat.
- **HD-Pfad über `stringToPath("m/44'/<coinType>'/0'/0/<index>")`, nicht über `makeCosmoshubPath`:** `makeCosmoshubPath` ist fest auf Coin Type 118 verdrahtet. Der Account-Index ist das letzte Pfadsegment, wie bei Station und cosmjs. Das wird für Index 0 und 1 gegen Station bzw. terrad geprüft.

**Credential als Ort aller Betreiber-Einstellungen**

- **Alles, was Sicherheit oder Ziel-Chain betrifft, steht im Credential, nicht in Node-Parametern:** Seedphrase, Index, Limits, Gebühren-Obergrenzen, Endpunkt- und Coin-Type-Overrides, Custom-Chains und die Agent-Allowlist. Ein AI-Agent oder ein Workflow-Editor kann diese Werte so nicht verändern. Das weicht vom Origin-Dokument ab, das Endpunkt-Override (R6) und Custom-Chain (R7) als Node-Einstellung beschrieben hatte. Bestätigt nach dem Plan-Review.
- **JSON-Felder statt Formularlisten:** Ob Formularlisten im Credential-Dialog dargestellt werden, ist nicht belegt. Jedes Feld wird streng geprüft. Kann ein Feld nicht gelesen werden, sind alle schreibenden Actions gesperrt (fail closed). Beträge sind Integer-Strings und werden als BigInt verglichen, ohne BigInt-Literale, weil das Scaffold `es2019` als Target hat.
- **Endpunkt-Overrides nur mit `https`:** Private, Loopback- und Link-Local-Adressen werden abgelehnt, außer der Betreiber setzt im Credential „Private Endpunkte erlauben“, etwa für einen eigenen Node im LAN.

**Gebühren**

- **Gas = Simulation × Gas-Multiplikator, immer:** Der Gas-Multiplikator ist ein Node-Parameter (Default 1,4, erlaubt 1,0–3,0). Ein festes Gas-Limit gibt es nicht. `fee: "auto"` wird nicht verwendet, weil es die Terra-Classic-Tax übersieht.
- **Der Gas-Preis kommt je Preset aus einer festgelegten Quelle** (siehe Tabelle im High-Level Technical Design). Nur bei Osmosis und Cosmos Hub wird der dynamische Basispreis mit einem Aufschlag multipliziert (Node-Parameter, Default 1,5, erlaubt 1,0–5,0). Terra Classic nutzt den Preis aus den Tax-Params unverändert. Schlägt eine Abfrage fehl oder ist die Antwort ungültig, wird vor dem Signieren abgebrochen.
- **Gebühren-Obergrenze im Credential, Default-deny:** Die Obergrenze ist ein JSON-Feld `{"<chainId>": {"<feeDenom>": "<max>"}}`. Die fertige Gebühr (Gas-Teil + Tax-Teil) wird je Coin dagegen geprüft. Fehlt ein Eintrag oder wird er überschritten, bricht die Node vor dem Signieren ab. Das verhindert, dass ein fehlerhafter Endpunkt oder eine Fehlkonfiguration die Wallet über Gebühren leert.
- **Burn-Tax auf Terra Classic:** Die Node liest Tax-Rate und Gas-Preise zur Laufzeit aus `/terra/tax/v1beta1/params` bzw. `burn_tax_rate`. Bei MsgSend legt sie `floor(betrag × rate)` je besteuertem Denom zusätzlich in die Gebühr. IBC-Denoms und CW20 sind steuerfrei. So bekommt der Empfänger den vollen Betrag. Ein `reverse_charge`-Event im Ergebnis setzt ein Warn-Flag.

**Senden und Sicherheit nach dem Broadcast**

- **Nach dem Broadcast wirft die Node keinen Fehler, außer bei bestätigtem Code ≠ 0:** Der Tx-Hash wird vor dem Senden lokal aus den signierten Bytes berechnet (sha256, hex, uppercase). Folgende Fälle ergeben `status: pending` mit diesem Hash und keinen Fehler:
  - Transport-, HTTP- und Parse-Fehler beim Broadcast selbst
  - ein Timeout beim Warten

  Nur eine eindeutige CheckTx-Ablehnung mit Code oder eine eingeschlossene Transaktion mit Code ≠ 0 ist ein Fehler (R25). So kann „Retry on Fail“ in n8n keine Zahlung doppelt senden.
- **Wallet-Lock pro (Chain-ID, Adresse) mit lokal geführter Sequence:** Der Lock merkt sich die zuletzt verwendete Sequence. Signiert wird mit `max(Chain-Sequence, lokale Sequence + 1)` über `sign()` mit expliziten Signer-Daten. So scheitern Folge-Items nicht, während die vorige Transaktion noch im Mempool liegt. Bei einem Sequence-Mismatch, ob in Simulation oder CheckTx, wird die erwartete Sequence aus „expected N“ übernommen und bis zu 3-mal erneut versucht. Im Queue-Mode mit mehreren Workern und bei parallelen `terrad`-Jobs mit derselben Wallet greift das nicht. Das wird nur dokumentiert.
- **Chain-ID-Abgleich nach dem Verbinden:** `getChainId()` des RPC muss der konfigurierten Chain-ID entsprechen. Sonst wird vor der Simulation abgebrochen. Damit kann ein falscher Endpunkt nicht das Limit einer anderen Chain nutzen.

**Contract-Schutz**

- **CW20-Erkennung für R21 per Smart Query `{"token_info":{}}`, gecacht je (Chain-ID, Adresse):** Liefert sie `symbol`, `decimals` und `total_supply`, ist der Contract ein CW20-Token und wird abgelehnt. Als „kein CW20“ gelten nur eindeutige Fehler für eine nicht erkannte Query-Variante (z. B. „unknown variant“, „Error parsing into type“). Jeder andere Fehler führt zur Ablehnung (fail closed).
- **Contract Execute als AI-Tool nur mit Allowlist:** Läuft die Node als Tool eines AI-Agents, sind Contract Execute und Execute with CW20 nur für Contracts erlaubt, die in der Agent-Allowlist im Credential stehen (`{"<chainId>": ["<contract>", …]}`). Eine leere Allowlist sperrt beide Actions für Agents. Bei normaler Workflow-Ausführung gilt die Allowlist nicht. Send-Actions sind für Agents über die Limits geschützt.
- **`usableAsTool: true`:** Lint verlangt die Eigenschaft, und das Brainstorming erlaubt AI-Agents. Schutz bieten Limits, Gebühren-Obergrenze, Allowlist und Overrides, die nur im Credential stehen. Die Action-Beschreibungen nennen Basiseinheiten ausdrücklich.

**Build und Qualität**

- **Die Lint-Regel `no-runtime-dependencies` wird ausgeschaltet, nachdem `cloud-support disable` gelaufen ist:** Bundling wäre wegen der ESM-noble-Pakete aufwendig. Die Verifizierung durch n8n ist ohnehin kein Ziel. `cloud-support disable` überschreibt `eslint.config.mjs`, deshalb die Reihenfolge einhalten.
- **Supply-Chain:** `package-lock.json` wird eingecheckt, CI nutzt `npm ci`, Dependabot ist aktiv. Der npm-Account nutzt 2FA.
- **Vitest für Unit-Tests, Chain-Zugriffe hinter schmalen Interfaces:** Kernmodule bekommen Client und REST-Zugriff übergeben. Die Tests laufen in CI und vor jedem Release. Echte Broadcasts werden manuell auf Testnetzen geprüft.
- **Je Preset ein RPC- und ein REST-Endpunkt (publicnode):** RPC dient `@cosmjs`, REST den Gebührenabfragen. Overrides stehen im Credential. Failover über mehrere Endpunkte kommt später.

---

## High-Level Technical Design

### Pipeline für schreibende Actions

```mermaid
flowchart TB
  A[Item + Parameter] --> B[Chain-Config auflösen<br/>Preset + Credential-Overrides]
  B --> C[Wallet ableiten<br/>Seedphrase, Coin Type, Index]
  C --> D[Msgs bauen<br/>Send / CW20 / Execute]
  D --> T{Als AI-Tool und<br/>Contract nicht in Allowlist?}
  T -->|ja| X0[Ablehnen]
  T -->|nein| E{CW20-Ziel bei<br/>Contract Execute?}
  E -->|ja| X1[Ablehnen R21]
  E -->|nein| F{Limits OK?<br/>Default-deny}
  F -->|nein| X2[Ablehnen R19/R20]
  F -->|ja| G[Wallet-Lock holen]
  G --> V{Chain-ID des RPC<br/>= Konfiguration?}
  V -->|nein| X4[Ablehnen]
  V -->|ja| Q[Sequence = max Chain, lokal+1]
  Q --> H[Simulieren -> Gas × Multiplikator]
  H --> I[Gas-Preis + ggf. Tax<br/>-> explizite Fee]
  I --> FC{Fee ≤ Obergrenze?}
  FC -->|nein| X5[Ablehnen]
  FC -->|ja| J{Nur simulieren?}
  J -->|ja| S[status: simulated]
  J -->|nein| K[Signieren, Hash lokal<br/>berechnen, Broadcast]
  K --> L{Ergebnis}
  L -->|Sequence-Mismatch, max 3x| Q
  L -->|CheckTx-Code ≠ 0| X3[Fehler R25]
  L -->|Transportfehler| P2[status: pending]
  L -->|angenommen| M{Warten auf Block?}
  M -->|nein| P1[status: submitted]
  M -->|ja| N{Eingeschlossen<br/>vor Timeout?}
  N -->|nein| P2
  N -->|ja, Code 0| O[status: success<br/>+ reverseCharge-Flag]
  N -->|ja, Code ≠ 0| X3
```

Allowlist-, CW20- und Limit-Prüfung laufen vor dem Lock. Ein abgelehnter Lauf berührt also weder Lock noch Gebührenquellen. Ausnahme ist die CW20-Erkennung, die eine Abfrage braucht. Der Lock wird gehalten, bis ein Endstatus feststeht, auch während des Wartens auf den Block.

### Gas-Preis-Quelle je Preset

| Preset | Chain-ID | Coin Type | Präfix | Fee-Denom | Gas-Preis-Quelle |
|---|---|---|---|---|---|
| Terra Classic | `columbus-5` | 330 | `terra` | `uluna` | REST `/terra/tax/v1beta1/params` (`gas_prices`), ohne Aufschlag, + `burn_tax_rate` |
| Terra 2 | `phoenix-1` | 330 | `terra` | `uluna` | statisch aus Preset |
| Osmosis | `osmosis-1` | 118 | `osmo` | `uosmo` | REST `/osmosis/txfees/v1beta1/cur_eip_base_fee` × Aufschlag |
| Cosmos Hub | `cosmoshub-4` | 118 | `cosmos` | `uatom` | REST `/feemarket/v1/gas_price/uatom` × Aufschlag |
| Custom | aus Credential | aus Credential | aus Credential | aus Credential | statisch aus Credential |

Die Gas-Menge ist bei allen Chains gleich geregelt: Simulation × Gas-Multiplikator.

### Credential-Felder

| Feld | Typ | Default | Zweck |
|---|---|---|---|
| Seedphrase | Passwort, mehrzeilig | – | R1 |
| Account-Index | Zahl | 0 | R2 |
| Limits | JSON | `{}` | R3, Default-deny |
| Gebühren-Obergrenzen | JSON | `{}` | Default-deny für Gebühren |
| Endpunkt-Overrides | JSON | `{}` | `{"<chainId>": {"rpc": "...", "rest": "...", "coinType": 118}}` |
| Custom-Chains | JSON | `[]` | vollständige Chain-Definitionen (R7) |
| Agent-Contract-Allowlist | JSON | `{}` | erlaubte Contracts für AI-Agents |
| Private Endpunkte erlauben | Boolean | aus | LAN-Nodes |

---

## Output Structure

```text
n8n-nodes-cosmos/
├── credentials/
│   └── CosmosWalletApi.credentials.ts
├── nodes/Cosmos/
│   ├── Cosmos.node.ts
│   ├── Cosmos.node.json
│   ├── cosmos.svg
│   ├── cosmos.dark.svg
│   ├── descriptions/        # Properties je Resource
│   ├── actions/             # Handler je Resource
│   └── core/
│       ├── chains.ts
│       ├── settings.ts      # Credential-JSON parsen und prüfen
│       ├── wallet.ts
│       ├── limits.ts
│       ├── cw20.ts
│       ├── fees.ts
│       ├── pipeline.ts
│       └── errors.ts
├── test/                    # Vitest, spiegelt core und actions
├── .github/workflows/       # ci.yml, publish.yml aus dem Scaffold, mit npm test
├── docs/brainstorms/ docs/plans/
├── README.md CHANGELOG.md LICENSE.md package-lock.json
└── package.json eslint.config.mjs vitest.config.ts
```

---

## Implementation Units

### U1. Repo-Scaffold und Paket-Konfiguration

**Goal:** Ein lauffähiges, leeres Paket `n8n-nodes-cosmos` im eigenen Git-Repo mit Build, Lint, Tests und CI.

**Requirements:** R28, R29, R31

**Dependencies:** keine

**Files:**
- Create: `package.json`, `package-lock.json`, `eslint.config.mjs`, `vitest.config.ts`, `LICENSE.md`, `.gitignore`
- Create: `test/smoke.test.ts`
- Modify: `.github/workflows/ci.yml`, `.github/workflows/publish.yml` (je `npm ci` und `npm test` vor Build bzw. Release), `.github/dependabot.yml`
- Create: `docs/brainstorms/2026-12-10-cosmos-wallet-node-requirements.md` und `docs/plans/2026-12-10-001-feat-cosmos-wallet-node-plan.md` (aus `n8n-nodes` übernommen)
- Delete: `nodes/Example/` aus dem Scaffold

**Approach:**
- Mit `n8n-node new n8n-nodes-cosmos --template programmatic/example` neben `n8n-nodes` anlegen.
- Erst `n8n-node cloud-support disable` ausführen, dann `no-runtime-dependencies` in `eslint.config.mjs` ausschalten, mit Kommentar zur Begründung.
- `@cosmjs/{proto-signing,stargate,cosmwasm,crypto}` exakt auf `0.39.0` pinnen. `engines.node >= 22.12` setzen. Vitest als devDependency mit eigenem `test`-Script.
- Metadaten (description, repository, homepage) gleich richtig setzen, damit Lint grün ist.
- Den Namen `n8n-nodes-cosmos` vor dem Bau per `npm view` erneut prüfen. Ist er vergeben, `n8n-nodes-cosmos-wallet` nehmen.

**Patterns to follow:** Scaffold-Ergebnis von `@n8n/node-cli` 1.5.5 wie in `n8n-nodes`. `.agents/workflow.md` des Scaffolds.

**Test scenarios:**
- Happy path: Der Smoke-Test importiert die vier cosmjs-Pakete per CommonJS und leitet eine Adresse aus einer Test-Seedphrase ab.

**Verification:** `build`, `lint` und `test` laufen ohne Fehler durch, der Smoke-Test ist grün. Der CI-Workflow führt `npm test` aus.

### U2. Chain-Presets, Credential-Einstellungen und Konfigurationsauflösung

**Goal:** Aus Preset bzw. Custom-Chain und den Overrides im Credential wird eine vollständige, geprüfte Chain-Konfiguration.

**Requirements:** R5, R6, R7

**Dependencies:** U1

**Files:**
- Create: `nodes/Cosmos/core/chains.ts`, `nodes/Cosmos/core/settings.ts`
- Test: `test/core/chains.test.ts`, `test/core/settings.test.ts`

**Approach:**
- Ein Preset besteht aus Chain-ID, Präfix, Coin Type, Fee-Denom, statischem Gas-Preis, Gas-Preis-Quelle, RPC-URL und REST-URL, mit Werten wie in der Tabelle. Statische Preise und Endpunkte zum Bauzeitpunkt gegen chain-registry prüfen.
- `settings.ts` liest und prüft alle JSON-Felder des Credentials: Limits, Gebühren-Obergrenzen, Overrides, Custom-Chains und Allowlist. Fehler enthalten eine Pfadangabe.
- Overrides aus dem Credential: RPC, REST, Coin Type je Chain-ID. Custom-Chains erscheinen in der Chain-Auswahl der Node über eine `loadOptions`-Methode, die das Credential liest.
- Endpunkt-URLs: nur `https`. Private, Loopback- und Link-Local-Hosts werden abgelehnt, außer „Private Endpunkte erlauben“ ist an. Geprüft wird nach DNS-Auflösung.
- Die Node selbst hat für die Chain nur die Auswahl, ohne Endpunktfelder.

**Test scenarios:**
- Happy path: Preset „Terra Classic“ ohne Overrides ergibt `columbus-5`, Präfix `terra`, Coin Type 330, Quelle `terraClassicTax`.
- Happy path: Ein RPC-Override im Credential für `columbus-5` ersetzt nur den RPC.
- Edge case: Coin-Type-Override 118 für `columbus-5` wird übernommen.
- Happy path: Eine Custom-Chain im Credential erscheint in der Auswahl und lässt sich auflösen.
- Error path: Einer Custom-Chain fehlt Präfix oder Chain-ID, was zu einem Fehler mit Pfadangabe führt.
- Error path: Eine `http://`-URL wird abgelehnt.
- Error path: `https://127.0.0.1` und `https://10.0.0.5` werden abgelehnt. Mit „Private Endpunkte erlauben“ sind sie zulässig.
- Error path: Ungültiges JSON in einem Credential-Feld sperrt alle schreibenden Actions und gibt eine Meldung mit Feldnamen.

**Verification:** Alle Presets und Custom-Chains lassen sich auflösen. Unsichere Endpunkte werden abgelehnt.

### U3. Wallet-Credential und Ableitung

**Goal:** Das Credential mit allen Feldern existiert. Aus Seedphrase, Index und Chain entsteht ein Signer.

**Requirements:** R1, R2, R3, R4, R16

**Dependencies:** U1, U2

**Files:**
- Create: `credentials/CosmosWalletApi.credentials.ts`, `nodes/Cosmos/core/wallet.ts`
- Test: `test/core/wallet.test.ts`

**Approach:**
- Credential-Felder wie in der Tabelle im High-Level Technical Design. Jedes JSON-Feld hat ein Beispiel im Hinweistext.
- Ableitung über `DirectSecp256k1HdWallet` mit `stringToPath` und dem Präfix der Chain. Seedphrase vorher normalisieren (Whitespace trimmen und zusammenfassen) und per BIP39 prüfen. Die Wallet wird pro Ausführung erzeugt und nicht global gecacht.
- Credential-Test über `testedBy` an der Node mit `methods.credentialTest`: Seedphrase und alle JSON-Felder (über `settings.ts`) prüfen, OK-Meldung mit abgeleiteter Beispieladresse. Die Seedphrase taucht in keiner Meldung auf.

**Patterns to follow:** `.agents/credentials.md` im Scaffold (`typeOptions.password`).

**Test scenarios:**
- Happy path: Eine bekannte Test-Seedphrase mit Coin Type 330, Index 0 und Präfix `terra` ergibt die erwartete Adresse. Gegenprobe mit Station bzw. `terrad keys add --recover`.
- Happy path: Index 1 ergibt die Adresse, die Station bzw. `terrad keys add --recover --index 1` zeigt.
- Happy path: Dieselbe Seedphrase mit Coin Type 118 und Präfix `osmo` ergibt eine andere, erwartete Adresse.
- Edge case: Seedphrase mit doppelten Leerzeichen und Zeilenumbruch wird normalisiert und akzeptiert.
- Error path: Ein falsches Prüfwort in der Seedphrase führt zu einem Fehler, dessen Text keine Wörter der Seedphrase enthält.

**Verification:** Der Credential-Test in n8n zeigt bei gültigen Daten OK mit Adresse und bei falschen Daten eine klare Meldung ohne Geheimnisse.

### U4. Limits, CW20-Erkennung und Agent-Allowlist

**Goal:** Jede geplante Bewegung von Werten wird vor dem Signieren geprüft. Contract Execute auf CW20-Contracts wird abgelehnt. Agents dürfen Contracts nur über die Allowlist ausführen.

**Requirements:** R18, R19, R20, R21, R22

**Dependencies:** U2, U3

**Files:**
- Create: `nodes/Cosmos/core/limits.ts`, `nodes/Cosmos/core/cw20.ts`
- Test: `test/core/limits.test.ts`, `test/core/cw20.test.ts`

**Approach:**
- Eingabe ist eine Liste geplanter Bewegungen (Chain-ID, Token, Betrag). Gleiche Tokens innerhalb einer Transaktion werden vor der Prüfung summiert.
- Fehlt ein Eintrag, wird abgelehnt (Default-deny). Eine Überschreitung wird abgelehnt mit Token, Betrag und Limit in der Meldung. Gebühren und Tax gehören nicht dazu (R22). Sie prüft U5 gegen die Gebühren-Obergrenze.
- CW20-Erkennung per `token_info` mit Cache je (Chain-ID, Adresse) für die Dauer einer Ausführung. Nur eindeutige Query-Varianten-Fehler gelten als „kein CW20“, jeder andere Fehler führt zur Ablehnung.
- Allowlist-Prüfung für Contract Execute und Execute with CW20, wenn die Node als AI-Tool läuft.

**Execution note:** Zuerst die Tests schreiben. Das ist die sicherheitskritische Kernlogik.

**Test scenarios:**
- Covers AE1. Ein Limit existiert für `uluna`, keins für `uusd`. Eine Bewegung von 1.000 `uusd` auf `columbus-5` wird abgelehnt.
- Covers AE2. `uluna` hat auf `columbus-5` das Limit 5.000.000.000 und auf `phoenix-1` das Limit 10.000.000. 50.000.000 auf `phoenix-1` werden abgelehnt, auf `columbus-5` erlaubt.
- Covers AE3. Das Limit für CW20 X liegt bei 1.000.000, eine Bewegung von 2.000.000 X wird abgelehnt.
- Covers AE5. Contract Execute ohne Funds erzeugt keine Bewegungen. Mit Funds `[100 uluna, 5 uusd]` wird jeder Coin einzeln geprüft.
- Edge case: Ein Betrag genau gleich dem Limit ist erlaubt, Limit + 1 nicht.
- Edge case: Funds `[60 uluna, 60 uluna]` werden bei einem Limit von 100 zu 120 summiert und abgelehnt.
- Edge case: Ein Limit „0“ sperrt den Token ausdrücklich.
- Edge case: Ein Betrag über `Number.MAX_SAFE_INTEGER` wird per BigInt korrekt verglichen.
- Covers AE4. `token_info` liefert eine gültige CW20-Antwort, also wird abgelehnt mit Hinweis auf CW20 Send.
- Happy path: Der Contract antwortet „unknown variant“, gilt damit nicht als CW20, und das Ergebnis wird gecacht.
- Error path: Netzwerkfehler, HTTP 429, HTTP 500 und ein generischer ABCI-Fehler bei `token_info` führen je zur Ablehnung.
- Happy path: Als AI-Tool ist Contract Execute auf einen Contract in der Allowlist erlaubt.
- Error path: Als AI-Tool wird ein Contract außerhalb der Allowlist abgelehnt. Bei leerer Allowlist sind beide Execute-Actions gesperrt.
- Happy path: Ohne Tool-Modus gilt die Allowlist nicht.

**Verification:** Alle Acceptance Examples aus dem Origin-Dokument sind als Tests grün. Kein Fehlerpfad lässt eine Bewegung ungeprüft durch.

### U5. Gebührenberechnung und Obergrenze

**Goal:** Aus Simulation, Gas-Multiplikator, Chain-Konfiguration und geplanten Msgs entsteht eine explizite Gebühr, auf Terra Classic einschließlich Burn-Tax. Sie wird gegen die Obergrenze geprüft.

**Requirements:** R8, R23

**Dependencies:** U2

**Files:**
- Create: `nodes/Cosmos/core/fees.ts`
- Test: `test/core/fees.test.ts`

**Approach:**
- Gas-Limit = `ceil(simulierteGas × gasMultiplikator)`, Default 1,4, erlaubt 1,0–3,0.
- Gas-Preis je Quelle aus der Tabelle. Den Aufschlag (Default 1,5, erlaubt 1,0–5,0) gibt es nur für Osmosis und Cosmos Hub. Ist eine Quelle nicht erreichbar oder antwortet sie ungültig, wird abgebrochen.
- Terra Classic: Gas-Preis für den Fee-Denom aus den Tax-Params, ohne Aufschlag. Tax = `floor(betrag × burn_tax_rate)` je Denom nur für MsgSend-Coins, `ibc/…` ist ausgenommen. Die Gebühr kann dadurch mehrere Coins enthalten.
- Jeder Coin der Gebühr wird gegen die Gebühren-Obergrenze für (Chain-ID, Denom) geprüft. Fehlt ein Eintrag oder wird er überschritten, wird abgelehnt.
- Ergebnis: Gebühr mit Coins und Gas-Limit sowie eine Aufschlüsselung (Gas-Teil, Tax-Teil) für Simulations- und Ergebnisausgabe.

**Test scenarios:**
- Happy path: Terra Classic mit simuliertem Gas 100.000, Multiplikator 1,4, Preis 28,325 und Send 1.000.000 `uluna` bei Rate 0,015 ergibt eine Gebühr von `ceil(140000 × 28.325) + 15000` `uluna`, ohne Aufschlag.
- Happy path: Ein Terra-Classic-Send von `uusd` ergibt eine Gebühr mit zwei Coins (Gas in `uluna`, Tax in `uusd`).
- Edge case: Terra Classic Send eines `ibc/…`-Denoms ergibt keinen Tax-Anteil.
- Edge case: Terra Classic Contract Execute mit Funds ergibt keinen Tax-Anteil. Diese Annahme muss auf dem Testnetz bestätigt werden (siehe Open Questions).
- Happy path: Osmosis-Base-Fee 0,03 mit Aufschlag 1,5 ergibt einen Gas-Preis von 0,045 `uosmo`.
- Happy path: Cosmos-Hub-Feemarket-Antwort wird gelesen und mit dem Aufschlag multipliziert.
- Happy path: Terra 2 nutzt den statischen Preset-Preis.
- Error path: REST-Timeout bei den Tax-Params führt zu einem Fehler „Gebühr nicht ermittelbar“, ohne Fallback.
- Error path: Gas-Multiplikator 5 oder Aufschlag 10 wird als außerhalb des erlaubten Bereichs abgelehnt.
- Error path: Ohne Gebühren-Obergrenze für `columbus-5`/`uluna` wird abgelehnt. Bei einer Gebühr über der Obergrenze ebenso, mit Gebühr und Obergrenze in der Meldung.

**Verification:** Gebühren stimmen für alle Quellen mit manuell berechneten Werten überein. Keine Gebühr über der Obergrenze erreicht das Signieren.

### U6. Transaktions-Pipeline

**Goal:** Ein gemeinsamer Ablauf für alle schreibenden Actions: Lock, Chain-ID-Abgleich, Sequence-Verwaltung, Simulation, Gebühr, Broadcast, Warten, Ergebnis und Fehlerbereinigung.

**Requirements:** R18, R23, R24, R25

**Dependencies:** U3, U4, U5

**Files:**
- Create: `nodes/Cosmos/core/pipeline.ts`, `nodes/Cosmos/core/errors.ts`
- Test: `test/core/pipeline.test.ts`, `test/core/errors.test.ts`

**Approach:**
- Ablauf wie im Diagramm im High-Level Technical Design. Allowlist-, CW20- und Limit-Prüfung (U4) laufen vor dem Lock.
- Lock: eine Promise-Kette je (Chain-ID, Adresse) auf Modulebene mit der zuletzt verwendeten Sequence. Gehalten bis zum Endstatus, Freigabe auch im Fehlerfall.
- Nach dem Verbinden (`connectComet`-Autodetektion) `getChainId()` abgleichen. Schlägt die Autodetektion fehl, gibt es einen Hinweis auf CometBFT ≥ 0.37.
- Sequence = `max(Chain-Sequence, lokale + 1)`. Signieren über `sign()` mit expliziten Signer-Daten, dann Hash lokal berechnen.
- Sequence-Mismatch in Simulation oder CheckTx: „expected N“ herauslesen, bis zu 3 Wiederholungen.
- Warten: Node-Parameter „Auf Bestätigung warten“ (Default an, Timeout 60 s). Bei „aus“ wird nur gesendet und `submitted` zurückgegeben.
- Endstatus: `simulated`, `submitted`, `pending` (Timeout oder Transportfehler beim Broadcast), `success` oder Fehler (CheckTx- bzw. Deliver-Code ≠ 0).
- Ergebnis: `status`, `txHash`, `height`, `gasWanted`, `gasUsed`, `fee` (mit Aufschlüsselung), `code`, `rawLog`, `events`, `reverseCharge`, `chainId`, `sender`.
- Errors: Jeder Fehler läuft durch einen Redaktor. Er ersetzt jedes Seedphrase-Wort ab 4 Zeichen und jeden abgeleiteten Private-Key-Hexwert und entfernt Tx-Bytes. Daraus entsteht ein neuer `NodeOperationError` mit `itemIndex`, ohne `cause` oder Original-Stack.

**Execution note:** Sequence, Retry und Broadcast-Fehlerpfade mit einem gefälschten Client zuerst testen, bevor gegen ein Testnetz gearbeitet wird.

**Test scenarios:**
- Covers AE6. „Nur simulieren“ mit Überschreitung des Limits ergibt denselben Limit-Fehler wie ein echter Lauf. Der Client wird nicht aufgerufen.
- Happy path: „Nur simulieren“ innerhalb der Grenzen ergibt `simulated` mit Gas und Gebühr. Es gibt keinen Broadcast.
- Happy path: Broadcast, Einschluss mit Code 0 ergibt `success` mit allen Ergebnisfeldern.
- Error path: RPC meldet `phoenix-1`, konfiguriert ist `columbus-5`. Es wird abgelehnt, und der Client signiert nicht.
- Error path: Eingeschlossen mit Code 5 ergibt einen Fehler mit `rawLog` und `txHash`. Mit „Continue on Fail“ wird daraus ein Fehler-Item.
- Edge case: Ein Timeout beim Warten ergibt `pending` mit Hash, keinen Fehler.
- Edge case: Der Broadcast-Aufruf wirft einen Netzwerkfehler. Ergebnis ist `pending` mit dem vorab berechneten Hash, ohne Throw.
- Edge case: „Warten“ aus ergibt `submitted` mit Hash.
- Integration: Drei Items Bank Send mit „Warten aus“ direkt hintereinander nutzen die Sequences N, N+1, N+2, ohne Sequence-Mismatch.
- Error path: Ein Sequence-Mismatch „expected 12“ in der Simulation führt zu einem erneuten Versuch mit 12 und dann zum Erfolg.
- Error path: Viermal Sequence-Mismatch ergibt einen Fehler nach 3 Wiederholungen.
- Integration: Zwei gleichzeitige Läufe für dieselbe Wallet laufen nacheinander, zwei Läufe für verschiedene Wallets parallel.
- Edge case: Der Lock wird freigegeben, wenn ein Schritt vor dem Broadcast eine Exception wirft.
- Happy path: Ein Event mit `reverse_charge`-Attribut ergibt `reverseCharge: true`.
- Error path: Fehlermeldungen, die die ganze Seedphrase, ein einzelnes Wort daraus oder den Private-Key-Hex enthalten, werden bereinigt. Der ausgegebene Fehler hat weder `cause` noch Original-Stack.

**Verification:** Alle Pipeline-Zustände aus dem Diagramm sind getestet. Kein Fehlerpfad nach dem Signieren wirft, außer bei bestätigtem Code ≠ 0.

### U7. Cosmos-Node mit Actions

**Goal:** Die Node verbindet die Kernmodule zu acht Actions in fünf Resources und funktioniert in n8n.

**Requirements:** R9–R17, R24–R27, F1

**Dependencies:** U2–U6

**Files:**
- Create: `nodes/Cosmos/Cosmos.node.ts`, `nodes/Cosmos/Cosmos.node.json`, `nodes/Cosmos/cosmos.svg`, `nodes/Cosmos/cosmos.dark.svg`
- Create: `nodes/Cosmos/descriptions/{Bank,Cw20,Contract,Transaction,Wallet}Description.ts`
- Create: `nodes/Cosmos/actions/{bank,cw20,contract,transaction,wallet}.ts`
- Modify: `package.json` (Einträge unter `n8n.nodes` und `n8n.credentials`)
- Test: `test/actions/*.test.ts`

**Approach:**
- Resources und Actions:
  - Bank: Send (`Send native tokens`), Get Balance (`Get native balances`)
  - CW20: Send (`Send CW20 tokens`)
  - Contract: Execute (`Execute contract`), Execute with CW20 (`Execute contract with CW20 tokens`), Smart Query (`Query contract`)
  - Transaction: Get (`Get transaction`)
  - Wallet: Get Address (`Get wallet address`)
- Gemeinsame Node-Parameter: Chain (Presets plus Custom-Chains aus dem Credential), „Nur simulieren“ (bei schreibenden Actions) und Additional Options. Die Additional Options umfassen Gas-Multiplikator, Gas-Preis-Aufschlag (nur Osmosis und Cosmos Hub), Memo sowie Warten und Timeout. Endpunkte und Coin Type gibt es nur im Credential.
- Die Message-Felder sind JSON-Felder (Contract-Message, Hook-Message, Query). Die Hook-Message für CW20 `send` wird intern base64-kodiert. Funds und Beträge sind Strings in Basiseinheiten.
- Das Credential ist an schreibende Actions und an Wallet Get Address gebunden. Ohne Credential laufen nur Lese-Actions gegen Presets mit Standard-Endpunkten. Bank Get Balance kommt ohne Credential aus, wenn eine Adresse angegeben ist (R27). Ohne Adresse wird die eigene Wallet genutzt, und dann ist das Credential Pflicht.
- Tool-Modus erkennen und an die Pipeline durchreichen (für die Allowlist).
- Items werden nacheinander verarbeitet, mit `pairedItem` und „Continue on Fail“.
- Codex-Kategorien: `Finance & Accounting`, `Development`. `usableAsTool: true`, und die Beschreibungen nennen Basiseinheiten.

**Patterns to follow:** Resource/Operation-Muster aus `.agents/nodes-programmatic.md` und `.agents/properties.md` des Scaffolds. Fehlerbehandlung wie in der Example-Node.

**Test scenarios:**
- Happy path: Bank Send baut ein MsgSend mit Empfänger, Denom und Betrag und übergibt der Pipeline die Bewegung (Chain-ID, Denom, Betrag).
- Happy path: CW20 Send baut eine Execute-Msg `transfer` auf dem Token-Contract. Die Bewegung lautet auf die CW20-Adresse.
- Happy path: Execute with CW20 baut `send` mit base64-kodierter Hook-Message an den Ziel-Contract.
- Happy path: Contract Execute mit Funds-JSON übergibt die Funds und durchläuft die CW20-Erkennung.
- Happy path: Smart Query gibt das JSON des Contracts als Item zurück und braucht kein Credential.
- Happy path: Bank Get Balance mit Adresse kommt ohne Credential aus. Ohne Adresse wird die Wallet-Adresse genutzt.
- Happy path: Wallet Get Address gibt die Adresse für die gewählte Chain und den Coin Type aus.
- Happy path: Transaction Get mit Hash gibt Status, Höhe und Events zurück. Ein unbekannter Hash ergibt `found: false` statt eines Fehlers.
- Error path: Ungültiges JSON in der Contract-Message ergibt einen Fehler mit Feldname vor jeder Netzwerkanfrage.
- Error path: Ein Betrag „1.5“ oder „abc“ wird abgelehnt (R17).
- Error path: Eine Empfängeradresse mit falschem Präfix für die Chain (`osmo…` auf Terra) wird abgelehnt.
- Integration: Drei Items mit Bank Send werden nacheinander verarbeitet und erzeugen drei Ergebnis-Items mit korrektem `pairedItem`. Item 2 schlägt mit „Continue on Fail“ fehl, und Item 3 läuft trotzdem.
- Integration: Im Tool-Modus kommt das Allowlist-Flag in der Pipeline an.
- Integration, Covers F1: Ein Workflow aus Schedule, Smart Query, IF und Contract Execute (nur simuliert) läuft in `npm run dev` durch. Das ist ein manueller Check.

**Verification:** Im n8n-Panel erscheint „Cosmos“ mit den acht Actions gruppiert. `lint` ist grün. Alle Action-Tests sind grün.

### U8. Dokumentation, Testnetz-Abnahme und Veröffentlichung

**Goal:** Das Paket ist dokumentiert, auf Testnetzen abgenommen und mit Provenance auf npm veröffentlicht.

**Requirements:** R29, R30, R31, R32

**Dependencies:** U7

**Files:**
- Create: `README.md`, `CHANGELOG.md`, `docs/testnet-checklist.md`

**Approach:**
- Die README behandelt:
  - Installation, einschließlich `N8N_UNVERIFIED_PACKAGES_ENABLED=true` und Node ≥ 22.12
  - alle Credential-Felder mit JSON-Beispielen
  - Sicherheitsmodell: Hot-Wallet-Risiko, Default-deny für Limits und Gebühren, Limits pro Transaktion, Gebühren und Tax außerhalb des Limits, AI-Agents und Allowlist, Daten aus Chain-Antworten als möglicher Kanal für Prompt-Injection, Seedphrase im Prozessspeicher während der Ausführung, keine Telemetrie
  - HD-Pfad-Schema und Account-Index
  - Burn-Tax auf Terra Classic
  - Grenzen des Wallet-Locks (Queue-Mode, parallele `terrad`-Jobs)
  - CometBFT ≥ 0.37
  - Status-Werte (`simulated`, `submitted`, `pending`, `success`)
- Die Testnetz-Checkliste prüft jede schreibende Action einmal echt auf Terra Classic `rebel-2` (über Custom-Chain im Credential) und auf `osmo-test-5`. Auf Terra Classic wird gemessen:
  - ob bei Contract Execute mit Funds Tax anfällt
  - ob die Simulation Tax schon als Gas verrechnet, damit sie nicht doppelt gezahlt wird
- Erste Veröffentlichung über den Publish-Workflow mit einem kurzlebigen, auf das Paket beschränkten `NPM_TOKEN` (Option B des Scaffolds, mit Provenance). Danach den Trusted Publisher auf npm einrichten und das Token-Secret löschen. Weitere Releases laufen per `n8n-node release`.

**Test expectation:** none, Dokumentation und Release. Die Abnahme erfolgt über die Checkliste.

**Verification:** Die Checkliste ist auf beiden Testnetzen abgehakt. Die erste Version ist mit Provenance auf npm veröffentlicht. Sie lässt sich in einer frischen self-hosted n8n-Instanz über Settings → Community Nodes installieren.

---

## Scope Boundaries

**Deferred for later** (aus dem Origin-Dokument): Raw Messages, Staking, Reward-Claims, IBC, Empfänger-Allowlists, Limits über einen Zeitraum, Trigger-Nodes, eigene CW20-Balance-Action, Umrechnung nach Dezimalstellen.

**Outside this product's identity:** Verifizierung durch n8n bzw. Betrieb auf n8n Cloud, Hardware-Wallets und externe Signer.

### Deferred to Follow-Up Work

- Failover über mehrere RPC/REST-Endpunkte je Chain
- Wallet-Lock über mehrere Worker hinweg (Queue-Mode), etwa per Redis
- Presets für Testnetze (bis dahin über Custom-Chains im Credential)
- Steuerbefreiungen auf Terra Classic: Die Node zahlt im Zweifel Tax, wo keine anfiele

---

## Risks & Dependencies

| Risiko | Gegenmaßnahme |
|---|---|
| Governance ändert Burn-Tax oder Gas-Preise | Terra Classic, Osmosis und Cosmos Hub lesen zur Laufzeit. Den statischen Terra-2-Preis passt du über die Preset-Pflege an, notfalls über eine Custom-Chain |
| Reverse Charge auf Terra Classic, wenn die Tax-Berechnung abweicht | Tax explizit in die Gebühr, `reverseCharge`-Flag im Ergebnis, Messung auf dem Testnetz |
| Steuerlogik für Contract-Funds bzw. Tax in der Simulation unklar | Testnetz-Messung in U8. Bei Abweichung in U5 korrigieren |
| Fehlerhafter oder manipulierter Endpunkt | Overrides nur im Credential, `https` und keine privaten Adressen, Chain-ID-Abgleich, Gebühren-Obergrenze |
| Doppelte Zahlung durch „Retry on Fail“ | Hash vorab berechnen. Nach dem Signieren wird nur bei bestätigtem Code ≠ 0 geworfen |
| Ein AI-Agent schöpft Limits in einer Schleife aus oder ruft beliebige Contracts auf | Contract-Allowlist für Agents. Zeitraum-Limits als spätere Erweiterung, in der README dokumentiert |
| Öffentliche Endpunkte mit Rate-Limits, Ausfällen oder ohne Tx-Index | Endpunkte im Credential überschreibbar, Failover als Follow-Up. Ohne Tx-Index endet Warten mit `pending` |
| ESM-Abhängigkeiten der cosmjs-Krypto-Pakete auf älterem Node | `engines` ≥ 22.12, Smoke-Test in U1 |
| Kompromittierte Abhängigkeit mit Zugriff auf Seedphrasen | Lockfile, `npm ci`, Dependabot, exakt gepinnte cosmjs-Version |
| Paketname wird vor der Veröffentlichung vergeben | Name in U1 prüfen. Die erste Veröffentlichung in U8 folgt direkt auf die Testnetz-Abnahme |

---

## Open Questions

### Deferred to Implementation

- Fällt auf Terra Classic bei Contract Execute mit Funds Tax an, und verrechnet die Simulation Tax schon als Gas? Der Quellcode von `classic-terra/core` deutet auf „nein“, die Bestätigung kommt per Testnetz-Messung (U8).
- Wie erkennt die Node zuverlässig, dass sie als AI-Tool läuft (Node-Typ der Tool-Variante oder Ausführungskontext)? Das wird in n8n-workflow 3.5.x geprüft.
- Welche Fehlerstruktur liefert cosmjs 0.39 bei einem Sequence-Mismatch in `simulate()` und in `broadcastTx()`? Davon hängt ab, wie „expected N“ herausgelesen wird.
- Statischer Gas-Preis für Terra 2 und Defaults der Aufschläge: Die endgültigen Werte werden beim Bau gegen chain-registry und live geprüft.
- Zeigt n8n Cosmos wie erwartet unter „Action in an app“? Das prüfst du in `npm run dev`.

---

## Sources & Research

- `@cosmjs` 0.39.0 Changelog (Node ≥ 22, Umbenennung von `cosmwasm`, Entfernung von Tendermint34): https://github.com/cosmos/cosmjs/blob/main/CHANGELOG.md
- Terra-Classic-Steuerlogik: `classic-terra/core` `x/tax`, `custom/auth/ante/fee.go`: https://github.com/classic-terra/core
- Live-Endpunkte: `/terra/tax/v1beta1/params`, `/terra/tax/v1beta1/burn_tax_rate`, `/osmosis/txfees/v1beta1/cur_eip_base_fee`, `/feemarket/v1/gas_price/uatom` (publicnode, geprüft am 2026-12-10)
- chain-registry für Presets: https://github.com/cosmos/chain-registry
- Installation von Community-Paketen in n8n und `N8N_UNVERIFIED_PACKAGES_ENABLED`: https://github.com/n8n-io/n8n/blob/master/packages/cli/src/modules/community-packages/
- Codex-Kategorien: https://docs.n8n.io/integrations/creating-nodes/build/reference/node-codex-files/
- Unordered Transactions (ADR-070), nicht genutzt, weil die Unterstützung in cosmjs unklar ist: https://docs.cosmos.network/sdk/v0.53/build/architecture/adr-070-unordered-account
