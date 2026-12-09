/**
 * Txids broadcast by this app, so live alerts can tell "sent by this app" from "sent by someone else".
 * Kept in memory and in the cache database (table sent_txs), so the knowledge survives restarts; entries older than
 * 30 days are pruned (live alerts only look at new blocks).
 */
import { DatabaseSync } from 'node:sqlite'
import { cachePath } from './historyCache'

const sent = new Set<string>()
const KEEP_MS = 30 * 86_400_000
let db: DatabaseSync | undefined | null

function store(): DatabaseSync | undefined {
  if (db === null) return undefined
  if (db) return db
  try {
    db = new DatabaseSync(cachePath())
    db.exec('CREATE TABLE IF NOT EXISTS sent_txs (txid TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID')
    db.prepare('DELETE FROM sent_txs WHERE at < ?').run(Date.now() - KEEP_MS)
    return db
  } catch {
    db = null // no database (read-only folder…): memory only
    return undefined
  }
}

export function markSent(txid: string | undefined): void {
  if (!txid) return
  sent.add(txid)
  if (sent.size > 5000) sent.delete(sent.values().next().value as string)
  try {
    store()?.prepare('INSERT OR IGNORE INTO sent_txs (txid, at) VALUES (?, ?)').run(txid, Date.now())
  } catch {
    // keep the in-memory entry
  }
}

export function wasSent(txid: string): boolean {
  if (sent.has(txid)) return true
  try {
    return !!store()?.prepare('SELECT 1 FROM sent_txs WHERE txid = ?').get(txid)
  } catch {
    return false
  }
}
