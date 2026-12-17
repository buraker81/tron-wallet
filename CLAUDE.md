# tron-wallet — project notes

Desktop wallet for experimenting with TRON transaction types (Shasta / Nile testnets, mainnet toggle).
Started from `init_plan.md` (git-ignored): keys in `keys.json`, `getKey(id)` returning a `Key {id, address, privateKey}`,
send TRX / USDT, stake, vote, account permissions, see addresses and balances quickly, switch to mainnet, TronGrid as
the public node. Everything beyond that grew from follow-up requests (see Status).

Repo: https://github.com/buraker81/tron-wallet (kept **private**; it was made public briefly a few times on request).

## Stack and layout

Electron + electron-vite + React + TypeScript, TronWeb 6 (main process only), IBM Plex Mono via @fontsource,
plain CSS (`src/renderer/src/styles.css`, CSS variables, light/dark themes). No UI library. Unit tests: vitest (`test/`).

- `src/main/` (Node side, holds all secrets)
  - `index.ts` window + IPC; every handler wrapped as `{ok, data | error}`
  - `key.ts` `Key`, `getKey(id)` (keys.json first, then vault), `listKeys()`, `getAddress(id)` (incl. watch-only)
  - `vault.ts` encrypted vault (scrypt N=2^17 + AES-256-GCM, `vault.json`), HD seeds (BIP39, `m/44'/195'/0'/0/i`),
    random / imported / watch-only keys, auto-lock
  - `client.ts` network state + cached TronWeb per node; every provider request goes through `ratelimit.ts`
  - `tokens.ts` `tokens.json`: built-in USDT per network + user-added TRC20 (contract) / TRC10 (id) tokens, metadata
    read on chain when added; `tokensFor(net)`, `findTrc20` / `findTrc10` lookups used by live, history, sign-tx
  - `nodes.ts` `nodes.json`: built-in TronGrid nodes per network + custom nodes; API key in header or URL
    (`/<key>` or `{key}` placeholder); pacing policy per node; genesis check (`checkNode`; save rejects a node
    whose block 0 is another known network)
  - `requestCache.ts` short TTL cache + in-flight sharing for whitelisted read endpoints (never builders / sign /
    broadcast; flushed on broadcast and new blocks; `fresh()` bypasses). ADR 0043
  - `stateCache.ts` last-known balances / SR list / prices for instant display only (never read by signing,
    estimate, policy paths; test enforces it). Queue priority high / normal / low via `withPriority()`. ADR 0048
  - `ratelimit.ts` per-host queue + retry on 429/403/503 (TronGrid "suspended for N s")
  - `tron.ts` reads (balances, SRs, permissions, delegations, rewards) and the **`BUILDERS` registry**: one unsigned
    tx builder per action, shared by send (`runAction`) and fee estimate
  - `multisig.ts` signing pipeline used by every action: build → note (`raw_data.data`) → extend expiration →
    one `getSignWeight` → signers (explicit, or **automatic** from the on-chain permission) → sign → broadcast if
    threshold met else return a pending partially-signed tx; plus sign-tx tools (inspect / sign / broadcast JSON)
  - `estimate.ts` fee model (bandwidth staked/free/burn, energy via `estimateEnergy`, activation, memo, multisig,
    permission update fees from `getChainParameters`); the pure cost math lives in `feeModel.ts`
  - `history.ts`, `historyCache.ts` TronGrid v1 history, SQLite cache (`cache.sqlite`, `node:sqlite`), paged queries
  - `historyCache.ts` is a proxy: the engine (`historyEngine.ts`) runs in an Electron `utilityProcess`
    (`historyWorker.ts`, `historyHost.ts`, protocol `shared/rpc.ts`); it makes no network requests itself (main fetches
    through the per-host queues) and never sees keys / vault / node URLs. Outside Electron it runs in-process. ADR 0047
  - Sync: the 3 feeds run side by side, receipts 4 at a time (`shared/pool.ts`); backfill reads adjacent time
    windows in parallel (`shared/backfill.ts`, ADR 0051; not on a one-at-a-time queue). `newest` moves only when a forward sync read its last page, `oldest` only to the
    end of the hole-free prefix, saved per page.
    SQLite writes are not the bottleneck (~3 ms per 200-row page, network ~600 ms on Shasta)
  - `historyColumns.ts` (shared) columnar history index per account: typed arrays + string tables, no `HistoryItem`
    objects kept; items are rebuilt only for rows leaving main (page, export batches). ADR 0042
  - `day_sums` table (ADR 0053): unfiltered totals per UTC day (`DaySum`, `daySumSteps` / `combineDays` in
    `historyColumns.ts`), fingerprint-checked so only changed days are summed; `historySummary` serves them before
    the index loads. Bump `DAY_SUM_SCHEMA` (historyEngine.ts) when the summary output changes
  - `historyStore.ts` processed history items persisted (`items` table, `ITEMS_SCHEMA` + context hash per feed:
    bump the schema when `processRows` output changes)
  - `live.ts` live mode: polls latest block, scans blocks for watched addresses
  - `insights.ts` advisor inputs (balances, rewards, delegations, 30-day totals, resource prices) → `shared/advisor.ts`
  - `contacts.ts` `contacts.json` address book; `safety.ts` `checkRecipient` (on-chain facts + past recipients)
  - `contract.ts` contract tab: `callArgs` (TronWeb args, shared by the `contractCall` builder and estimate),
    `contractRead` (constant call + decode), `callRevertReason` (raw constant call, TronWeb drops the revert data)
