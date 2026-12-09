# 0038 Accounting export (W40)

Status: accepted, 2026-12-09. Roadmap: ADR 0001, phase 14.

## Goal

Per-account CSV of every transfer with the USD value at the time (daily close), fees in TRX and USD, a FIFO cost
basis with realized gain on outgoing transfers, and a per-token per-year summary. Mainnet only. Not tax advice.

## Price source (verified 2026-12-09, read-only requests, no key)

| Asset | Source | Request | Reach |
|---|---|---|---|
| TRX | Binance spot klines | `GET https://api.binance.com/api/v3/klines?symbol=TRXUSDT&interval=1d&startTime=..&limit=1000` (fallback host `data-api.binance.vision`) | full history since 2018-07-01 (first candle checked), 1000 days per call, weight 2 |
| TRC20 | CoinGecko public API | `GET /api/v3/coins/tron/contract/{contract}` -> coin id, then `GET /api/v3/coins/{id}/market_chart/range?vs_currency=usd&from=..&to=..` | last 365 days only (older ranges answer error 10012 "limited to the past 365 days") |
| TRC10 | none | | always empty |

Rejected:
- Tronscan API: `/api/token/price` answers 401 without a key; the existing price list (`prices.ts`) has only the current price.
- CoinGecko `/coins/{id}/history?date=`: one call per day and the same 365 day limit.
- Binance for TRC20 by symbol: a scam token can carry the symbol of a real asset; only the contract is a safe key.

Close time: the price of day D is the close at the end of D (00:00 UTC of D+1). Binance: `close` of the D candle
(candle closes 23:59:59.999 UTC). CoinGecko: ranges longer than 90 days return one point per day stamped 00:00 UTC; the
point of D+1 is used (the request always spans more than 90 days and the code picks exact-midnight points only). Today
(UTC) has no close yet: empty. The CSV header comment and the UI name this rule.

TRX is quoted in USDT and USDT is treated as 1 USD (Binance quotes have no USD pair). Stated in the CSV and the UI.
A TRC20 priced through CoinGecko is already USD. USDT itself uses CoinGecko data like any other token (not hard coded
to 1), so a depeg shows; older than 365 days it stays empty.

Missing prices stay empty, are counted, and are never guessed or interpolated. Rows without a price have empty USD
columns and a cost basis lot without a unit cost (gain empty when it is disposed, counted as "unknown basis").

## Privacy

Only a token identifier (`TRXUSDT`, a public token contract) and a date range leave the machine. No wallet address,
key id, amount, txid or label is ever part of a price request. The contract lookup tells the provider the wallet has
touched that token, nothing more. Requests carry no cookies and no api key. In offline mode nothing is fetched
(`assertOnline` inside `checkedFetch`) and the export uses cached prices only.

## Caching and limits

SQLite `price_days (key, day, usd, source, fetched_at)` in `cache.sqlite` (key `trx` or the contract, day `YYYY-MM-DD`
UTC), plus `price_coins (contract, coin_id)` (a null id is a known "no listing"). Found prices are final. A day the
source did not have is stored with `usd NULL` and retried after 7 days (an old day that was missing stays missing; a
fresh listing may fill). Only the missing days of a range are requested, in contiguous spans. Queues: key
`price:binance` (1 request/s) and `price:coingecko` (one request per 6 s, public limit is about 5 to 15 per minute),
both through `throttled` / `checkedFetch` with the existing 429 retry. Each export is bounded: at most 40 requests
(tokens beyond that stay unpriced with a warning).

## Accounting model

Pure code in `src/shared/accounting.ts`.
- Rows: every successful history item with a moved amount (TRX, TRC20, TRC10), amount signed from the account's side,
  USD value = amount x price of the day. Items without value (stake, vote, approvals...) get a row only when this
  account paid a fee; the fee is shown in TRX and in USD (TRX price of that day). Failed txs: fee only.
- Fees: only those paid by this account (`paidByMe`) count in totals; fees of incoming txs are shown per row as
  in the history CSV but not summed.
- Cost basis: FIFO per token over the whole cached history (not only the chosen range), so the opening lots of a year
  are correct. Incoming transfers create lots at the day price. Outgoing transfers consume lots; realized gain =
  proceeds (value at the day) - basis of the consumed lots. TRX fees consume TRX lots with no gain (the fee is
  reported as a cost, not as a disposal). Self transfers move nothing.
- Known gaps, stated in the export and UI: claimed staking rewards and unstaked TRX have no amount in the tx data, so
  they create no lots; a disposal larger than the known lots has an "unmatched" part (no basis, gain empty). An
  incomplete history cache (older rows not loaded) also causes unmatched amounts; the UI warns while the cache is
  not complete. Swaps through contracts that emit transfers are plain transfers here (no swap pairing).
- Summary per token per year: received, sent, fees USD, proceeds, basis, realized gain, with the missing price count.
  Years follow UTC.

## Output

CSV written by the main process through the save dialog (`writePrivate`, renderer never passes a path, ADR 0023/0032).
First lines are `#` comment lines (source, close rule, generated time, not tax advice) followed by the rows, then a
second block with the summary. Cells go through `csvCell` (formula guard). Because spreadsheets don't parse `#`
lines as metadata, two files would be cleaner: rows and summary are two files `...-transactions.csv` and
`...-summary.csv`, chosen by one save dialog (the name picked is the transactions file, the summary gets the sibling
name). The main process picks both names itself from the dialog result.

## UI

A panel "accounting export" in the history tab (it works on the same cached history and shares account and range
choice) under the existing toolbar: year or last 12 months, preview (counts, totals per token, missing prices,
unmatched, warnings), export button. Disabled with an explanation on shasta / nile (testnet tokens have no market
value). A "not tax advice" note is always visible.

## Tests

Pure: FIFO, partial lots, unmatched, missing price, year summary, fee handling (fixtures, `test/accounting.test.ts`).
Parsing of the two price formats (`test/priceHistory.test.ts`). Integration (read-only, skips if unreachable): one
historical TRX price for a fixed date (`test-int/prices.int.test.ts`).
