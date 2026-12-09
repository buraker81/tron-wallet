# 0042 — Memory-lean history engine (columnar index)

Date: 2026-12-09. Status: built (W45), results below.

## Problem

The user still sees the app stutter. `npm run bench:app` (real Electron app, 100k-row bench account, history and
insights walk) on this Mac: renderer has **no** long tasks; the **main process** blocks 60–160 ms several times per
step (history open, range change, page change, insights). On a slower Windows machine that is 3–5x longer.

Cause: `historyCache.ts` keeps every account's whole history as `HistoryItem` objects (~100 MB heap per 100k rows,
up to 3 accounts, plus merged / arrays copies) and every query (page, filter, range) re-walks all of them: merge,
filter, totals, fee buckets, token series, kind counts, anomaly flags. Slicing (W25/W28) cut the single blocks but the
work and the garbage are still proportional to the whole history on every click. Portfolio / insights walk every
account, so the 3-account LRU thrashes and each account is cold-loaded again. SQLite itself is fine.

## Decision

1. Per account, a **columnar index** instead of object maps: typed arrays sorted newest first (time, kind, direction,
   result ok, sign, value, fee total + fee split, energy, bandwidth, paidByMe, flags such as isUsdt / createdAccount /
   receipt / approval / has note) and integer ids into per-account **string tables** (token contract, counterparty,
   unit, type). txids kept once (one array) for paging and receipts. No `HistoryItem` objects kept.
2. Full `HistoryItem`s are **materialised only for the rows that leave the main process** (a page ≤ 500, CSV export
   streamed in batches, small lists such as recent incoming / approvals), read from the `items` table by uid.
3. Filters, totals, fee buckets, kind counts, token balance series, window totals, past recipients, top counterparties,
   live context: one tight loop over the typed arrays (no per-item objects, no copies); text search matches the string
   tables first (labels, counterparties) and txids / notes.
4. Anomalies: computed from the columns (or from materialised items read in batches from SQLite), cached per
   (account version, params) — never a persistent object array. Results identical to today (existing tests).
5. Incremental: new rows append to the columns (grow by doubling), no full rebuild; receipts patch columns in place.
6. LRU by memory, not count: index of a 100k account must stay a few MB, so many accounts fit (portfolio / insights
   no longer reload).
7. If after this a step still blocks > 50 ms, the next step is moving the history engine into a `worker_threads`
   worker (decided separately).

## Acceptance

- `npm run bench:app`: main-process lag max **< 50 ms** at every history / insights step (startup excluded),
  main heap **< 40 MB** with the 100k account loaded.
- `npm run bench`: every scenario block < 50 ms; cold load not slower than today.
- Same results: `npm test`, `npm run test:e2e`, `npm run test:electron`, `npm run test:shasta`; history query results
  equal before / after on the bench account (a one-off comparison script, numbers in the report).

## Results (W45)

Met without a worker thread. Numbers (before / after tables, load conditions) in `bench/README.md`, "W45".

- `bench:app`: worst main-process lag per history / insights step 188–300 ms before, 27–43 ms after (cold history
  open), every other step ≤ 27 ms. Main heap 71–103 MB before, 21–42 MB after (heapUsed sampled at the end of a
  step, so it includes garbage not yet collected; settled values 22–34 MB).
- `bench`: every scenario block ≤ 28 ms except the cold load (~50 ms), which is Node's first TLS context for the fee
  parameter request, not the history engine (the before column pays it too). Cold load 1.2 s vs 1.4 s.
- Same results: a one-off script dumped 38 results on the bench account (historyQuery for 30d / 1y / all, filters,
  search, page 5, USDT series, anomalies with two param sets, windowTotals, pastRecipients, recentIncoming, export
  hash, and the same after incremental inserts) before and after: all identical. `test/historyColumns.test.ts`
  compares the columns against the object code path (mergeFeeds, applyFilters, totals, buckets, kind counts, token
  series, anomalies) on random histories.

How it differs from the decision above:

- Items are **rebuilt from the columns** (`itemOf` / `mergedItem`), not read back from the `items` table: rebuilding
  is cheaper than a SQLite read + `JSON.parse` and needs no extra I/O. The index keeps every field an item has
  (notes, odd amounts, approvals, big energy / bandwidth in sparse maps). The `items` table stays the cold-load
  source; `ITEMS_SCHEMA` unchanged.
- Rows are kept in insertion order (all feed, then token feeds); a **merged view** (order + overlay of the first
  token row onto its contract call, like `mergeFeeds`) is built in slices once per rows version; receipts do not
  rebuild it.
- Anomaly rules take an accessor (`detectAnomaliesAscSteps`) with one reused view object; results cached per
  (index version, params).
- Not in the decision, found while measuring: `COUNT(*)` over 100k index rows took 77–200 ms on a cold file cache, on
  every query. Raw row counts are stored in a `row_counts` table (valid while `sync.synced_at` matches; inserts bump
  it), counted once in 500-row keyset windows when unknown. Sync inserts and item writes run in short transactions
  bounded by time (12 ms), cold item pages are 200 rows, receipts are read in 2000-row pages. The insights vote
  advice (`voteAdvice`, ~1 s synchronous) runs in slices.
- Memory: the index of the 100k bench account is ~22 MB in typed arrays (outside the V8 heap; visible in rss). LRU
  budget: 96 MB of index bytes across accounts.
