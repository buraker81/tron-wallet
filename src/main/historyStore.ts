/**
 * Stored processed history items (ADR 0026). `rows` keeps the raw TronGrid JSON; `items` keeps what `processRows`
 * made of it, so a cold load of a big account skips raw parsing and processing. Validity is per (network, address,
 * feed): `ITEMS_SCHEMA` (item shape / processing rules) and `ctx` (hash of the external inputs: token list, fee
 * parameters). A mismatch drops the stored items of that feed; they are rebuilt from the raw rows in slices.
 * Receipts are NOT stored here: they are applied in memory after loading.
 * No Electron imports: unit-testable with a scratch database.
 */
import type { DatabaseSync } from 'node:sqlite'
import type { HistoryItem } from '../shared/types'

/** bump when `HistoryItem` or the processing rules (fromTx / fromTrc20 / fee split) change */
export const ITEMS_SCHEMA = 1
/** stored items read per step of a cold load (400 took up to ~50 ms on a cold file cache, W45) */
const READ_BATCH = 200
/** raw rows processed (and written back) per step */
const PROCESS_BATCH = 250

export function createItemTables(d: DatabaseSync): void {
  d.exec(`
    CREATE TABLE IF NOT EXISTS items (
      network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL, uid TEXT NOT NULL, item TEXT NOT NULL,
      PRIMARY KEY (network, address, feed, uid)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS items_meta (
      network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL, schema INTEGER NOT NULL, ctx TEXT NOT NULL,
      PRIMARY KEY (network, address, feed)
    );
    CREATE TABLE IF NOT EXISTS row_counts (
      network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL, n INTEGER NOT NULL, synced_at INTEGER,
      PRIMARY KEY (network, address, feed)
    );
  `)
}

export function storeItems(d: DatabaseSync, network: string, address: string, feed: string, uids: string[], items: HistoryItem[]): void {
  if (!uids.length) return
  const stmt = d.prepare('INSERT OR REPLACE INTO items (network, address, feed, uid, item) VALUES (?, ?, ?, ?, ?)')
  d.exec('BEGIN')
  try {
    uids.forEach((uid, i) => stmt.run(network, address, feed, uid, JSON.stringify(items[i])))
    d.exec('COMMIT')
  } catch (e) {
    d.exec('ROLLBACK')
    throw e
  }
}

export function clearItems(d: DatabaseSync, network: string, address: string): void {
  d.prepare('DELETE FROM items WHERE network=? AND address=?').run(network, address)
  d.prepare('DELETE FROM items_meta WHERE network=? AND address=?').run(network, address)
  d.prepare('DELETE FROM row_counts WHERE network=? AND address=?').run(network, address)
}

// ---------- raw row counts (W45) ----------
// COUNT(*) over a feed walks its whole index in one synchronous call (80-200 ms for a 60k-row feed on a cold file
// cache), so the count is kept in `row_counts`: bumped by every insert in the same transaction, and tied to the
// feed's `sync.synced_at` (an older app version that inserts rows updates synced_at but not the count: a mismatch
// means "count again").

/** the stored count, or undefined when unknown / no longer trustworthy */
export function storedRowCount(d: DatabaseSync, network: string, address: string, feed: string): number | undefined {
  const r: any = d
    .prepare(
      `SELECT c.n AS n, c.synced_at AS cs, s.synced_at AS ss FROM row_counts c
       LEFT JOIN sync s ON s.network=c.network AND s.address=c.address AND s.feed=c.feed
       WHERE c.network=? AND c.address=? AND c.feed=?`
    )
    .get(network, address, feed)
  if (!r || (r.cs ?? null) !== (r.ss ?? null)) return undefined
  return Number(r.n)
}

/** store a fresh count, valid for the feed's current synced_at */
export function saveRowCount(d: DatabaseSync, network: string, address: string, feed: string, n: number): void {
  d.prepare(
    `INSERT INTO row_counts (network, address, feed, n, synced_at)
     VALUES (?, ?, ?, ?, (SELECT synced_at FROM sync WHERE network=? AND address=? AND feed=?))
     ON CONFLICT (network, address, feed) DO UPDATE SET n = excluded.n, synced_at = excluded.synced_at`
  ).run(network, address, feed, n, network, address, feed)
}

/** rows were inserted (call inside the insert transaction); no-op while the count is unknown */
export function bumpRowCount(d: DatabaseSync, network: string, address: string, feed: string, added: number): void {
  if (added) d.prepare('UPDATE row_counts SET n = n + ? WHERE network=? AND address=? AND feed=?').run(added, network, address, feed)
}

/** the feed's synced_at moves from `from` to `to`: a count that was valid stays valid */
export function moveRowCount(d: DatabaseSync, network: string, address: string, feed: string, from: number | null, to: number | null): void {
  d.prepare('UPDATE row_counts SET synced_at = ? WHERE network=? AND address=? AND feed=? AND synced_at IS ?').run(to, network, address, feed, from)
}

/**
 * Fill `target` (uid -> item; a Map or the columnar index) for one feed from the store, processing (and writing back) rows that have no stored item.
 * `ctx` is the current processing context; undefined = unknown (fee parameters unreadable): stored items are used as
 * they are and nothing new is written. Returns whether new items may be written later (`writable`).
 */
