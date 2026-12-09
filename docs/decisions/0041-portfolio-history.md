# 0041 Portfolio over time (W44)

Status: accepted, 2026-12-09. Roadmap: ADR 0001, phase 16. Builds on ADR 0038 (price cache).

## Goal

Total USD value per UTC day of the signable accounts on mainnet, for 30 d / 90 d / 1 y, with a per-asset breakdown
(start, end, change, share of the change). Mainnet only: testnet tokens have no market value, the view says so.

## Data sources per asset

| Asset | Amount per day | Price per day |
|---|---|---|
| TRX | Tronscan account analysis (`/api/account/analysis`, type 0) through `balanceHistoryCached` (daily, cached). This request **sends the address to Tronscan**, exactly as history v2 already does; the UI says so next to the range buttons. | `price_days` key `trx` (Binance, ADR 0038) |
| TRC20 (listed tokens with a non-zero balance or cached transfers) | Rebuilt backwards: balance at the end of day D = current balance - sum of signed cached transfers after D. Exact when the cache holds every transfer after D (always true once the backfill is complete; otherwise for days at or after the oldest cached transfer). Days before that are **approximate** and marked so. Needs a synced history; without one the token is reported as "not synced". | `price_days` key = contract (CoinGecko, last 365 days only) |
| TRC10 | not valued (no price source); listed as excluded | none |

Staked TRX: the TRX series is the Tronscan figure. Whether Tronscan counts frozen / delegated TRX was not verified
against a funded account; the UI states that staked TRX is included only as far as Tronscan counts it.

## Rules

- Missing price on a day for an asset that has a price on other days: that day of the **total** is a gap (the line
  breaks), never interpolated or carried forward. An asset with no price on any day of the range is excluded from the
  total and listed as unpriced. A day without an amount (Tronscan skipped it) is a gap too.
- The day in progress has no close: it uses the current Tronscan price list (`prices.ts`, token + nothing else) and is
  flagged "live". If that price is missing it is a gap.
- Period change: first to last day where the total exists; per asset the same two days; the share of the change is the
  asset's change divided by the total change (empty when the total change is 0).
- Approximate days (any asset reconstructed before the oldest cached transfer) are drawn dashed and listed in a note.
- Watch-only keys are excluded by default (a watch-only address can be anyone's: ADR "watch-only is not trust").
  A labelled toggle includes them; the chart title then says "incl. watch-only".

## Privacy

Price requests carry token identifiers and dates only (ADR 0038). Addresses go to Tronscan (daily TRX balance) like in
history v2. Offline mode: cached data only.

## Implementation

- `src/shared/portfolioHistory.ts` (new, next to portfolio.ts which holds the current-value math): `buildPortfolioSeries` and helpers, pure, tested in `test/portfolioHistory.test.ts`.
- `src/main/portfolio.ts`: per account: `balances`, `balanceHistoryCached`, `historyAll` (cached, no network), TRC20
  reconstruction in slices (`chunked`), prices via `loadPrices` (queue + cache), accounts summed per asset. Result cached
  in memory for 10 min per (accounts, range, toggle). IPC `portfolioHistory(range, includeWatch)` with a schema.
- UI: section "portfolio over time" in the insights tab (insights already holds the wallet-wide analysis views; the
  header total only shows the live value). Hand-written SVG line chart, hover crosshair + tooltip, per-asset table.

## Tests

Pure series math (gaps, approximate, live day, change, contribution, unpriced asset) with fixtures. Reconstruction
helper tested in the same file. No integration test: mainnet needs a real address and the suite has none; the Shasta
genesis account is a testnet (the view refuses it).
