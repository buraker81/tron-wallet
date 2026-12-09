# 0043 — Network efficiency (provider requests)

Date: 2026-12-09. Status: baseline recorded, reductions below (W46).

## Problem

Keyless TronGrid mainnet allows ~3 requests/s and then suspends the caller for 5 s, so every request we do not need
shows up as waiting. Several tabs ask for the same data (balances, account resources, chain parameters, SR list), and
the node queue serializes everything, so a tab that looks idle can still be draining the previous tab's requests.

## Measuring

- `TRON_WALLET_DEBUG_REQUESTS=1` turns on a counter (`src/main/requestStats.ts`). Every node call (through the
  `tw()` provider wrapper) and every `checkedFetch` (history, prices, intel, nodes, NFTs) is counted by
  `host + endpoint name`; addresses, hashes, ids and API keys are replaced by `:x`, query strings are dropped. The
  counts live on `globalThis.__requestStats` in the main process (nothing is written to disk or logged).
- `npm run bench:requests` (after `npm run build`; `bench/requests.mjs`) drives the real Electron app on Shasta with
  scratch files and a throwaway key: startup, every tab (waits until the counter stops moving, so a tab is not
  charged for the previous one's queue), the send form (recipient + amount) and 15 s idle. It prints requests per
  step, compares with `bench/requests.budget.json` and exits 1 when a step exceeds budget + 20 % (+1) or the total
  exceeds budget + 20 %. `--update` records a new budget.

## Baseline (before any reduction)

Shasta, one key, `main` at 15047d6 + counter only. Total **226** requests for the walk.

| step | requests | main contributors |
|---|---|---|
| startup | 11 | getaccount x5, getReward x2 |
| stake group: delegate | 10 | getcandelegatedmaxsize x4, getchainparameters x2, delegated resource index / resource x2 each |
| stake group: rent | 91 | getBrokerage x60 (advisor -> SR rewards), getchainparameters x6, getaccount x6, getaccountresource x6 |
| stake group: vote | 11 | getchainparameters x2, getaccountresource x2, getblock x2, getsignweight x2 |
| tools: governance | 3 | |
| tools: messages | 1 | |
| history | 38 | v1 transactions x25, gettransactioninfobyid x7 |
| insights | 13 | getaccount x3, getchainparameters x2, getaccountresource x2, getcandelegatedmaxsize x2 |
| security: checkup | 37 | triggerconstantcontract x23, triggersmartcontract x11 |
| security: permissions | 4 | |
| send-trx recipient + amount | 7 | getaccount x2, getchainparameters, getaccountresource, getblock |
| other tabs, idle 15 s | 0 | |

## Decisions

1. **Provider-level request sharing** (`src/main/requestCache.ts`, hooked in the `tw()` provider wrapper in front of the
   rate-limit queue): an identical request (node + path + payload) that is in flight is shared by all callers; a fixed
   whitelist of read-only endpoints is also served from a short TTL cache. Nothing else is cached: builders
   (`create*`, `triggersmartcontract`), `getnowblock` / `getblock`, `getsignweight`, `gettransactionbyid`, broadcast.
   Results are cloned per caller, errors are never cached.

   | endpoint | TTL |
   |---|---|
   | getaccount, getaccountresource, getaccountnet, getReward, getcandelegatedmaxsize, delegated resource (index + v2), triggerconstantcontract, estimateenergy | 4 s (one block + margin) |
   | getchainparameters | 60 s |
   | listwitnesses, listproposals, getcontract | 30 s |
   | getBrokerage | 1 h (`srRewards(force)` bypasses) |

2. **Freshness rules.** Short-TTL entries are dropped when any `broadcast*` call goes through the provider (our own
   transactions, the sign-tx tab, the inbox) and when live mode sees a new block. `fresh()` (AsyncLocalStorage)
   bypasses the cache for reads: the whole signing pipeline (`execute`, `signTx`, `broadcastTx`), the contract tab's
   explicit read (`contractReadFresh`) and `srRewards(force)`. A read already in flight when a broadcast happens is
   not shared with callers that start after it.
3. **Internal contract checks** (`contractCheck`: approvals allowance / token metadata, blacklist) do not read the
   revert reason, which cost two extra requests per reverting call (builder + raw constant call) and was never shown.
   Token symbol / decimals of unlisted contracts are kept for the session (immutable).
4. **History sync reuse**: a sync that finished less than 5 s ago is returned as is, so opening history, insights and
   checkup in a row does not repeat the forward check (3 feeds). Concurrent syncs were already shared.
5. **No polling of a hidden window**: the 2 min balance refresh (live), 5 min prices and 10 min reminders use
   `visibleInterval`, which skips ticks while `document.hidden` and runs one when the window is visible again. Live
   block scanning is main-process and keeps running (alerts).
6. **Budget**: `bench/requests.budget.json` holds the post-reduction counts; `npm run bench:requests` exits 1 when a
   step exceeds budget + 20 % (+1) or the total (history backfill is its own bucket: it is a budgeted download whose
   pages land in whichever tab is open) exceeds budget + 20 %. Unit tests: `test/requestCache.test.ts`.

## Results

Same walk, Shasta, one key. Baseline total 226 included the history backfill (about 35 requests: pages, receipts,
analysis); after: 116 + 35 backfill = 151 (-33 %). Without the backfill: about 191 -> 116 (-39 %).
Served without a request in the walk: 51 (shared in flight or from the TTL cache).

| step | before | after |
|---|---|---|
| startup | 11 | 6 |
| delegate | 10 | 4 |
| rent (advisor: 60 brokerage reads, once per hour now) | 91 | 65 |
| vote | 11 | 7 |
| governance | 3 | 1 |
| checkup (blacklist / approvals reads) | 37 | 14 |
| insights | 13 | 9 (+ backfill pages) |
| permissions | 4 | 3 |
| send-trx recipient + amount | 7 | 5 |
| history, invoices, other tabs, idle 15 s | 38 / 0 | backfill bucket / 0 |

Not changed (needs a decision): the advisor reads brokerage of the top 60 SRs on first open (60 requests, ~20 s keyless
mainnet); halving it would change the vote optimizer's ranking inputs (ADR 0012).
