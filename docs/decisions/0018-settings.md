# 0018 Settings center and intel follow-ups (W18)

Status: accepted. Source: "W18 decisions" in 0001; follow-ups deferred in 0015.

## Settings modal

One modal (header button "settings", palette command "settings") that is a **view over existing storage**; no new
persistence format and no behaviour change:

| section | what | storage (unchanged) |
|---|---|---|
| review | review before signing (always on for mainnet) | `REVIEW_KEY` in localStorage |
| alerts | rules, quiet mode | `alerts` in localStorage, mirrored to main |
| privacy | public labels (Tronscan), USD prices | `publicLabels` (+ `intelConfigure`), new `prices` key (default on) |
| anomalies | thresholds | `anomalyParams` (same editor values, reset to defaults; full editor stays in insights) |
| appearance | theme | `theme` |
| offline | offline mode | main (`setOffline`) |

The header keeps network, node, offline, live, refresh, tokens / contacts / nodes and the new settings button. The
review toggle, alerts button and theme toggle move into the modal (the palette keeps "toggle theme").
Price display is the only new switch: off = no Tronscan price request and no USD figures (privacy).

## History labels

With `publicLabels` on and network mainnet, the history tab asks main (`historyLabels(addresses)`) for Tronscan tag
labels of the distinct counterparties on the current page that are not own keys or contacts. Budget: 30 distinct
addresses per page load, requested in chunks of 10; lookups reuse `intel.publicTags` (24 h cache, `throttled`
1 req/s). Cached answers are free, failures are silent. The label text is shown (plain text, capped by
`cleanTagText`) after the full-case short address; scam-level tags are shown with the warning colour.

## Blacklisted senders

After each history sync, `enrichBlacklist` takes distinct senders of incoming USDT (newest first, own keys excluded)
and calls `isBlackListed` through the configured node (same path as the recipient check), at most 50 uncached
senders per sync; results are cached 24 h (in memory, shared with `blacklistStatus`). Anomaly rule `blacklisted-sender`
(high) is appended to `shared/anomaly.ts`: `AnomalyContext.blacklisted` (optional list) names the senders; the rule
stays pure. Testnet USDT without the method answers `unsupported` and yields no flag.

## Out of scope

Persisting labels / blacklist results in SQLite; blacklist check for non-USDT tokens.
