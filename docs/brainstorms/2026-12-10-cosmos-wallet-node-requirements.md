---
date: 2026-12-10
topic: cosmos-wallet-node
---

# Cosmos-Wallet-Credential und Cosmos-Node

## Summary

Ein Wallet-Credential speichert die Seedphrase einer Hot Wallet und Betragslimits je Chain und Token. Eine Node **Cosmos** mit Chain-Presets (Terra Classic, Terra 2, Osmosis, Cosmos Hub) erscheint im n8n-Panel als Liste von Actions. Sie sendet native und CW20-Tokens, führt CosmWasm-Contracts aus und fragt Zustände ab.

---

## Problem Frame

Viele Cronjobs und Monitoring-Bots arbeiten heute über `terrad` bzw. eigene Skripte. Sie reagieren auf unterschiedliche Auslöser und rufen verschiedene Contracts mit unterschiedlichen Messages auf, und zwar auf mehreren Cosmos-Chains. Jeder Bot bringt eigene Logik für Signieren, Gebühren und Fehlerbehandlung mit. Auslöser, Bedingungen und Aktionen sind über viele Skripte verstreut. Dadurch ist schwer zu überblicken, welcher Bot wann wie viel aus der Hot Wallet bewegen kann.

---

## Key Decisions

- **Eine Node mit Actions statt einzelner Nodes.** Im n8n-Panel sieht das aus wie bei Anthropic: „Cosmos“ anklicken, dann eine Action wählen. Chain-Auswahl und Credential werden einmal gepflegt statt sechsmal.
- **Allgemein Cosmos statt nur Terra.** Alle Ziel-Chains laufen auf dem Cosmos SDK mit CosmWasm. Die Unterschiede (Coin Type, Präfix, Endpunkt, Gas, Terra-Classic-Burn-Tax) stecken in Chain-Presets.
- **Das Credential enthält nur die Wallet, die Chain wird in der Node gewählt.** Eine Seedphrase deckt alle Chains ab. Die Adresse ergibt sich aus Coin Type und Präfix des gewählten Presets.
- **Self-hosted, Strict-Mode aus.** Transaktionen zu signieren braucht eine Cosmos-Bibliothek (z. B. `@cosmjs`) als Laufzeit-Abhängigkeit. Eine Verifizierung durch n8n und der Betrieb auf n8n Cloud sind deshalb kein Ziel.
- **Eigenes, öffentliches Community-Paket.** Credential und Node kommen in ein eigenes npm-Paket, getrennt von `n8n-nodes-custom`. So landen private Nodes nie in einer Veröffentlichung, und andere können das Paket in ihrem self-hosted n8n installieren.
- **Feste Actions statt Raw Messages.** Jede Bewegung von Werten läuft über strukturierte Felder (Token, Betrag). Nur so kann die Node Limits zuverlässig prüfen.
- **Default-deny bei Limits.** Ein Token ohne Limit-Eintrag für die gewählte Chain wird nicht bewegt. Wer kein Limit will, trägt bewusst ein hohes ein.
- **Nutzung durch AI-Agents bleibt erlaubt.** Die Node bleibt als Tool für Agents verfügbar. Schutz bieten die Limits im Credential, die ein Workflow-Editor oder Agent nicht ändern kann.

---

## Requirements

**Wallet-Credential**

- R1. Das Credential speichert eine BIP39-Seedphrase (12 oder 24 Wörter) als verdecktes Feld.
- R2. Optional lässt sich ein Account-Index angeben, damit mehrere Wallets aus derselben Seedphrase möglich sind (Default 0).
- R3. Das Credential enthält eine Liste von Limits mit den Einträgen Chain-ID, Token und Maximalbetrag pro Transaktion. Token ist entweder ein nativer Denom oder eine CW20-Contract-Adresse.
- R4. Eine ungültige Seedphrase fällt beim Speichern bzw. beim Credential-Test auf und nicht erst bei der ersten Transaktion.

**Chains**

- R5. Die Node bietet Presets für Terra Classic, Terra 2, Osmosis und Cosmos Hub. Jedes Preset enthält Chain-ID, Präfix, Coin Type, Gebühren-Denom und Gas-Preis.
- R6. Der RPC/LCD-Endpunkt eines Presets lässt sich überschreiben, etwa für einen eigenen Node.
- R7. Ein Preset „Custom“ erlaubt eine freie Chain-Konfiguration mit denselben Feldern.
- R8. Auf Terra Classic berücksichtigen Transaktionen die Burn-Tax, damit sie nicht an zu niedrigen Gebühren scheitern.

**Actions**

