# 0047 — History engine in a utility process (W50)

Date: 2026-12-09. Status: decided, to build.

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