- `src/preload/index.ts` exposes `window.api` (channel list must include every new IPC handler)
- `src/shared/` types + pure logic used by both sides: `types.ts`, `operations.ts` (permission ops bitmask),
  `signers.ts` (`pickSigners`), `txtypes.ts`, `historyData.ts`, `units.ts` (token amounts as bigint, `trc10Id`),
  `abi.ts` (contract call signature / param parsing, `prepareCall`, `revertReason`), `anomaly.ts` (anomaly rules +
  `isLookalike`), `advisor.ts` (optimization suggestions), `migration.ts` (sweep / rotate plans), `sendSafety.ts`
  (recipient checks), `palette.ts` (command palette matching)
- `src/renderer/src/` React UI. `App.tsx` (layout, log, runTx, receipts, live), `ui.tsx` (`TxContext`,
  `TxOptionsInput` = note + signing options under every form), `components/*` one per tab, `mockApi.ts`
- `src/shared/fleet.ts` address groups (ADR 0049): numbered labels, seeded rng, distribution plan (token only /
  trx only / both, random ranges), sweep plan (gas top-ups), approval items; UI in `components/groups/`
- `src/main/autoSweep.ts` auto sweeper engine (ADR 0052): profiles in `autosweep.json`, armed state in memory only,
  triggers = live hits (`onLiveHits` in `live.ts`) + periodic scan, decisions in `src/shared/autoSweep.ts`
  (`decideMember`: own resources → `trx` top-up or `zero-trx` activate / lend / wait). Signs inside `withStanding`:
  the **standing approval** (`txApproval.ts`) is only consulted in that async context, so a renderer tx of the same
  shape still asks. UI: groups tab → `auto` (`components/groups/AutoSweep.tsx`)
- `src/main/txApproval.ts` one native approval for a run of transfers on mainnet (`approveTxSet` in `confirm.ts`);
  `confirmSigning` skips its dialog only for a tx matching an approved item exactly (once, ≤ amount, 30 min); also
  covers sweep resource actions (activate / delegate / reclaim, own receivers only, never a locked delegation; ADR 0050)
- `src/shared/txWait.ts` + `src/renderer/src/ownTx.ts`: receipts are read from the **full node** (in a block, ~3 s;
  the solidity node lags ~1 min), polled ~3 min; once in a block the touched balances refresh and history syncs
  (the v1 feed is read at the latest block, no `only_confirmed`)
- `scripts/rescue/` standalone script (not part of the app) for moving permissions of a key leaked to a sweeper bot

Local, git-ignored files next to `keys.json`: `nodes.json`, `tokens.json`, `contacts.json`, `vault.json`, `offline.json`, `nfts.json`, `backup-meta.json`, `recurring.json`, `invoices.json`, `groups.json`, `autosweep.json`, `state-cache.json`, `policies-hint.json`, `cache.sqlite*`.
`docs/decisions/` holds the ADRs (decide first, then build); `docs/log/` is git-ignored (conversation notes, never commit). Env overrides:
`KEYS_FILE`, `NODES_FILE`, `TOKENS_FILE`, `AUTOSWEEP_FILE`, `VAULT_FILE`, `OFFLINE_FILE`, `TRONGRID_API_KEY`, `SHASTA_USDT`, `NILE_USDT`.

## Conventions

- **All UI text, README, code comments and commit messages in English.** UI chrome is lowercase (buttons, labels,
  tabs); content (addresses, contract names, messages) keeps its case — don't lowercase anything containing addresses.
