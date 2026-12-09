/**
 * Historical daily USD closes for the accounting export (ADR 0038). No key, no address: a request carries a token
 * identifier (TRXUSDT, a public TRC20 contract) and a date range only.
 *   TRX   Binance klines TRXUSDT 1d (USDT counted as 1 USD), whole history
 *   TRC20 CoinGecko contract lookup + market_chart/range (public API: last 365 days only)
 *   TRC10 no source
 * Results live in `price_days` of cache.sqlite. A day the source did not have is stored with usd NULL and retried
 * after 7 days. Network failures are not stored. Every request goes through the rate-limit queue.
 */
import type { DatabaseSync } from 'node:sqlite'
import { checkedFetch, throttled, type Policy } from './ratelimit'
import { cachePath, openCacheDb } from './cacheFile'
import { dayStart, dayString, parseBinanceKlines, parseCoinGeckoRange, parseCoinId } from '../shared/priceHistory'
import { TRX, type PriceMap } from '../shared/accounting'

const DAY = 86_400_000
const RETRY_AFTER_MS = 7 * DAY
/** CoinGecko public API: history of the last 365 days only */
const COINGECKO_DAYS = 364
const MAX_REQUESTS = 40
const BINANCE_HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision']
const COINGECKO = 'https://api.coingecko.com/api/v3'
const BINANCE_POLICY: Policy = { concurrency: 1, minIntervalMs: 1000 }
const COINGECKO_POLICY: Policy = { concurrency: 1, minIntervalMs: 6000 }
const TRC20 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/

