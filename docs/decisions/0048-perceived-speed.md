# 0048 — Perceived speed (last-known state, request priority)

Date: 2026-12-09. Status: decided (W52, phase 20 of ADR 0001).

## Problem

Nothing blocks (main process and renderer steps are <= 20 ms), the app waits. Keyless mainnet TronGrid allows about
3 requests/s. A wallet with 20 accounts and USDT needs 3 requests per balance (account, resources, USDT call): 60
requests, about 20 s, and every request is served in arrival order. After startup, a network switch or an account
switch the user stares at empty cards, and the selected account can be the last one in the queue.

## Decisions

### 1. Last-known state cache (display only)

- File `state-cache.json` next to `keys.json` (`stateCachePath()`, env override `STATE_CACHE_FILE`), git-ignored,
  written atomically (tmp + rename), debounced (2 s) and flushed on quit. Never read in a path that decides anything.
- Contents, per network (`shasta` / `nile` / `mainnet`): `balances[address] = { at, value: Balances }` (public chain
  data only: balances, resources, votes, delegations; no keys, no labels, no history), `srs = { at, value: SR[] }`,
  `prices = { at, value: Record<id, usd> }` (mainnet only). `at` is the epoch ms of the successful fresh read.
- Written after every successful read by `tron.balances` / `tron.listSRs` / the price fetch (so every consumer keeps it
  warm), and only for addresses this wallet lists (`listKeys()`, watch-only included): a typed recipient is never
  stored. Failed reads never overwrite an entry.
- Bounded: at most 200 addresses per network (oldest `at` dropped first), 300 SRs, 500 prices; an entry whose
  version / shape does not match is ignored; a corrupt file is treated as empty. Entries older than 30 days are dropped
  on load. A stale file can never be worse than an empty screen, because the marker (below) says what it is.
- Read through one IPC channel, `stateCache()`, which returns the current network's slice. Offline mode keeps working
  (a file read, no node access). Forgetting: deleting the file is safe; vault wipe / restore does not need to touch it
  (public data), but `File > Open data folder` shows it next to the others.

### 2. Which reads may use it, which stay fresh

May show cached values (display only, until the refresh lands): account cards / list balances, the wallet total,
resources (energy / bandwidth) and staked / delegated figures in the stake, delegate and rent tabs, the SR list in the
vote tab, prices (portfolio value, marked stale).

Stay fresh, never fed from the cache: the signing pipeline (`execute`, `signTx`, `broadcastTx`, multisig), review
modal inputs, fee estimates (`estimateTx`), spending policies, recipient safety checks, recurring payments, batch
checks, `fresh()` reads, cold signing, insights advisor inputs. These call `tron.*` / `tw()` directly: the cache is a
separate module that only `stateCache()` (IPC) and the writer hooks touch, and a unit test greps the signing, estimate
and policy modules for any import of it. The renderer forms still show the in-memory balance as before; while that value
is cached rather than refreshed the marker says so, and the account being worked on is refreshed first (below).

### 3. Staleness marker

A small muted line in the header next to `refresh` (lowercase chrome, ADR 0036 spacing vars, plain text, no colour
alone, no live region so screen readers are not interrupted):

- `updating…` while any visible value is still cached and a refresh is running;
- `saved 2 min ago` when values are from the cache and no refresh is running (offline, failed): age of the oldest
  displayed value, shown as `Ns / N min / N h / N d`;
- `updated 12 s ago` once everything shown was read in this session; it ticks every 30 s.

The marker describes the selected account's value (the one forms use); the account list rows of accounts that are
still cached carry a `title` ("saved 2 min ago"). A refresh error keeps the cached value and the existing per-account
error. Network switch: the new network's cache slice replaces the screen at once instead of an empty one.

### 4. Request priority in the per-host queue

`ratelimit.ts` queues keep three FIFO classes per host:

| class | callers |
|---|---|
| `high` | the selected account's balance refresh (startup, account switch, refresh button, after a transaction), everything inside a user action: tx builders and sending, review, estimate, sign / broadcast, permission and recipient checks |
| `normal` (default) | data of the visible tab (SR list, delegations, contract reads, history page the user opened), live scans |
| `low` | other accounts' balances, prices, history backfill / sync, node check, reminders, checkup, NFT and intel lookups |

Priority travels in an `AsyncLocalStorage` (`withPriority(p, fn)`, like `fresh()`), so provider-level callers do not
change signature and results are identical. The IPC layer sets it from the channel (table in `index.ts`) and the
`balances` channel takes an optional third argument `priority` (`high | normal | low`) from the renderer. A retry
keeps its class. Starvation guard: after `STARVE_EVERY` (6) consecutive grants to a higher class, one waiting request
of the oldest lower class is served, and any request waiting longer than `MAX_WAIT_MS` (8 s) is served next regardless
of class, so `low` always progresses. Rate-limit pauses and spacing are unchanged; the policy of a node is untouched.

The renderer refresh orders work as: selected account (`high`) first, then other accounts (`low`), then prices
(`low`, after idle). On account switch, a selected balance older than 30 s is refreshed at `high`.

### 5. Measurement plan

`test/priorityQueue.test.ts`, fake timers + a fake 3 req/s host (`concurrency 1`, `minIntervalMs 333`), 20 accounts x 3
requests, selected account is the 15th:
- before (all `normal`, FIFO): time until the selected account's last request finished;
- after (selected `high`, others `low`): same, and time until every account shows a value (with the cache: 0).
`bench/perceived.mjs` runs the same simulation against the real `ratelimit.ts` outside vitest and prints the numbers
(no network, no Electron); the numbers go into the commit message / hand-off. Target: selected fresh in about 2 s.
Real Electron checks stay in `npm run test:electron` (schema accepts the new channel and argument).

## Consequences

- One more git-ignored data file; public data only, deletable.
- The cached value can be wrong by minutes, so every place showing it also shows that it is not fresh, and nothing
  that signs or decides reads it.
- `Promise.all` over every account in `refresh` stays (the queue orders it); only the priority argument is new.
