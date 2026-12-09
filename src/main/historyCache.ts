/**
 * Local SQLite cache for account history (built-in node:sqlite, no native dependency).
 *
 * Confirmed transactions never change, so raw TronGrid rows are stored once and only new ones are fetched later.
 * Rows are kept raw (API JSON) and turned into history items when read, so fee / type rules can change without
 * re-downloading. Each (network, address, feed) has a sync state:
 *   newest   – newest block time stored          → forward sync asks only for newer rows (min_timestamp)
 *   oldest   – oldest block time stored          → backfill asks for older rows (max_timestamp)
 *   complete – backfill reached the first tx of the account
 * Backfill runs with a per-call budget; the rest continues on the next sync ("load older" / next app start).
 * Past daily balances from Tronscan are cached too (today is always refreshed).
 */
import { DatabaseSync } from 'node:sqlite'
import { BrowserWindow } from 'electron'
import { dirname, join } from 'node:path'
import { keysPath } from './key'
import { getNetwork, tw } from './client'
import { balanceHistory as fetchBalanceHistory, fetchRaw, processContext, processRows, rowTime, rowUid, setFeeStore, type Feed } from './history'
import { clearItems, createItemTables, loadFeedItems, storeItems } from './historyStore'
import { listKeys, signableKeys } from './key'
import { NETWORKS } from './networks'
import { tokensFor } from './tokens'
import { contactsFor } from './contacts'
import { buildLabels } from '../shared/labels'
import {
  applyFilters,
  cutSeries,
  dayList,
  feeBuckets,
  inRangeSorted,
  kindCounts,
  mergeFeedsSteps,
  tokenSeries,
  totalsBuilder,
  type Filters,
  type Totals
} from '../shared/historyData'
import { ZERO_FEES } from '../shared/txtypes'
import { CSV_HEADER, historyCsvLine } from '../shared/historyCsv'
import { runYielding, sortStable, type Steps } from '../shared/chunked'
import { checkSenders, knownBlacklisted } from './intel'
import { ANOMALY_CAP, DEFAULT_ANOMALY_PARAMS, capAnomalies, detectAnomaliesSteps, severityCounts, type Anomaly, type AnomalyParams, type AnomalyResult } from '../shared/anomaly'
import type {
  BalanceHistory,
  HistoryFeedStatus,
  HistoryItem,
  HistoryQuery,
  HistoryQueryResult,
  NetworkId,
  TokenSeries
} from '../shared/types'

const FEEDS: Feed[] = ['all', 'trc20', 'usdt']
/** rows fetched per backfill run and feed (the USDT feed gets more: the USDT chart needs its whole range) */
const BUDGET: Record<Feed, number> = { all: 5000, trc20: 5000, usdt: 20000 }
/** re-read this much before `newest` on forward sync, in case rows with the same timestamp arrived late */
const OVERLAP_MS = 120_000

export const cachePath = (): string => process.env.CACHE_FILE || join(dirname(keysPath()), 'cache.sqlite')

