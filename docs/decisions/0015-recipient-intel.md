# 0015 Recipient intelligence (W15)

Status: accepted. Source: decisions in 0001 ("W15 decisions"); research below (2026-12-09).

## Data sources

1. **USDT blacklist, on chain (always on, no third party).** Mainnet USDT `TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`:
   the ABI read with `wallet/getcontract` has `isBlackListed(address) view returns (bool)` and
   `getBlackListStatus(address _maker) view returns (bool)` (plus `addBlackList`, `removeBlackList`,
   `destroyBlackFunds`, events `AddedBlackList` ...). We use `isBlackListed` through the existing constant-call path
   (`contractRead`), the same node the wallet already talks to, so no new party sees the address. Other TRC20s (and
   the Shasta / Nile test USDT) may lack the method: the call reverts or is empty and the result is `unsupported`
   (no finding). Only the recipient of a TRC20 `token` send is checked.
2. **Tronscan account tags (optional, mainnet only).** `GET https://apilist.tronscanapi.com/api/account/tag?address=<T...>`
   works keyless (HTTP 200, `access-control-allow-origin: *`; checked 2026-12-09). Shape:
   `{ blueTag, greyTag, redTag, publicTag, chainTags: {...} }`, e.g. `publicTag: "Binance-Cold 1"`. Contracts answer
   `{ msg: "Contracts are not supported yet.", code: "1000" }` (treated as no tag). Same shape as the Tronscan MCP
   tool `getAccountTag`. Colour meaning (Tronscan UI convention): red = reported scam / phishing / blacklisted,
   grey = suspicious / unverified, blue = verified project, public = plain label.
3. **Tronscan contract facts (optional, mainnet only).** `GET .../api/contract?contract=<T...>` (keyless, 200):
   `data[0] = { name, verify_status (2 = verified), is_proxy, redTag, greyTag, blueTag, publicTag, feedbackRisk,
   date_created }` (same as MCP `getContractDetail`). Without the setting the contract facts stay on chain only
   (`unverified` is not claimed: we say "no public verification info checked").
4. `accountv2` and other account endpoints return 401 without a key: not used.

Rate limits: the Tronscan docs (https://docs.tronscan.org/, API key section) were not fetchable by the agent (HTTP
403 for automated clients), so no published keyless limit is cited. The wallet treats the host like `prices.ts`:
`throttled('intel:tronscan', { concurrency: 1, minIntervalMs: 1000 })`, so at most one request per second, failures
are quiet (no finding, "label lookup failed" is not a finding), HTTP 429 is retried by `ratelimit.ts`.

Sources: https://docs.tronscan.org/ (account tag / contract endpoints), https://apilist.tronscanapi.com/api/account/tag,
https://apilist.tronscanapi.com/api/contract, on-chain ABI of TR7NHq... via `wallet/getcontract`.

## Privacy

- The on-chain check goes to the configured node only (already trusted with the tx).
- Tronscan lookups send the **recipient address** (and IP) to a third party. Setting `publicLabels`, **default off**,
  stored in localStorage and mirrored to main with `intelConfigure({ publicLabels })` (same pattern as alerts).
  Lookups happen only on mainnet and only for the address typed as recipient. Toggle in the contacts modal /
  command palette is not needed: a checkbox in the recipient guard footer ("look up public labels (sends the address
  to tronscan)") flips it. Documented trade-off.

## Caching

In-memory map `network:address -> { at, value }`, TTL 24 h (tags) for labels and contract facts; blacklist status 5 min
(it can change and is free). Errors are not cached. No sqlite table (not worth the migration).

## Findings

| rule | severity | confirm tick | when |
|---|---|---|---|
| `blacklist` | high | yes | `isBlackListed(recipient)` is true for a TRC20 send |
| `tag` (scam) | high | yes | redTag non-empty, or a tag / label matching scam / phishing / fraud / hack / blacklist |
| `tag` (caution) | medium | no | greyTag non-empty |
| `tag` (label) | info | no | blueTag / publicTag: "labelled on tronscan: Binance-Cold 1" |
| `contract` info | info | no | verified contract name, or "contract not verified on tronscan" (low) |

Public tag text is untrusted third-party data: shown as plain text, length capped, never interpreted.

## Out of scope / deferred

- Flagging incoming USDT from blacklisted senders in history / anomalies: needs one constant call per distinct
  sender; the anomaly rules are pure and run over the whole history. Left out until a bounded design exists.
- Labels in history rows (Tronscan lookups per counterparty would exceed a sane request budget).

## Tests

Pure rules and tag classification in `src/shared/recipientIntel.ts` (`test/recipientIntel.test.ts`). Shasta
integration: `isBlackListed` on the Shasta USDT returns a boolean or `unsupported`.
