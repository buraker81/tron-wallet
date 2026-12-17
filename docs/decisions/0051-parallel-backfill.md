# 0051: Parallel history backfill in time windows

Status: accepted (2026-12-15)

## Context

Sync time is network time: writing a 200-row page to SQLite takes ~3 ms, fetching it ~600 ms (Shasta). Pages of one
feed are chained by a fingerprint, so they can only be read one after another: 5,000 rows = 25 round trips. Running the
feeds side by side doesn't help an account whose rows are mostly in one feed. A message broker or a write buffer
would not help either: the app is one process tree on one machine and the writes are not the slow part.

## Decision

- Backfill runs in rounds. The first page gives the time one page covers; each later round reads up to 4 adjacent time
  windows (`min_timestamp` / `max_timestamp`) of ~3 pages side by side (`shared/backfill.ts`).
- The last window has no lower bound. Only reading it to its end marks the feed complete, so a wrong density estimate
  can cost requests but never rows. A window much denser than estimated is cut off and the next round starts there.
- `oldest` only moves to the end of the **prefix stored without a hole** (finished windows from the top + the read part of
  the first unfinished one), saved after every page. Rows below it may already be stored; they are read again and
  ignored (`INSERT OR IGNORE`). So no per-window state or schema change is needed.
- Windows per feed ≤ the queue's concurrency; at most 6 page requests per sync, so a keyed node (8) keeps slots for the
  selected account. A one-at-a-time queue (mainnet without a key) gets no windows: they cost a few more requests.
- If a parallel round fails (e.g. rate limit after retries), the run continues one request at a time.

## Consequences

Shasta genesis account, no key (3 at a time), 5,000 rows: ~16.8 s before, ~10.2 s after; same rows stored. The last
round can go past the row budget a little. Not measured on keyed mainnet.

## Amendment (2026-12-17): keyed TronGrid

A watched exchange hot wallet on keyed mainnet (~1.4 tx/s, 200 rows ≈ 2.5 min, ~0.8 s per page) stalled: the fixed
6 requests per sync gave ~7 req/s against a ~15 req/s key, and a run stopped after 5,000 rows (≈ one hour) within
seconds. Now keyed `*.trongrid.io` is paced at 16 in flight / one start per 66 ms (`nodePolicy`), a sync uses all of
the queue but 4 slots (learned from its first page; `limiter` takes a size function), windows per feed go up to 8, and
a queue of 12+ reads 10× the row budget per run. Keyless and custom nodes are unchanged.

While the history tab is open it keeps syncing: the next run starts 6 s after the last one while older rows are left
(past the engine's 5 s reuse of a finished sync), 30 s once every feed is complete or after a failed run. "stop" /
"pause" end it; "sync" / "load older" turn it back on. Status shows `continuing` / `following`. Nothing caps the
rows of a very busy address: pause it when enough is loaded.
