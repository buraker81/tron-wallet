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

### W3 PQC (decisions) — REMOVED 2026-12-09

The user found the feature of little use; the quantum tab, `pqc` / `pqcrypto` modules, `@noble/post-quantum` and
the PQ vault API were removed. Vaults keep any stored `pq` data opaque (not read, not dropped).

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

## Phase 5 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W14 | UX pass 2: tab groups, layout shifts, loading / empty states, keyboard | agent (sonnet) | `w14-ux2` |
| W15 | Recipient intelligence: USDT blacklist (on chain), public address tags, contract facts | agent (sonnet) | `w15-recipient-intel` |
| W16 | Multisig inbox: local queue of partially signed txs, signature progress, expiry | agent (sonnet) | `w16-multisig-inbox` |
| W17 | Payment requests: `tron:` URI + QR with amount / token / memo, paste-to-fill | agent (sonnet) | `w17-payment-requests` |

File ownership (to avoid conflicts): W14 owns `App.tsx` layout / tab bar, `styles.css` (others append only),
`FeeEstimate`; W15 owns `safety.ts`, `shared/sendSafety.ts`; W16 owns `SignTx.tsx` and a new `inbox` module;
W17 owns the receive modal and adds a small hook into the send forms (append-only).

### W14 decisions
- Tabs grouped (send · stake/resources · governance · tools · security) as a two-level bar or grouped dropdown that
  still fits 1024 px; keyboard: Cmd/Ctrl+1..9 for groups, palette unchanged.
- Fee estimate and other async boxes reserve height (no layout shift); one loading / empty-state style, lowercase.
- Check every tab in light / dark at 1024 and 1280 in the mock; fix overflow, focus order, contrast.

### W15 decisions
- USDT blacklist: on-chain constant call `isBlackListed(address)` (mainnet USDT; testnet tokens if the method
  exists) for recipient and sender of incoming USDT; a blacklisted recipient is a blocking finding (confirm tick).
- Public tags (mainnet only, optional, cached 24 h): Tronscan account tag / label API; shown as a label next to
  addresses in recipient checks and history; "scam / phishing" tags are a high finding. Address is sent to
  Tronscan only when the user enables it (setting, default off; documented as a privacy trade-off).
- Contract facts: verified source / name from Tronscan when enabled; otherwise on-chain name + "unverified".

### W16 decisions
- Partially signed txs (from runTx pending, sign-tx imports, cold envelopes) are kept in a local `inbox` table in
  `cache.sqlite` with network, permission, threshold, weight so far, signers, expiry; list with progress
  ("1 / 2"), remaining keys this wallet can add, export / import (same envelope as W11), auto-expire.
- Signing from the inbox goes through the existing `signTx`; broadcasting when the threshold is met.

