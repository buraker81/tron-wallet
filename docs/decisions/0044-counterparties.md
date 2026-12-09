# 0044 — Counterparties view (insights)

Date: 2026-12-09. Status: decided, built (W47).

## Problem

The insights tab says what looks odd and what could be cheaper, but not *who* the account deals with: which
addresses receive or send the most, how much in which token, what it cost in fees, since when. Today that means
scrolling the history and searching by hand.

## Decision

1. **Pure aggregation over the W45 columns** (`counterpartiesSteps` in `src/shared/historyColumns.ts`), one sliced
   pass over the merged view (newest first, stops at the range start). Same row model as `totalsAcc`: the merged row
   gives the fee (`paidByMe`), the overlaid token row gives counterparty, direction, sign, token and value, so a
   contract-call + TRC20 transfer is one tx with the real recipient.
2. **Per counterparty**: tx count (in / out), volume in and out per token (TRX, USDT and any other token, keyed by
   contract / TRC10 id with unit), fees paid by this account on txs with it (TRX), first and last seen. Only
   direction `in` / `out` rows with a counterparty other than the account itself; volume counts successful txs only
   (like the history totals), the count includes failed ones.
3. **Ranges** 30d / 90d / 1y / all (`days` 0 = all). **Sort** by tx count, TRX volume or USDT volume (in + out):
   volumes of different tokens are not comparable and prices exist on mainnet only, so there is no mixed "value"
   sort. The result is the top `limit` (default 25, max 100) plus the number of distinct counterparties.
4. **IPC** `counterparties(address, {days, by, limit})` in the main process, from the local cache only, no network
   (`known: false` when nothing was synced). Schema in `ipcSchema.ts`, preload channel, mock.
5. **Labels** are resolved in the renderer with the existing `buildLabels` (own key > contact > watch-only > tag, ADR
   0032): keys and contacts from the app state; Tronscan tags only through the existing `historyLabels` call, i.e.
   only when the public-labels option is on, on mainnet, and within its budget. No new network calls. A watch-only
   address is labelled "watch-only", never trusted as own.
6. **UI**: a "counterparties" section in insights (Section primitive, ADR 0036): range and sort segmented controls,
   a table with label, short address (`Addr`, full address in the tooltip), tx count, in / out bars (width relative to
   the largest in the table, text values beside them), per-token flows, fees, first / last seen, and a "filter
   history" action that opens the history tab with the search box set to the full address.
7. **Performance**: typed arrays per counterparty id for count, TRX / USDT volume, fees and first / last; a sparse map
   only for other tokens. Target < 20 ms on the 100k-row bench account (`npm run bench` scenario), no block > 50 ms.

## Not in scope

Per-counterparty charts, notes on a counterparty (use contacts), USD valuation, grouping of lookalike addresses
(the anomaly rules already flag them).
