# 0026: stored processed history items (W28)

Status: accepted

## Context

A cold load of a 100k-row account (first query after the app opens the account) reads every raw TronGrid row,
`JSON.parse`s it and runs `processRows` (fee split, address conversion, token lookup). Sliced work keeps the event
loop free, but the total is still 3-5 s. Separately, `historyAnomalies` sends every anomaly of the range to the
renderer although the Insights table shows at most 300.

## Decision

Table `items` (same key as `rows`) holds the output of `processRows` as JSON:

```
items (network, address, feed, uid, item TEXT, PRIMARY KEY (network, address, feed, uid)) WITHOUT ROWID
items_meta (network, address, feed, schema INTEGER, ctx TEXT, PRIMARY KEY (network, address, feed))
```

- **Receipts are not stored in `items`.** They are applied in memory after loading (as now, from the `receipts`
  table), so a receipt arriving never touches stored items.
- **Schema version**: constant `ITEMS_SCHEMA` (bumped whenever `HistoryItem` or the processing rules change). A
  meta row with another schema is treated as empty: the feed's stored items are deleted and rebuilt.
- **Context key `ctx`**: hash of every external input of `processRows`: network, the token list of that network
  (address, type, symbol, decimals; used for TRC10 symbols and the TRC20 fallback) and, for the `all` feed, the
  chain fee parameters (fee split). A different `ctx` invalidates the feed the same way. If the fee parameters
  cannot be read (offline, nothing cached) the context is unknown: stored items are used as they are and nothing is
  written, so default values never get stored.
- **Cold load** per feed: validate meta, read stored items in keyset pages, then compare `COUNT(*)` of `rows` with
  the number of items loaded; only when rows are missing items an anti-join picks the unprocessed rows, which are
  processed in slices and written back (one transaction per slice). The first load after the upgrade therefore does
  the old work once.
- **Incremental**: rows inserted by sync are processed by `addToAccount` (already the case) and written to `items`
  when the account's context is still the one it was loaded with. Otherwise they stay unstored and the next cold
  load finds them with the count check.
- `clearHistory` deletes `items` and `items_meta` too. Raw rows stay the source of truth: the store can always be
  dropped and rebuilt.
- **Anomalies API**: `historyAnomalies` returns `{ items, counts, total }`; `items` are the newest 300 per severity
  (Insights filters by severity and shows 300), `counts` per severity and `total` cover the whole range.

## Consequences

- Cold load skips raw parsing and `processRows`; remaining cost is `JSON.parse` of the stored items and the merge.
- Extra disk (about the size of the processed items, roughly half of `rows`).
- A test checks that the stored path equals the fresh `processRows` path for a fixture account, and that schema /
  context changes rebuild.
