# 0001 — Wallet flows roadmap (2026-12-09)

Status: accepted. Decisions are written here first; work starts after. Each workstream runs in parallel on its own
branch / worktree and is merged into `main` by the coordinating session.

## Goal

Cover every plausible wallet flow with extras: anomalous tx detection, optimization suggestions, fees burned on
incoming txs, key migration, post-quantum (PQC) readiness, UI/UX polish. Fast and efficient.

## Workstreams

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W1 | Insights: anomaly detection, incoming fees, optimization advisor | coordinator | main |
| W2 | Key migration wizard | agent (sonnet) | `w2-key-migration` |
| W3 | PQC readiness (exposure audit, PQ backup, PQ commitment) | agent (sonnet) | `w3-pqc` |
| W4 | Address book, send-safety guards, receive QR, command palette | agent (sonnet) | `w4-address-safety` |

### W1 Insights (decisions)
- Pure rules in `src/shared/anomaly.ts` (tested), thresholds in `AnomalyParams`, editable in the UI (localStorage).
- Rules: address poisoning (lookalike: same first 3 after "T" / last 4 chars as an own or paid address, or paid
  after the real one), zero-value TRC20 transfer by a third party, fake token (listed symbol, other contract), dust
  from unknown address (< 1 TRX / < 0.1 token), large outflow (> 5× median of earlier sends and ≥ 100), sweeper
  pattern (≥ 90 % of an arrival leaves within 120 s), burst (≥ 8 sends in 10 min), odd hour (< 2 % of sends, needs
  20 sends), high fee (≥ 20 TRX and > 3× median of same type), failed tx that burned fee, permission change,
  token approval (unlimited = high).
- Incoming fees: TRX / TRC10 incoming rows already carry the sender's fee; incoming TRC20 transfers get it from
  `gettransactioninfo` receipts fetched in the background after sync (budgeted, cached in SQLite `receipts`).
- Advisor: suggestions from balances + resources + 30-day history + chain params (stake vs burn energy, unclaimed
  rewards, withdrawable unstakes, unused votes, activation-heavy sends, memo / multisig fees, idle delegations).
- New `insights` tab; history rows get a flag marker.

### W2 Key migration (decisions)
- Two modes. **Rotate** (keep the address): AccountPermissionUpdate setting owner + active to new key(s); 100 TRX
  fee; warns when the old key stays in any permission. **Sweep** (move to a new address): ordered, resumable plan:
  claim rewards → withdraw expired unstakes → undelegate unlocked delegations → TRC20 / TRC10 tokens → TRX last
  (balance minus estimated fees). Staked TRX can't move instantly: plan lists unstake + 14-day wait as a later step.
  Votes are re-done on the new address.
- Plan is computed first (dry run with fee estimates via `estimateTx`), each step executed through the existing
  signing pipeline (`runTx`), status per step kept in the UI; nothing is broadcast without a click (mainnet
  confirmation as usual).

### W3 PQC (decisions)
- TRON signs with secp256k1 only; no PQ signature on chain. So the feature is readiness, not PQ transactions.
- **Exposure audit**: an address whose public key was revealed (it signed any tx) is "exposed" to a future
  quantum attacker (Shor); never-signed addresses only expose a hash. Per key: exposed / not, value at risk, advice.
- **PQ backup**: export vault secrets encrypted with hybrid X25519 + ML-KEM-768 (FIPS 203) → AES-256-GCM, signed with
  ML-DSA-65 (FIPS 204), via `@noble/post-quantum` (audited, pure JS). Restore path included.
- **PQ commitment**: per address an ML-DSA keypair; a statement binding the TRON address and the ML-DSA public key,
  signed by both keys; optional on-chain anchor (hash in a tx memo) so a future PQ migration can be proven.
- Doc `docs/pqc.md` with standards and timeline (FIPS 203/204/205, NIST IR 8547), researched online.

### W4 Address book + send safety (decisions)
- `contacts.json` (git-ignored, next to keys.json): label, address, network, note. CRUD UI.
- Send guards (all send forms): lookalike of a contact / own key / past recipient (shared `isLookalike` from
  `src/shared/anomaly.ts`), first-time recipient, unactivated recipient (activation fee), recipient is a contract,
  sending to self. Warnings, not blocks; high-risk ones need an extra confirm.
- Receive: QR code of the address (generated locally, no network). Command palette (Cmd/Ctrl+K): tabs, addresses,
  contacts, actions.

## Rules for parallel work
- Decisions first (this file / an ADR per workstream in `docs/decisions/`), then code.
- Shared hot files (`src/shared/types.ts`, `src/main/index.ts`, `src/preload/index.ts`, `App.tsx`, `mockApi.ts`,
  `styles.css`): append-only additions, no reformatting, so merges stay trivial.
- Each workstream: `npm run build` + `npm test` green, browser-mock check, commits in English with Co-Authored-By.
- Conversation notes are kept locally in `docs/log/` (git-ignored).

## Phase 2 (decided 2026-12-09, after W1 / W2 / W4 merged)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W5 | Batch payouts (CSV) + pre-sign review screen | agent (sonnet) | `w5-batch-review` |
| W6 | Live alerts (desktop notifications) + portfolio values | agent (sonnet) | `w6-alerts-portfolio` |

### W5 decisions
- **Batch payouts**: paste or load CSV `address,amount[,token][,note]`; validate every row with `assessRecipient`
  (sendSafety), dedupe, total per asset vs balance, fee estimate for the whole batch (per row `estimateTx`, with
  activation counts); run sequentially through `runTx` with per-row status, stop / resume, export a result CSV
  (txid per row). No new signing path.
- **Review screen**: before any send from the forms, a modal shows the decoded tx (action, from, to, amount,
  permission id, signers, note, estimated fee, risk findings from sendSafety / anomaly rules) and needs an explicit
  confirm. Applies to mainnet always and to testnets when the setting "review before sign" is on (default on).

### W6 decisions
- **Live alerts**: live mode already sees new blocks; run the anomaly rules on each live hit for watched
  addresses (incoming dust / zero-value / lookalike / fake token, outgoing from a watched address = possible
  compromise if not sent by this app) and show an Electron desktop notification + a log line. Per-rule toggle and
  a quiet mode in settings (localStorage).
- **Portfolio**: mainnet only, USD values of TRX + listed tokens from a public price source (Tronscan token price
  API, no key), cached 5 min, shown in the balances panel and as a total per address and for the whole wallet;
  testnets show "no market value". No price → no value (never guessed).
