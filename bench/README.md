# Main-process benchmark (W25)

`npm run bench` measures every IPC-facing function that touches the history cache on a synthetic account of about
100k rows: total ms (median of 3 runs) and the longest event-loop block (max lateness of a 5 ms interval timer;
`perf_hooks.monitorEventLoopDelay` did not report a 200 ms synchronous block on Node 24, so a plain sampler is used).
Target: no block above 100 ms. Not part of `npm test`.

Since W50 (ADR 0047) the history engine runs in its own process in the app; `npm run bench` still loads it
in-process (`src/main/historyEngine.ts` with the host of `src/main/historyHost.ts`), so it measures the engine's own
blocking, which is now the engine process's lag, not the main process's. `npm run bench:app` reports both.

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

# W45: columnar history index (ADR 0042)

Same 100k-row bench account, Apple silicon laptop, load average 3-10 (other sessions running; disk contended). "before"
= the commit before W45, "after" = this branch, each run on a fresh copy of the same cache file (stored items present,
no stored row counts: the first launch after the upgrade). `npm run bench`: best total of 2-3 runs, worst block.

| scenario | before ms | before block | after ms | after block |
|---|---:|---:|---:|---:|
| cold load: historyQuery 30d | 1379 | 210 | 1194 | 53 |
| historyQuery 30d | 23 | 13 | 8 | 5 |
| historyQuery 1y | 59 | 12 | 19 | 7 |
| historyQuery all (1000d) | 103 | 12 | 30 | 6 |
| historyQuery all, USDT balance series | 135 | 51 | 32 | 6 |
| historyQuery all, page 50 | 103 | 12 | 27 | 6 |
| historyQuery all, search text | 87 | 5 | 83 | 28 |
| historyQuery all, kind+direction filter | 66 | 10 | 18 | 16 |
| historyQuery all, anomaly params changed | 237 | 11 | 115 | 6 |
| historyAnomalies 30d | 4 | 2 | 4 | 4 |
| historyAnomalies 1000d, params changed | 136 | 3 | 79 | 4 |
| historyExport 30d | 29 | 14 | 39 | 19 |
| historyExport all | 279 | 14 | 389 | 15 |
| windowTotals 30d (insights advice) | 6 | 4 | 3 | 2 |
| pastRecipients (send safety) | 6 | 2 | 5 | 1 |
| liveContext (live alerts) | 6 | 1 | 5 | 2 |
| approvalHistory (approvals tab) | 7 | 2 | 0 | 2 |
| new row arrives, then historyQuery 30d | 407 | 334 | 172 | 8 |

The remaining cold-load block (~50 ms, 35-45 ms CPU) is not the history engine: it is Node creating its first TLS
context (`addRootCerts`) for the chain fee parameter request in `processContext`; the before column pays it too. In the
app it happens at startup. Export of the whole history is slower (every row is rebuilt from the columns instead of
copied) but its slices stay under 20 ms.

`npm run bench:app` (real Electron app; main-process lag max ms / main heap MB; 3 runs each, worst lag, heap range):

| step | before lag | before heap | after lag | after heap |
|---|---:|---:|---:|---:|
| startup | 60-82 | 20-21 | 30-67 | 20-21 |
| history open (cold) | 188-248 | 90-94 | 27-43 | 21-41 |
| history 90d | 6-18 | 72-94 | 4-16 | 22-42 |
| history 1y | 33-176 | 72-97 | 9-21 | 25-31 |
| history all | 32-188 | 74-95 | 6-11 | 24-36 |
| history next page | 32-300 | 78-101 | 5-11 | 23-34 |
| insights | 9-28 | 83-103 | 8-27 | 29-34 |
| back to send | 13-14 | 71 | 7-11 | 22 |
| history again (warm) | 29-43 | 74-81 | 16-19 | 25-27 |

Heap is `heapUsed`. The index of the 100k account (~22 MB: 110k rows, 13.6k strings, 110k packed txids, 39k fee blocks)
lives in typed arrays whose backing stores are outside the V8 heap; Electron reports `arrayBuffers` 0, so it shows up in
rss, not heap (rss after: 275-325 MB, before: 300-380 MB). A ~0.6-1.2 s block in the insights step that appeared in some
after runs was the vote optimizer (`voteAdvice`, not history); it now runs in slices (`voteAdviceSteps`).

