# 0047 — History engine in a utility process (W50)

Date: 2026-12-09. Status: built (W50), results below.

## Why

After ADR 0042 / 0043 the main process blocks ≤ 25 ms per step on this Mac (one ~99 ms block on the first history
open), and the renderer has no long tasks. The user still reports stutter (machine / data not yet known; the
diagnostics panel of ADR 0045 will say more). Whatever the machine, the window can only freeze when the main process
is busy: moving the heavy, data-proportional work out of it removes the class of problem instead of tuning each path.

## Decision

- Run the history engine (`historyCache.ts`, `historyStore.ts`, `historyColumns.ts`, anomalies, counterparties,
  totals, CSV / accounting / portfolio aggregation) in an Electron `utilityProcess` started at app ready.
- The main process keeps a thin proxy with the same exported async API, so IPC handlers and other main modules don't
  change. Messages carry plain JSON; large results (CSV) stream in chunks.
- Inputs the engine needs from main (network, node / API key for TronGrid fetches, token list, labels, own / watched
  addresses, fee parameters, intel settings) are pushed to the worker on change, never pulled by the worker from
  files that hold secrets (vault stays main-only; the worker never sees private keys).
- Provider requests made by the engine still go through one rate-limit queue per host: either the worker asks main
  to fetch, or the queue state is shared; pick the simpler one that keeps a single queue per host (ADR 0019).
- Crash of the worker: restart it, history views show "reloading", nothing else in the app is affected.
- SQLite file is opened only by the worker (WAL already on).

## Acceptance

- `npm run bench:app`: main-process lag max < 20 ms at every step including the cold history open.
- `npm run bench` (adapted to drive the worker) blocks < 50 ms in the worker; results equal to before (dump compare).
- Diagnostics panel shows the worker's lag / heap too.
- All test suites green; packaged build (`npm run dist:mac`) starts and history works (smoke).

## Results (W50)

Numbers, load conditions and the equality check in `bench/README.md`, "W50". Acceptance:

- `bench:app`: worst main-process lag per history / insights step 2-15 ms (23 of 24 step runs; one 22 ms reading,
  which a profiled walk attributes to timer scheduling on the loaded machine: no main-process JS run over 2.4 ms).
  Cold history open 6-15 ms (was 14-19 ms). The startup step (~60 ms, unchanged) is the native first-window show.
- Engine process: lag max <= 12 ms at every step in the app; `npm run bench` (engine in-process) every block <= 45 ms.
- Results equal: 46 in-process results (fixed clock) and 10 results through the real app, before / after.
- Diagnostics panel and report show the engine's state, restarts, lag and memory.
- `npm run check`, `npm run test:shasta`, `npm run test:electron` (now also kills the engine process and checks that
  it comes back and answers) green; packaged `dist:mac` build: the engine starts from the asar, history shows the
  100k account, no errors in the log.

How it is built:

- **Modules.** `historyEngine.ts` is the former `historyCache.ts`; whatever it used from the main process (network,
  keys, contacts, tokens, intel cache, node requests, windows) is behind an `EngineHost`. `historyWorker.ts` is the
  utility process entry (a second electron-vite main input, `out/main/historyWorker.js`, packaged in the asar with
  the shared chunks); it imports no main-only module (no key, vault, nodes, client, electron). `historyCache.ts` is
  now the proxy: same exported functions (async; `clearHistory` / `stopHistorySync` now return a promise), plus
  `tokenBalances` (portfolio) and `accountingNeeds` / `accountingBuild` (accounting), so the 100k items of an account
  never cross into the main process. Pure processing moved from `history.ts` to `historyRows.ts` (both processes).
- **Protocol** (`src/shared/rpc.ts`): `call` / `reply` with ids, `chunk` (the CSV export streams in pieces of 2000
  lines; the joined text is the old string), one-way `event` (`ready`, `progress`, `saved`, `inputs`). Errors cross
  as message + name. Both sides answer calls: the engine calls main for its requests.
- **Inputs** (`src/shared/historyInputs.ts`, gathered in `historyHost.ts`): network, cache path, listed tokens of
  every network, label entries (own key > contact > watch-only) of the current network, signable addresses, USDT
  blacklist hits. Gathered before each call; only parts whose JSON changed since the last push are sent. Small
  lookups (live alerts, send safety, approvals) skip reading keys and contacts. A network change is pushed at once
  (a running sync checks it between pages). No private key, vault content, node URL or API key is ever sent.
- **One queue per host.** The engine makes no network request itself: TronGrid v1 pages (returned as response text
  and parsed in the engine), receipts, chain parameters, blacklist checks and Tronscan balances are calls into the
  main process, which runs them through the existing `throttled` host queues, request cache (ADR 0043), request
  counter and offline guard. This keeps ADR 0019's budget exact with no shared state between processes, and the API
  key stays in main. Cost in main: one fetch and a text read per 200-row page.
- **SQLite.** The history tables are opened only by the engine. The inbox, price, reminder and sent-tx stores (small,
  main-process) keep their own tables in the same file; with two processes writing, every connection sets
  `busy_timeout` (engine write transactions are bounded to ~12 ms).
- **Crash.** On exit the proxy fails the calls in flight ("restarting; try again"), restarts the process (backoff
  200 ms doubling; more than 5 exits in a minute: state `failed` for 30 s, calls rejected) and sends
  `history-engine` `{ state, restarts }` to the windows; the history tab shows "history engine restarted,
  reloading..." and re-queries when it is `ready`. Nothing else in the app depends on the process.
- **Outside Electron** (vitest integration suite, `npx tsx` scripts, `npm run bench`) the engine runs in-process with
  `localHost()`.
- **Not history, found while measuring:** the vote optimizer (insights advice) still blocked main 15-30 ms per
  greedy round; it now yields every 8 candidates (same result).