### W17 decisions
- Request URI: `tron:<address>?amount=<decimal>&token=<contract|trc10 id|trx>&memo=<text>` (documented as this
  app's format; no wide standard exists for TRON — check and cite if one does). QR + copy in the receive modal.
- Pasting a `tron:` URI (or scanning it with the W11 scanner) into a send form fills address / token / amount /
  memo; unknown tokens are not added silently (offer to add); amounts parsed with `toRawUnits`.

## Phase 6 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W18 | Settings center + intel follow-ups (history labels, blacklisted incoming senders) | agent (sonnet) | `w18-settings` |
| W19 | Reminders: withdrawable unstakes, claimable rewards, delegation lock expiry, inbox expiry | agent (sonnet) | `w19-reminders` |
| W20 | End-to-end UI smoke tests (Playwright against the mock renderer) | agent (sonnet) | `w20-e2e` |

Ownership: W18 owns a new settings modal and `intel.ts` / history label plumbing; W19 owns a new `reminders`
module and the alerts integration (`alerts.ts` append-only); W20 only adds test files, config and npm scripts
(no app code changes except `data-testid` attributes if strictly needed, append-only).

### W18 decisions
- One settings modal (header) collecting: review on/off, live alerts rules / quiet mode, public labels (Tronscan),
  anomaly params link, theme, offline mode, price display. Settings keep their current storage; the modal is a view.
- History: Tronscan labels for counterparties when public labels are on (cached, batched, budget per load).
- Incoming USDT from blacklisted senders: batched `isBlackListed` over distinct senders of the loaded window,
  budget 50 per sync, cached 24 h; becomes an anomaly flag (append-only rule).

### W19 decisions
- Pure `src/shared/reminders.ts`: from balances / rewards / delegations / inbox → due items (withdrawable unstake,
  rewards claimable (24 h since last claim), delegation lock ending within 24 h, inbox tx expiring within 1 h).
- Shown as a small "due" list (insights + header count); desktop notification once per item (reuse alerts quiet
  mode). Never signs anything; each item links to the form, pre-filled.

### W20 decisions
- Playwright (devDependency) runs the renderer with the mock (vite config in repo, port fixed), Chromium only.
- Tests: every tab renders without console errors (light / dark), send-trx review flow (mock), palette, group
  shortcuts, payment-request paste, inbox sign. `npm run test:e2e`; not part of `npm test` (needs a browser download).

## Phase 7 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W21 | Ledger hardware wallet (TRON app): addresses, sign txs, as a key source | agent (sonnet) | `w21-ledger` |
| W22 | Message signing / verification (TIP-191 `signMessageV2`), account name, explicit activation | agent (sonnet) | `w22-messages` |
| W23 | Encrypted wallet backup / restore file (vault contents, no PQ), with restore preview | agent (sonnet) | `w23-backup` |

Ownership: W21 owns a new `ledger` main module + key source `'ledger'` (append-only in `key.ts` / `multisig.ts`
signing step); W22 owns a new `messages` tab under tools; W23 owns backup in `vault.ts` (append-only) and the vault UI.

### W21 decisions
- `@ledgerhq/hw-transport-node-hid` + `@ledgerhq/hw-app-trx` in main (runtime deps, native module: check
  electron-builder rebuild); derive addresses `44'/195'/0'/0/i`, add as key source `ledger` (canSign true, signing
  happens on the device). Signing pipeline: a Ledger key signs by sending the raw tx hex to the device; multisig
  (Permission_id) supported if the app supports it, else a clear error. Never store anything secret.
- Tests: pure path / APDU helpers unit-tested; a fake transport for the signing path; no device = feature hidden
  with a clear "connect device" state.

### W22 decisions
- Sign a message with a wallet key (`trx.signMessageV2`), verify (`trx.verifyMessageV2` → recovered address vs
  expected), copy as JSON `{address, message, signature}`. Ledger keys later if W21 supports message signing.
- Account name (`updateAccount`, once per account on TRON) and explicit `createAccount` activation as builders in
  `BUILDERS` (review + estimate for free).

### W23 decisions
- Export: chosen mnemonics / keys / labels / contacts into a file encrypted with a separate backup password
  (scrypt N=2^17 + AES-256-GCM, header as AAD, same primitives as vault v2), via a main-process save dialog, 0600.
- Restore: main-process open dialog, password, preview (counts, labels, which already exist), then import; existing
  entries skipped. Vault password re-entry for export.

## Phase 8 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W24 | Ledger for cold (offline) signing and message signing (TIP-191 on device) | agent (sonnet) | `w24-ledger-more` |
| W25 | Performance pass: no main-process block > 100 ms with a 100k-row account (insights, export, live, reminders) | agent (sonnet) | `w25-perf` |
| — | Verify the activation fee model against a real `AccountCreateContract` receipt | coordinator | main |

### W25 decisions
- Benchmark harness committed under `bench/` (synthetic 100k-row cache built from the Shasta genesis history,
  `monitorEventLoopDelay` max per call); targets: every IPC handler touching history / insights / export stays
  under 100 ms per synchronous slice. Fix by chunking + yielding (pattern of f1afb35) or caching, not workers.
- Renderer: history / insights render ≤ one page of rows; large lists virtualized only if measured slow.

## Phase 9 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W26 | UI/UX: first-run onboarding, empty / error states, keyboard + screen-reader pass (design review skills) | agent (sonnet) | `w26-ux` |
| W27 | Governance: proposals (list, status, own votes; approve / disapprove as SR is out of scope), chain parameters view with change history | agent (sonnet) | `w27-governance` |
| W28 | History cold load: persist processed items (versioned table, rebuilt on schema change), cap anomalies sent to the renderer (newest N per severity + counts) | agent (sonnet) | `w28-history-store` |

Decisions:
- W26: no new UI library; flat terminal style stays. Onboarding = a short checklist panel (create vault / add key /
  pick network / optional TronGrid key), dismissible, re-openable from settings. Every tab gets an empty state that
  says what to do next. Focus order, visible focus ring, labels for icon buttons, `aria-live` for the log.
- W27: read-only (no proposal creation / approval; that is an SR action). Proposal data from the node
  (`listproposals`), parameter names mapped in a shared table; shows which current fee constants the app uses.
- W28: processed items stored as JSON per row with a `schema` version; mismatch → rebuild in slices in the
  background. Results must equal the current pipeline (test against it). Anomalies API returns
  `{ items, counts, total }`.

## Phase 10 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W29 | TRC721 NFTs: list holdings (TronGrid v1 / Tronscan), metadata (tokenURI, IPFS gateway, no remote images by default), send (`safeTransferFrom` builder) | agent (sonnet) | `w29-nft` |
| W30 | Tx lookup: paste any txid → decoded view (type, parties with labels, amounts, contract method + params via ABI, events, fee / energy / bandwidth breakdown, our anomaly rules applied, raw JSON) | agent (sonnet) | `w30-txlookup` |
| W31 | Security checkup: one page across all signable accounts (permission health, approvals, blacklist exposure, single-key owner, last backup age, watch-only notes) with a score and fix links | agent (sonnet) | `w31-checkup` |

Decisions:
- W29: remote NFT images off by default (privacy: fetching leaks the IP); a setting turns them on. Send goes through
  `BUILDERS` + review + recipient checks like every other action.
- W30: read-only; reuses `contract.ts` ABI loading, `shared/abi.ts` decoding and `shared/anomaly.ts` rules; works
  for txs not involving our addresses.
- W31: reuses existing findings (`permission health`, approvals, intel); no new network sources. Backup age needs
  the backup module to record the last export time (vault metadata, no secret).

## Phase 11 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W32 | Spending policies: local rules per account (daily / per-tx limit in TRX / USDT, allowlist-only mode, extra confirm above an amount, cool-down for new recipients) enforced in `runTx` review + main before signing | agent (sonnet) | `w32-policies` |
| W33 | Recurring payments: templates (recipient, token, amount, memo, schedule), due list in reminders, "prepare" opens the review / batch with the template filled; never signs by itself | agent (sonnet) | `w33-recurring` |
| W34 | Contacts import / export (CSV / JSON, conflict preview, address validation), labels from contacts shown in history / live / lookup consistently, contact notes + tags | agent (sonnet) | `w34-contacts` |

Decisions:
- W32: policies are a local safety net, not a security boundary against someone with the vault password; stored
  in the encrypted vault (tamper needs the password); main re-checks before signing so a renderer bug can't skip
  them; changing a policy needs the vault password and loosening one waits a cool-down (configurable, default 24 h).
- W33: no background signing, ever; templates live in a local JSON next to contacts; due dates in local time.
- W34: import never overwrites silently (preview with new / changed / identical); lookalike check against existing
  contacts on import.

## Phase 12 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W35 | IPC hardening: every `handle()` validates its arguments in main (types, lengths, address / txid / amount formats) with one shared validator; renderer is treated as untrusted (XSS → IPC); audit `shell.openExternal`, file dialogs, CSP, `webPreferences` | agent (sonnet) | `w35-ipc` |
| W36 | Test reliability: find the intermittent `npm test` failures (unnamed failing file, "Electron failed to install"), isolate scratch files per test file, make vault / backup tests not depend on order; CI-ready scripts (`npm run check` = build + test + e2e) | agent (sonnet) | `w36-tests` |

Decisions:
- W35: validation lives next to the handler registration (`src/main/ipcSchema.ts`), pure and unit-tested; a bad
  call returns `{ok:false, error}` like any other failure and is logged once. No new dependency (no zod).
- W36: no behaviour change in the app; every fix explained in the final report.

## Phase 13 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W37 | Energy rental: compare burn vs stake vs rent for the user's real usage (insights cost planner) and rent energy on-chain through JustLend DAO's energy rental contract (rent / return / view orders), mainnet + Nile if deployed | agent (sonnet) | `w37-rental` |
| W38 | UX consistency pass 2: one layout grammar across the 30+ tabs (headers, form widths, button placement, units, number formatting, loading / empty / error), copy review (`design:ux-copy`), screenshot-based critique (`design:design-critique`) | agent (sonnet) | `w38-ux2` |
| — | `test:electron` extended to fill forms and run fee estimates through real IPC | coordinator | main |

Decisions:
- W37: only the official JustLend energy rental contract (address verified from JustLend docs and on-chain code,
  pinned per network in a table, never user-supplied); rent goes through `BUILDERS` + review + policies; show the
  rental's real cost (rent + deposit / security, refund on return) before signing. No other rental marketplaces
  (off-chain, custodial, or API-key based).
- W38: no new features; changes are visual / copy / consistency only; e2e and test:electron must stay green.

## Phase 14 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W39 | Invoices: create a payment request (amount, token, memo/reference, expiry) per receiving address, detect the matching incoming payment (live mode + history), states open / paid / underpaid / overpaid / expired, list + CSV export; share as `tron:` URI / QR | agent (sonnet) | `w39-invoices` |
| W40 | Accounting export: per-account CSV of every transfer with fees and USD value at the time (daily close), cost basis summary per token (FIFO), mainnet only; price source documented, cached locally, no address ever sent to the price API | agent (sonnet) | `w40-accounting` |

Decisions:
- W39: matching by exact amount + token + receiving address inside the validity window (memo match when present);
  ambiguous matches are shown, never auto-settled. Stored in `invoices.json` (git-ignored), no network beyond what
  live / history already read.
- W40: historical prices requested by token + date only (no addresses); missing prices are left empty, never
  guessed; the CSV says which source and close time were used. Not tax advice (label it).

## Phase 15 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W41 | Backup completeness: optional sections for recurring templates, invoices, NFT collections, token list, custom nodes (API keys included only with an explicit tick), spending policies (restore = tightening only applies at once, loosening goes through the cool-down) | agent (sonnet) | `w41-backup2` |
| W42 | Startup speed: measure time to first paint / interactive in the real Electron app (Playwright `_electron`), lazy-load tabs (`React.lazy` per component), defer non-critical startup IPC, bundle size report; target: first paint < 1 s, interactive < 2 s on this Mac | agent (sonnet) | `w42-startup` |

Decisions:
- W41: backup format stays `tron-wallet-backup` v1 with new optional keys (old readers ignore unknown sections; the
  restore preview lists them); every section has its own tick on export and restore; nothing silently overwritten.
- W42: no behaviour changes; numbers before / after in the final report and `bench/README.md`.

## Phase 16 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W43 | Accessibility pass: axe-core checks in the Playwright e2e for every tab and modal (light + dark), keyboard-only walk (focus order, visible focus ring, no traps outside dialogs), contrast fixes in both themes, labels for every control, live regions for async results | agent (sonnet) | `w43-a11y` |
| W44 | Portfolio over time (mainnet): total USD value of signable accounts per day (30d / 90d / 1y) from cached history + daily TRX balances + W40 price cache; per-asset breakdown, change over the period; watch-only excluded (toggle to include, labelled) | agent (sonnet) | `w44-portfolio` |

Decisions:
- W43: no visual redesign; fixes keep ADR 0036 rules; axe "serious" / "critical" violations fail e2e, "moderate" listed in the ADR.
- W44: reuses `priceHistory.ts` (token + date only, never addresses to price APIs); a day with a missing price is
  shown as a gap, never interpolated; daily TRX balances come from the already-used Tronscan analysis endpoint
  (it receives the address, as history v2 already does: say so in the UI).

## Phase 17 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W46 | Network efficiency: count provider requests per tab / action (mainnet keyless is ~3 req/s), remove duplicates (same request in flight or within a short TTL served once), cache per block where data can't change faster, prefetch nothing that isn't shown; report before / after request counts per tab | agent (sonnet) | `w46-requests` |
| W47 | Counterparties view (insights): top counterparties by volume / count per range, flows in / out per counterparty and token, first / last seen, labels (contacts, keys, Tronscan tags if enabled), one click to filter history; computed from the W45 columns | agent (sonnet) | `w47-counterparties` |

Decisions:
- W46: no behaviour changes visible to the user except speed; a request counter in dev builds (`TRON_WALLET_DEBUG_REQUESTS=1`) and a test that fails when a tab walk exceeds the recorded budget.
- W47: no new network calls (Tronscan tags only when the existing intel option is on); watch-only accounts follow the
  existing trust rules.

## Phase 18 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W48 | Performance panel (settings → diagnostics): live main-process event-loop lag (max / p95 over the last minute), heap / rss, slowest IPC calls (channel name + duration only), provider request counts per endpoint (W46 counter, always on, in memory), history index size per loaded account; "copy report" as plain text so the user can paste it from a Windows machine | agent (sonnet) | `w48-diagnostics` |
| W49 | Account list at scale: search (address / label), sort (balance, label, recent activity), groups (user-defined, stored in the vault for signable keys and in a local file for watch-only), hide zero balances, keyboard navigation; stays fast with 200 accounts (virtualised list if needed) | agent (sonnet) | `w49-accounts` |

Decisions:
- W48: no addresses, txids, amounts or keys in the report (channel and endpoint names only); nothing leaves the
  machine unless the user copies it; sampling costs < 1 % CPU.
- W49: groups are labels only (no change to trust); watch-only stays visually distinct.

## Phase 19 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W51 | CI on GitHub Actions: Windows + macOS runners run build, unit, e2e (mock), `test:electron` and `bench:app` on a synthetic 100k-row account generated offline (no network, no secrets), and upload the bench numbers as an artifact + job summary; the Windows numbers answer "does it stutter on Windows" without the user | agent (sonnet) | `w51-ci` |

Decisions:
- No secrets in CI (no API keys, no funded keys); network-dependent suites (`test:shasta`) stay local.
- The bench account for CI is generated offline from fixtures (deterministic), not synced from Shasta.
- CI never builds release artifacts or publishes anything; it only reports.

Amendment (2026-12-09, user request "install it on Windows as a desktop app"): a separate, manually triggered
`package` workflow builds the unsigned Windows installer on a Windows runner and keeps it as a 14-day workflow
artifact. It uses no secrets and publishes nothing (no releases). The app is now "Tron Wallet" with its own icon
(`build/icon.svg`); the data folder stays `tron-wallet` (`src/main/dataDir.ts`).

## Phase 20 (decided 2026-12-09)

| # | Workstream | Owner | Branch |
|---|---|---|---|
| W52 | Perceived speed: last-known state cache (balances, resources, SR list, prices, per network + address) shown instantly at startup / account switch with an "updated N s ago / updating" marker, refreshed in the background; request priority in the per-host queue (selected account and visible tab first, background accounts / backfill last); keyless mainnet with 20 accounts must show every balance from cache at once and the selected account fresh within ~2 s | agent (sonnet) | `w52-instant` |

Decisions:
- Cached values are never used for signing decisions: send forms, review, policies and estimates always read fresh
  (`fresh()`); the cache only feeds display, and stale values are visibly marked.
- The cache file holds public data only (addresses, balances); it lives next to the other data files, git-ignored.