What changed (details in ADR 0042, "Results"): `src/shared/historyColumns.ts` holds an account's history as typed
arrays + string tables; every query, totals, buckets, kind counts, token series and the anomaly rules run over the
columns; `HistoryItem`s are rebuilt only for rows that leave the main process. Raw row counts are stored
(`row_counts`) instead of a `COUNT(*)` per query; sync inserts / item writes are chunked by time; cold item pages are
200 rows, receipts are read in pages.

# W50: history engine in a utility process (ADR 0047)

Same 100k-row bench account, Apple silicon laptop, load average 5-10 (other sessions running). "before" = `main` at
54fd252, "after" = this branch; 3 runs of `npm run bench:app` each, range of the per-step worst main-process lag
(10 ms timer lateness). "engine" = the history engine process's own lag max / heap in the same step (diagnostics
channel, reset after every step).

| step | before main lag | after main lag | after engine lag | after engine heap MB |
|---|---:|---:|---:|---:|
| startup | 59-82 | 61-67 | 3-8 | 16 |
| history open (cold) | 14-19 | 6-15 | 5-12 | 19-20 |
| history 90d | 9-12 | 4-11 | 2-6 | 19-20 |
| history 1y | 11-21 | 3-22 | 2-4 | 25-26 |
| history all | 6-13 | 4-12 | 2-3 | 19-20 |
| history next page | 6-12 | 2-8 | 2-3 | 27 |
| insights | 17-83 | 11-15 | 3-6 | 29 |
| back to send | 5-13 | 8-9 | 7-8 | 16 |
| history again (warm) | 17-24 | 9-15 | 3-5 | 17-18 |

Main heap: 20-42 MB before, 20-25 MB after; main rss 269-313 MB before, 223-237 MB after (the ~22 MB index and its
garbage live in the engine process now: engine rss 108 MB idle, 162-199 MB with the account loaded).

Reading it:

- Every history / insights step is at or under 15 ms in 23 of 24 runs; one `history 1y` run showed 22 ms. A profiled
  walk (V8 sampling profiler in the main process, 100 us) found no main-process JS run longer than 2.4 ms during
  history use (range clicks, sync in the background), and with the profiler running the same timer never saw more
  than 3 ms: the remaining 10-20 ms readings are the timer thread not being scheduled on the busy machine, not work.
- The startup step's ~60 ms is the native `BrowserWindow.show()` of the first window (profiled: no JS in that
  window), the same before and after; it happens once, before the window is usable.
- Insights was 17-83 ms before: the vote optimizer's greedy rounds (15-30 ms each, ADR 0042 "Results") now yield
  every 8 candidates.
- `npm run bench` (engine in-process, same scenarios) is unchanged: cold load 555-569 ms (block 43-45 ms, Node's first
  TLS context for the fee parameter request, which in the app is made by the main process at startup), every other
  scenario block <= 28 ms (search text), export of the whole history 333-351 ms in slices <= 9 ms.

Equality: `historyQuery` (30d / 1y / 1000d / 2000d, USDT series, page 5, search, kind + direction filter, anomaly
params), `historyAnomalies` x2, `historyExport` (30d, all: 22 MB), `windowTotals`, `counterparties` x2,
`pastRecipients`, `liveContext`, `approvalHistory`, `recentIncoming` / `recentOutgoing`, `topCounterparties`,
`historyAll`, then the same 23 after three inserted rows: 46 results hashed with a fixed clock, before (old
`historyCache.ts`) and after (`historyEngine.ts` in-process): all identical. Through the real app (renderer -> preload
-> main -> engine process, old build vs new build, back to back on copies of the same cache): 10 results (queries,
anomalies, the 22 MB streamed export, counterparties) identical.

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

## CI (W51)

`.github/workflows/ci.yml` runs build, unit, e2e, `test:electron`, then the benches on `windows-latest` and
`macos-latest` (report only; no secrets, nothing published). The bench account comes from `npm run bench -- --offline`
(or `BENCH_OFFLINE=1`): `bench/build.mts` inflates the real raw rows in `bench/fixtures/*.json` (public Shasta
genesis account) to 100k rows, no network. Locally, offline and network-built data gave the same picture (history
steps 3-30 ms main lag, engine 3-29 ms; `bench` all scenarios under 100 ms; the offline cold load is slower because
the stored items are built on first use).

`node bench/app.mjs --json` prints the steps as JSON, `--max-lag=<ms>` exits 1 when a history / insights step
exceeds it, `$GITHUB_STEP_SUMMARY` gets a markdown table, `BENCH_DATA` picks the data folder. The workflow uploads
`ci-out/` (`bench-main.txt`, `bench-app.json`) as the `bench-<os>` artifact.
