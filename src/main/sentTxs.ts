/**
 * Txids broadcast by this app, so live alerts can tell "sent by this app" from "sent by someone else".
 * Kept in memory and in the cache database (table sent_txs), so the knowledge survives restarts; entries older than
 * 30 days are pruned (live alerts only look at new blocks).
 */
import type { DatabaseSync } from 'node:sqlite'
import { cachePath, openCacheDb } from './cacheFile'

const sent = new Set<string>()
const KEEP_MS = 30 * 86_400_000
let db: DatabaseSync | undefined | null

function store(): DatabaseSync | undefined {
  if (db === null) return undefined
  if (db) return db
  try {
    db = openCacheDb(cachePath())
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

// ---------- spend log (W32 spending policies, ADR 0030) ----------

export interface SpendRow {
  txid: string
  network: string
  owner: string
  unit: string
  raw: string
  at: number
}

const SPEND_KEEP_MS = 3 * 86_400_000
let spendMemory: SpendRow[] = []
let seenMemory = new Map<string, number>()
let spendReady = false

function spendStore(): DatabaseSync | undefined {
  const d = store()
  if (d && !spendReady) {
    try {
      d.exec('CREATE TABLE IF NOT EXISTS spend_log (txid TEXT NOT NULL, network TEXT NOT NULL, owner TEXT NOT NULL, unit TEXT NOT NULL, raw TEXT NOT NULL, at INTEGER NOT NULL)')
      d.exec('CREATE INDEX IF NOT EXISTS spend_log_owner ON spend_log (network, owner, at)')
      d.exec('CREATE TABLE IF NOT EXISTS recipient_seen (network TEXT NOT NULL, address TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (network, address)) WITHOUT ROWID')
      d.prepare('DELETE FROM spend_log WHERE at < ?').run(Date.now() - SPEND_KEEP_MS)
      spendReady = true
    } catch {
      return undefined
    }
  }
  return spendReady ? d : undefined
}

/** Remember what a broadcast tx moved, for the rolling daily limit. */
export function recordSpend(rows: SpendRow[]): void {
  if (!rows.length) return
  spendMemory = spendMemory.filter((r) => r.at > Date.now() - SPEND_KEEP_MS).concat(rows)
  try {
    const d = spendStore()
    if (!d) return
    const ins = d.prepare('INSERT INTO spend_log (txid, network, owner, unit, raw, at) VALUES (?, ?, ?, ?, ?, ?)')
    for (const r of rows) ins.run(r.txid, r.network, r.owner, r.unit, r.raw, r.at)
  } catch {
    // the in-memory copy still counts until restart
  }
}

/** What `owner` broadcast from this app since `since` (database and memory, same txid and unit counted once). */
export function spentSince(network: string, owner: string, since: number): SpendRow[] {
  const out = new Map<string, SpendRow>()
  const key = (r: SpendRow) => `${r.txid}:${r.unit}`
  for (const r of spendMemory) if (r.network === network && r.owner === owner && r.at > since) out.set(key(r), r)
  try {
    const rows = spendStore()
      ?.prepare('SELECT txid, network, owner, unit, raw, at FROM spend_log WHERE network = ? AND owner = ? AND at > ?')
      .all(network, owner, since) as unknown as SpendRow[] | undefined
    for (const r of rows ?? []) out.set(key(r), r)
  } catch {
    // memory only
  }
  return [...out.values()]
}

/** First time this app evaluated a payment to `address` on `network` (used when a contact's age is unknown). */
export function firstSeen(network: string, address: string, now: number): number {
  const k = `${network}:${address}`
  const mem = seenMemory.get(k)
  if (mem !== undefined) return mem
  let at = now
  try {
    const d = spendStore()
    const row = d?.prepare('SELECT at FROM recipient_seen WHERE network = ? AND address = ?').get(network, address) as { at: number } | undefined
    if (row) at = row.at
    else d?.prepare('INSERT OR IGNORE INTO recipient_seen (network, address, at) VALUES (?, ?, ?)').run(network, address, now)
  } catch {
    // memory only
  }
  seenMemory.set(k, at)
  return at
}

/** Test hook: forget in-memory state. */
export function _resetSpendMemory(): void {
  spendMemory = []
  seenMemory = new Map()
}
