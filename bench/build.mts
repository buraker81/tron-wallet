/**
 * Builds the synthetic benchmark cache: syncs the Shasta genesis account once (network), then inflates the cache
 * to ~100k rows by copying real rows with new txids / uids / times / counterparties. Deterministic (seeded PRNG).
 *   npx tsx bench/build.mts [rows=100000] [--offline]
 * `--offline` (or BENCH_OFFLINE=1) builds the same shape from the committed fixtures in bench/fixtures/ (real raw
 * rows of the public Shasta genesis account) without any network: used by CI. Deterministic.
 */
import { DATA, GENESIS } from './env.mts'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TronWeb } from 'tronweb'

const OFFLINE = process.argv.includes('--offline') || process.env.BENCH_OFFLINE === '1'
const TARGET = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) || 100_000)

const { setNetwork } = await import('../src/main/client')
const hc = await import('../src/main/historyEngine')
const { syncHistory, cachePath, setHost } = hc
setHost((await import('../src/main/historyHost')).localHost())
const { rowTime, rowUid } = await import('../src/main/history')

for (const f of ['cache.sqlite', 'cache.sqlite-wal', 'cache.sqlite-shm']) rmSync(join(DATA, f), { force: true })
setNetwork('shasta')
const fixture = (f: string): any[] => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', f + '.json'), 'utf8'))
if (OFFLINE) {
  console.log('offline: base rows from bench/fixtures')
  hc.clearHistory(GENESIS) // opens the cache and creates the schema
} else {
  console.log('syncing the Shasta genesis account (once)...')
  const status = await syncHistory(GENESIS)
  console.log(status.map((s) => `${s.feed}: ${s.count}`).join(', '))
}

const db = new DatabaseSync(cachePath())
const seeds = (feed: string) =>
  OFFLINE ? fixture(feed) : (db.prepare("SELECT raw FROM rows WHERE network='shasta' AND address=? AND feed=? ORDER BY time DESC LIMIT 2000").all(GENESIS, feed) as any[]).map((r) => JSON.parse(r.raw))
const tpl = { all: seeds('all'), trc20: seeds('trc20'), usdt: seeds('usdt') }
console.log(`templates: all ${tpl.all.length}, trc20 ${tpl.trc20.length}, usdt ${tpl.usdt.length}`)
if (!tpl.all.length) throw new Error('no history synced (offline?)')
if (OFFLINE) {
  // the fixtures are the "synced" part: the sync state says the account is complete, like after a full sync
  const ins = db.prepare('INSERT OR IGNORE INTO rows (network, address, feed, uid, time, raw) VALUES (?, ?, ?, ?, ?, ?)')
  const st = db.prepare('INSERT OR REPLACE INTO sync (network, address, feed, newest, oldest, complete, synced_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
  db.exec('BEGIN')
  for (const feed of ['all', 'trc20', 'usdt'] as const) {
    let lo = Infinity
    for (const r of (tpl as any)[feed]) {
      ins.run('shasta', GENESIS, feed, rowUid(feed, r), rowTime(feed, r), JSON.stringify(r))
      lo = Math.min(lo, rowTime(feed, r))
    }
    st.run('shasta', GENESIS, feed, Date.now(), lo, Date.now())
  }
  // daily balances of the last ~1000 days (a slow deterministic walk)
  const bd = db.prepare('INSERT OR REPLACE INTO balance_days (network, address, day, trx) VALUES (?, ?, ?, ?)')
  let bal = 800_000
  for (let i = 999; i >= 0; i--) {
    bal += ((i * 7919) % 13) - 6
    bd.run('shasta', GENESIS, new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10), bal)
  }
  db.prepare('INSERT OR REPLACE INTO balance_sync (network, address, from_day, source) VALUES (?, ?, ?, ?)')
    .run('shasta', GENESIS, new Date(Date.now() - 999 * 86_400_000).toISOString().slice(0, 10), 'fixtures')
  db.exec('COMMIT')
}

