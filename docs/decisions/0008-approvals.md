# ADR 0008: token approvals center (W8)

Status: accepted (2026-12-09). Parent: ADR 0001, "W8 decisions".

## Problem
A TRC20 `approve(spender, amount)` lets a contract pull tokens from the account until the allowance is spent or set
to 0. Unlimited approvals to forgotten or malicious contracts are the usual way wallets are drained. The wallet already
flags new approvals in Insights; it cannot yet show what is still open or close it.

## Data sources
1. **History (chosen for discovery).** Every `approve` the address sent is a `TriggerSmartContract` tx in TronGrid's
   `/v1/accounts/{addr}/transactions`, whichever wallet signed it. `history.ts` already decodes selector `095ea7b3`
   into `HistoryItem.approval {spender, unlimited, amount}` with `tokenContract`. These rows are in the SQLite-backed
   account cache, so discovery costs no extra request.
2. **TRC20 `Approval` events (researched, not used).** TronGrid `/v1/contracts/{contract}/events` accepts only
   `event_name`, `block_number`, `min/max_timestamp`, `only_confirmed`, `order_by`, `fingerprint`, `limit`. There is
   no filter on indexed arguments (owner), so finding one owner's approvals would mean paging through every
   `Approval` event of a token (USDT: millions). Rejected. Approvals that do not appear as the account's own txs
   (permit-style, set by a contract on the account's behalf) are rare on TRON; the fallback for them is a manual
   "check a pair" field (token + spender) in the tab, whose result is shown like any other row.
3. **On-chain truth.** For each token/spender pair, `allowance(owner, spender)` (selector `dd62ed3e`) is read with a
   constant call through the existing `contractRead` (no fee, rate-limited through `tw()`). The history only says
   what was approved last; transfers consume allowance and later approves overwrite it, so the read decides what is
   shown. Pairs whose allowance is 0 are hidden (toggle "show revoked").

## Collecting pairs
`collectPairs(items)` (pure, `src/shared/approvals.ts`): successful (`result === 'SUCCESS'`) items with `approval`
and `tokenContract`, grouped by `token:spender`, keeping the newest approve (time, txid, amount, unlimited) and the
count. Failed approves are ignored. Extra manual pairs are merged in.

## Allowance read, caching
`approvals(address, extra?)` (main): pairs from the account cache, reads capped at 40 pairs (newest first) with
concurrency 3 (queue in `ratelimit.ts` paces them), result cached in memory for 60 s per
network+address+extras so tab switches do not repeat reads; a "refresh" button and every revoke bypass the cache.
A failed read gives `allowance: null` (shown "unknown", still revocable), never an error for the whole table.
Token symbol / decimals come from the token list when listed, else from `symbol()` / `decimals()` calls (best effort).
Spender facts: `getContract` (is a contract?) per distinct spender, labels from own keys and contacts.

## Risk labels (pure `classifyApproval`)
Flags per open allowance, risk = highest:
- `unlimited` (allowance or last approve >= 2^128): high.
- `not-contract`: spender is an ordinary account (a contract is the normal spender): high.
- `unknown-spender`: not an own key, not in contacts: medium.
- `stale`: last approve older than 90 days while allowance > 0: medium (low when the spender is known).
- `unlisted-token`: token not in the token list: low note.
Known spender (own key or contact) with a limited recent allowance: `ok`. Insights' approval anomaly rows get a
"manage" link to this tab.

## Revoke
`approve(spender, 0)` through the existing `contractCall` builder (so signing, permissions, multisig and fee estimate
come free), with a `review` (action contractCall, kind `call`, `to` = spender; shown on mainnet or when review is on)
and `runTx`. After a run the table is re-read with the cache bypassed. USDT on TRON is a standard TRC20 and accepts
`approve(spender, 0)`.
Energy for the call is about 15-30k; an estimate is shown with `<FeeEstimate>` semantics in the review.

## Bulk revoke
"revoke all risky" = rows with risk `high` (and `medium` after an explicit second tick), executed one tx at a time,
each through `runTx` (so each is reviewed on mainnet), with a visible counter, a stop button between txs, and an
automatic stop on the first failure or cancelled review. Never parallel (nonce-less, but TronGrid pacing and
multisig pending flow need order). A run never broadcasts anything the user did not see listed first.

## Out of scope
TRC721 / TRC1155 `setApprovalForAll`, TRC10 (no allowances), `increaseAllowance` / `permit` discovery, per-token
allowance history. Listed here so they are not forgotten.
