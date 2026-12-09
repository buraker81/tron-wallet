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
/** stored items read per step of a cold load */
const READ_BATCH = 1000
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
}

/**
 * Fill `target` (uid -> item) for one feed from the store, processing (and writing back) rows that have no stored item.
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
  target: Map<string, HistoryItem>,
  yieldNow: () => Promise<void>
): Promise<{ writable: boolean; stored: number; processed: number }> {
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
  const total = Number((d.prepare('SELECT COUNT(*) AS n FROM rows WHERE network=? AND address=? AND feed=?').get(network, address, feed) as any).n)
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
  return { writable, stored, processed }
}
