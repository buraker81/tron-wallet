/**
 * Multisig inbox (ADR 0016): partially signed txs kept in the cache database (table `inbox`).
 * Dedupe by (network, txid) with signature merge; progress from getSignWeight online, from recovered signers and the
 * stored permission keys offline; expiry is computed on every list. Never signs or broadcasts.
 */
import type { DatabaseSync } from 'node:sqlite'
import { cachePath, openCacheDb } from './cacheFile'
import { getNetwork, tw } from './client'
import { isOffline } from './offlineGuard'
import { parseTx, recoverSigners, summarize, summarizeLocal } from './multisig'
import { inboxState, mergeSignatures, weightOf } from '../shared/inbox'
import type { InboxItem, InboxSource, NetworkId, PermissionKey, TxSummary } from '../shared/types'

let db: DatabaseSync | undefined
function open(): DatabaseSync {
  if (db) return db
  db = openCacheDb(cachePath())
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox (
      network TEXT NOT NULL, txid TEXT NOT NULL, tx TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL,
      label TEXT NOT NULL, permission_id INTEGER NOT NULL, permission_name TEXT NOT NULL, threshold INTEGER NOT NULL,
      weight INTEGER, signers TEXT NOT NULL, keys TEXT NOT NULL, expiration INTEGER NOT NULL, created INTEGER NOT NULL,
      updated INTEGER NOT NULL, source TEXT NOT NULL, note TEXT,
      PRIMARY KEY (network, txid)
    ) WITHOUT ROWID;
  `)
  return db
}

function toItem(r: any): InboxItem {
  const weight = r.weight === null ? undefined : Number(r.weight)
  return {
    network: r.network,
    txid: r.txid,
    json: r.tx,
    owner: r.owner,
    kind: r.kind,
    label: r.label,
    permissionId: Number(r.permission_id),
    permissionName: r.permission_name,
    threshold: Number(r.threshold),
    weight,
    signers: JSON.parse(r.signers),
    keys: JSON.parse(r.keys),
    expiration: Number(r.expiration),
    created: Number(r.created),
    updated: Number(r.updated),
    source: r.source,
    note: r.note ?? undefined,
    state: inboxState(weight, Number(r.threshold), Number(r.expiration))
  }
}

function get(network: NetworkId, txid: string): InboxItem | undefined {
  const r = open().prepare('SELECT * FROM inbox WHERE network=? AND txid=?').get(network, txid)
  return r ? toItem(r) : undefined
}

function defaultLabel(s: TxSummary): string {
  const bits = s.params.slice(0, 2).map(([k, v]) => `${k.replace(/_/g, ' ')} ${v}`)
  return `${s.contractType}${bits.length ? ' · ' + bits.join(', ') : ''}`.slice(0, 160)
}

/** Summary of `tx` on the current network: node when online, local otherwise. */
async function summaryOf(tx: any): Promise<TxSummary> {
  return isOffline() ? summarizeLocal(tx) : summarize(tw(), tx)
}

function save(network: NetworkId, tx: any, s: TxSummary, source: InboxSource, label: string | undefined, old?: InboxItem): InboxItem {
  const signers = [...new Set([...recoverSigners(tx), ...s.approved])]
  const keys: PermissionKey[] = s.keys.length ? s.keys : (old?.keys ?? [])
  // online: the node's weight; offline: from the stored keys (undefined when they are not known)
  const weight = s.offline ? weightOf(keys, signers) : s.weight
  const threshold = s.offline ? (old?.threshold ?? 0) : s.threshold
  const now = Date.now()
  open()
    .prepare(
      `INSERT OR REPLACE INTO inbox (network, txid, tx, owner, kind, label, permission_id, permission_name, threshold, weight,
        signers, keys, expiration, created, updated, source, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      network,
      tx.txID,
      JSON.stringify(tx),
      s.owner,
      s.contractType,
      label || old?.label || defaultLabel(s),
      s.permissionId,
      s.permissionName || old?.permissionName || '',
      threshold,
      weight ?? null,
      JSON.stringify(signers),
      JSON.stringify(keys),
      s.expiration,
      old?.created ?? now,
      now,
      old?.source ?? source,
      s.note ?? null
    )
  return get(network, tx.txID)!
}

/**
 * Add a tx, or merge its signatures into the entry with the same txID. `known` is a summary of exactly this tx
 * (saves a node call); it is ignored when the merge brought in signatures.
 */
export async function inboxRecord(tx: any, source: InboxSource, label?: string, known?: TxSummary): Promise<InboxItem> {
  const network = getNetwork()
  const old = get(network, tx.txID)
  const merged = old ? mergeSignatures(JSON.parse(old.json), tx) : tx
  const same = (merged.signature?.length ?? 0) === (tx.signature?.length ?? 0)
  const s = known && same ? known : await summaryOf(merged)
  return save(network, merged, s, source, label, old)
}

/** IPC: add a tx from sign-tx (file, camera, paste, built here). */
export async function inboxAdd(json: string, source: InboxSource, label?: string): Promise<InboxItem> {
  return inboxRecord(parseTx(json), source, label)
}

/** After a local signature in sign-tx: update the entry when it exists (never adds). */
export async function inboxUpdateIfPresent(tx: any, summary: TxSummary): Promise<void> {
  if (get(getNetwork(), tx.txID)) await inboxRecord(tx, 'import', undefined, summary)
}

/** True when the node knows the tx (in a block). Lookup errors count as "not known". */
async function onChain(txid: string): Promise<boolean> {
  try {
    const info: any = await tw().trx.getTransactionInfo(txid)
    return !!info && typeof info === 'object' && !!info.id
  } catch {
    return false
  }
}

export function inboxRemove(txid: string): void {
  open().prepare('DELETE FROM inbox WHERE network=? AND txid=?').run(getNetwork(), txid)
}

/**
 * Items of the current network, newest first. `refresh` re-reads weight and signers of the non-expired ones from the
 * node (one at a time; the provider queue paces them). A failing lookup keeps the stored row.
 */
export async function inboxList(refresh = false): Promise<InboxItem[]> {
  const network = getNetwork()
  const rows = open().prepare('SELECT * FROM inbox WHERE network=? ORDER BY updated DESC').all(network).map(toItem)
  if (refresh && !isOffline()) {
    for (const it of rows) {
      // broadcast elsewhere (another co-signer, another wallet): it is on chain, so it leaves the inbox
      if (await onChain(it.txid)) {
        inboxRemove(it.txid)
        continue
      }
      if (it.state === 'expired') continue
      try {
        await inboxRecord(JSON.parse(it.json), it.source)
      } catch {
        /* keep the stored row */
      }
    }
    return open().prepare('SELECT * FROM inbox WHERE network=? ORDER BY updated DESC').all(network).map(toItem)
  }
  return rows
}
