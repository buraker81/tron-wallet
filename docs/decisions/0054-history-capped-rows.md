# 0054: Capped history rows, frozen day sums, Tronscan day totals

Status: accepted (2026-12-17)

## Context

A watched exchange hot wallet has tens of millions of txs (one busy mainnet address: 41.9M, ~60k a day). The history
tab downloads every row, keeps it in SQLite and in the columnar index, and sums the range from the rows. On such an
address that can't finish: the database grows by hundreds of thousands of rows an hour, the index outgrows its memory
budget and the summary never gets computed. What the user reads there is the summary (fees, resources, deposits), not
millions of rows. Tronscan answers daily totals of any address from its own index in one request
(`api/account/analysis`: tx count, energy / bandwidth used and burned, daily balance), mainnet, Shasta and Nile.

## Decision

1. **Row cap.** At most `ROW_CAP` (100,000) rows per feed are kept. After a sync, when a feed holds more than
   `ROW_CAP` × 1.25, everything older than one common cutoff is deleted (rows, stored items, counts) for all feeds of
   the account. The cutoff is the start of a UTC day (the day holding the `ROW_CAP`-th newest row of the densest feed,
   never today), so every kept day is whole in every feed.
2. **Floor.** The cutoff is stored per feed (`sync.floor`). Backfill never reads below it; the feed status carries
   `floor`, the tab treats a feed at its floor like a complete one (no "load older", the follow loop only fetches new
   rows) and says from which day rows are kept.
3. **Frozen day sums.** Before deleting, the account's day sums (ADR 0053) are brought up to date, and the sums of
   days below the floor are kept when their rows go (also across a processing-context change, which drops only the
   days that still have rows). Range totals add the frozen days in range to the days summed from rows.
4. **Tronscan days.** When the range reaches past the oldest day the cache knows (`firstDay` in the query result: oldest
   frozen day sum or row) and the account isn't complete, the tab shows an "older days" panel from Tronscan's daily
   totals (IPC `chainDays`): tx count, energy and bandwidth used, TRX burned for them (bandwidth burned × the current
   bandwidth price, energy burned × the current energy price). The source and the pricing are shown. This sends the
   address to Tronscan, as the daily balance chart of the same tab already does.

## Consequences

- The cache of any address stays bounded (~3 × 100k rows); queries, anomalies and exports cover the kept days, totals
  cover the whole range.
- Deposit fees (paid by senders) exist only for days that had rows and receipts: Tronscan has no aggregate for them.
  Sampling receipts per day is left for later.
- Tronscan energy burned is priced at today's energy price (the price changed over the years): older days are an
  approximation, labelled as such.
