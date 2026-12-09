# 0006 — Live alerts with desktop notifications, portfolio USD values (W6)

Status: accepted (2026-12-09). Parent: `0001-wallet-flows-roadmap.md`, section W6.

## Live alerts

### What is evaluated

Live mode (`live.ts`) already produces a `LiveActivity` per tx touching a watched address. Each hit goes through
`checkLiveActivity(item, ctx)` in `src/shared/liveAlerts.ts` (pure) before it is sent to the renderer. Rules reuse the
helpers and thresholds of `anomaly.ts` (`isLookalike`, `DEFAULT_ANOMALY_PARAMS`, rule labels); the full-history
detector is **not** re-run per block.

| Rule | Live check | Severity |
|---|---|---|
| `poisoning` | counterparty is a lookalike (first 3 / last 4) of an own address, contact or past recipient, and is not one of them | high |
| `zero-value` | token transfer of amount 0 where the watched address is a party but did not start the tx | high |
| `dust` | incoming TRX < 1 or token < 0.1 from an address that is not own / contact / past recipient (needs a synced history, else skipped) | low |
| `large-out` | outgoing amount >= `largeMin` and > 5x the median of earlier sends of the same unit (median from the cache, needs >= 5 sends) | medium, high to a new address |
| `sweep` | outgoing amount >= 90% of an amount that arrived on the same address in the last 120 s (in-memory arrivals), to a non-own non-contact address | high |
| `external-out` (new) | the watched address started the tx (`owner`), the tx moves value or changes permissions, and **this app did not broadcast it** (txid not in the in-memory set of txids sent by this process) = possible compromise or another wallet using the key | high |

Not live: `fake-token` (needs symbol metadata of an unlisted contract, a chain read per hit: the history anomalies
view still reports it), `burst`, `odd-hour`, `high-fee`, `failed-fee`, `approve` (history-only).

`LiveActivity` gets three optional fields filled by the block scan: `owner` (tx initiator), `tokenContract`, `zero`
(a decoded TRC20 amount that is exactly 0, also for unlisted tokens).

### Context without re-running history

`historyCache.liveContext(address)` reads the account's cached rows (no network): set of past recipients, median
outgoing amount + count per unit, `known` (was anything synced). `live.ts` keeps it per address for 60 s and refreshes
lazily on the next hit. Own addresses come from `listKeys()`, contacts from `contacts.ts`. The cost per block is zero
for blocks without a hit; per hit it is one lookup in a map.

### Dedupe and batching

- Key `${txid}:${address}:${rule}`; main keeps the last 2000 keys, the same tx seen twice (gap refill) alerts once.
- One OS notification per alert; more than 3 alerts in one tick collapse into one summary notification.

### Notifications

Electron `Notification` (main process; `Notification.isSupported()` checked; Electron ^45). Click handler focuses /
restores the window and sends `live-alert-open {address, txid}`; the renderer selects the address and opens the
`history` tab (the flagged tx is in the flag list there). When the window is focused only `high` alerts raise an OS
notification (the log line is already visible); unfocused: all enabled alerts. On macOS the app must be allowed to
notify in System Settings; an ad-hoc signed build has not been verified to prompt (open item).

The renderer always gets IPC event `live-alert` (the alert + the activity) and logs a line `alert <severity> <rule>
<message>`, regardless of quiet mode.

### Settings

Stored in renderer `localStorage` key `alerts` (like theme / live): `{ rules: Record<LiveAlertRule, boolean>, quiet:
boolean }`. Pushed to main with IPC `alertsConfigure` at startup and on every change; main holds it in memory only
(nothing persisted in main, no new file). Defaults: all rules on, quiet off. Quiet mode = alerts are still evaluated
and logged, but no OS notification. A disabled rule is neither logged nor notified. UI: small modal from the header
(`alerts`), per-rule toggles with the hint text from `ANOMALY_RULES`.

## Portfolio

### Price source (researched 2026-12-09)

Chosen: **Tronscan** `GET https://apilist.tronscanapi.com/api/getAssetWithPriceList`, no key. One call returns the
priced assets (188 at the time, 41 KB): `{id, abbr, type, priceInUsd}` where `id` is `_` for TRX, the contract for
TRC20, the id for TRC10; includes USDT. Edge cache `s-maxage=120`. Alternatives checked:

- Tronscan `/api/token/price?token=trx`: works keyless but only for the TRX symbol; with a contract it answers 401.
  `/api/token_trc20?contract=` works but prices are empty for many tokens and it is one call per token.
- CoinGecko `simple/token_price/tron?contract_addresses=...&vs_currencies=usd`: works keyless (USDT 0.9995) but the
  public tier is limited to a few calls per minute, needs attribution, and is per-token-list. Kept as a documented
  fallback, not implemented (no price is better than a second, unreviewed source).
- Tronscan documents an API key (TRON-PRO-API-KEY) for higher limits; keyless limits are not published, so the
  design assumes <= 1 request per 5 min and a floor of 1 req/s.

### Behaviour

- `src/main/prices.ts`: `getPrices(network)` returns `{ network, prices: Record<id, number>, time, stale, error? }`,
  `id` = `_` (TRX), TRC20 contract, TRC10 id. Mainnet only; shasta / nile return `{ prices: {}, unsupported: true }`
  without a request ("no market value").
- Cache in memory, TTL 5 min, shared by all callers; concurrent calls share one in-flight promise.
- Requests go through `throttled('price:tronscan', {concurrency: 1, minIntervalMs: 1000}, ...)` with
  `checkedFetch` (its own queue key: never competes with the TronGrid host queue).
- Failure: keep the last good prices and mark `stale: true` with the error text; no cache yet -> `prices: {}` and the
  error. UI shows values only for assets that have a price; **a missing price means no value, never 0 or a guess**.
  A stale cache older than 1 h is dropped.
- UI: balances panel shows a USD column per row (TRX and listed tokens), a total per address (sum of priced rows,
  with "n assets unpriced" when some are missing), and a wallet total in the address list header. The total counts
  liquid balances only (TRX + listed tokens), not staked / unstaking TRX (documented in a tooltip). Refreshed when
  balances refresh (cache makes this cheap) and every 5 min.
- Values are display only: nothing in signing, estimates or alerts depends on a price.
