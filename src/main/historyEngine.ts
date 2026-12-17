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
 *
 * ADR 0047: this module is the history engine. In the app it runs in its own process (historyWorker.ts, an Electron
 * utility process); the main process talks to it through the proxy in historyCache.ts. It never touches keys, the
 * vault, node settings or API keys: everything it needs from the main process comes through `EngineHost` (inputs
 * pushed by main, network requests made by main through its rate-limit queues). The benchmark runs it in-process
 * with a host wired straight to the main-process modules (historyHost.ts `localHost`).
 */
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { processContext, processRows, rowTime, rowUid, setFeeStore, parsePage, type Feed } from './historyRows'
import {
  bumpRowCount,
  clearItems,
  countRows,
  createItemTables,
  loadFeedItems,
  moveRowCount,
  saveRowCount,
  storeItems,
  storedRowCount
} from './historyStore'
import { NETWORKS } from './networks'
import { cutSeries, dayList, type Filters, type Totals } from '../shared/historyData'
import {
  DIRS,
  F_APPROVAL,
  F_PAID,
  F_RECEIPT,
  F_TOKEN,
  F_USDT,
  HistoryColumns,
  anomalyView,
  ascendingOrder,
  buildMergedSteps,
  combineDays,
  counterpartiesSteps,
  dayFingerprint,
  dayNumbers,
  daySpans,
  daySumSteps,
  filtersActive,
  rangeCount,
  sameFingerprint,
  type DaySpan,
  type DaySum,
  itemOf,
  mergedItem,
  scanQuerySteps,
  sourceRows,
  tokenSeriesSteps,
  type MergedView,
  type ReceiptRow,
  type ScanResult
} from '../shared/historyColumns'
import type { CounterpartyResult, CounterpartySort } from '../shared/types'
import { CSV_HEADER, historyCsvLine } from '../shared/historyCsv'
import { limiter, runPool } from '../shared/pool'
import { PART_PAGES, advanced, capCutoff, msPerPage, newPart, planParts, storedPrefix, type Part } from '../shared/backfill'
import { runYielding, sortStable, type Steps } from '../shared/chunked'
import { ANOMALY_CAP, DEFAULT_ANOMALY_PARAMS, capAnomalies, detectAnomaliesAscSteps, severityCounts, type Anomaly, type AnomalyParams, type AnomalyResult } from '../shared/anomaly'
import { buildAccounting, neededDays, rowsCsv, summaryCsv, type PriceMap } from '../shared/accounting'
import { reconstructBalances, type BalanceDelta } from '../shared/portfolioHistory'
import type {
  BalanceHistory,
  HistoryFeedStatus,
  HistoryItem,
  HistoryQuery,
  HistoryQueryResult,
  HistorySummary,
  NetworkId,
  TokenConfig,
  TokenSeries
} from '../shared/types'

/** What the engine needs from the main process (ADR 0047). */
export interface EngineHost {
  /** the app's current network */
  network(): NetworkId
  /** the SQLite cache file */
  cachePath(): string
  /** listed tokens of a network */
  tokens(network: NetworkId): TokenConfig[]
  /** address -> label text (own key > contact > watch-only, shared/labels.ts) for a network */
  labels(network: NetworkId): Map<string, string>
  /** addresses of the keys that can sign here (never watch-only, see CLAUDE.md "watch-only is not trust") */
  own(): Set<string>
  /** senders a recent check found blacklisted on `contract` (cache only, never fetches; intel.ts) */
  knownBlacklisted(network: string, contract: string, addresses: string[]): string[]
  /** one raw TronGrid v1 page as response text (main: node rate-limit queue, API key); `parallel` = the queue's concurrency */
  fetchPage(network: string, address: string, feed: Feed, q: { fingerprint?: string; min?: number; max?: number }): Promise<{ text: string; source: string; fallback: boolean; parallel?: number }>
  /** `gettransactioninfobyid` on the current node (undefined when the network changed) */
  txInfo(network: string, txid: string): Promise<any>
  /** check senders against the USDT blacklist (intel.ts, budgeted); stops when the sync of `caller` is stopped */
  checkSenders(network: string, contract: string, senders: string[], caller: string): Promise<number>
  /** daily TRX balances (Tronscan) */
  balanceHistory(network: string, address: string, days: number): Promise<BalanceHistory>
  /** a sync made progress (forwarded to the windows as `history-progress`) */
  progress(p: { address: string; network: string; feed: Feed | 'receipts'; added: number; phase: 'new' | 'older' }): void
  /** a request was saved (request counter, ADR 0043) */
  saved(name: string): void
}

let hostImpl: EngineHost | undefined
export function setHost(h: EngineHost): void {
  hostImpl = h
}
const host = (): EngineHost => {
  if (!hostImpl) throw new Error('history engine: no host set')
  return hostImpl
}
const getNetwork = (): NetworkId => host().network()

const FEEDS: Feed[] = ['all', 'trc20', 'usdt']
const DIR_IN = DIRS.indexOf('in')
const DIR_OUT = DIRS.indexOf('out')
/** rows fetched per backfill run and feed (the USDT feed gets more: the USDT chart needs its whole range) */
const BUDGET: Record<Feed, number> = { all: 5000, trc20: 5000, usdt: 20000 }
/** a fast queue (keyed TronGrid: 16) reads this many times the budget per run: a busy address (an exchange hot
 * wallet: 5,000 rows ≈ one hour) would otherwise stop after a few seconds */
const FAST_QUEUE = 12
const FAST_BUDGET_X = 10
const budgetOf = (feed: Feed, parallel: number): number => BUDGET[feed] * (parallel >= FAST_QUEUE ? FAST_BUDGET_X : 1)
/** re-read this much before `newest` on forward sync, in case rows with the same timestamp arrived late */
const OVERLAP_MS = 120_000

export const cachePath = (): string => host().cachePath()

