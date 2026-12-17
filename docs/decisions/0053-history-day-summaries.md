# 0053 History day summaries in SQLite

Status: accepted (2026-12-17). Builds on ADR 0042 (columnar index), 0043 (request cache), 0047 (history engine process).

## Problem

The history tab's totals (fees burned, resources used, deposits / fees burned by senders, flows, fee chart, kind
counts) were computed from scratch on every query: one pass over every row in range, building a string per incoming
row for the per-sender breakdown. Queries run on every page change and every ~5 s while a sync adds rows, and the
panels showed zeros until the account's index was loaded (seconds on a big account). The SQLite cache only held raw
rows and processed items, never results.

## Decisions (user, 2026-12-17: "compute less, write as much as possible to the DB and read it from there")

1. **One summary per UTC day** of the merged view (`DaySum` in `shared/historyColumns.ts`): totals without the
   finished incoming lists, every sender / asset of the day (`IncomingParts`), kind counts, fee bucket values. Stored
   as JSON in `day_sums (network, address, day, ctx, data)` in `cache.sqlite`.
2. **Unfiltered queries read the summaries** (`rangeFromDays` in `historyEngine.ts`): whole days as stored, the
   oldest day of the range summed for its part inside it, added together by `combineDays`. Filtered queries still scan
   (filters can't be pre-aggregated). `windowTotals` (advisor) uses the summaries too.
3. **Only changed days are summed.** Each summary carries a fingerprint (merged rows, overlays, rows with a receipt,
   sum of times). When the index changes, one cheap pass (typed arrays, no strings) compares every day; new or
   changed days are summed again and written. This also catches rows the sync stored while the account wasn't loaded
   and receipts read meanwhile. The fingerprint is taken before summing, so a receipt patched mid-way forces a redo.
4. **Valid for one processing context**: `ctx` = hash of the items' processing contexts + `DAY_SUM_SCHEMA` (bump it
   when `daySumSteps` output changes). Rows of another ctx are deleted on load; no ctx known = memory only.
5. **Before the index loads** the renderer asks `historySummary(address, days)` (IPC): whole days in range straight
   from `day_sums`, no check against the rows, so the panels show the last known numbers at once and are replaced by
   the query result. Only for the initial unfiltered view; `undefined` once the index is loaded.
6. Sums of floats are added in another order than the full scan: results equal it up to rounding (tested to 6
   decimals in `test/historyColumns.test.ts`).