export async function loadFeedItems(
  d: DatabaseSync,
  network: string,
  address: string,
  feed: string,
  ctx: string | undefined,
  process: (rows: any[]) => Promise<HistoryItem[]>,
  target: { set(uid: string, item: HistoryItem): unknown },
  yieldNow: () => Promise<void>,
  /** raw rows of the feed when known (row_counts); counted in slices otherwise */
  knownTotal?: number
): Promise<{ writable: boolean; stored: number; processed: number; total: number }> {
  const meta: any = d.prepare('SELECT schema, ctx FROM items_meta WHERE network=? AND address=? AND feed=?').get(network, address, feed)
  const valid = meta?.schema === ITEMS_SCHEMA && (ctx === undefined || meta.ctx === ctx)
  if (!valid) {
    d.prepare('DELETE FROM items WHERE network=? AND address=? AND feed=?').run(network, address, feed)
    if (ctx === undefined) d.prepare('DELETE FROM items_meta WHERE network=? AND address=? AND feed=?').run(network, address, feed)
    else
      d.prepare(
        `INSERT INTO items_meta (network, address, feed, schema, ctx) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (network, address, feed) DO UPDATE SET schema = excluded.schema, ctx = excluded.ctx`
      ).run(network, address, feed, ITEMS_SCHEMA, ctx)
  }
  const writable = ctx !== undefined

  // 1) stored items, keyset pages
  let stored = 0
  if (valid) {
    const read = d.prepare('SELECT uid, item FROM items WHERE network=? AND address=? AND feed=? AND uid > ? ORDER BY uid LIMIT ' + READ_BATCH)
    let after = ''
    for (;;) {
      const page = read.all(network, address, feed, after) as any[]
      if (!page.length) break
      for (const r of page) target.set(r.uid, JSON.parse(r.item))
      stored += page.length
      after = page[page.length - 1].uid
      await yieldNow()
      if (page.length < READ_BATCH) break
    }
  }

  // 2) rows without a stored item (first load after an upgrade / invalidation, or rows inserted while not loaded).
  // The count check keeps the common case free of any scan over the raw rows.
  const total = knownTotal ?? (await countRows(d, network, address, feed, yieldNow))
  let processed = 0
  if (total > stored) {
    const missing = d.prepare(
      `SELECT r.uid AS uid, r.raw AS raw FROM rows r WHERE r.network=? AND r.address=? AND r.feed=? AND r.uid > ?
         AND NOT EXISTS (SELECT 1 FROM items i WHERE i.network=r.network AND i.address=r.address AND i.feed=r.feed AND i.uid=r.uid)
       ORDER BY r.uid LIMIT ` + PROCESS_BATCH
    )
    let after = ''
    for (;;) {
      const rows = missing.all(network, address, feed, after) as any[]
      if (!rows.length) break
      const items = await process(rows.map((r) => JSON.parse(r.raw)))
      const uids = rows.map((r) => r.uid as string)
      uids.forEach((uid, i) => target.set(uid, items[i]))
      if (writable) storeItems(d, network, address, feed, uids, items)
      processed += rows.length
      after = uids[uids.length - 1]
      await yieldNow()
      if (rows.length < PROCESS_BATCH) break
    }
  }
  return { writable, stored, processed, total }
}

/** raw rows counted per step of `countRows` (small: on a cold, contended disk a 2500-row window took ~190 ms) */
export const COUNT_WINDOW = 500

/**
 * Raw rows of a feed, counted in keyset windows over the (time, uid) index with the event loop free in between.
 * A plain COUNT(*) is one synchronous call that walks the whole index: 80-190 ms for a 60k-row feed when the file
 * isn't in the OS cache yet (first history open after a start), all of it blocking the main process (W45).
 */
export async function countRows(d: DatabaseSync, network: string, address: string, feed: string, yieldNow: () => Promise<void>): Promise<number> {
  const firstEnd = d.prepare(`SELECT time, uid FROM rows WHERE network=? AND address=? AND feed=? ORDER BY time, uid LIMIT 1 OFFSET ${COUNT_WINDOW - 1}`)
  const nextEnd = d.prepare(
    `SELECT time, uid FROM rows WHERE network=? AND address=? AND feed=? AND (time, uid) > (?, ?) ORDER BY time, uid LIMIT 1 OFFSET ${COUNT_WINDOW - 1}`
  )
  const all = d.prepare('SELECT COUNT(*) AS n FROM rows WHERE network=? AND address=? AND feed=?')
  const after = d.prepare('SELECT COUNT(*) AS n FROM rows WHERE network=? AND address=? AND feed=? AND (time, uid) > (?, ?)')
  // the last row of each window of COUNT_WINDOW rows; the tail (< COUNT_WINDOW rows) is counted directly
  let end: any = firstEnd.get(network, address, feed)
  if (!end) return Number((all.get(network, address, feed) as any).n)
  let n = COUNT_WINDOW
  for (;;) {
    await yieldNow()
    const next: any = nextEnd.get(network, address, feed, end.time, end.uid)
    if (!next) return n + Number((after.get(network, address, feed, end.time, end.uid) as any).n)
    n += COUNT_WINDOW
    end = next
  }
}
