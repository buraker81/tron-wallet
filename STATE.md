# Work state

Single source of truth for what is done and what is in progress. Updated by the coordinating session after each
merge. Agents working in parallel do **not** edit this file (they report back; the coordinator updates it).

## Done (on origin/main)

| Item | Commit |
|---|---|
| W56 history day summaries in SQLite: unfiltered totals / deposits / fee chart read per-day summaries (only changed days summed), panels filled from the DB before the index loads (ADR 0053) | (this commit) |
| W55 auto sweeper: armed group profiles sweep deposits to one own key / contact (trx top-ups or resources only: own energy, lend + reclaim, wait), standing mainnet approval scoped to the engine (ADR 0052) | 08708a8 |
| W54 group sweep lends staked energy (activate, delegate, reclaim; ADR 0050), members CSV export, live receipts and history at the latest block, README as product docs with screenshots | d16b4b3, 96912e0, b5d0f30, 969b0c8 |
| W53 address groups: create many HD addresses, distribute random amounts, sweep with gas top-ups, one-dialog mainnet approval (ADR 0049) | 127c169 |
| Generic tokens: TRC20 / TRC10 list, balances, send-token, live / history / sign-tx labels | dde4feb |
| Packaging (dmg / nsis / AppImage) | b86c196 |
| Vault auto-lock 90 min (README + mock updated) | 246288b |
| G5 HD derive a specific index (vault.deriveAt, gaps shown per seed) | e2e2621 |
| G4 vitest: 57 tests (units, operations, signers, historyData, feeModel, ratelimit, hd); fee math in feeModel.ts | 2eae520, 54570b0 |
| G8 token extras: balance series per token (TRC20 + TRC10), history token filter, per-token flows | a030a1f, 052ceb0 |
| G7 node network check: genesis block per network on test / save / active node, mismatch notice | e9c0680 |
| W1 insights: anomaly rules, incoming fees (receipts), advisor | a871e39 |
| W2 key migration wizard (sweep / rotate) | 3408c49 |
| W4 contacts, recipient guards, receive QR, command palette | 18bb588 |
| W3 quantum tab (removed 2026-12-09 on request) | 30db3db |
| W5 batch payouts + pre-sign review | fcb3057 |
| W6 live alerts + portfolio values | 8677e2a |
| Shasta integration suite, history CSV export | 421f442, 6c6a53f |
| PQ audit by recovered signers, live fake-token rule, sent txids persisted, staked portfolio value | 5f26361, ed21118, 585873d, 42b6a5c |
| Insights cost planner | 854834d |
| W9 permission wizard (templates) + permission health (advisor) | 089cf06 |
| W8 approvals center (allowances, revoke, bulk revoke) | 4738322 |
| W13 security hardening (sandbox, mainnet confirm, vault v2, CSV guard, file modes, redaction, dep overrides) | 8ffdf2e |
| W12 vote optimizer (APR estimate, split optimizer, advisor) | merge after 8ffdf2e |
| W10 contract ABI (load from chain, method picker, tuples / nested arrays, proxy) | 41076f1 |
| W11 cold signing (offline mode, unsigned export, file / animated QR) | b0b0fcf |
| W14 UX pass 2 (tab groups, shortcuts, Status component, reserved heights, contrast) | a513895 |
| W17 payment requests (`tron:` URI + QR, paste / scan to fill) | a6ad954 |
| W16 multisig inbox (pending txs in sqlite, progress, export, badge) | a5df68a |
| W15 recipient intelligence (USDT blacklist, optional Tronscan tags / contract facts) | merged |
| PQC removed on request | 4a3301b |
| W18 settings modal, history labels, blacklisted-sender anomaly | merged |
| W19 reminders (due list, notifications, open-to-form) | merged |
| W20 Playwright e2e smoke tests (14, light + dark) | merged |
| History main-process blocking fixed (chunked load), desktop notifications removed | f1afb35, 27ab7d7 |
| W23 encrypted backup / restore | merged |
| W22 message signing / verify, account name, explicit activation | 3bece03 |
| W21 Ledger (vault key source, device signing, hash fallback) | merged |
| W24 Ledger offline signing + message signing | e03455b |
| W52 perceived speed (last-known state shown at once, request priority: selected account fresh ~1 s vs ~15 s in a 3 req/s simulation) | merged |
| W51 CI on Windows + macOS (first Windows bench:app: main lag ≤ 20 ms every step, launch 470 ms) · app icon + "Tron Wallet" + Windows installer workflow | merged |
| W50 history engine in an Electron utility process (main lag ≤ 10 ms per history / insights step; engine restarts on crash) | merged |
| W49 account list at scale (search, sort, groups, hide zero, keyboard, virtualised) | merged |
| W48 diagnostics panel (settings → diagnostics, copy report) | merged |
| W46 network efficiency (request cache + in-flight sharing, ~33% fewer requests; `npm run bench:requests`) · W47 counterparties view | merged |
| W43 accessibility (axe e2e, keyboard e2e) · W44 portfolio over time · W45 columnar history engine (main lag per step ≤ 25 ms warm, heap ~30 MB with 100k rows; `npm run bench:app`) | merged |
| W41 backup sections · W42 startup speed (minified renderer, lazy tabs, deferred startup calls; `npm run bench:startup`) | merged |
| W39 invoices · W40 accounting export (historical USD, FIFO) | merged |
| W37 energy rental (JustLend, mainnet) · W38 UX consistency pass 2 (spacing scale, Section / Actions / Addr / Loading, one formatter) | merged |
| W35 IPC hardening (schemas for 121 channels, sender check, pinned webPreferences) · W36 test reliability (electron stub, `npm run check`) · real-Electron IPC smoke | merged |
| W32 spending policies (+ contact age from the vault) | merged |
| W33 recurring payments (templates, due list, prepare send / batch, paid matching) | merged |
| W34 contacts import / export, notes + tags, shared label precedence | 7b5b5c5 |
| Vault auto-lock configurable (5-240 min, stored encrypted; checkup fix opens it) | af45e03 |
| W29 NFTs (TRC721 view / send, privacy guards) · W30 tx lookup · W31 security checkup | b262a34 |
| W28 history store (processed items persisted, fee params saved, anomalies capped) | 2dbf1ee |
| W26 UX pass: onboarding, empty states, in-place errors, a11y (dialogs, labels, focus, live log) | merged |
| W27 governance tab (proposals, chain parameters) | merged |
| W25 performance pass: sliced history work, caches, lookalike index, `npm run bench` | fcf7215 |
| Activation estimate: flat 0.1 trx bandwidth (verified on Shasta receipts) | 32db160 |
| Watch-only is not trust (recipient checks, anomalies, alerts, reminders, totals, migrate, approvals, insights) | c93f1ea, b92f5d9 |
| W7 review modal on every form + UX pass (tab bar, header, focus) | 9ee0b6f |
| G6 contract tab: read (decoded) / send via `contractCall` builder, estimate with revert reason | cfb1bf7 |

## In progress

Nothing (phase 7 merged).

## Open (not started)

- UX leftovers (ADR 0007): vote fee estimate nudges the list, mixed-case loading text in older tabs, tab grouping.


- Contract tab extras: tuples / nested arrays, ABI fetch from chain, raw tx JSON builder.

## Needs the user

- Auto sweeper end to end on Shasta with funded keys: trx mode (top-up), zero-trx with lending (payer staked for
  energy), zero-trx wait + timeout, then mainnet arming dialog.

- End-to-end broadcasts on Shasta with funded keys: moved owner send, 2-of-N multisig via sign-tx,
  delegate / reclaim, claim, non-USDT TRC20 + TRC10 sends, contract-tab send, HD derive-at in the real app.
- Mainnet TronGrid API key (nodes → TronGrid Mainnet → edit).