- R9. Bank Send sendet einen nativen Betrag (Denom + Betrag) an eine Adresse.
- R10. CW20 Send überträgt CW20-Tokens (`transfer`) an eine Adresse.
- R11. Contract Execute (CW20) sendet CW20-Tokens per `send` mit Hook-Message an einen Ziel-Contract.
- R12. Contract Execute führt eine JSON-Message auf einem Contract aus. Native Funds sind optional.
- R13. Smart Query fragt einen Contract mit einer JSON-Query ab und gibt das Ergebnis als JSON zurück.
- R14. Bank Query gibt die nativen Balances einer Adresse zurück, standardmäßig die eigene Wallet-Adresse.
- R15. Tx-Status gibt zu einem Tx-Hash Erfolg/Fehler, Höhe, Gas und Events zurück.
- R16. Wallet-Adresse gibt die aus dem Credential abgeleitete Adresse für die gewählte Chain aus.
- R17. Alle Beträge werden in Basiseinheiten angegeben (z. B. `uluna`, roher CW20-Integer). Die Node rechnet nicht nach Dezimalstellen um.

**Limits**

- R18. Jede schreibende Action prüft vor dem Signieren jeden bewegten Betrag gegen das Limit für Chain-ID und Token im Credential.
- R19. Fehlt ein Limit-Eintrag für einen bewegten Token, lehnt die Node die Transaktion ab.
- R20. Überschreitet ein Betrag das Limit, lehnt die Node die Transaktion ab. Die Fehlermeldung nennt Token, Betrag und Limit.
- R21. Contract Execute lehnt Ziel-Contracts ab, die sich als CW20-Token ausweisen. CW20-Bewegungen müssen über R10 bzw. R11 laufen.
- R22. Limits gelten pro Transaktion. Gebühren und die Terra-Classic-Burn-Tax zählen nicht zum Limit.

**Simulation und Ergebnis**

- R23. Jede schreibende Action hat eine Option „Nur simulieren“. Dann prüft sie das Limit, schätzt Gas und Gebühr und sendet nichts.
- R24. Nach dem Senden gibt die Node Tx-Hash, Höhe, Gas used, Gebühr und Erfolgsstatus zurück.
- R25. Eine fehlgeschlagene Transaktion (Code ≠ 0) gilt als Fehler. Mit „Continue on Fail“ wird sie als Fehler-Item ausgegeben statt den Workflow abzubrechen.

**n8n-Integration**

- R26. Im Node-Panel erscheint „Cosmos“. Die Actions sind nach Resource gruppiert (Bank, CW20, Contract, Transaction, Wallet) und haben sprechende Action-Texte.
- R27. Lese-Actions (R13–R15) funktionieren auch ohne Wallet-Credential.

**Veröffentlichung**

- R28. Credential und Node liegen in einem eigenen Paket, das nichts aus `n8n-nodes-custom` enthält.
- R29. Das Paket lässt sich als n8n-Community-Paket auf npm veröffentlichen und unter Settings → Community Nodes installieren.
- R30. Veröffentlicht wird über GitHub Actions mit npm-Provenance, wie n8n es seit dem 1. Mai 2026 verlangt.
- R31. Das Paket steht unter einer offenen Lizenz (MIT).
- R32. Die README erklärt das Sicherheitsmodell: Hot-Wallet-Risiko, Default-deny-Limits je Chain und Token, Limits pro Transaktion, Simulation und dass das Paket keine Daten nach außen sendet.

---

## Acceptance Examples

- AE1. **Covers R18, R19.** Gegeben: Auf Terra Classic gibt es ein Limit für `uluna`, aber keins für `uusd`. Wenn Bank Send 1.000 `uusd` sendet, dann wird abgelehnt und nichts signiert.
- AE2. **Covers R3, R20.** Gegeben: Für `uluna` gilt auf `columbus-5` das Limit 5.000.000.000 und auf `phoenix-1` das Limit 10.000.000. Wenn Bank Send auf Terra 2 50.000.000 `uluna` sendet, dann wird abgelehnt, obwohl derselbe Betrag auf Terra Classic erlaubt wäre.
- AE3. **Covers R11, R18.** Gegeben: Ein Limit für CW20-Contract X liegt bei 1.000.000. Wenn Contract Execute (CW20) 2.000.000 von X an einen DEX-Contract sendet, dann wird abgelehnt.
- AE4. **Covers R21.** Wenn Contract Execute als Ziel einen CW20-Token-Contract hat (z. B. Message `{"transfer": …}`), dann wird abgelehnt mit dem Hinweis auf CW20 Send.
- AE5. **Covers R12, R18, R19.** Gegeben: Contract Execute ohne Funds. Dann ist keine Limit-Prüfung nötig und die Transaktion wird gesendet. Mit Funds wird jeder Coin einzeln geprüft.
- AE6. **Covers R23.** Wenn „Nur simulieren“ aktiv ist und das Limit überschritten wird, dann meldet die Simulation denselben Limit-Fehler wie ein echter Lauf.

