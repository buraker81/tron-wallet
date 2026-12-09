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

## Phase 3 (decided 2026-12-09, after W3 / W5 / W6 merged)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W7 | Review modal on every form + UX consistency pass | agent (sonnet) | `w7-review-ux` |
| W8 | Token approvals center (list allowances, revoke) | agent (sonnet) | `w8-approvals` |
| W9 | Permission wizard (multisig templates) + permission health check | agent (sonnet) | `w9-permissions` |

### W7 decisions
- Pass a `review` to `runTx` from stake, unstake, withdraw, cancel, delegate, undelegate, vote, claim, contract call,
  permissions, sign-tx broadcast. Multi-step flows (migrate, batch) keep one review for the whole run.
- UX pass over every tab in the browser mock (light + dark, 1280 and 1024 widths): consistent empty / loading /
  error states, lowercase chrome, aligned forms, no layout jumps, keyboard focus visible, long addresses never
  overflow. Fix what is found; list the rest in the ADR. No redesign: same design rules (CLAUDE.md).

### W8 decisions
- Allowances come from history: every `approve` (W1 `approval` field) and TRC20 `Approval` events per token/spender
  pair; the current value is read on chain with `allowance(owner, spender)` (constant call, no fee).
- Table: token, spender (contact / known label, contract or not), current allowance (unlimited flag), last approve
  time. Revoke = `approve(spender, 0)` via the existing `contractCall` builder + review + runTx. Bulk revoke runs
  sequentially. Insights anomaly "approve" links here.

### W9 decisions
- Templates for `updatePermissions`: 2-of-3 own keys, hot/cold (owner = cold multisig, active = hot single key with
  limited operations), team treasury (N-of-M active, owner with higher threshold), plus custom. Preview diff vs the
  current on-chain permissions, fee (100 TRX), and lock-out checks (threshold reachable with keys in this wallet,
  owner never handed to an address outside the wallet without an explicit confirm).
- Health check (pure, tested): unreachable thresholds, single key holding owner + active with all operations,
  keys not in the wallet, duplicate weights that make threshold meaningless, active with permission-update op,
  witness permission oddities. Shown in the permissions tab and as advisor suggestions.

## Phase 4 (decided 2026-12-09; starts after W7 merges, since W7 touches every form)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W10 | Contract tab extras: ABI from chain, method picker, tuples / nested arrays | agent (sonnet) | `w10-contract-abi` |
| W11 | Cold signing: air-gapped flow (unsigned export → offline sign → signed import), QR transfer | agent (sonnet) | `w11-cold-signing` |
| W12 | Vote optimizer: SR rewards / brokerage → estimated APR, suggested vote split | agent (sonnet) | `w12-vote-optimizer` |

### W10 decisions
- ABI via `getContract` (`abi.entrys`); proxy contracts: note when the ABI looks like a proxy and allow pasting an
  implementation address / ABI JSON. Method picker groups read (view / pure) vs write; inputs typed per ABI.
- Encoding of tuples and nested / fixed arrays through TronWeb's ABI coder; parsing of user input stays in
  `src/shared/abi.ts` (pure, tested). Decoded outputs show named fields.

### W11 decisions
- "offline mode" toggle: no node calls at all (all reads disabled, clear banner). An online instance builds the
  unsigned tx (with expiration extended to the max the user picks, ≤ 24 h) and exports it as JSON file or animated
  QR (chunked, with index / count / checksum); the offline instance shows a decoded review and signs; the signed tx
  goes back the same way and the online instance broadcasts via the existing sign-tx tab.
- QR scanning uses the camera only when the user asks (renderer `getUserMedia`), decoded locally.

### W12 decisions
- Inputs: SR list with votes, brokerage (`getBrokerage`), block reward / vote reward chain params; estimated APR
  per SR = (SR's share of vote rewards + block rewards when in the top 27) × (1 − brokerage) / total votes for it.
  Show the model and its assumptions; never present it as a guarantee.
- Optimizer suggests a split for the user's tron power (top-N by estimated APR, diversification option, keep
  current votes option); "apply" fills the vote form (vote replaces all votes: shown clearly).

### W13 decisions: security hardening (from the read-only audit, 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W13 | Security hardening | agent (sonnet) | `w13-hardening` |

- Electron: `sandbox: true`; deny navigation away from the app origin (`will-navigate`, `will-redirect`) and all
  permission requests except camera when W11 asks (later); `openExternal` only `https:` to known explorer hosts.
  CSP adds `object-src 'none'; base-uri 'none'; form-action 'none'`.
- Main-process confirmation (native dialog, built from the tx as built in main) for mainnet sends, permission
  updates and approvals — a compromised renderer can no longer sign silently.
- PQ restore: only a path chosen by the main-process dialog, password required, explicit confirm when the backup
  signer is not this vault. Deleting / renewing a commitment needs the password.
- CSV export: prefix `'` for text cells starting with `= + - @ \t \r` (no numeric exception for text columns).
- Local JSON files with secrets / trust data (`nodes.json`, `contacts.json`, `tokens.json`, exported commitments):
  mode 0600, tmp + rename. API keys redacted from any error text; warn on `http:` nodes that aren't localhost.
- Vault: bind the KDF header as AES-GCM AAD (format v2, v1 still readable and upgraded on next save); delay after
  failed password checks. `multisig`: reject txs with `contract.length !== 1`.
- Dependencies: `overrides` for patched `axios` / `ws` if compatible with TronWeb (tests + Shasta suite must pass).