let db: DatabaseSync | undefined
let dbPath = ''
function open(): DatabaseSync {
  const path = cachePath()
  if (db && dbPath === path) return db
  db?.close()
  db = openCacheDb(path)
  dbPath = path
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS price_days (
      key TEXT NOT NULL, day TEXT NOT NULL, usd REAL, source TEXT NOT NULL, fetched_at INTEGER NOT NULL,
      PRIMARY KEY (key, day)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS price_coins (contract TEXT PRIMARY KEY, coin_id TEXT, fetched_at INTEGER NOT NULL);
  `)
  return db
}

export interface PriceLoad {
  prices: PriceMap
  /** problems that left days unpriced (network, rate limit, cap) */
  warnings: string[]
  requests: number
}

function stored(key: string, days: string[], now: number): { have: Record<string, number>; missing: string[] } {
  const d = open()
  const rows = d.prepare('SELECT day, usd, fetched_at FROM price_days WHERE key = ?').all(key) as { day: string; usd: number | null; fetched_at: number }[]
  const byDay = new Map(rows.map((r) => [r.day, r]))
  const have: Record<string, number> = {}
  const missing: string[] = []
  for (const day of days) {
    const r = byDay.get(day)
    if (r?.usd != null) have[day] = r.usd
    else if (!r || now - r.fetched_at > RETRY_AFTER_MS) missing.push(day)
  }
  return { have, missing }
}

function save(key: string, source: string, found: Record<string, number>, asked: string[], now: number): void {
  const d = open()
  const put = d.prepare('INSERT OR REPLACE INTO price_days (key, day, usd, source, fetched_at) VALUES (?, ?, ?, ?, ?)')
  d.exec('BEGIN')
  try {
    for (const day of asked) put.run(key, day, found[day] ?? null, source, now)
    d.exec('COMMIT')
  } catch (e) {
    d.exec('ROLLBACK')
    throw e
  }
}

async function getJson(queue: string, policy: Policy, url: string): Promise<any> {
  return throttled(queue, policy, async () => {
    const res = await checkedFetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  })
}

/** Binance daily closes covering [from, to] (day strings), 1000 days per call. */
export async function fetchTrx(from: string, to: string, budget: { left: number }): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  let start = dayStart(from)
  const end = dayStart(to)
  while (start <= end && budget.left > 0) {
    let json: unknown
    let lastErr: unknown
    for (const host of BINANCE_HOSTS) {
      try {
        budget.left--
        json = await getJson('price:binance', BINANCE_POLICY, `${host}/api/v3/klines?symbol=TRXUSDT&interval=1d&startTime=${start}&endTime=${end + DAY - 1}&limit=1000`)
        lastErr = undefined
        break
      } catch (e) {
        lastErr = e
      }
    }
    if (lastErr) throw lastErr
    const part = parseBinanceKlines(json)
    const days = Object.keys(part).sort()
    Object.assign(out, part)
    if (!days.length) break
    start = dayStart(days[days.length - 1]) + DAY
  }
  return out
}

function coinId(contract: string, now: number, budget: { left: number }): Promise<string | undefined> {
  const d = open()
  const r = d.prepare('SELECT coin_id, fetched_at FROM price_coins WHERE contract = ?').get(contract) as { coin_id: string | null; fetched_at: number } | undefined
  if (r && (r.coin_id || now - r.fetched_at < RETRY_AFTER_MS)) return Promise.resolve(r.coin_id ?? undefined)
  return (async () => {
    let id: string | undefined
    budget.left--
    try {
      id = parseCoinId(await getJson('price:coingecko', COINGECKO_POLICY, `${COINGECKO}/coins/tron/contract/${contract}`))
    } catch (e: any) {
      if (!/HTTP 404/.test(e?.message ?? '')) throw e // 404 = not listed
    }
    d.prepare('INSERT OR REPLACE INTO price_coins (contract, coin_id, fetched_at) VALUES (?, ?, ?)').run(contract, id ?? null, now)
    return id
  })()
}

/** CoinGecko closes for [from, to] (day strings); the range is stretched past 90 days so the answer is daily. */
export async function fetchCoin(id: string, from: string, to: string, budget: { left: number }): Promise<Record<string, number>> {
  if (budget.left <= 0) return {}
  budget.left--
  const toSec = Math.floor((dayStart(to) + 2 * DAY) / 1000)
  const fromSec = Math.floor(Math.min(dayStart(from), dayStart(to) - 95 * DAY) / 1000)
  const json = await getJson('price:coingecko', COINGECKO_POLICY, `${COINGECKO}/coins/${encodeURIComponent(id)}/market_chart/range?vs_currency=usd&from=${fromSec}&to=${toSec}`)
  return parseCoinGeckoRange(json)
}

/** Prices for the days each asset needs: stored first, only the missing days are requested. */
export async function loadPrices(needed: Map<string, string[]>, now = Date.now()): Promise<PriceLoad> {
  const today = dayString(now)
  const oldest = dayString(now - COINGECKO_DAYS * DAY)
  const out: PriceMap = {}
  const warnings: string[] = []
  const budget = { left: MAX_REQUESTS }
  const warn = (m: string) => {
    if (!warnings.includes(m)) warnings.push(m)
  }
  for (const [key, all] of needed) {
    const days = all.filter((d) => d < today) // the day in progress has no close
    const { have, missing } = stored(key, days, now)
    out[key] = have
    if (!missing.length) continue
    try {
      if (key === TRX) {
        const got = await fetchTrx(missing[0], missing[missing.length - 1], budget)
        save(key, 'binance', got, missing, now)
        Object.assign(out[key], Object.fromEntries(missing.filter((d) => got[d] !== undefined).map((d) => [d, got[d]])))
      } else if (TRC20.test(key)) {
        const ask = missing.filter((d) => d >= oldest)
        if (!ask.length) {
          warn('TRC20 prices older than 365 days are not available from the public source')
          continue
        }
        if (missing.length > ask.length) warn('TRC20 prices older than 365 days are not available from the public source')
        if (budget.left <= 1) {
          warn('price request limit reached, some tokens have no prices (export again later)')
          continue
        }
        const id = await coinId(key, now, budget)
        if (!id) {
          warn('some TRC20 tokens have no listing at the price source')
          continue
        }
        const got = await fetchCoin(id, ask[0], ask[ask.length - 1], budget)
        save(key, 'coingecko', got, ask, now)
        Object.assign(out[key], Object.fromEntries(ask.filter((d) => got[d] !== undefined).map((d) => [d, got[d]])))
      }
    } catch (e: any) {
      warn(`price source unreachable or rate limited: ${e?.message ?? e}`)
    }
  }
  return { prices: out, warnings, requests: MAX_REQUESTS - budget.left }
}

/** Close the database handle (tests). */
export function closePriceStore(): void {
  db?.close()
  db = undefined
}
