# Main-process benchmark (W25)

`npm run bench` measures every IPC-facing function that touches the history cache on a synthetic account of about
100k rows: total ms (median of 3 runs) and the longest event-loop block (max lateness of a 5 ms interval timer;
`perf_hooks.monitorEventLoopDelay` did not report a 200 ms synchronous block on Node 24, so a plain sampler is used).
Target: no block above 100 ms. Not part of `npm test`.

- First run builds `bench/.data/` (ignored by version control, ~300 MB): the Shasta genesis account is synced once
  (network), then inflated to 100k rows (50 % tx feed, 30 % TRC20, 20 % USDT) by copying real rows with new
  txids, times (3 years, with bursts), amounts and counterparties (12k addresses, some lookalikes), plus receipts.
- `npm run bench -- --rebuild` rebuilds the data, `--reps=5` changes the repetitions, `--json` prints raw numbers.
- All files are scratch (`bench/env.mts`): the real keys / cache are never touched. Delete `bench/.data/` when done.

## Results (W25)

Synthetic 100k-row account, Apple silicon laptop that was busy with other jobs (load average ~22), best of 2 runs of
`npm run bench` per column, so absolute numbers are inflated and noisy (up to 2x); the longest block is the number to
read. "before" = the harness on the code before W25 (commit 359b5bc), "after" = this branch.

| scenario | before ms | before block ms | after ms | after block ms |
|---|---:|---:|---:|---:|
| cold load: historyQuery 30d | 4242 | 228 | 3996 | 115 |
| historyQuery 30d | 70 | 76 | 37 | 32 |
| historyQuery 1y | 127 | 125 | 117 | 29 |
| historyQuery all (1000d) | 185 | 187 | 205 | 28 |
| historyQuery all, USDT balance series | 213 | 218 | 224 | 55 |
| historyQuery all, page 50 | 176 | 182 | 193 | 29 |
| historyQuery all, search text | 150 | 161 | 174 | 14 |
| historyQuery all, kind+direction filter | 144 | 142 | 155 | 103 |
| historyQuery all, anomaly params changed | 246 | 286 | 403 | 25 |
| historyAnomalies 30d | 42 | 116 | 11 | 8 |
| historyAnomalies 1000d, params changed | 115 | 137 | 201 | 7 |
| historyExport 30d | 81 | 128 | 62 | 32 |
| historyExport all | 418 | 444 | 584 | 31 |
| windowTotals 30d (insights advice) | 18 | 19 | 11 | 6 |
| pastRecipients (send safety) | 19 | 181 | 16 | 2 |
| liveContext (live alerts) | 19 | 21 | 11 | 1 |
| approvalHistory (approvals tab) | 17 | 13 | 6 | 2 |
| new row arrives, then historyQuery 30d | 292 | 135 | 762 | 216 |

Reading it: total time is about the same or a little higher (the work is now cut into slices with a `setImmediate`
between them, and a loaded machine stretches the waits), but no slice of work holds the event loop for long. Profiling
the "new row" and cold-load scenarios on their own showed every slice at 15-30 ms; the 100+ ms entries in the "after"
column (cold load, kind filter, new row) were load spikes from the busy machine, not a single long call. Re-run on an
idle machine before trusting a single cell.

What changed: merge sort, anomaly rules, totals, filters, CSV and the cold-load row parsing run in slices
(`src/shared/chunked.ts`); merged history / anomalies / USDT senders are cached per account version and shared by
concurrent callers; the poisoning rule looks lookalikes up by length + prefix + suffix instead of scanning every
trusted address; "has rows" probes use `LIMIT 1` instead of `COUNT(*)`; hex to base58 is memoized.

## Results (W28)

Same synthetic 100k-row account, Apple silicon laptop, load average 6-7 during the runs, best of 3 full runs of
`npx tsx bench/run.mts` per column ("W25" = `origin/main` before W28, run on the same data right before, "W28" = this
branch). The first run on a cache without stored items still does the old work once and writes the items; the W28
column is the second and later runs (the usual case: every app start after the first).

