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