- Design: flat, monospace, hairlines, no shadows / gradients / rounded corners / emoji. Terminal-like.
- Private keys never leave the main process except explicit "show private key" (password re-entry).
- New tx action = add a builder to `BUILDERS` in `tron.ts` + `TxAction` type + IPC/preload entry + mock in
  `mockApi.ts`; forms use `TxOptionsInput` + `toOpts()` + `<FeeEstimate>` so note/signing/estimate come for free.
- Commit after each feature, end message with the Co-Authored-By line; push to `origin/main`.

## Verifying changes

- `npm run build` runs typecheck (node + web + test tsconfigs) then builds; `npm test` runs the vitest unit tests
  (`test/*.test.ts`, node env, no network: units, operations, signers, hd, historyData, feeModel, ratelimit with fake
  timers). Run both before every commit; new pure logic gets a test (add it to `tsconfig.test.json` if outside
  `src/shared`).
- Electron smoke test: start `npx electron-vite dev` with `KEYS_FILE/NODES_FILE/VAULT_FILE` pointing to scratch files,
  check the log has no errors, kill it.
- **UI**: `npm run dev` then open `http://localhost:5173` in a browser — without the preload, `mockApi.ts` provides
  fake data (vault, multisig pending flow, history, rate-limit error on mainnet #2, moved-owner scenario on #1).
  Screenshots can't be taken of the Electron window (no screen-recording permission); use the browser preview.
- E2E: `npm run test:e2e` (Playwright, Chromium, mock renderer on a port derived from the checkout path, 5470–5569, override `E2E_PORT`; `E2E_CHANNEL=chrome` uses system
  Chrome). Run it after UI changes.
- Main-process blocking: `npm run bench` (`bench/`, synthetic 100k-row account in git-ignored `bench/.data/`,
  longest event-loop block per IPC call; target < 100 ms). Long pure work runs sliced via `src/shared/chunked.ts`.
  `npm run bench:app` walks history / insights in the real app on the bench account (main lag, heap).
  `npm run bench:startup` measures window / first paint / interactive of the built app (tabs and modals are
  `React.lazy`; non-critical startup calls go through `whenIdle` in `src/renderer/src/idle.ts`).
- `npm run check` = build + unit + e2e. `npm run test:electron` drives the real Electron app (after a build) through
  every tab and fails on any IPC call rejected by `src/main/ipcSchema.ts`: run it after adding / changing an IPC
  channel (every channel needs a schema; dev startup throws without one).
- CI (`.github/workflows/ci.yml`, Windows + macOS runners): build, unit, e2e, `test:electron`, `bench` and `bench:app`
  on an offline 100k-row account (`bench/fixtures`), numbers in the job summary / `bench-<os>` artifact. `package.yml`
  (manual) builds the unsigned Windows installer as an artifact. Scripts that launch Electron must pass paths without a
  trailing separator (Windows quoting).
- Backend: `npm run test:shasta` (vitest, `test-int/`, network, read-only: builds and estimates txs, never broadcasts;
  scratch data files via env in `test-int/setup.ts`). Ad-hoc: small `npx tsx` scripts importing `src/main/*.ts` against Shasta (genesis account
  `TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy` has resources and history; build txs without broadcasting). No funded key is
  available to the assistant, so successful broadcasts can't be tested end to end — the user tests those.

## Packaging

`npm run dist` / `dist:mac` / `dist:win` / `dist:linux` (electron-builder, config in `electron-builder.yml`, output
`dist/`). Only `tronweb` is a runtime dependency; anything imported by the renderer (react, fonts) stays in
devDependencies because Vite bundles it. A new main-process npm import must go to `dependencies` or the packaged app
can't find it. Packaged, `keysPath()` is `userData/keys.json` and nodes/vault/cache follow it; menu
File → Open data folder opens it. Not signed / notarized.

## Parallel work

Big work: write the decisions first (`docs/decisions/NNNN-*.md`), then run independent workstreams as Sonnet agents in
git worktrees (branch per workstream). Agents never push to `main` nor edit CLAUDE.md / STATE.md; the coordinating
session merges, rebuilds, tests and updates these files. Hot shared files take append-only edits.

## Gotchas learned the hard way

- Public TronGrid **mainnet without API key**: ~300 credits/s (~3 req/s), then 429/403 and a 5 s suspension.
  Parallel loading fails without the queue. Testnet TronGrid is far more lenient.
  With a key ~15 req/s per account: keyed TronGrid is paced 16 in flight / 66 ms, history sync takes all but 4 slots and
  reads 10x the row budget per run (ADR 0051 amendment).
- Mainnet USDT is `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t` (a typo here once broke all mainnet USDT). Shasta test USDT
  `TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs`, Nile `TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf`.
- TronWeb local alteration (`addUpdateData` / `extendExpiration` with `txLocal`) leaves `signature: undefined`, so the
  next alteration throws "signed transaction" — delete the empty key (done in `multisig.prepare`).
- `trx.multiSign` skips its checks when `Permission_id` is already set; signer membership is checked ourselves.
- Pasted txs are verified with TronWeb `utils.transaction.txCheck` (raw_data vs raw_data_hex / txID).
- TronGrid's tx builders don't validate everything (undelegate without delegation, lock > max): validate in the UI.
- `getSignWeight` on an account that doesn't exist → `PERMISSION_ERROR: Account does not exist!` (mapped to a clear
  "not activated" error). Genesis accounts have no `owner_permission` field at all (defaults apply).