let db: DatabaseSync | undefined
function open(): DatabaseSync {
  if (db) return db
  db = new DatabaseSync(cachePath())
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS rows (
      network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL, uid TEXT NOT NULL,
      time INTEGER NOT NULL, raw TEXT NOT NULL,
      PRIMARY KEY (network, address, feed, uid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS rows_by_time ON rows (network, address, feed, time);
    CREATE TABLE IF NOT EXISTS sync (
      network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL,
      newest INTEGER, oldest INTEGER, complete INTEGER NOT NULL DEFAULT 0, synced_at INTEGER,
      PRIMARY KEY (network, address, feed)
    );
    CREATE TABLE IF NOT EXISTS balance_days (
      network TEXT NOT NULL, address TEXT NOT NULL, day TEXT NOT NULL, trx REAL NOT NULL,
      PRIMARY KEY (network, address, day)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS receipts (
      network TEXT NOT NULL, txid TEXT NOT NULL, fee INTEGER NOT NULL, net_fee INTEGER NOT NULL,
      energy_fee INTEGER NOT NULL, energy INTEGER NOT NULL, bandwidth INTEGER NOT NULL,
      PRIMARY KEY (network, txid)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS balance_sync (
      network TEXT NOT NULL, address TEXT NOT NULL, from_day TEXT NOT NULL, source TEXT,
      PRIMARY KEY (network, address)
    );
  `)
  createItemTables(db)
  db.exec('CREATE TABLE IF NOT EXISTS fee_params (network TEXT PRIMARY KEY, json TEXT NOT NULL)')
  const d = db
  setFeeStore({
    load: (network) => {
      try {
        const r: any = d.prepare('SELECT json FROM fee_params WHERE network=?').get(network)
        return r ? JSON.parse(r.json) : undefined
      } catch {
        return undefined
      }
    },
    save: (network, p) => {
      try {
        d.prepare('INSERT OR REPLACE INTO fee_params (network, json) VALUES (?, ?)').run(network, JSON.stringify(p))
      } catch {
        // cache only
      }
    }
  })
  return db
}

// ---------- sync state ----------

function state(network: string, address: string, feed: Feed): HistoryFeedStatus {
  const d = open()
  const s: any = d.prepare('SELECT newest, oldest, complete, synced_at FROM sync WHERE network=? AND address=? AND feed=?').get(network, address, feed)
  const c: any = d.prepare('SELECT COUNT(*) AS n FROM rows WHERE network=? AND address=? AND feed=?').get(network, address, feed)
  return {
    feed,
    count: Number(c?.n ?? 0),
    newest: s?.newest ?? undefined,
    oldest: s?.oldest ?? undefined,
    complete: !!s?.complete,
    syncedAt: s?.synced_at ?? undefined
  }
}

function saveState(network: string, address: string, s: HistoryFeedStatus): void {
  open()
    .prepare(
      `INSERT INTO sync (network, address, feed, newest, oldest, complete, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (network, address, feed) DO UPDATE SET
         newest = excluded.newest, oldest = excluded.oldest, complete = excluded.complete, synced_at = excluded.synced_at`
    )
    .run(network, address, s.feed, s.newest ?? null, s.oldest ?? null, s.complete ? 1 : 0, s.syncedAt ?? null)
}

/** Insert rows, ignoring ones already stored. Returns the new rows and the time span of the page. */
function insert(
  network: string,
  address: string,
  feed: Feed,
  rows: any[]
): { added: number; fresh: any[]; min?: number; max?: number } {
  const d = open()
  const stmt = d.prepare('INSERT OR IGNORE INTO rows (network, address, feed, uid, time, raw) VALUES (?, ?, ?, ?, ?, ?)')
  let added = 0
  const fresh: any[] = []
  let min: number | undefined
  let max: number | undefined
  d.exec('BEGIN')
  try {
    for (const r of rows) {
      const t = rowTime(feed, r)
      const n = Number(stmt.run(network, address, feed, rowUid(feed, r), t, JSON.stringify(r)).changes)
      added += n
      if (n) fresh.push(r)
      min = min === undefined ? t : Math.min(min, t)
      max = max === undefined ? t : Math.max(max, t)
    }
    d.exec('COMMIT')
  } catch (e) {
    d.exec('ROLLBACK')
    throw e
  }
  if (fresh.length) void addToAccount(network, address, feed, fresh)
  return { added, fresh, min, max }
}

/** Any cached row for the account? (an existence probe: COUNT(*) would walk every row of a big account) */
function hasRows(network: string, address: string): boolean {
  return !!open().prepare('SELECT 1 AS x FROM rows WHERE network=? AND address=? LIMIT 1').get(network, address)
}

/** exposed for the benchmark harness (simulates a sync page arriving) */
export const insertRows = insert

// ---------- sync ----------

const running = new Map<string, { stop: boolean; done: Promise<HistoryFeedStatus[]> }>()
let lastSource: { host: string; fallback: boolean } | undefined

function progress(address: string, network: string, feed: Feed | 'receipts', added: number, phase: 'new' | 'older'): void {
  for (const w of BrowserWindow?.getAllWindows?.() ?? []) {
    w.webContents.send('history-progress', { address, network, feed, added, phase })
  }
}

async function syncFeed(network: string, address: string, feed: Feed, job: { stop: boolean }): Promise<void> {
  const s = state(network, address, feed)

  // 1) forward: everything newer than what we have (bounded by nature: it's only what happened since last sync)
  if (s.newest !== undefined) {
    let fp: string | undefined
    let added = 0
    do {
      const page = await fetchRaw(address, feed, { fingerprint: fp, min: s.newest - OVERLAP_MS })
      lastSource = { host: page.source, fallback: page.fallback }
      const r = insert(network, address, feed, page.rows)
      if (r.max !== undefined) s.newest = Math.max(s.newest, r.max)
      added += r.added
      if (r.added) progress(address, network, feed, added, 'new')
      fp = page.next
    } while (fp && !job.stop)
  }

  // 2) backfill: older rows, up to the budget; the rest continues next time
  if (!s.complete && !job.stop) {
    let fp: string | undefined
    let fetched = 0
    let added = 0
    const max = s.oldest // undefined on the very first sync = start from now
    do {
      const page = await fetchRaw(address, feed, { fingerprint: fp, max })
      lastSource = { host: page.source, fallback: page.fallback }
      const r = insert(network, address, feed, page.rows)
      fetched += page.rows.length
      added += r.added
      if (r.min !== undefined) s.oldest = s.oldest === undefined ? r.min : Math.min(s.oldest, r.min)
      if (r.max !== undefined) s.newest = s.newest === undefined ? r.max : Math.max(s.newest, r.max)
      if (r.added) progress(address, network, feed, added, 'older')
      fp = page.next
      if (!fp) s.complete = true // reached the account's first tx
    } while (fp && !job.stop && fetched < BUDGET[feed])
  }

  s.syncedAt = Date.now()
  saveState(network, address, s)
}

/** Fetch new rows and continue the backfill for every feed. Concurrent calls for the same account share one run. */
export function syncHistory(address: string): Promise<HistoryFeedStatus[]> {
  const network = getNetwork()
  const key = `${network}:${address}`
  const existing = running.get(key)
  if (existing) return existing.done
  const job = { stop: false, done: undefined as unknown as Promise<HistoryFeedStatus[]> }
  job.done = (async () => {
    try {
      for (const feed of FEEDS) {
        if (job.stop) break
        await syncFeed(network, address, feed, job)
      }
      if (!job.stop) await enrichIncoming(network, address, job).catch(() => undefined)
      if (!job.stop) await enrichBlacklist(network, address, job).catch(() => undefined)
      return FEEDS.map((f) => state(network, address, f))
    } finally {
      running.delete(key)
    }
  })()
  running.set(key, job)
  return job.done
}

export function stopHistorySync(address: string): void {
  const job = running.get(`${getNetwork()}:${address}`)
  if (job) job.stop = true
}

// ---------- read: in-memory account cache + queries ----------

/**
 * Processed items of an account, kept once in memory (main process) and updated incrementally as sync inserts rows,
 * so a query never re-parses the whole history. Only the page and the aggregates go to the renderer.
 * A few accounts are kept (LRU); others are reloaded from SQLite when needed.
 */
interface Account {
  all: Map<string, HistoryItem>
  tokens: Map<string, HistoryItem>
  /** bumped whenever rows or receipts change; derived caches below are valid for one version */
  version: number
  /** merged + sorted view (newest first), rebuilt lazily after changes */
  merged?: HistoryItem[]
  mergedPending?: Promise<HistoryItem[]>
  anomalies?: Anomaly[]
  anomalyKey?: string
  /** new rows arrived since `anomalies` was computed */
  anomaliesStale?: boolean
  anomalyPending?: { key: string; promise: Promise<Anomaly[]> }
  /** the two maps as arrays (for the token series), valid for one version */
  arrays?: { version: number; all: HistoryItem[]; tokens: HistoryItem[] }
  /** incoming USDT senders, newest first (own keys not yet excluded) */
  senders?: { version: number; list: string[] }
  /** senders of incoming USDT found blacklisted (W18), from the intel cache */
  blacklisted?: string[]
  /** per feed: the processing context the stored items are valid for (absent = do not write new items) */
  storeCtx: Partial<Record<Feed, string>>
}
const MAX_ACCOUNTS = 3
/** let pending events run (keeps the window responsive during long work in the main process) */
const yieldNow = () => new Promise<void>((r) => setImmediate(r))
const accounts = new Map<string, Account>()
const loading = new Map<string, Promise<Account>>()

async function account(network: string, address: string): Promise<Account> {
  const key = `${network}:${address}`
  const hit = accounts.get(key)
  if (hit) {
    accounts.delete(key) // refresh LRU position
    accounts.set(key, hit)
    return hit
  }
  const pending = loading.get(key)
  if (pending) return pending
  const p = (async () => {
    const d = open()
    const acc: Account = { version: 0, all: new Map(), tokens: new Map(), storeCtx: {} }
    // processed items come from the `items` table (ADR 0026); only rows without a stored item are parsed and processed.
    // Everything runs in slices with the event loop free in between (a 100k-row account used to block the main
    // process for seconds and Windows then marked the window "Not Responding")
    for (const feed of ['all', 'trc20', 'usdt'] as Feed[]) {
      const target = feed === 'all' ? acc.all : acc.tokens
      const ctx = await processContext(feed)
      const r = await loadFeedItems(d, network, address, feed, ctx, (rows) => processRows(address, feed, rows), target, yieldNow)
      if (r.writable) acc.storeCtx[feed] = ctx
    }
    // receipts: one query (the table stays small: at most RECEIPT_BUDGET new rows per sync)
    const rec = new Map((d.prepare('SELECT * FROM receipts WHERE network=?').all(network) as any[]).map((r) => [String(r.txid), r]))
    let seen = 0
    for (const x of acc.tokens.values()) {
      const r = isIncoming(x) ? rec.get(x.txid) : undefined
      if (r) applyReceipt(x, r)
      if (++seen % 10_000 === 0) await yieldNow()
    }
    accounts.set(key, acc)
    while (accounts.size > MAX_ACCOUNTS) accounts.delete(accounts.keys().next().value!)
    return acc
  })()
  loading.set(key, p)
  try {
    return await p
  } finally {
    loading.delete(key)
  }
}

/** Process just the newly inserted rows into a loaded account (no-op when the account isn't in memory). */
async function addToAccount(network: string, address: string, feed: Feed, rows: any[]): Promise<void> {
  const acc = accounts.get(`${network}:${address}`)
  if (!acc) return
  const items = await processRows(address, feed, rows)
  const target = feed === 'all' ? acc.all : acc.tokens
  rows.forEach((r, i) => target.set(rowUid(feed, r), items[i]))
  // persist while the processing context is still the one the account was loaded with; otherwise the next cold load
  // finds the rows without items and processes them
  const want = acc.storeCtx[feed]
  if (want && (await processContext(feed)) === want) {
    try {
      storeItems(open(), network, address, feed, rows.map((r) => rowUid(feed, r)), items)
    } catch {
      // the store is only a cache: raw rows stay the source of truth
    }
  }
  acc.version++
  acc.merged = undefined
  // anomalies are recomputed lazily; while a sync runs the previous result is kept (see accountAnomalies)
  acc.anomaliesStale = true
}

function arraysOf(acc: Account): { all: HistoryItem[]; tokens: HistoryItem[] } {
  if (acc.arrays?.version !== acc.version) acc.arrays = { version: acc.version, all: [...acc.all.values()], tokens: [...acc.tokens.values()] }
  return acc.arrays
}

/** Run a long pure computation in slices, letting the event loop run between them. */
const sliced = <T>(g: Steps<T>): Promise<T> => runYielding(g, yieldNow)

/** The merged, sorted history of an account; concurrent callers share one build, built in slices. */
async function mergedOf(acc: Account): Promise<HistoryItem[]> {
  if (acc.merged) return acc.merged
  if (!acc.mergedPending) {
    const v = acc.version
    const p = sliced(mergeFeedsSteps([...acc.all.values()], [...acc.tokens.values()]))
      .then((m) => {
        // rows that arrived while merging make this result stale: hand it to the callers, but don't keep it
        if (acc.version === v) acc.merged = m
        return m
      })
      .finally(() => {
        acc.mergedPending = undefined
      })
    acc.mergedPending = p
  }
  return acc.mergedPending
}

/** Visit every item of both feeds (no copy of the maps), yielding every few thousand items. */
async function eachItem(acc: Account, fn: (x: HistoryItem) => void, size = 10_000): Promise<void> {
  let n = 0
  for (const map of [acc.all, acc.tokens]) {
    for (const x of map.values()) {
      fn(x)
      if (++n % size === 0) await yieldNow()
    }
  }
}

/** Run `fn` over slices of `items`, yielding between slices. */
async function eachSlice<T>(items: T[], fn: (slice: T[]) => void, size = 5000): Promise<void> {
  if (items.length <= size) return fn(items)
  for (let i = 0; i < items.length; i += size) {
    fn(items.slice(i, i + size))
    await yieldNow()
  }
}

const filtersActive = (f: Filters): boolean =>
  f.kinds.length > 0 || !!f.token || f.direction !== 'all' || f.result !== 'all' || f.search.trim() !== ''

async function filterSliced(items: HistoryItem[], f: Filters, labels: Map<string, string>, listed: ReadonlySet<string>): Promise<HistoryItem[]> {
  if (!filtersActive(f)) return items
  const out: HistoryItem[] = []
  await eachSlice(items, (s) => {
    for (const x of applyFilters(s, f, labels, listed)) out.push(x)
  })
  return out
}

async function totalsSliced(items: HistoryItem[]): Promise<Totals> {
  const b = totalsBuilder()
  await eachSlice(items, (s) => b.add(s))
  return b.result()
}

// ---------- incoming fees (receipts) ----------

/** receipts fetched per sync run (keyless mainnet TronGrid does ~3 req/s) */
const RECEIPT_BUDGET = 300
const SUN = 1_000_000

/** An incoming token transfer started by someone else: its fees are only known from the tx receipt. */
const isIncoming = (x: HistoryItem) => !x.paidByMe && x.direction === 'in' && x.kind === 'trc20'

interface ReceiptRow {
  fee: number
  net_fee: number
  energy_fee: number
  energy: number
  bandwidth: number
}

function applyReceipt(x: HistoryItem, r: ReceiptRow): void {
  const fee = Number(r.fee) / SUN
  const bandwidth = Number(r.net_fee) / SUN
  const energy = Number(r.energy_fee) / SUN
  x.feeTrx = fee
  x.fees = { ...ZERO_FEES, bandwidth, energy, other: Math.max(0, Math.round((fee - bandwidth - energy) * 1e6) / 1e6) }
  x.energy = Number(r.energy)
  x.bandwidth = Number(r.bandwidth)
  x.receipt = true
}

/**
 * Read the receipts of incoming token transfers (newest first, budgeted) so the fees their senders burned are known.
 * Stored per network; applied to the in-memory account as they arrive.
 */
async function enrichIncoming(network: string, address: string, job: { stop: boolean }): Promise<void> {
  const acc = await account(network, address)
  const todo: string[] = []
  const seen = new Set<string>()
  // only the incoming transfers without a receipt are sorted (same order as sorting everything: the sort is stable)
  const pending = [...acc.tokens.values()].filter((x) => isIncoming(x) && !x.receipt)
  const byTxid = new Map<string, HistoryItem[]>()
  for (const x of pending) {
    const l = byTxid.get(x.txid)
    if (l) l.push(x)
    else byTxid.set(x.txid, [x])
  }
  for (const x of await sliced(sortStable(pending, (a, b) => b.time - a.time))) {
    if (seen.has(x.txid)) continue
    seen.add(x.txid)
    todo.push(x.txid)
    if (todo.length >= RECEIPT_BUDGET) break
  }
  const ins = open().prepare(
    'INSERT OR REPLACE INTO receipts (network, txid, fee, net_fee, energy_fee, energy, bandwidth) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  let done = 0
  for (const txid of todo) {
    if (job.stop || getNetwork() !== network) break
    const info: any = await tw().trx.getTransactionInfo(txid)
    if (!info?.id) continue // not found on this node: try again next run
    const r: ReceiptRow = {
      fee: Number(info.fee ?? 0),
      net_fee: Number(info.receipt?.net_fee ?? 0),
      energy_fee: Number(info.receipt?.energy_fee ?? 0),
      energy: Number(info.receipt?.energy_usage_total ?? 0),
      bandwidth: Number(info.receipt?.net_usage ?? 0)
    }
    ins.run(network, txid, r.fee, r.net_fee, r.energy_fee, r.energy, r.bandwidth)
    for (const x of byTxid.get(txid) ?? []) applyReceipt(x, r)
    acc.version++
    acc.merged = undefined
    acc.anomaliesStale = true // the sync keeps serving the previous flags until it ends (see accountAnomalies)
    done++
    if (done % 10 === 0) progress(address, network, 'receipts', done, 'older')
  }
  if (done) progress(address, network, 'receipts', done, 'older')
}

/** distinct counterparties of incoming USDT transfers (newest first), own keys excluded; cached per account version */
async function usdtSenders(acc: Account, own: Set<string>): Promise<string[]> {
  let c = acc.senders
  if (!c || c.version !== acc.version) {
    const v = acc.version
    // sort only the incoming USDT rows: same order as sorting every token row (the sort is stable)
    const rows = [...acc.tokens.values()].filter((x) => x.isUsdt && x.sign > 0 && x.counterparty)
    const sorted = await sliced(sortStable(rows, (a, b) => b.time - a.time))
    c = { version: v, list: [...new Set(sorted.map((x) => x.counterparty!))] }
    acc.senders = c
  }
  return c.list.filter((a) => !own.has(a))
}

const ownSet = (): Set<string> => {
  try {
    return new Set(signableKeys().map((k) => k.address))
  } catch {
    return new Set()
  }
}

/** W18: check incoming USDT senders against the USDT blacklist (budgeted per sync, cached 24 h in intel.ts). */
async function enrichBlacklist(network: string, address: string, job: { stop: boolean }): Promise<void> {
  const contract = NETWORKS[network as NetworkId]?.usdt
  if (!contract) return
  const acc = await account(network, address)
  const senders = await usdtSenders(acc, ownSet())
  if (!senders.length) return
  const n = await checkSenders(contract, senders, address, () => job.stop)
  if (n) {
    acc.anomalies = undefined
    progress(address, network, 'receipts', n, 'older')
  }
}

/** Anomalies over the whole cached history (cached per account until rows change or params differ). */
async function accountAnomalies(network: string, address: string, acc: Account, params: AnomalyParams): Promise<Anomaly[]> {
  const merged = await mergedOf(acc)
  const usdt = NETWORKS[network as NetworkId]?.usdt
  const blacklisted = usdt ? knownBlacklisted(network, usdt, await usdtSenders(acc, ownSet())) : []
  const key = JSON.stringify(params) + '|' + blacklisted.join(',')
  if (acc.anomalies && acc.anomalyKey === key) {
    // fresh, or a sync is still adding pages: every rule over the whole history after each page is wasted work
    if (!acc.anomaliesStale || running.has(`${network}:${address}`)) return acc.anomalies
  }
  // concurrent callers (history tab, insights, export) share one run
  if (acc.anomalyPending?.key === key) return acc.anomalyPending.promise
  let own: string[] = []
  try {
    own = signableKeys().map((k) => k.address)
  } catch {
    // keys file unreadable: no own addresses
  }
  const listed = tokensFor(network as NetworkId).map((t) => ({ contract: t.address, symbol: t.symbol }))
  const v = acc.version
  const promise: Promise<Anomaly[]> = sliced(detectAnomaliesSteps(merged, { own, listed, blacklisted }, params))
    .then((list) => {
      // a result for older rows is still returned, but only a current one is kept as the cache
      if (acc.version === v) {
        acc.anomalies = list
        acc.anomalyKey = key
        acc.anomaliesStale = false
      }
      return list
    })
    .finally(() => {
      if (acc.anomalyPending?.promise === promise) acc.anomalyPending = undefined
    })
  acc.anomalyPending = { key, promise }
  return promise
}

/** Anomalies in the last `days` days: the newest ANOMALY_CAP per severity, plus counts over the whole range. */
export async function historyAnomalies(address: string, days: number, params?: Partial<AnomalyParams>): Promise<AnomalyResult> {
  const network = getNetwork()
  const acc = await account(network, address)
  const from = Date.now() - days * 86_400_000
  const list = (await accountAnomalies(network, address, acc, { ...DEFAULT_ANOMALY_PARAMS, ...params })).filter((a) => a.time >= from)
  return capAnomalies(list, ANOMALY_CAP)
}

/** Address -> label text for filters and the CSV: own key > contact > watch-only (shared/labels.ts, ADR 0032). */
function keyLabels(network: NetworkId = getNetwork()): Map<string, string> {
  let keys: ReturnType<typeof listKeys> = []
  let contacts: { address: string; label: string }[] = []
  try {
    keys = listKeys()
  } catch {
    // keys unreadable: contacts alone
  }
  try {
    contacts = contactsFor(network)
  } catch {
    // contacts.json unreadable
  }
  return new Map(Object.entries(buildLabels({ keys, contacts })).map(([a, l]) => [a, l.text]))
}

/** One page of the account's history plus everything the history tab shows for the range and filters. */
export async function historyQuery(address: string, q: HistoryQuery): Promise<HistoryQueryResult> {
  const network = getNetwork()
  const acc = await account(network, address)
  // local reference: a sync may add rows (and drop acc.merged) while this query yields
  const merged = await mergedOf(acc)
  const ranged = inRangeSorted(merged, q.days)
  const listed = new Set(tokensFor(network).map((t) => t.address))
  const filtered = await filterSliced(ranged, q.filters, keyLabels(network), listed)
  const days = dayList(q.days)
  const pageSize = Math.max(10, Math.min(500, Math.floor(q.pageSize) || 100))
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const page = Math.max(0, Math.min(pages - 1, Math.floor(q.page) || 0))

  // balance per day for each listed token, rebuilt from its cached transfers back from today's balance.
  // Exact only back to the oldest cached row of the feed it comes from: the dedicated feed for USDT, the generic
  // TRC20 feed for other TRC20 tokens, the "all" feed for TRC10 (TransferAsset txs).
  const status = FEEDS.map((f) => state(network, address, f))
  const usdt = NETWORKS[network].usdt
  const { all: allItems, tokens: tokenItems } = arraysOf(acc)
  const series: TokenSeries[] = []
  for (const { contract, balance } of q.tokens ?? []) {
    if (balance == null) continue
    await yieldNow()
    const trc10 = /^\d+$/.test(contract)
    const items = trc10 ? allItems : tokenItems
    const feed: Feed = contract === usdt ? 'usdt' : trc10 ? 'all' : 'trc20'
    const cut = cutSeries(tokenSeries(items, contract, balance, days), status.find((x) => x.feed === feed)!, days)
    const count = items.reduce((n, x) => n + (x.tokenContract === contract ? 1 : 0), 0)
    series.push({ contract, points: cut.points, count, cutFrom: cut.cutFrom })
  }

  const rows = filtered.slice(page * pageSize, (page + 1) * pageSize)
  await yieldNow()
  const anomalies = await accountAnomalies(network, address, acc, { ...DEFAULT_ANOMALY_PARAMS, ...q.anomaly })
  const onPage = new Set(rows.map((r) => r.txid))
  const flags: HistoryQueryResult['flags'] = {}
  for (const a of anomalies) {
    if (onPage.has(a.txid)) (flags[a.txid] ??= []).push({ rule: a.rule, severity: a.severity, message: a.message })
  }
  const fromMs = Date.now() - q.days * 86_400_000
  const counts: [string, number][] = []
  const kinds = new Map<HistoryItem['kind'], number>()
  await eachSlice(ranged, (s) => void kindCounts(s, kinds))
  counts.push(...kinds)
  const sums = await totalsSliced(filtered)
  const bucketList = feeBuckets(filtered, days)

  return {
    rows,
    flags,
    anomalyCounts: severityCounts(anomalies.filter((a) => a.time >= fromMs)),
    page,
    pageSize,
    total: filtered.length,
    rangeTotal: ranged.length,
    cachedTotal: merged.length,
    counts,
    totals: sums,
    buckets: bucketList,
    weekly: days.length > 120,
    tokens: series,
    status,
    syncing: running.has(`${network}:${address}`),
    source: lastSource,
    path: cachePath()
  }
}

/** Forget an account's cached history on the current network (next sync starts from scratch). */
export function clearHistory(address: string): void {
  stopHistorySync(address)
  const network = getNetwork()
  accounts.delete(`${network}:${address}`)
  const d = open()
  for (const t of ['rows', 'sync', 'balance_days', 'balance_sync']) {
    d.prepare(`DELETE FROM ${t} WHERE network=? AND address=?`).run(network, address)
  }
  clearItems(d, network, address)
}

// ---------- daily balances ----------

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/**
 * Daily TRX balance for the last `days` days. Past days come from the cache once fetched; only the last couple of
 * days are re-fetched (today is still changing). A range reaching further back than ever fetched is fetched once.
 */
export async function balanceHistoryCached(address: string, days: number): Promise<BalanceHistory> {
  const network = getNetwork()
  const d = open()
  const from = dayKey(Date.now() - (days - 1) * 86_400_000)
  const sync: any = d.prepare('SELECT from_day, source FROM balance_sync WHERE network=? AND address=?').get(network, address)
  const covered = sync && sync.from_day <= from
  const fresh = await fetchBalanceHistory(address, covered ? 3 : days).catch((e: Error) => {
    if (!covered) throw e
    return undefined // offline: serve the cache
  })
  if (fresh) {
    const up = d.prepare(
      'INSERT INTO balance_days (network, address, day, trx) VALUES (?, ?, ?, ?) ON CONFLICT (network, address, day) DO UPDATE SET trx = excluded.trx'
    )
    d.exec('BEGIN')
    for (const p of fresh.points) up.run(network, address, p.day, p.trx)
    if (!covered) {
      d.prepare(
        `INSERT INTO balance_sync (network, address, from_day, source) VALUES (?, ?, ?, ?)
         ON CONFLICT (network, address) DO UPDATE SET from_day = MIN(from_day, excluded.from_day), source = excluded.source`
      ).run(network, address, from, fresh.source)
    }
    d.exec('COMMIT')
  }
  const points = (d
    .prepare('SELECT day, trx FROM balance_days WHERE network=? AND address=? AND day >= ? ORDER BY day')
    .all(network, address, from) as any[]).map((r) => ({ day: String(r.day), trx: Number(r.trx) }))
  return { points, source: fresh?.source ?? sync?.source ?? 'cache' }
}

/** Totals of the last `days` days over the whole cached history (no filters); used by the advisor. */
export async function windowTotals(address: string, days: number): Promise<Totals> {
  const acc = await account(getNetwork(), address)
  return totalsSliced(inRangeSorted(await mergedOf(acc), days))
}

/**
 * Addresses this account paid before (outgoing transfers incl. tokens), from the local cache only, no network.
 * `known` is false when nothing was ever synced for the account, so callers can word "first time" carefully.
 */
export async function pastRecipients(address: string): Promise<{ addresses: string[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { addresses: [], known: false }
  const acc = await account(network, address)
  const out = new Set<string>()
  await eachItem(acc, (item) => {
    if (item.direction === 'out' && item.counterparty && item.counterparty !== address) out.add(item.counterparty)
  })
  return { addresses: [...out], known: true }
}

/**
 * Outgoing transfers (TRX / tokens) of an account since `sinceMs`, from the local cache only, no network (recurring
 * payments, W33). `known` is false when nothing was ever synced for the account.
 */
export async function recentOutgoing(address: string, sinceMs: number): Promise<{ items: HistoryItem[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { items: [], known: false }
  const acc = await account(network, address)
  const items: HistoryItem[] = []
  await eachItem(acc, (x) => {
    if (x.direction === 'out' && x.sign === -1 && x.time >= sinceMs && x.counterparty) items.push(x)
  })
  return { items, known: true }
}

/**
 * Incoming transfers (TRX / tokens) of an account since `sinceMs`, from the local cache only, no network (invoices,
 * W39). `known` is false when nothing was ever synced for the account.
 */
export async function recentIncoming(address: string, sinceMs: number): Promise<{ items: HistoryItem[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { items: [], known: false }
  const acc = await account(network, address)
  const items: HistoryItem[] = []
  await eachItem(acc, (x) => {
    if (x.direction === 'in' && x.sign === 1 && x.time >= sinceMs && x.counterparty) items.push(x)
  })
  return { items, known: true }
}

/**
 * The `limit` most frequent counterparties (both directions, transfers only) from the local cache, no network.
 * Used by the security checkup. `known` is false when nothing was ever synced for the account.
 */
export async function topCounterparties(address: string, limit: number): Promise<{ addresses: string[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { addresses: [], known: false }
  const acc = await account(network, address)
  const counts = new Map<string, number>()
  await eachItem(acc, (item) => {
    if ((item.direction === 'in' || item.direction === 'out') && item.counterparty && item.counterparty !== address) {
      counts.set(item.counterparty, (counts.get(item.counterparty) ?? 0) + 1)
    }
  })
  const addresses = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([a]) => a)
  return { addresses, known: true }
}

/** Every cached item of an account (any age), and whether the backfill reached its first tx. Accounting export (ADR 0038). */
export async function historyAll(address: string): Promise<{ items: HistoryItem[]; complete: boolean }> {
  const network = getNetwork()
  const acc = await account(network, address)
  const items = await mergedOf(acc)
  return { items, complete: state(network, address, 'all').complete }
}

/** All rows matching range + filters as CSV (history export), with key / contact labels and anomaly flags. */
export async function historyExport(address: string, q: { days: number; filters: HistoryQuery['filters']; anomaly?: HistoryQuery['anomaly'] }): Promise<string> {
  const network = getNetwork()
  const acc = await account(network, address)
  const merged = await mergedOf(acc)
  const listed = new Set(tokensFor(network).map((t) => t.address))
  const labels = keyLabels(network)
  const rows = await filterSliced(inRangeSorted(merged, q.days), q.filters, labels, listed)
  const flags = new Map<string, string[]>()
  for (const a of await accountAnomalies(network, address, acc, { ...DEFAULT_ANOMALY_PARAMS, ...q.anomaly })) {
    const l = flags.get(a.txid) ?? []
    if (!l.includes(a.rule)) l.push(a.rule)
    flags.set(a.txid, l)
  }
  // same text as historyCsv(rows, labels, flags), built in slices
  const lines = [CSV_HEADER.join(',')]
  await eachSlice(rows, (s) => {
    for (const x of s) lines.push(historyCsvLine(x, labels, flags))
  }, 2000)
  return lines.join('\n') + '\n'
}

/**
 * What the live alert check needs to know about an account, from the local cache only (no network): addresses it
 * paid before and the median / count of its earlier sends per unit. `known` is false when nothing was ever synced.
 */
export async function liveContext(
  address: string
): Promise<{ pastRecipients: string[]; medians: Record<string, { median: number; count: number }>; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { pastRecipients: [], medians: {}, known: false }
  const acc = await account(network, address)
  const recipients = new Set<string>()
  const values = new Map<string, number[]>()
  await eachItem(acc, (x) => {
    if (x.direction !== 'out' || !x.counterparty || x.counterparty === address) return
    recipients.add(x.counterparty)
    if (x.paidByMe && x.sign < 0 && x.value && x.result === 'SUCCESS') {
      const list = values.get(x.unit ?? '') ?? []
      list.push(x.value)
      values.set(x.unit ?? '', list)
    }
  })
  const medians: Record<string, { median: number; count: number }> = {}
  for (const [unit, list] of values) {
    const s = list.sort((a, b) => a - b)
    const m = s.length >> 1
    medians[unit] = { median: s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2, count: s.length }
  }
  return { pastRecipients: [...recipients], medians, known: true }
}

/** Approve txs of the cached account history (W8 approvals tab). `known` = the account has cached rows. */
export async function approvalHistory(address: string): Promise<{ items: HistoryItem[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { items: [], known: false }
  const acc = await account(network, address)
  const items: HistoryItem[] = []
  let seen = 0
  for (const x of acc.all.values()) {
    if (x.approval) items.push(x)
    if (++seen % 20_000 === 0) await yieldNow()
  }
  return { items, known: true }
}
