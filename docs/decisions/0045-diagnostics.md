# 0045 — Performance diagnostics panel (W48)

Date: 2026-12-09. Status: decided, built in W48.

## Problem

The app stuttered ("not responding") on a Windows machine. ADR 0042 rebuilt the history engine and ADR 0043 cut
provider requests, but the numbers we have come from a Mac. The user needs to measure on the slow machine and paste
a report back, without a dev build and without sending anything anywhere.

## Decision

1. **Always-on, in-memory, bounded sampling in the main process** (`src/main/diagnostics.ts`, pure parts in
   `src/shared/diagnostics.ts`). Nothing is written to disk or sent anywhere; counters reset on restart.
   - Event-loop lag: a 100 ms timer; lateness (actual minus expected fire time) goes into a ring buffer sized for 60 s.
     Shown: max, p95, count over 100 ms, over the last 60 s. The timer is `unref`ed. Budget < 1 % CPU (measured and
     recorded below).
   - Memory: `process.memoryUsage()` (heap used / total, rss, arrayBuffers), read on demand, not sampled.
   - IPC timing: measured in the `handle()` wrapper in `index.ts` (whole call, including awaited work). Kept per
     channel: count, max, total, p95 over the last 100 calls, and the last 20 calls slower than 100 ms (channel,
     duration, wall-clock time). **Arguments and results are never read.** The `diagnostics` channel itself is not
     timed.
   - Provider requests: the W46 counter (`requestStats.ts`) is always on (not only with
     `TRON_WALLET_DEBUG_REQUESTS=1`; that variable only still exposes the object on `globalThis` for the bench). Names
     are `host endpoint` with addresses / hashes / ids replaced by `:x`; at most 200 distinct names, further ones
     count under `(other)`, so memory is bounded.
   - History index: rows and bytes per loaded account. Accounts appear as `#1`, `#2`, ... (order of load), never as
     an address.
   - Environment: app, electron, node, chrome versions, os platform / release / arch, cpu count.
2. **One IPC channel `diagnostics`** (no arguments, schema `none`) returns a snapshot; `resetDiagnostics` clears
   the lag ring, IPC stats and request counts.
3. **UI**: settings → "diagnostics" section. Live numbers refresh every 2 s only while the settings dialog is open
   (the interval is cleared on close). A table of the 8 slowest IPC channels (by max), the slow-call list, request
   counts, index sizes. "copy report" puts a plain-text report on the clipboard; "reset counters" clears.
4. **Report content**: versions, platform, cpu count, lag / memory numbers, IPC channel names with timings, request
   endpoint names with counts, `#n` index sizes. It contains **no addresses, txids, amounts, keys, labels or
   notes**. The report formatter additionally scrubs anything that looks like an address or a 64 hex id and only
   lets a restricted character set through in names (defence in depth). A unit test builds a populated state with
   test addresses in request paths and asserts none appear in the report.
5. No new network calls, no new dependency, no persistence.

## Measured cost

Measured on macOS (Node 24, process.cpuUsage over 20 s with the 100 ms timer running): 0.38 % CPU in total for the
process including the timer (0.19 % for an idle process without it), a snapshot takes ~0.1 ms. Under the 1 % budget.

## Not decided here

Per-tab attribution of requests (the bench does it), remote upload of the report (explicitly not wanted).