- `getCanDelegatedMaxSize` returns `{}` when 0; frozenV2 entries without `type` are BANDWIDTH.
- `trx.getTransactionInfo` reads the **solidity** node (~19 blocks / ~1 min late): use `getUnconfirmedTransactionInfo`
  for "is it in a block". Delegate tx JSON omits `resource` for BANDWIDTH and has `lock: true` only when locked.
  Activation can't be delegated (`delegateResource` to a missing account fails): `createAccount` first.
- TronGrid **mainnet has no `/wallet/estimateenergy`** ("does not support estimate energy"): estimates use
  `triggerconstantcontract`, whose `energy_used` already **includes** `energy_penalty` (USDT 64,895 = 29,650 + 35,245,
  same as receipts' `energy_usage_total`); never add the penalty again.
- Fees of a run of txs from one sender: one estimate × N undercounts (the free 600 bandwidth covers only the first
  one or two, then each tx burns its whole size); replay with `shared/feeRun.ts` `runFees`. A "send everything" TRX
  transfer must be priced for its real amount (`sendAllAmount`: varint size of the amount; a few bytes decide
  between free and ~0.27 TRX burned, else "balance is not sufficient").
- TRC10 `asset_name` in txs is the token id hex encoded (`31303030363535` = `1000655`): use `trc10Id()`.
- `triggerConstantContract` throws on revert and drops `constant_result`: `contract.ts` re-posts the encoded data to
  `wallet/triggerconstantcontract` to read the `Error(string)` reason.
- Token amounts: pass decimal strings and convert with `toRawUnits` (tokens with 18 decimals break float math).
  `estimateEnergy` throws `REVERT opcode executed` when the amount is above the balance (shown as a warning).
- Shasta test tokens on the genesis account: MBB `TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf` (18 dec), KKUSDT
  `TE6doBoThGLMmdQzRXLQaYvikbD5FZ2hti` (10 dec), TRC10 `1000655`.
- Chain params: activation 1 TRX + 0.1 TRX bandwidth, memo 1 TRX, multisig 1 TRX, permission update 100 TRX,
  bandwidth 1000 sun/byte, energy 100 sun (Shasta), max delegate lock 864000 blocks.
- Packaged app needs an ad-hoc signature (`mac.identity: "-"`), otherwise arm64 macOS rejects the modified bundle;
  `hardenedRuntime: false` (no notarization). Smoke-test a packaged build with `KEYS_FILE=<scratch>/keys.json`
  (nodes / vault / cache follow it): `--user-data-dir` is **ignored** by the packaged app (it still opens
  `~/Library/Application Support/tron-wallet`). The bundle is `dist/mac-arm64/Tron Wallet.app`.
- Build-tool security fixes live in `package.json` `overrides` (tar 8, @electron/asar 4 + glob 14, minimatch 11,
  rimraf 6 under temp): `npm audit` must stay at 0. After changing them run `npm run dist:mac` (asar, file matching,
  node-hid rebuild) and the Windows package workflow.
- Windows: "Electron failed to install" = postinstall download didn't run (`node node_modules\electron\install.js`).

- **Watch-only is not trust.** A watch-only entry can be anyone's address (exchange, friend, an attacker being
  watched). Trust contexts (anomaly `own`, recipient checks, live alerts, blacklist sender skip) use
  `signableKeys()`; watch-only goes to `watched` (recipient check: medium `watch-only` finding, still first-time /
  lookalike checked). No external-out alert for a watch-only address, no reminders, not in the wallet total; rotate
  onto keys not signable here needs an explicit tick.

