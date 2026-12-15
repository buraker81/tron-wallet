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