let db: DatabaseSync | undefined
function open(): DatabaseSync {
  if (db) return db
  db = new DatabaseSync(cachePath())
  // the main process keeps a few small tables in the same file (cacheFile.ts): wait for its short locks
  db.exec(`
    PRAGMA busy_timeout = 2000;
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
  // ADR 0054: rows below the floor were dropped by the row cap (older databases get the column here)
  try {
    db.exec('ALTER TABLE sync ADD COLUMN floor INTEGER')
  } catch {
    // already there
  }
  // ADR 0053: unfiltered totals per UTC day (fees, resources, deposits, kind counts, fee chart), JSON per day
  db.exec(`CREATE TABLE IF NOT EXISTS day_sums (
      network TEXT NOT NULL, address TEXT NOT NULL, day INTEGER NOT NULL, ctx TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (network, address, day)
    ) WITHOUT ROWID`)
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

/**
 * Raw row count of a feed (W45): kept in `row_counts` by `insert` (historyStore.ts), so no COUNT(*) walks the index
 * on every query. An unknown count is counted in slices (`knownCount`) and stored unless an insert raced with it
 * (`countEpoch`); meanwhile the status shows the loaded index's count of the feed.
 */
const countEpoch = new Map<string, number>()
const counting = new Map<string, Promise<number>>()
const countKey = (network: string, address: string, feed: string) => `${network}:${address}:${feed}`

function rowCount(network: string, address: string, feed: Feed): number {
  const n = storedRowCount(open(), network, address, feed)
  if (n !== undefined) return n
  void knownCount(network, address, feed).catch(() => undefined)
  return accounts.get(`${network}:${address}`)?.cols.feedRows[feed] ?? 0
}

/** The feed's raw row count without a long synchronous call: stored, else counted in slices (and stored). */
function knownCount(network: string, address: string, feed: Feed): Promise<number> {
  const k = countKey(network, address, feed)
  const pending = counting.get(k)
  if (pending) return pending
  const p = (async () => {
    const d = open()
    let counted = 0
    for (let attempt = 0; attempt < 3; attempt++) {
      const n = storedRowCount(d, network, address, feed)
      if (n !== undefined) return n
      const epoch = countEpoch.get(k)
      counted = await countRows(d, network, address, feed, yieldNow)
      if (countEpoch.get(k) === epoch) {
        saveRowCount(d, network, address, feed, counted)
        return counted
      }
    }
    return counted // inserts kept racing (a long sync): the next caller counts again
  })().finally(() => counting.delete(k))
  counting.set(k, p)
  return p
}

function state(network: string, address: string, feed: Feed): HistoryFeedStatus {
  const d = open()
  const s: any = d.prepare('SELECT newest, oldest, complete, synced_at, floor FROM sync WHERE network=? AND address=? AND feed=?').get(network, address, feed)
  return {
    feed,
    count: rowCount(network, address, feed),
    newest: s?.newest ?? undefined,
    oldest: s?.oldest ?? undefined,
    complete: !!s?.complete,
    syncedAt: s?.synced_at ?? undefined,
    floor: s?.floor ?? undefined
  }
}

function saveState(network: string, address: string, s: HistoryFeedStatus): void {
  const d = open()
  const prev: any = d.prepare('SELECT synced_at FROM sync WHERE network=? AND address=? AND feed=?').get(network, address, s.feed)
  moveRowCount(d, network, address, s.feed, prev?.synced_at ?? null, s.syncedAt ?? null)
  d
    .prepare(
      `INSERT INTO sync (network, address, feed, newest, oldest, complete, synced_at, floor) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (network, address, feed) DO UPDATE SET
         newest = excluded.newest, oldest = excluded.oldest, complete = excluded.complete, synced_at = excluded.synced_at,
         floor = excluded.floor`
    )
    .run(network, address, s.feed, s.newest ?? null, s.oldest ?? null, s.complete ? 1 : 0, s.syncedAt ?? null, s.floor ?? null)
}

/** rows per write transaction; the event loop gets a turn whenever WRITE_SLICE_MS of writing has passed */
const WRITE_CHUNK = 10
const WRITE_SLICE_MS = 12

/**
 * Run `write(from, to)` over [0, n) in chunks of WRITE_CHUNK, yielding whenever WRITE_SLICE_MS has passed. A sync
 * page of 200 `INSERT OR IGNORE`s in one go took ~100 ms on a cold file cache (W45).
 */
async function chunkedWrites(n: number, write: (from: number, to: number) => void): Promise<void> {
  let start = performance.now()
  for (let i = 0; i < n; i += WRITE_CHUNK) {
    if (performance.now() - start >= WRITE_SLICE_MS) {
      await yieldNow()
      start = performance.now()
    }
    write(i, Math.min(n, i + WRITE_CHUNK))
  }
}

/**
 * Insert rows, ignoring ones already stored. Returns the new rows and the time span of the page. Written in chunks
 * with the event loop free in between (see chunkedWrites).
 */
async function insert(
  network: string,
  address: string,
  feed: Feed,
  rows: any[]
): Promise<{ added: number; fresh: any[]; min?: number; max?: number }> {
  const d = open()
  const stmt = d.prepare('INSERT OR IGNORE INTO rows (network, address, feed, uid, time, raw) VALUES (?, ?, ?, ?, ?, ?)')
  let added = 0
  const fresh: any[] = []
  let min: number | undefined
  let max: number | undefined
  const k = countKey(network, address, feed)
  await chunkedWrites(rows.length, (from, to) => {
    let chunkAdded = 0
    d.exec('BEGIN')
    try {
      for (const r of rows.slice(from, to)) {
        const t = rowTime(feed, r)
        const n = Number(stmt.run(network, address, feed, rowUid(feed, r), t, JSON.stringify(r)).changes)
        chunkAdded += n
        if (n) fresh.push(r)
        min = min === undefined ? t : Math.min(min, t)
        max = max === undefined ? t : Math.max(max, t)
      }
      bumpRowCount(d, network, address, feed, chunkAdded)
      d.exec('COMMIT')
    } catch (e) {
      d.exec('ROLLBACK')
      throw e
    }
    if (chunkAdded) countEpoch.set(k, (countEpoch.get(k) ?? 0) + 1)
    added += chunkAdded
  })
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

interface SyncJob {
  stop: boolean
  /** the account's cache was cleared: rows and state of this run must not be written any more */
  cleared?: boolean
  /** backfill page requests of all feeds together: a keyed node's queue keeps slots for the selected account */
  limit: ReturnType<typeof limiter>
  /** size of `limit`: SYNC_PARALLEL until a page tells the queue's concurrency */
  slots: number
}
/** windows of one feed read side by side, and page requests in flight per sync (ADR 0051): at least SYNC_PARALLEL,
 * on a bigger queue all of it but FREE_SLOTS, kept for the selected account and user actions */
const FEED_PARALLEL = 8
const SYNC_PARALLEL = 6
const FREE_SLOTS = 4
const PAGE_ROWS = 200
const running = new Map<string, SyncJob & { done: Promise<HistoryFeedStatus[]> }>()
let lastSource: { host: string; fallback: boolean } | undefined

function progress(address: string, network: string, feed: Feed | 'receipts', added: number, phase: 'new' | 'older'): void {
  host().progress({ address, network, feed, added, phase })
}

/** One parsed raw page of a feed, fetched by the main process (its rate-limit queue and node settings). */
async function fetchRaw(
  network: string,
  address: string,
  feed: Feed,
  q: { fingerprint?: string; min?: number; max?: number }
): Promise<{ rows: any[]; next?: string; source: string; fallback: boolean; parallel: number }> {
  const page = await host().fetchPage(network, address, feed, q)
  const { rows, fingerprint } = parsePage(feed, page.text)
  return { rows, next: fingerprint, source: page.source, fallback: page.fallback, parallel: page.parallel ?? 1 }
}

async function syncFeed(network: string, address: string, feed: Feed, job: SyncJob): Promise<void> {
  const s = state(network, address, feed)

  // 1) forward: everything newer than what we have (bounded by nature: it's only what happened since last sync)
  if (s.newest !== undefined) {
    let fp: string | undefined
    let added = 0
    // fixed for the whole run: TronGrid rejects a fingerprint whose query params changed (HTTP 400, "fingerprint
    // does not match current set of params"), and s.newest moves forward with the first page
    const min = s.newest - OVERLAP_MS
    // pages come newest first, so `newest` moves only once the last one is in: stopping (or failing) halfway would
    // otherwise leave the pages not read yet as a hole no later sync looks at
    let newest = s.newest
    do {
      const page = await fetchRaw(network, address, feed, { fingerprint: fp, min })
      if (job.cleared) return
      lastSource = { host: page.source, fallback: page.fallback }
      const r = await insert(network, address, feed, page.rows)
      if (r.max !== undefined) newest = Math.max(newest, r.max)
      added += r.added
      if (r.added) progress(address, network, feed, added, 'new')
      fp = page.next
    } while (fp && !job.stop)
    if (!fp) s.newest = newest
  }

  // 2) backfill: older rows, up to the budget; the rest continues next time. Never below the row cap's floor
  if (!s.complete && !atFloor(s) && !job.stop) await backfill(network, address, feed, job, s)

  if (job.cleared) return
  s.syncedAt = Date.now()
  saveState(network, address, s)
}

/**
 * Read older rows in rounds (ADR 0051). The first round is one page: it tells how much time a page covers and how
 * parallel the node's queue is. Later rounds read several adjacent time windows side by side, or, on a one-at-a-time
 * queue, follow a single one to the end of the budget (windows cost extra requests). After every page the state moves
 * to the end of the part stored without a hole. A failed parallel round goes on one request at a time.
 */
async function backfill(network: string, address: string, feed: Feed, job: SyncJob, s: HistoryFeedStatus): Promise<void> {
  let fetched = 0
  let added = 0
  let parallel = 0 // unknown before the first page
  let budget = BUDGET[feed]
  let pace: number | undefined

  const round = async (parts: Part[], maxPages: (p: Part) => number): Promise<void> => {
    let failed = false
    const read = async (p: Part): Promise<void> => {
      let fp: string | undefined
      do {
        const page = await job.limit(() => fetchRaw(network, address, feed, { fingerprint: fp, min: p.min, max: p.max }))
        if (job.cleared) return
        lastSource = { host: page.source, fallback: page.fallback }
        if (!parallel) {
          parallel = Math.min(FEED_PARALLEL, page.parallel)
          budget = budgetOf(feed, page.parallel)
          job.slots = Math.max(job.slots, page.parallel - FREE_SLOTS)
        }
        const r = await insert(network, address, feed, page.rows)
        if (job.cleared) return
        fetched += page.rows.length
        added += r.added
        p.pages++
        if (r.min !== undefined) p.oldest = Math.min(p.oldest ?? r.min, r.min)
        if (r.max !== undefined) p.newest = Math.max(p.newest ?? r.max, r.max)
        fp = page.next
        p.done = !fp
        const stored = storedPrefix(parts)
        if (stored.oldest !== undefined) s.oldest = Math.min(s.oldest ?? stored.oldest, stored.oldest)
        // the very first page of an account sets `newest`; everything later is older
        if (parts[0].newest !== undefined) s.newest = Math.max(s.newest ?? parts[0].newest, parts[0].newest)
        s.complete = stored.complete
        saveState(network, address, s)
        if (r.added) progress(address, network, feed, added, 'older')
      } while (fp && !job.stop && !failed && ((p.pages < maxPages(p) && (parts.length > 1 || fetched < budget)) || !advanced(p)))
    }
    await runPool(parts, parts.length, (p) =>
      read(p).catch((e) => {
        failed = true
        throw e
      })
    )
  }

  do {
    const pagesLeft = Math.ceil((budget - fetched) / PAGE_ROWS)
    const count = Math.min(parallel, Math.ceil(pagesLeft / PART_PAGES))
    const split = count > 1 && pace !== undefined && s.oldest !== undefined
    const single = parallel ? Infinity : 1 // read before the round: its first page sets `parallel`
    const parts = split ? planParts(s.oldest!, pace!, count) : [newPart(s.oldest)]
    try {
      // a window much denser than estimated is cut off: the next round starts there with its density
      await round(parts, (p) => (split ? (p.min === undefined ? PART_PAGES : PART_PAGES * 3) : single))
    } catch (e) {
      if (!split || job.stop) throw e
      parallel = 1
    }
    if (job.cleared) return
    pace = msPerPage(storedPrefix(parts).last) ?? pace
  } while (!s.complete && !job.stop && fetched < budget)
}

/** a sync that finished this recently is reused: History, Insights and Checkup open one after another (ADR 0043) */
const REUSE_SYNC_MS = 5_000
const finished = new Map<string, number>()

/**
 * Fetch new rows and continue the backfill for every feed. Concurrent calls for the same account share one run.
 * `allReceipts`: keep reading receipts of incoming token transfers until none is left (not just one batch).
 */
export function syncHistory(address: string, opts?: { allReceipts?: boolean }): Promise<HistoryFeedStatus[]> {
  const network = getNetwork()
  const key = `${network}:${address}`
  const existing = running.get(key)
  const all = !!opts?.allReceipts
  // a plain sync shares the running one; "load all receipts" waits for it, then runs with the flag
  if (existing) return all ? existing.done.catch(() => undefined).then(() => syncHistory(address, opts)) : existing.done
  const doneAt = finished.get(key)
  if (!all && doneAt !== undefined && Date.now() - doneAt < REUSE_SYNC_MS) {
    host().saved('history-sync')
    return Promise.resolve(FEEDS.map((f) => state(network, address, f)))
  }
  const job: SyncJob & { done: Promise<HistoryFeedStatus[]> } = { stop: false, slots: SYNC_PARALLEL, limit: undefined as unknown as SyncJob['limit'], done: undefined as unknown as Promise<HistoryFeedStatus[]> }
  job.limit = limiter(() => job.slots)
  job.done = (async () => {
    try {
      // the feeds are independent: side by side (the host queue paces them). A failed one doesn't cut the others short
      const feeds = await Promise.allSettled(FEEDS.map((feed) => syncFeed(network, address, feed, job)))
      const failed = feeds.find((f) => f.status === 'rejected')
      if (failed) throw failed.reason
      if (!job.stop) await enrichIncoming(network, address, job, all).catch(() => undefined)
      if (!job.stop) await capRows(network, address)
      if (!job.stop) await enrichBlacklist(network, address, job).catch(() => undefined)
      if (!job.stop) finished.set(key, Date.now())
      return FEEDS.map((f) => state(network, address, f))
    } finally {
      running.delete(key)
    }
  })()
  running.set(key, job)
  return job.done
}

// ---------- row cap (ADR 0054) ----------

/** rows kept per feed; a feed over 1.25 × this is cut at a day boundary */
let ROW_CAP = 100_000
/** tests: a small cap */
export const setRowCap = (n: number): void => {
  ROW_CAP = n
}
const DAY_MS = 86_400_000
/** the feed reached the row cap's floor: nothing older is read again */
export const atFloor = (s: HistoryFeedStatus): boolean => s.floor !== undefined && s.oldest !== undefined && s.oldest <= s.floor

/** lowest floor of the account's feeds (they share one), undefined = never capped */
function accountFloor(network: string, address: string): number | undefined {
  try {
    const r: any = open().prepare('SELECT MAX(floor) AS f FROM sync WHERE network=? AND address=?').get(network, address)
    return r?.f ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Keep the account within ROW_CAP rows per feed: bring its day sums up to date (they outlive the rows), then drop
 * every row, stored item and count older than one common day boundary, and set each feed's floor there.
 */
async function capRows(network: string, address: string): Promise<void> {
  const d = open()
  const counts = await Promise.all(FEEDS.map((f) => knownCount(network, address, f)))
  const kth = FEEDS.map((f) => {
    const r: any = d.prepare('SELECT time FROM rows WHERE network=? AND address=? AND feed=? ORDER BY time DESC LIMIT 1 OFFSET ?').get(network, address, f, ROW_CAP - 1)
    return r ? Number(r.time) : undefined
  })
  const cut = capCutoff(counts, kth, ROW_CAP, Date.now())
  if (cut === undefined) return
  const key = `${network}:${address}`
  // the day sums of the days about to lose their rows are computed (and stored) now
  const acc = await account(network, address)
  // no processing context (fee parameters unknown): day sums are not stored, so nothing may lose its rows yet
  if (!sumsCtx(acc)) return
  await daySums(network, address, acc, await viewOf(acc))
  const pick = d.prepare('SELECT uid FROM rows WHERE network=? AND address=? AND feed=? AND time<? LIMIT 1000')
  const delRow = d.prepare('DELETE FROM rows WHERE network=? AND address=? AND feed=? AND uid=?')
  const delItem = d.prepare('DELETE FROM items WHERE network=? AND address=? AND feed=? AND uid=?')
  for (const feed of FEEDS) {
    for (;;) {
      const uids = (pick.all(network, address, feed, cut) as any[]).map((r) => String(r.uid))
      if (!uids.length) break
      d.exec('BEGIN')
      try {
        for (const uid of uids) {
          delRow.run(network, address, feed, uid)
          delItem.run(network, address, feed, uid)
        }
        bumpRowCount(d, network, address, feed, -uids.length)
        d.exec('COMMIT')
      } catch (e) {
        d.exec('ROLLBACK')
        throw e
      }
      const k = countKey(network, address, feed)
      countEpoch.set(k, (countEpoch.get(k) ?? 0) + 1)
      await yieldNow()
    }
    const s = state(network, address, feed)
    s.floor = Math.max(s.floor ?? cut, cut)
    if (s.oldest === undefined || s.oldest < cut) s.oldest = cut
    s.complete = false
    saveState(network, address, s)
  }
  // the index is rebuilt from what is left at its next use (day sums included, frozen days read back)
  accounts.delete(key)
}

export function stopHistorySync(address: string): void {
  const job = running.get(`${getNetwork()}:${address}`)
  if (job) job.stop = true
}

// ---------- read: columnar account index + queries ----------

/**
 * Processed history of an account as a columnar index (ADR 0042, src/shared/historyColumns.ts): typed arrays and
 * string tables, a few MB for 100k rows, updated incrementally as sync inserts rows. No `HistoryItem` objects are
 * kept: queries run over the columns and only the rows that leave the main process (a page, an export, small lists)
 * are rebuilt as items. Indexes are kept by memory (LRU within INDEX_BUDGET), so portfolio / insights walking every
 * account no longer reload them.
 */
interface Account {
  cols: HistoryColumns
  /** merged view (mergeFeeds order), valid for one `cols.rowsVersion` */
  view?: MergedView
  viewPending?: Promise<MergedView>
  anomalies?: Anomaly[]
  anomalyKey?: string
  /** rows or receipts changed since `anomalies` was computed */
  anomaliesStale?: boolean
  anomalyPending?: { key: string; promise: Promise<Anomaly[]> }
  /** incoming USDT senders, newest first (own keys not yet excluded) */
  senders?: { version: number; list: string[] }
  /** per feed: the processing context the stored items are valid for (absent = do not write new items) */
  storeCtx: Partial<Record<Feed, string>>
  /** ADR 0053: day summaries (loaded from `day_sums`, checked against the index), valid for one `cols.version` */
  days?: { version: number; view: MergedView; spans: DaySpan[]; map: Map<number, DaySum> }
  daysPending?: Promise<{ spans: DaySpan[]; map: Map<number, DaySum> }>
  /** summaries read from `day_sums` at the first use (not yet checked) */
  daysLoaded?: boolean
}
/** memory for loaded indexes (a 100k-row account takes ~10 MB); the least recently used ones beyond it are dropped */
const INDEX_BUDGET = 96 * 1024 * 1024
/** let pending events run (keeps the window responsive during long work in the main process) */
const yieldNow = () => new Promise<void>((r) => setImmediate(r))
const accounts = new Map<string, Account>()
const loading = new Map<string, Promise<Account>>()

const accountBytes = (a: Account): number =>
  a.cols.memBytes() + (a.view ? a.view.order.byteLength + a.view.overlay.byteLength : 0) + (a.anomalies?.length ?? 0) * 300

/** Drop least recently used indexes while over budget (the most recent one always stays). */
function evict(): void {
  let total = 0
  for (const a of accounts.values()) total += accountBytes(a)
  for (const [k, a] of accounts) {
    if (total <= INDEX_BUDGET || accounts.size <= 1) break
    total -= accountBytes(a)
    accounts.delete(k)
  }
}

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
    const cols = new HistoryColumns()
    const acc: Account = { cols, storeCtx: {} }
    // processed items come from the `items` table (ADR 0026) straight into the columns; only rows without a stored
    // item are parsed and processed. Everything runs in slices with the event loop free in between.
    for (const feed of FEEDS) {
      const ctx = await processContext(feed)
      const sink = { set: (uid: string, item: HistoryItem) => cols.set(feed, uid, item) }
      const total = await knownCount(network, address, feed)
      const r = await loadFeedItems(d, network, address, feed, ctx, (rows) => processRows(address, feed, rows), sink, yieldNow, total)
      if (r.writable) acc.storeCtx[feed] = ctx
    }
    // receipts in keyset pages (15k rows in one query blocked ~50 ms on the bench account)
    const page = d.prepare('SELECT * FROM receipts WHERE network=? AND txid > ? ORDER BY txid LIMIT 2000')
    for (let after = ''; ; ) {
      const recs = page.all(network, after) as any[]
      for (const rec of recs) {
        const tid = cols.txids.find(String(rec.txid))
        if (tid >= 0) for (const r of cols.tokenRows(tid)) if (cols.isIncoming(r)) cols.patchReceipt(r, rec)
      }
      if (recs.length < 2000) break
      after = String(recs[recs.length - 1].txid)
      await yieldNow()
    }
    cols.compact()
    accounts.set(key, acc)
    evict()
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
  const uids = rows.map((r) => rowUid(feed, r))
  uids.forEach((uid, i) => acc.cols.set(feed, uid, items[i]))
  // persist while the processing context is still the one the account was loaded with; otherwise the next cold load
  // finds the rows without items and processes them
  const want = acc.storeCtx[feed]
  if (want && (await processContext(feed)) === want) {
    try {
      await chunkedWrites(uids.length, (from, to) => storeItems(open(), network, address, feed, uids.slice(from, to), items.slice(from, to)))
    } catch {
      // the store is only a cache: raw rows stay the source of truth
    }
  }
  // anomalies are recomputed lazily; while a sync runs the previous result is kept (see accountAnomalies)
  acc.anomaliesStale = true
}

/** Run a long pure computation in slices, letting the event loop run between them. */
const sliced = <T>(g: Steps<T>): Promise<T> => runYielding(g, yieldNow)

/** The merged view (mergeFeeds order) of an account; concurrent callers share one build, built in slices. */
async function viewOf(acc: Account): Promise<MergedView> {
  const c = acc.cols
  if (acc.view && acc.view.version === c.rowsVersion) return acc.view
  if (!acc.viewPending) {
    const v = c.rowsVersion
    const p = sliced(buildMergedSteps(c))
      .then((m) => {
        // rows that arrived while merging make this result stale: hand it to the callers, but don't keep it
        const view = { ...m, version: v }
        if (c.rowsVersion === v) acc.view = view
        return view
      })
      .finally(() => {
        acc.viewPending = undefined
      })
    acc.viewPending = p
  }
  return acc.viewPending
}

/** Visit every source row (the `all` feed rows, then the token rows, in insertion order), yielding now and then. */
async function eachRow(acc: Account, fn: (r: number) => void, size = 20_000): Promise<void> {
  let n = 0
  for (const r of sourceRows(acc.cols)) {
    fn(r)
    if (++n % size === 0) await yieldNow()
  }
}

/** Rebuild the items of rows (in order), yielding every `size` items. */
async function itemsOf(rows: ArrayLike<number>, make: (r: number) => HistoryItem, size = 2000): Promise<HistoryItem[]> {
  const out: HistoryItem[] = new Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    out[i] = make(rows[i])
    if (i % size === size - 1) await yieldNow()
  }
  return out
}

// ---------- incoming fees (receipts) ----------

/** receipts fetched per sync run (keyless mainnet TronGrid does ~3 req/s) */
const RECEIPT_BUDGET = 300
/** receipts read at once: half of a keyed node's queue (nodes.ts), the rest stays free for the selected account */
const RECEIPT_PARALLEL = 4

/**
 * Read the receipts of incoming token transfers (newest first, budgeted) so the fees their senders burned are known.
 * Stored per network; applied to the in-memory index as they arrive. `all`: batch after batch until none is left
 * (a tx the node doesn't know is tried once per run, so the loop ends).
 */
async function enrichIncoming(network: string, address: string, job: { stop: boolean }, all = false): Promise<void> {
  const acc = await account(network, address)
  const c = acc.cols
  const ins = open().prepare(
    'INSERT OR REPLACE INTO receipts (network, txid, fee, net_fee, energy_fee, energy, bandwidth) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  const tried = new Set<number>()
  let done = 0
  for (;;) {
    const todo: string[] = []
    // the incoming transfers without a receipt, newest first (stable: insertion order on ties, as before)
    const pending: number[] = []
    for (let r = 0; r < c.n; r++) if (c.flags[r] & F_TOKEN && c.isIncoming(r) && !(c.flags[r] & F_RECEIPT)) pending.push(r)
    for (const r of await sliced(sortStable(pending, (a, b) => c.time[b] - c.time[a]))) {
      const tid = c.tx[r]
      if (tried.has(tid)) continue
      tried.add(tid)
      todo.push(c.txids.str(tid))
      if (todo.length >= RECEIPT_BUDGET) break
    }
    done += await readReceipts(network, address, c, acc, ins, todo, job, done)
    if (!all || job.stop || getNetwork() !== network || todo.length < RECEIPT_BUDGET) break
  }
  if (done) progress(address, network, 'receipts', done, 'older')
}

/** one batch of receipts; returns how many were stored */
async function readReceipts(
  network: string,
  address: string,
  c: Awaited<ReturnType<typeof account>>['cols'],
  acc: Awaited<ReturnType<typeof account>>,
  ins: ReturnType<ReturnType<typeof open>['prepare']>,
  todo: string[],
  job: { stop: boolean },
  before: number
): Promise<number> {
  let done = 0
  const stopped = (): boolean => job.stop || getNetwork() !== network
  const read = async (txid: string): Promise<void> => {
    const info: any = await host().txInfo(network, txid)
    if (!info?.id) return // not found on this node: try again next run
    const r: ReceiptRow = {
      fee: Number(info.fee ?? 0),
      net_fee: Number(info.receipt?.net_fee ?? 0),
      energy_fee: Number(info.receipt?.energy_fee ?? 0),
      energy: Number(info.receipt?.energy_usage_total ?? 0),
      bandwidth: Number(info.receipt?.net_usage ?? 0)
    }
    ins.run(network, txid, r.fee, r.net_fee, r.energy_fee, r.energy, r.bandwidth)
    const tid = c.txids.find(txid)
    if (tid >= 0) for (const row of c.tokenRows(tid)) if (c.isIncoming(row) && !(c.flags[row] & F_RECEIPT)) c.patchReceipt(row, r)
    acc.anomaliesStale = true // the sync keeps serving the previous flags until it ends (see accountAnomalies)
    done++
    if ((before + done) % 10 === 0) progress(address, network, 'receipts', before + done, 'older')
  }
  await runPool(todo, RECEIPT_PARALLEL, read, stopped)
  return done
}

/** distinct counterparties of incoming USDT transfers (newest first), own keys excluded; cached per index version */
async function usdtSenders(acc: Account, own: Set<string>): Promise<string[]> {
  const c = acc.cols
  let s = acc.senders
  if (!s || s.version !== c.version) {
    const v = c.version
    // sort only the incoming USDT rows: same order as sorting every token row (the sort is stable)
    const rows: number[] = []
    for (let r = 0; r < c.n; r++) if (c.flags[r] & F_TOKEN && c.flags[r] & F_USDT && c.sign[r] > 0 && c.cp[r] >= 0) rows.push(r)
    const sorted = await sliced(sortStable(rows, (a, b) => c.time[b] - c.time[a]))
    s = { version: v, list: [...new Set(sorted.map((r) => c.str(c.cp[r])!))] }
    acc.senders = s
  }
  return s.list.filter((a) => !own.has(a))
}

const ownSet = (): Set<string> => host().own()

/** W18: check incoming USDT senders against the USDT blacklist (budgeted per sync, cached 24 h in intel.ts). */
async function enrichBlacklist(network: string, address: string, job: { stop: boolean }): Promise<void> {
  const contract = NETWORKS[network as NetworkId]?.usdt
  if (!contract) return
  const acc = await account(network, address)
  const senders = await usdtSenders(acc, ownSet())
  if (!senders.length) return
  const n = await host().checkSenders(network, contract, senders, address)
  if (n) {
    acc.anomalies = undefined
    progress(address, network, 'receipts', n, 'older')
  }
}

/** Anomalies over the whole cached history (cached per account until rows change or params differ). */
async function accountAnomalies(network: string, address: string, acc: Account, params: AnomalyParams): Promise<Anomaly[]> {
  const view = await viewOf(acc)
  const usdt = NETWORKS[network as NetworkId]?.usdt
  const blacklisted = usdt ? host().knownBlacklisted(network, usdt, await usdtSenders(acc, ownSet())) : []
  const key = JSON.stringify(params) + '|' + blacklisted.join(',')
  if (acc.anomalies && acc.anomalyKey === key) {
    // fresh, or a sync is still adding pages: every rule over the whole history after each page is wasted work
    if (!acc.anomaliesStale || running.has(`${network}:${address}`)) return acc.anomalies
  }
  // concurrent callers (history tab, insights, export) share one run
  if (acc.anomalyPending?.key === key) return acc.anomalyPending.promise
  const own = [...ownSet()]
  const listed = host().tokens(network as NetworkId).map((t) => ({ contract: t.address, symbol: t.symbol }))
  const c = acc.cols
  const v = c.version
  const asc = ascendingOrder(view, c.time)
  const promise: Promise<Anomaly[]> = sliced(detectAnomaliesAscSteps(asc.length, anomalyView(c, view, asc), { own, listed, blacklisted }, params))
    .then((list) => {
      // a result for older rows is still returned, but only a current one is kept as the cache
      if (c.version === v) {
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
const keyLabels = (network: NetworkId = getNetwork()): Map<string, string> => host().labels(network)

// ---------- day summaries (ADR 0053) ----------

/** bump when `daySumSteps` output changes: stored summaries of another version are computed again */
const DAY_SUM_SCHEMA = 1

/** what stored summaries are valid for: the processing contexts of the loaded items (none = keep them in memory only) */
function sumsCtx(acc: Account): string | undefined {
  const parts = FEEDS.map((f) => acc.storeCtx[f])
  if (parts.some((x) => !x)) return undefined
  return createHash('sha1').update(JSON.stringify([DAY_SUM_SCHEMA, ...parts])).digest('hex')
}

/**
 * The account's day summaries, current for the index: stored ones are read once, every day of the merged view is
 * checked against its fingerprint (one pass, no strings), and only new or changed days are summed (and stored).
 * Concurrent callers share one run.
 */
async function daySums(network: string, address: string, acc: Account, view: MergedView): Promise<{ spans: DaySpan[]; map: Map<number, DaySum> }> {
  const c = acc.cols
  const cur = acc.days
  if (cur && cur.version === c.version && cur.view === view) return cur
  if (acc.daysPending) return acc.daysPending
  const p = (async () => {
    const version = c.version
    const ctx = sumsCtx(acc)
    const floor = accountFloor(network, address)
    /** day numbers below this are frozen (ADR 0054) */
    const frozenBelow = floor === undefined ? -Infinity : Math.floor(floor / DAY_MS)
    const map = cur?.map ?? new Map<number, DaySum>()
    if (!acc.daysLoaded) {
      acc.daysLoaded = true
      if (ctx) {
        try {
          const d = open()
          // ADR 0054: days below the floor have no rows to sum again: they stay whatever their context
          d.prepare('DELETE FROM day_sums WHERE network=? AND address=? AND ctx<>? AND day>=?').run(network, address, ctx, frozenBelow)
          for (const r of d.prepare('SELECT day, data FROM day_sums WHERE network=? AND address=?').all(network, address) as any[]) {
            map.set(Number(r.day), JSON.parse(String(r.data)))
          }
        } catch {
          // a cache: summed again below
        }
      }
    }
    const spans = daySpans(c, view)
    const changed: DaySum[] = []
    const live = new Set<number>()
    let work = 0
    for (const s of spans) {
      live.add(s.day)
      const have = map.get(s.day)
      if (!have || !sameFingerprint(have, dayFingerprint(c, view, s.lo, s.hi))) {
        const sum = await sliced(daySumSteps(c, view, s.day, s.lo, s.hi))
        map.set(s.day, sum)
        changed.push(sum)
        work += s.hi - s.lo
      } else work += (s.hi - s.lo) >> 4
      if (work >= 20_000) {
        work = 0
        await yieldNow()
      }
    }
    const gone = [...map.keys()].filter((d) => !live.has(d) && d >= frozenBelow)
    for (const d of gone) map.delete(d)
    // stored only while this index is still the account's (a cleared account must not get them back)
    if (ctx && (changed.length || gone.length) && accounts.get(`${network}:${address}`) === acc) {
      try {
        const d = open()
        const up = d.prepare('INSERT OR REPLACE INTO day_sums (network, address, day, ctx, data) VALUES (?, ?, ?, ?, ?)')
        await chunkedWrites(changed.length, (from, to) => {
          for (const x of changed.slice(from, to)) up.run(network, address, x.day, ctx, JSON.stringify(x))
        })
        const del = d.prepare('DELETE FROM day_sums WHERE network=? AND address=? AND day=?')
        for (const day of gone) del.run(network, address, day)
      } catch {
        // a cache: the next query sums the days again
      }
    }
    const res = { spans, map }
    // rows or receipts that arrived meanwhile: the result is handed out, the next call checks again
    if (c.version === version) acc.days = { version, view, ...res }
    return res
  })().finally(() => {
    acc.daysPending = undefined
  })
  acc.daysPending = p
  return p
}

/**
 * Unfiltered range results (counts, totals, fee buckets) from the day summaries: the whole days in range as they are,
 * the oldest (partial) day summed for its part inside the range.
 */
async function rangeFromDays(
  network: string,
  address: string,
  acc: Account,
  view: MergedView,
  from: number,
  days: string[],
  dayNums: number[]
): Promise<ReturnType<typeof combineDays> & { rowsTotal: number }> {
  const { spans, map } = await daySums(network, address, acc, view)
  const c = acc.cols
  const cut = rangeCount(view, c.time, from)
  const parts: DaySum[] = []
  for (const s of spans) {
    if (s.lo >= cut) break
    const whole = s.hi <= cut && map.get(s.day)
    parts.push(whole || (await sliced(daySumSteps(c, view, s.day, s.lo, Math.min(s.hi, cut)))))
  }
  const rows = combineDays(parts, days, dayNums)
  // ADR 0054: days whose rows the row cap dropped count with their stored sums (whole days in range)
  const live = new Set(spans.map((s) => s.day))
  const fromDay = Math.floor(from / DAY_MS) + 1
  const frozen = [...map.values()].filter((x) => x.day >= fromDay && !live.has(x.day))
  if (!frozen.length) return { ...rows, rowsTotal: rows.rangeTotal }
  return { ...combineDays([...parts, ...frozen], days, dayNums), rowsTotal: rows.rangeTotal }
}

/**
 * The history tab's totals straight from `day_sums`, before the account's index is loaded (a cold load of a big
 * account takes seconds): whole days in range only, no check against the rows. `undefined` when the index is already
 * loaded (the query answers quickly) or nothing is stored.
 */
export async function historySummary(address: string, days: number): Promise<HistorySummary | undefined> {
  const network = getNetwork()
  if (accounts.has(`${network}:${address}`)) return undefined
  const list = dayList(days)
  const fromDay = Math.floor((Date.now() - days * 86_400_000) / 86_400_000) + 1
  let rows: any[]
  try {
    rows = open().prepare('SELECT data FROM day_sums WHERE network=? AND address=? AND day>=? ORDER BY day DESC').all(network, address, fromDay) as any[]
  } catch {
    return undefined
  }
  if (!rows.length) return undefined
  const sums: DaySum[] = rows.map((r) => JSON.parse(String(r.data)))
  const r = combineDays(sums, list, dayNumbers(list))
  return { totals: r.totals, buckets: r.buckets, counts: r.counts, rangeTotal: r.rangeTotal, weekly: list.length > 120 }
}

/** Range + filters over the merged view (one pass over the columns). */
async function scan(acc: Account, view: MergedView, network: NetworkId, days: number, filters: Filters, labels: Map<string, string>): Promise<ScanResult> {
  const list = dayList(days)
  const listed = new Set(host().tokens(network).map((t) => t.address))
  return sliced(
    scanQuerySteps(acc.cols, view, { from: Date.now() - days * 86_400_000, filters, labels, listed, days: list, dayNums: dayNumbers(list) })
  )
}

/** One page of the account's history plus everything the history tab shows for the range and filters. */
export async function historyQuery(address: string, q: HistoryQuery): Promise<HistoryQueryResult> {
  const network = getNetwork()
  const acc = await account(network, address)
  const c = acc.cols
  // local reference: a sync may add rows (and replace acc.view) while this query yields
  const view = await viewOf(acc)
  const days = dayList(q.days)
  const dayNums = dayNumbers(days)
  // ADR 0053: no filters = everything comes from the day summaries (only new / changed days are summed)
  const s: Omit<ScanResult, 'filtered'> & { filtered?: Int32Array } = filtersActive(q.filters)
    ? await scan(acc, view, network, q.days, q.filters, keyLabels(network))
    : await rangeFromDays(network, address, acc, view, Date.now() - q.days * 86_400_000, days, dayNums).then((r) => ({ ...r, total: r.rowsTotal }))
  const pageSize = Math.max(10, Math.min(500, Math.floor(q.pageSize) || 100))
  const pages = Math.max(1, Math.ceil(s.total / pageSize))
  const page = Math.max(0, Math.min(pages - 1, Math.floor(q.page) || 0))

  // balance per day for each listed token, rebuilt from its cached transfers back from today's balance.
  // Exact only back to the oldest cached row of the feed it comes from: the dedicated feed for USDT, the generic
  // TRC20 feed for other TRC20 tokens, the "all" feed for TRC10 (TransferAsset txs).
  const status = FEEDS.map((f) => state(network, address, f))
  const usdt = NETWORKS[network].usdt
  const series: TokenSeries[] = []
  for (const { contract, balance } of q.tokens ?? []) {
    if (balance == null) continue
    await yieldNow()
    const trc10 = /^\d+$/.test(contract)
    const feed: Feed = contract === usdt ? 'usdt' : trc10 ? 'all' : 'trc20'
    const t = await sliced(tokenSeriesSteps(c, contract, trc10, balance, days, dayNums))
    const cut = cutSeries(t.points, status.find((x) => x.feed === feed)!, days)
    series.push({ contract, points: cut.points, count: t.count, cutFrom: cut.cutFrom })
  }

  const positions = s.filtered
    ? s.filtered.subarray(page * pageSize, (page + 1) * pageSize)
    : Int32Array.from({ length: Math.max(0, Math.min(s.total, (page + 1) * pageSize) - page * pageSize) }, (_, i) => page * pageSize + i)
  const rows = await itemsOf(positions, (i) => mergedItem(c, view, view.order[i]))
  await yieldNow()
  const anomalies = await accountAnomalies(network, address, acc, { ...DEFAULT_ANOMALY_PARAMS, ...q.anomaly })
  const onPage = new Set(rows.map((r) => r.txid))
  const flags: HistoryQueryResult['flags'] = {}
  for (const a of anomalies) {
    if (onPage.has(a.txid)) (flags[a.txid] ??= []).push({ rule: a.rule, severity: a.severity, message: a.message })
  }
  const fromMs = Date.now() - q.days * 86_400_000

  return {
    rows,
    flags,
    anomalyCounts: severityCounts(anomalies.filter((a) => a.time >= fromMs)),
    page,
    pageSize,
    total: s.total,
    rangeTotal: s.rangeTotal,
    cachedTotal: view.order.length,
    firstDay: firstDayOf(acc, view),
    counts: s.counts,
    totals: s.totals,
    buckets: s.buckets,
    weekly: days.length > 120,
    tokens: series,
    status,
    syncing: running.has(`${network}:${address}`),
    source: lastSource,
    path: cachePath()
  }
}

/** ADR 0054: start of the oldest UTC day with a saved day sum or a row (undefined = nothing cached) */
function firstDayOf(acc: Account, view: MergedView): number | undefined {
  let day = Infinity
  for (const k of acc.days?.map.keys() ?? []) day = Math.min(day, k)
  const o = view.order
  if (o.length) day = Math.min(day, Math.floor(acc.cols.time[o[o.length - 1]] / DAY_MS))
  return Number.isFinite(day) ? day * DAY_MS : undefined
}

/** Forget an account's cached history on the current network (next sync starts from scratch). */
export function clearHistory(address: string): void {
  stopHistorySync(address)
  const job = running.get(`${getNetwork()}:${address}`)
  if (job) job.cleared = true
  finished.delete(`${getNetwork()}:${address}`)
  const network = getNetwork()
  accounts.delete(`${network}:${address}`)
  const d = open()
  for (const t of ['rows', 'sync', 'balance_days', 'balance_sync', 'day_sums']) {
    d.prepare(`DELETE FROM ${t} WHERE network=? AND address=?`).run(network, address)
  }
  clearItems(d, network, address)
  for (const f of FEEDS) {
    const k = countKey(network, address, f)
    countEpoch.set(k, (countEpoch.get(k) ?? 0) + 1)
  }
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
  const fresh = await host().balanceHistory(network, address, covered ? 3 : days).catch((e: Error) => {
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
  const network = getNetwork()
  const acc = await account(network, address)
  const view = await viewOf(acc)
  return (await rangeFromDays(network, address, acc, view, Date.now() - days * 86_400_000, [], [])).totals
}

/**
 * Addresses this account paid before (outgoing transfers incl. tokens), from the local cache only, no network.
 * `known` is false when nothing was ever synced for the account, so callers can word "first time" carefully.
 */
export async function pastRecipients(address: string): Promise<{ addresses: string[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { addresses: [], known: false }
  const acc = await account(network, address)
  const c = acc.cols
  const self = c.strings.find(address)
  const out = new Set<number>()
  await eachRow(acc, (r) => {
    if (c.dir[r] === DIR_OUT && c.cp[r] >= 0 && c.cp[r] !== self) out.add(c.cp[r])
  })
  return { addresses: [...out].map((id) => c.str(id)!), known: true }
}

/** Source rows (any feed, insertion order) matching `pick`, rebuilt as items. */
async function pickItems(acc: Account, pick: (r: number) => boolean): Promise<HistoryItem[]> {
  const rows: number[] = []
  await eachRow(acc, (r) => {
    if (pick(r)) rows.push(r)
  })
  return itemsOf(rows, (r) => itemOf(acc.cols, r))
}

/**
 * Outgoing transfers (TRX / tokens) of an account since `sinceMs`, from the local cache only, no network (recurring
 * payments, W33). `known` is false when nothing was ever synced for the account.
 */
export async function recentOutgoing(address: string, sinceMs: number): Promise<{ items: HistoryItem[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { items: [], known: false }
  const acc = await account(network, address)
  const c = acc.cols
  const items = await pickItems(acc, (r) => c.dir[r] === DIR_OUT && c.sign[r] === -1 && c.time[r] >= sinceMs && c.cp[r] >= 0)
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
  const c = acc.cols
  const items = await pickItems(acc, (r) => c.dir[r] === DIR_IN && c.sign[r] === 1 && c.time[r] >= sinceMs && c.cp[r] >= 0)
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
  const c = acc.cols
  const self = c.strings.find(address)
  const counts = new Map<number, number>()
  await eachRow(acc, (r) => {
    const cp = c.cp[r]
    if ((c.dir[r] === DIR_IN || c.dir[r] === DIR_OUT) && cp >= 0 && cp !== self) counts.set(cp, (counts.get(cp) ?? 0) + 1)
  })
  const addresses = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([a]) => c.str(a)!)
  return { addresses, known: true }
}

/**
 * Top counterparties of an account over the last `days` days (0 = all) from the local cache, no network (W47, ADR
 * 0044). One sliced pass over the columns. `known` is false when nothing was ever synced for the account.
 */
export async function counterparties(address: string, q: { days: number; by: CounterpartySort; limit: number }): Promise<CounterpartyResult> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { rows: [], distinct: 0, known: false }
  const acc = await account(network, address)
  const view = await viewOf(acc)
  const from = q.days > 0 ? Date.now() - q.days * 86_400_000 : 0
  const r = await sliced(counterpartiesSteps(acc.cols, view, { from, self: address, by: q.by, limit: q.limit }))
  return { ...r, known: true }
}

/**
 * Every cached item of an account (any age), and whether the backfill reached its first tx. Accounting export
 * (ADR 0038). The items are rebuilt for this call only (nothing is kept).
 */
export async function historyAll(address: string): Promise<{ items: HistoryItem[]; complete: boolean }> {
  const network = getNetwork()
  const acc = await account(network, address)
  const view = await viewOf(acc)
  const items = await itemsOf(view.order, (b) => mergedItem(acc.cols, view, b))
  return { items, complete: state(network, address, 'all').complete }
}

/** All rows matching range + filters as CSV (history export), with key / contact labels and anomaly flags. */
export async function historyExport(address: string, q: { days: number; filters: HistoryQuery['filters']; anomaly?: HistoryQuery['anomaly'] }): Promise<string> {
  const parts: string[] = []
  await historyExportStream(address, q, (s) => parts.push(s))
  return parts.join('')
}

/**
 * `historyExport` in pieces of up to 2000 lines (each ending with a newline): the engine process streams them to the
 * main process instead of one big message. The concatenation is the exact `historyExport` text.
 */
export async function historyExportStream(
  address: string,
  q: { days: number; filters: HistoryQuery['filters']; anomaly?: HistoryQuery['anomaly'] },
  emit: (piece: string) => void
): Promise<void> {
  const network = getNetwork()
  const acc = await account(network, address)
  const view = await viewOf(acc)
  const labels = keyLabels(network)
  const s = await scan(acc, view, network, q.days, q.filters, labels)
  const flags = new Map<string, string[]>()
  for (const a of await accountAnomalies(network, address, acc, { ...DEFAULT_ANOMALY_PARAMS, ...q.anomaly })) {
    const l = flags.get(a.txid) ?? []
    if (!l.includes(a.rule)) l.push(a.rule)
    flags.set(a.txid, l)
  }
  // same text as historyCsv(rows, labels, flags); items rebuilt and dropped one by one
  let lines = [CSV_HEADER.join(',')]
  const c = acc.cols
  for (let i = 0; i < s.filtered.length; i++) {
    lines.push(historyCsvLine(mergedItem(c, view, view.order[s.filtered[i]]), labels, flags))
    if (i % 2000 === 1999) {
      emit(lines.join('\n') + '\n')
      lines = []
      await yieldNow()
    }
  }
  if (lines.length) emit(lines.join('\n') + '\n')
}

/**
 * Portfolio (ADR 0041) for one account, computed next to the history: daily balances of TRC20 tokens rebuilt
 * backwards from `balances` (current balance per contract) and the cached successful transfers of the listed
 * tokens. Tokens: `held` (TRC20 with a balance) plus those moved since `rangeStart`. Returns the per-day amounts.
 */
export async function tokenBalances(
  address: string,
  p: { listed: string[]; days: string[]; rangeStart: number; balances: Record<string, number>; held: string[] }
): Promise<{ synced: boolean; tokens: { contract: string; amounts: Record<string, number>; approxUntil?: string }[] }> {
  const TRC20 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
  const listed = new Set(p.listed)
  const { items, complete } = await historyAll(address)
  const byToken = new Map<string, BalanceDelta[]>()
  let oldest: number | undefined
  for (let i = 0; i < items.length; i++) {
    const x = items[i]
    if (oldest === undefined || x.time < oldest) oldest = x.time
    if (x.tokenContract && x.sign !== 0 && x.result === 'SUCCESS' && x.value !== undefined && TRC20.test(x.tokenContract) && listed.has(x.tokenContract)) {
      let l = byToken.get(x.tokenContract)
      if (!l) byToken.set(x.tokenContract, (l = []))
      l.push({ time: x.time, delta: x.sign * x.value })
    }
    if (i % 5000 === 4999) await yieldNow()
  }
  const wanted = new Set<string>()
  for (const c of p.held) wanted.add(c)
  for (const [c, l] of byToken) if (l.some((x) => x.time >= p.rangeStart)) wanted.add(c)
  const tokens: { contract: string; amounts: Record<string, number>; approxUntil?: string }[] = []
  for (const c of wanted) {
    const r = reconstructBalances(p.balances[c] ?? 0, p.days, byToken.get(c) ?? [], { complete, oldest })
    tokens.push({ contract: c, amounts: r.amounts, approxUntil: r.approxUntil })
    await yieldNow()
  }
  return { synced: items.length > 0, tokens }
}

/** Accounting export (ADR 0038), step 1: which (asset, day) prices the account's cached history needs up to `to`. */
export async function accountingNeeds(address: string, to: number): Promise<{ needed: [string, string[]][]; count: number; complete: boolean }> {
  const { items, complete } = await historyAll(address)
  return { needed: [...neededDays(items, to).entries()], count: items.length, complete }
}

/**
 * Accounting export, step 2: rows with FIFO cost basis and the yearly summary for the range, from the prices the main
 * process loaded. Only counts and the summary go back, plus the two CSV texts when `csvAt` (generation time) is given.
 */
export async function accountingBuild(
  address: string,
  prices: PriceMap,
  range: { from: number; to: number },
  csvAt?: string
): Promise<{
  rows: number
  summary: ReturnType<typeof buildAccounting>['summary']
  missingPrices: number
  unknownGains: number
  unmatchedAmount: boolean
  csv?: { rows: string; summary: string }
}> {
  const { items } = await historyAll(address)
  await yieldNow()
  const r = buildAccounting(items, prices, range)
  return {
    rows: r.rows.length,
    summary: r.summary,
    missingPrices: r.missingPrices,
    unknownGains: r.unknownGains,
    unmatchedAmount: r.unmatchedAmount,
    csv: csvAt === undefined ? undefined : { rows: rowsCsv(r.rows), summary: summaryCsv(r.summary, csvAt) }
  }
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
  const c = acc.cols
  const self = c.strings.find(address)
  const recipients = new Set<number>()
  const values = new Map<string, number[]>()
  await eachRow(acc, (r) => {
    const cp = c.cp[r]
    if (c.dir[r] !== DIR_OUT || cp < 0 || cp === self) return
    recipients.add(cp)
    const value = c.value[r]
    if (c.flags[r] & F_PAID && c.sign[r] < 0 && value && c.resultOf(r) === 'SUCCESS') {
      const unit = c.str(c.unit[r]) ?? ''
      const list = values.get(unit) ?? []
      list.push(value)
      values.set(unit, list)
    }
  })
  const medians: Record<string, { median: number; count: number }> = {}
  for (const [unit, list] of values) {
    const s = list.sort((a, b) => a - b)
    const m = s.length >> 1
    medians[unit] = { median: s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2, count: s.length }
  }
  return { pastRecipients: [...recipients].map((id) => c.str(id)!), medians, known: true }
}

/** Approve txs of the cached account history (W8 approvals tab). `known` = the account has cached rows. */
export async function approvalHistory(address: string): Promise<{ items: HistoryItem[]; known: boolean }> {
  const network = getNetwork()
  if (!hasRows(network, address)) return { items: [], known: false }
  const acc = await account(network, address)
  const c = acc.cols
  const rows: number[] = []
  for (let r = 0; r < c.n; r++) if (!(c.flags[r] & F_TOKEN) && c.flags[r] & F_APPROVAL) rows.push(r)
  return { items: await itemsOf(rows, (r) => itemOf(c, r)), known: true }
}

/** Rows and bytes of each loaded index, least recently used first (diagnostics panel; no addresses). */
export function historyIndexInfo(): { rows: number; bytes: number }[] {
  return [...accounts.values()].map((a) => ({ rows: a.cols.n, bytes: accountBytes(a) }))
}

/** Memory of the loaded history indexes (bench / diagnostics). */
export function historyIndexStats(): { accounts: number; bytes: number } {
  let bytes = 0
  for (const a of accounts.values()) bytes += accountBytes(a)
  return { accounts: accounts.size, bytes }
}