---

## Key Flows

- F1. Bot-Aktion nach Zustandsprüfung
  - **Trigger:** Schedule-Node (Cron) startet den Workflow.
  - **Steps:** Smart Query oder Bank Query liest den Zustand. Eine IF-Node prüft die Bedingung. Contract Execute bzw. Bank Send führt die Aktion aus. Tx-Status prüft bei Bedarf das Ergebnis.
  - **Outcome:** Der Workflow ersetzt einen Cronjob mit `terrad`-Skript. Er ist innerhalb der Limits abgesichert.
  - **Covered by:** R9–R15, R18–R25

---

## Scope Boundaries

**Später**

- Raw Messages (beliebige Msgs als JSON), Staking, Reward-Claims, IBC-Transfers
- Allowlists für Empfänger bzw. Contracts
- Limits über einen Zeitraum (z. B. pro Tag) statt pro Transaktion
- Trigger-Nodes (neue Blöcke, Events, Balance-Änderungen); bis dahin starten Workflows per Schedule und fragen den Zustand ab
- Eigene Abfrage für CW20-Balances (geht bis dahin per Smart Query `{"balance": …}`)
- Umrechnung nach Dezimalstellen (z. B. „1.5 LUNC“)

**Nicht Ziel**

- Verifizierung durch n8n und Betrieb auf n8n Cloud
- Hardware-Wallets oder externe Signer; das Paket ist ausdrücklich für Hot Wallets gedacht

---

## Dependencies / Assumptions

- n8n läuft self-hosted; das Paket darf Laufzeit-Abhängigkeiten haben. Das gilt auch für alle, die das veröffentlichte Paket installieren.
- Für die Veröffentlichung braucht es ein öffentliches GitHub-Repo und einen npm-Account mit GitHub als Trusted Publisher.
- Bisher gibt es kein brauchbares Community-Paket für Cosmos. `@velocity-bpa/n8n-nodes-cosmos-hub` kann nur Cosmos Hub, signiert nicht selbst (nur Broadcast fertiger Tx-Bytes) und steht unter BSL 1.1.
- Ich gehe davon aus, dass die oberste Ebene des n8n-Node-Panels fest vorgegeben ist. Eine eigene Gruppe „Blockchain“ wäre dann nicht möglich, und Cosmos erscheint unter „Action in an app“ bzw. über die Suche.
- Die Contract-Ausführung kann Werte auch auf Wegen bewegen, die die Limits nicht sehen (z. B. eine Auszahlung, die ein Contract auslöst). Die Limits schützen nur Beträge, die direkt aus der Wallet gesendet werden.
- Wer Workflows bearbeiten darf, kann das Credential benutzen, auch wenn die Seedphrase verschlüsselt gespeichert ist. Die Limits begrenzen den Schaden pro Transaktion, nicht die Anzahl der Transaktionen.

---

## Outstanding Questions

**Deferred to Planning**

- Paketname (laut npm frei: `n8n-nodes-cosmos`, `n8n-nodes-cosmos-wallet`, `n8n-nodes-cosmwasm`) und wo das Paket lokal liegt: eigener Ordner neben `n8n-nodes-custom` oder Unterordner in diesem Repo.

- Gleichzeitige Workflows mit derselben Wallet können an der Account-Sequence scheitern („sequence mismatch“). Zu klären: erneut versuchen, nacheinander ausführen oder als Fehler melden?
- Wartet die Node nach dem Senden, bis die Transaktion in einem Block ist (Ergebnis sicher), oder gibt sie direkt den Hash zurück (schneller)? Oder wird das per Option wählbar?
- Welche Standard-Endpunkte bringen die Presets mit, und wie werden sie aktuell gehalten?
- Wie wird die Terra-Classic-Burn-Tax konkret ermittelt (Tax-Rate per Query oder über die Simulation)?
- Wie prüft die Node, dass ein Contract ein CW20-Token ist (R21), etwa per `token_info`-Query, ohne dass das spürbar Zeit kostet?
- Ist der Placement-Pfad im Panel (Annahme oben) mit den aktuellen n8n-Docs vereinbar, und welche Codex-Kategorie passt (`Finance & Accounting` oder `Development`)?