## Status (done)

MVP (keys.json, send TRX/USDT, stake 2.0 incl. unstake/withdraw/cancel, vote + claim rewards, permissions with
operations bitmask editor), nodes (custom nodes, API keys header/URL, Nile), redesign + themes, vault + HD
generation + fund/activate, delegation (lock, reclaim), multisig + notes + sign-tx tab, automatic signer selection
(moved owner works), fee estimates + receipts, history v2 (SQLite cache, filters, charts, paging), live mode,
rate-limit queue, rescue script, packaging (dmg / nsis / AppImage), generic tokens (TRC20 / TRC10 list, balances,
send-token, live / history labels, per-token balance chart + history token filter), HD derive at a specific index
(`vault.deriveAt`, missing indexes shown per seed, helpers in `src/shared/hd.ts`), vitest unit tests, node network
check (genesis block per network), contract tab (custom contract read / send), insights tab (anomaly detection with
tunable thresholds, fees burned by senders of incoming txs via background receipts, optimization advisor), migrate tab
(sweep to a new address / rotate keys), contacts + recipient safety guards + receive QR + command palette (Cmd/Ctrl+K),
batch payouts (CSV) + pre-sign review modal (in `runTx`, always on for mainnet), live alerts (in-app; desktop notifications removed on request
from live hits, `liveAlerts.ts`), portfolio USD values (Tronscan price list, mainnet only), history CSV export,
Shasta integration suite, insights cost planner, permission wizard (templates, lock-out checks) + permission
health findings (also advisor suggestions), approvals center (revoke), vote optimizer, contract ABI
(picker, tuples, proxy), cold signing (offline mode, file / animated QR), security hardening (sandbox, mainnet
native confirm, vault v2), tab groups + Cmd/Ctrl+1..5, multisig inbox (sign-tx), payment requests (`tron:` URI), recipient intelligence (token blacklist, optional
Tronscan tags), settings modal, reminders (due list, in-app only), Playwright e2e smoke tests, encrypted backup / restore, messages tab (TIP-191 sign / verify, account name,
activation), Ledger (vault key source `ledger`, `src/main/ledger.ts`, node-hid native dependency; offline + message signing),
governance tab (read-only proposals / chain parameters, `src/shared/governance.ts`), UX pass (onboarding,
empty states, dialog a11y via `modalA11y.ts`; mock `?mock=empty` starts with no keys), NFTs (`nft.ts`,
`nfts.json`), tx lookup (`txlookup.ts`), security checkup (`checkup.ts`, `backup-meta.json`), spending policies (`policies.ts`, enforced in main
before signing / broadcast; `policies-hint.json`), recurring payments (`recurring.ts`), contacts import / export
(`contactsIo.ts`, one label precedence in `shared/labels.ts`), energy rental (`rental.ts`, JustLend contract pinned
per network in `shared/rental.ts`), UI primitives `Section` / `Actions` / `Addr` / `Loading` and spacing vars
`--s1..--s6` (ADR 0036: use them in new UI), invoices (`invoices.ts`), accounting export (`accounting.ts`,
`priceHistory.ts`: Binance + CoinGecko, token + date only), address groups (`groups` tab: create up to 200 HD
addresses per step, distribute random amounts, sweep with gas top-ups or lent staked energy (ADR 0050), members
CSV export with a column picker, one-dialog mainnet approval; ADR 0049), live receipts / history at the latest block,
deposit fee summary (history: fees burned by senders per sender / asset / day, `incomingBreakdown` shared by both
totals implementations; `historySync(addr, { allReceipts })` reads every pending receipt), auto sweeper (ADR 0052:
armed group profiles sweep deposits to one own key / contact with TRX top-ups or resources only), history row cap (ADR 0054: ~100k rows per feed, older
whole days dropped after their day sums are stored; frozen sums still count; Tronscan daily totals for older days).

## Goals / open items

Done items and commits are tracked in `STATE.md`. Open:

1. **End-to-end check on Shasta with funded keys** (user): moved owner send, 2-of-N multisig via sign-tx,
   delegate/reclaim, claim, non-USDT TRC20 + TRC10 sends, contract-tab send. Fix whatever the logs show.
2. Mainnet: user should add a TronGrid API key (nodes → TronGrid Mainnet → edit); keyless works but is slow.
3. Contract tab extras left: EIP-1967 slot reads, custom error decoding, raw tx JSON builder.
4. Shasta integration suite (`npm run test:shasta`) covers reads, building, estimates and history; extend it per feature.