| scenario | W25 ms | W25 block ms | W28 ms | W28 block ms |
|---|---:|---:|---:|---:|
| cold load: historyQuery 30d | 1813 | 42 | 784 | 47 |
| historyQuery 30d | 19 | 9 | 20 | 10 |
| historyQuery 1y | 51 | 11 | 57 | 10 |
| historyQuery all (1000d) | 82 | 9 | 103 | 10 |
| historyQuery all, USDT balance series | 115 | 35 | 132 | 36 |
| historyQuery all, page 50 | 84 | 10 | 100 | 10 |
| historyQuery all, search text | 83 | 8 | 86 | 7 |
| historyQuery all, kind+direction filter | 58 | 7 | 70 | 9 |
| historyQuery all, anomaly params changed | 169 | 10 | 217 | 9 |
| historyAnomalies 30d | 3 | 1 | 4 | 2 |
| historyAnomalies 1000d, params changed | 77 | 1 | 116 | 2 |
| historyExport 30d | 27 | 11 | 26 | 11 |
| historyExport all | 250 | 10 | 272 | 11 |
| windowTotals 30d (insights advice) | 5 | 1 | 6 | 3 |
| pastRecipients (send safety) | 5 | 2 | 5 | 1 |
| liveContext (live alerts) | 5 | 1 | 5 | 1 |
| approvalHistory (approvals tab) | 3 | 1 | 2 | 1 |
| new row arrives, then historyQuery 30d | 258 | 8 | 366 | 9 |

Reading it: the cold load drops from about 1.8 s to about 0.8 s (single runs ranged 0.8-1.5 s on the loaded machine);
without the saved fee parameters (see below) the old path also waited about 1 s for the node. Reading the stored items
alone takes about 0.3 s for 100k rows with no slice above 3 ms; the rest is the merge and the anomaly rules. The
longest block stays at the same ~45 ms (a GC pause during the load, not a slice). Steady-state work that touches every
item (anomaly recomputation, exports, the "new row" scenario) is 10-40 ms slower: objects from `JSON.parse` have a
different shape from the ones `processRows` builds (undefined keys are dropped), which makes the property accesses
less uniform for the JIT.

What changed: processed items are stored per row (`items` / `items_meta`, ADR 0026) and read in slices of 400;
only rows without a stored item are parsed and processed; the chain fee parameters are saved (`fee_params`) and used
stale-while-revalidate, so the cold load no longer waits for the node; `historyAnomalies` returns the newest 300 per
severity plus counts and total instead of every anomaly of the range.

## Idle re-run (2026-12-09, after W28, load average ~2.8)

Second run (the first one after the upgrade builds the stored items): cold load 812 ms total, longest block 45 ms.
Every scenario's longest block ≤ 51 ms; steady-state queries 4–131 ms, export of the whole history 280 ms
(block 12 ms), new row + query 304–374 ms (block ≤ 10 ms).

# Startup benchmark (W42)

`npm run build && npm run bench:startup` launches the real built app (Playwright `_electron`, scratch data files, one
throwaway key, Shasta) 5 times (`--runs=N`, `--json`) and prints the median and range of each stage in ms since the main
process was created: `mainLoaded` (all main modules imported), `appReady`, `handlers`, `windowCreated`, `readyToShow`,
`didFinishLoad`, `rendererBoot` (bundle evaluated), `fcp` (first contentful paint), `interactive` (App committed, tab bar
in the DOM), `tabClickMs` (a tab click handled), plus the renderer bundle sizes (entry chunk, total) and main / preload
size. Nothing in the measured stages waits for the network. The first launch after a reboot or rebuild is slower (cold
file cache); read the range, not only the median. Results and what changed: `docs/decisions/0039-startup.md`.

Before / after (alternating builds, 7 runs per cell, median ms, machine busy so absolute numbers are noisy):

| | before | after |
|---|---:|---:|
| ready-to-show | 518-526 | 445-459 |
| first contentful paint | 569-584 | 497-500 |
| interactive | 535-547 | 461-462 |
| renderer entry chunk | 1516 KB | 330 KB (741 KB total in 32 lazy chunks) |