// mulberry32
let s = 0x9e3779b9
const rnd = () => {
  s = (s + 0x6d2b79f5) | 0
  let t = Math.imul(s ^ (s >>> 15), 1 | s)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const hash = (x: string) => createHash('sha256').update(x).digest('hex')
const meHex = (TronWeb.address.toHex(GENESIS) as string).toLowerCase()

// counterparties: a few thousand addresses, most seen rarely, a few often (like a payout / exchange account)
const POOL = 12_000
const poolHex = Array.from({ length: POOL }, () => '41' + hash(String(rnd())).slice(0, 40))
const b58 = new Map<string, string>()
const pick = (): string => poolHex[Math.floor(Math.pow(rnd(), 2.2) * POOL)]
const base58 = (hex: string): string => {
  let a = b58.get(hex)
  if (!a) b58.set(hex, (a = TronWeb.address.fromHex(hex) as string))
  return a
}
// lookalikes (same first / last characters) of a few popular addresses, for the poisoning rule
const lookalike = (a: string): string => a.slice(0, 4) + hash(a + rnd()).slice(0, a.length - 8).replace(/[0OIl]/g, 'x') + a.slice(-4)

const now = Date.now()
const SPAN = 3 * 365 * 86_400_000
/** times: mostly spread over three years, with bursts of a few minutes */
let burstAt = now - rnd() * SPAN
let burstLeft = 0
const time = (): number => {
  if (burstLeft > 0) {
    burstLeft--
    return Math.floor(burstAt + rnd() * 5 * 60_000)
  }
  if (rnd() < 0.002) {
    burstAt = now - rnd() * SPAN
    burstLeft = 10
  }
  return Math.floor(now - Math.pow(rnd(), 1.4) * SPAN)
}

const stmt = db.prepare('INSERT OR IGNORE INTO rows (network, address, feed, uid, time, raw) VALUES (?, ?, ?, ?, ?, ?)')
const pick1 = <T>(l: T[]): T => l[Math.floor(rnd() * l.length)]
let seq = 0

function synthAll(): any {
  const d = JSON.parse(JSON.stringify(pick1(tpl.all)))
  const v = d.raw_data.contract[0].parameter.value
  d.txID = hash('bench-all-' + seq++)
  d.block_timestamp = time()
  const mine = String(v.owner_address ?? '').toLowerCase() === meHex
  const cp = pick()
  if (mine) {
    if (v.to_address) v.to_address = cp
    else if (v.receiver_address) v.receiver_address = cp
    else if (v.account_address) v.account_address = cp
  } else if (v.owner_address) v.owner_address = cp
  if (typeof v.amount === 'number') v.amount = Math.max(1, Math.round(v.amount * (0.2 + rnd() * rnd() * 6)))
  return d
}
function synthTrc20(usdt: boolean): any {
  const d = JSON.parse(JSON.stringify(pick1(usdt ? tpl.usdt : tpl.trc20)))
  d.transaction_id = hash('bench-trc-' + seq++)
  d.block_timestamp = time()
  const cp = rnd() < 0.01 ? lookalike(base58(pick())) : base58(pick())
  if (d.from === GENESIS) d.to = cp
  else d.from = cp
  d.value = String(Math.max(0, Math.round(Number(d.value || 1) * (0.1 + rnd() * rnd() * 8))))
  return d
}

const plan: [string, number, () => any][] = [
  ['all', Math.round(TARGET * 0.5), synthAll],
  ['trc20', Math.round(TARGET * 0.3), () => synthTrc20(false)],
  ['usdt', Math.round(TARGET * 0.2), () => synthTrc20(true)]
]
for (const [feed, n, make] of plan) {
  if (!(tpl as any)[feed].length) continue
  const have = (db.prepare("SELECT COUNT(*) AS n FROM rows WHERE network='shasta' AND address=? AND feed=?").get(GENESIS, feed) as any).n
  db.exec('BEGIN')
  for (let i = have; i < n; i++) {
    const r = make()
    stmt.run('shasta', GENESIS, feed, rowUid(feed as any, r), rowTime(feed as any, r), JSON.stringify(r))
  }
  db.exec('COMMIT')
}
// receipts for half of the incoming token transfers, as incoming-fee enrichment would have stored them
const rec = db.prepare('INSERT OR REPLACE INTO receipts (network, txid, fee, net_fee, energy_fee, energy, bandwidth) VALUES (?, ?, ?, ?, ?, ?, ?)')
db.exec('BEGIN')
for (const r of db.prepare("SELECT raw FROM rows WHERE network='shasta' AND address=? AND feed='trc20'").all(GENESIS) as any[]) {
  if (rnd() < 0.5) rec.run('shasta', JSON.parse(r.raw).transaction_id, 4_000_000, 345_000, 3_600_000, 29_000, 345)
}
db.exec('COMMIT')
const n = (db.prepare('SELECT COUNT(*) AS n FROM rows').get() as any).n
db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
db.close()
console.log(`cache ready: ${n} rows at ${cachePath()}`)
process.exit(0)
