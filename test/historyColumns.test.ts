// W45 / ADR 0042: the columnar history index gives exactly what the object-based helpers gave (merge order, filters,
// totals, buckets, kind counts, token series, anomalies, rebuilt items) on random histories.
import { describe, expect, it } from 'vitest'
import {
  HistoryColumns,
  anomalyView,
  ascendingOrder,
  buildMergedSteps,
  combineDays,
  dayFingerprint,
  dayNumbers,
  daySpans,
  daySumSteps,
  rangeCount,
  sameFingerprint,
  hash32,
  itemOf,
  mergedItem,
  rangeTotalsSteps,
  scanQuerySteps,
  sourceRows,
  tokenSeriesSteps,
  type FeedName,
  type MergedView,
  type ReceiptRow
} from '../src/shared/historyColumns'
import {
  EMPTY_FILTERS,
  OTHER_TOKENS,
  applyFilters,
  dayList,
  feeBuckets,
  inRangeSorted,
  kindCounts,
  mergeFeeds,
  tokenSeries,
  totals,
  type Filters
} from '../src/shared/historyData'
import { DEFAULT_ANOMALY_PARAMS, detectAnomalies, detectAnomaliesAscSteps } from '../src/shared/anomaly'
import { runSync } from '../src/shared/chunked'
import { ZERO_FEES } from '../src/shared/txtypes'
import type { HistoryItem } from '../src/shared/types'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 9, 12)
const ME = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const USDT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const TOKENS = [USDT, 'TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf', 'TE6doBoThGLMmdQzRXLQaYvikbD5FZ2hti', 'TFakeUsdtXXXXXXXXXXXXXXXXXXXXXXXXX']
const SYMBOL: Record<string, string> = { [TOKENS[0]]: 'USDT', [TOKENS[1]]: 'MBB', [TOKENS[2]]: 'KKUSDT', [TOKENS[3]]: 'USDT' }

/** small seeded PRNG (mulberry32) */
function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)],
    chance: (p: number) => next() < p
  }
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
function address(r: ReturnType<typeof rng>): string {
  let s = 'T'
  for (let i = 0; i < 33; i++) s += r.pick([...B58])
  return s
}
const hex64 = (r: ReturnType<typeof rng>) => Array.from({ length: 64 }, () => '0123456789abcdef'[r.int(16)]).join('')

interface Model {
  all: Map<string, HistoryItem>
  tokens: Map<string, HistoryItem>
  cols: HistoryColumns
  /** uids per feed (what the raw rows table would hold) */
  uids: Record<FeedName, Set<string>>
}

function applyReceiptItem(x: HistoryItem, r: ReceiptRow): void {
  const fee = r.fee / 1e6
  const bandwidth = r.net_fee / 1e6
  const energy = r.energy_fee / 1e6
  x.feeTrx = fee
  x.fees = { ...ZERO_FEES, bandwidth, energy, other: Math.max(0, Math.round((fee - bandwidth - energy) * 1e6) / 1e6) }
  x.energy = r.energy
  x.bandwidth = r.bandwidth
  x.receipt = true
}

function build(seed: number, n: number): Model {
  const r = rng(seed)
  const cps = Array.from({ length: 30 }, () => address(r))
  // a lookalike of the first counterparty (same first 4 / last 4 characters)
  cps.push(cps[0].slice(0, 4) + address(r).slice(4, 30) + cps[0].slice(-4))
  const m: Model = { all: new Map(), tokens: new Map(), cols: new HistoryColumns(), uids: { all: new Set(), trc20: new Set(), usdt: new Set() } }
  const set = (feed: FeedName, uid: string, x: HistoryItem) => {
    m.uids[feed].add(uid)
    ;(feed === 'all' ? m.all : m.tokens).set(uid, x)
    m.cols.set(feed, uid, structuredClone(x))
  }
  const times: number[] = []
  const time = () => {
    // ties on purpose: reuse an earlier time now and then
    if (times.length && r.chance(0.15)) return r.pick(times)
    const t = NOW - r.int(500) * DAY - r.int(DAY)
    times.push(t)
    return t
  }
  const calls: string[] = []
  for (let i = 0; i < n; i++) {
    const txid = r.chance(0.03) ? `bench-new-${i}` : hex64(r)
    const kind = r.pick(['transfer', 'transfer', 'contract-call', 'contract-call', 'trc10', 'stake', 'vote', 'permission', 'account-create'])
    const paid = r.chance(0.6)
    const dir: HistoryItem['direction'] = paid ? (r.chance(0.9) ? 'out' : 'self') : r.chance(0.9) ? 'in' : 'other'
    const value = kind === 'contract-call' || r.chance(0.1) ? undefined : r.chance(0.1) ? 0 : Math.round(r.next() * 1e6) / r.pick([1, 100, 1e6])
    const unit = kind === 'trc10' ? 'tok' : kind === 'vote' ? 'votes' : value === undefined ? undefined : r.chance(0.05) ? undefined : 'trx'
    const fee = paid && r.chance(0.7) ? Math.round(r.next() * 30e6) / 1e6 : 0
    const fees = { ...ZERO_FEES }
    if (fee) {
      fees.bandwidth = Math.round(fee * 0.3 * 1e6) / 1e6
      fees.energy = Math.round((fee - fees.bandwidth) * 1e6) / 1e6
      if (r.chance(0.1)) fees.memo = 1
    }
    const sign: HistoryItem['sign'] = kind === 'transfer' || kind === 'trc10' ? (dir === 'out' ? -1 : dir === 'in' ? 1 : 0) : 0
    const x: HistoryItem = {
      txid,
      time: time(),
      type: kind === 'transfer' ? 'Transfer' : kind === 'contract-call' ? 'TriggerSmart' : kind === 'trc10' ? 'TransferAsset' : kind,
      kind,
      direction: dir,
      counterparty: r.chance(0.95) ? (r.chance(0.02) ? ME : r.pick(cps)) : undefined,
      value,
      unit,
      sign,
      result: r.chance(0.9) ? 'SUCCESS' : r.pick(['OUT_OF_ENERGY', 'REVERT']),
      paidByMe: paid,
      feeTrx: fee,
      fees,
      energy: r.int(3) ? 0 : r.int(70000),
      bandwidth: r.int(400)
    }
    if (kind === 'trc10') x.tokenContract = r.pick(['1000655', '1000001'])
    if (r.chance(0.8)) x.createdAccount = r.chance(0.05)
    if (kind === 'contract-call') {
      x.amount = r.pick(['token transfer', 'approve', 'approve unlimited', undefined])
      x.method = r.pick(['a9059cbb', '095ea7b3'])
      if (x.amount?.startsWith('approve')) {
        x.approval = { spender: r.pick(cps), unlimited: x.amount === 'approve unlimited', amount: String(r.int(1e9)) }
        x.tokenContract = r.pick(TOKENS)
      }
      calls.push(txid)
    } else if (value !== undefined) x.amount = r.chance(0.05) ? `${value} trx bandwidth` : `${value} ${unit}`
    if (r.chance(0.05)) x.note = r.pick(['rent', 'Invoice 12', 'abc payout'])
    set('all', txid, x)
  }
  // token transfers: our sends (overlay a contract call), incoming (extras), two transfers in one tx
  const tokenItem = (txid: string, t: number, out: boolean): [string, HistoryItem] => {
    const contract = r.pick(TOKENS)
    const symbol = SYMBOL[contract]
    const cp = r.pick(cps)
    const value = r.chance(0.05) ? 0 : Math.round(r.next() * 1e8) / 100
    const raw = String(r.int(1e12))
    const x: HistoryItem = {
      txid,
      time: t,
      type: `${symbol} transfer`,
      kind: 'trc20',
      direction: out ? 'out' : 'in',
      counterparty: cp,
      amount: `${value} ${symbol.toLowerCase()}`,
      value,
      unit: symbol.toLowerCase(),
      sign: out ? -1 : 1,
      tokenContract: contract,
      isUsdt: contract === USDT,
      result: 'SUCCESS',
      paidByMe: out,
      feeTrx: 0,
      fees: { ...ZERO_FEES },
      energy: 0,
      bandwidth: 0
    }
    return [`${txid}:${contract}:${out ? ME : cp}:${out ? cp : ME}:${raw}`, x]
  }
  for (const txid of calls) {
    if (!r.chance(0.7)) continue
    const call = m.all.get(txid)!
    // our send, or a transfer to us started by someone else's contract call (fees unknown: no receipt)
    const [uid, x] = tokenItem(txid, call.time, call.paidByMe)
    const t = call.time
    set(x.isUsdt && r.chance(0.5) ? 'usdt' : 'trc20', uid, x)
    if (r.chance(0.1)) {
      const [uid2, y] = tokenItem(txid, t, false)
      set('trc20', uid2, y)
    }
  }
  const incoming: [string, HistoryItem][] = []
  for (let i = 0; i < n / 2; i++) {
    const txid = r.chance(0.03) ? `odd-${i}` : hex64(r)
    const e = tokenItem(txid, time(), r.chance(0.1))
    set('trc20', ...e)
    incoming.push(e)
    if (r.chance(0.05)) set('trc20', ...tokenItem(txid, e[1].time, false)) // a second transfer in the same tx
  }
  // the same transfer again from the usdt feed (replaces in place), sometimes with other content
  for (const [uid, x] of incoming) {
    if (x.isUsdt && r.chance(0.3)) set('usdt', uid, r.chance(0.3) ? { ...x, amount: `${x.value} usdt`, energy: 1 } : x)
  }
  // receipts of incoming transfers (same rule as the cold load)
  for (const [uid, x] of incoming) {
    if (!r.chance(0.4)) continue
    const rec: ReceiptRow = { fee: r.int(30e6), net_fee: r.int(400e3), energy_fee: r.int(20e6), energy: r.int(65000), bandwidth: r.int(350) }
    const item = m.tokens.get(uid)!
    if (!item.paidByMe && item.direction === 'in' && item.kind === 'trc20') applyReceiptItem(item, rec)
    const tid = m.cols.txids.find(x.txid)
    for (const row of m.cols.tokenRows(tid)) if (m.cols.isIncoming(row) && m.cols.findToken(x.txid, uid) === row) m.cols.patchReceipt(row, rec)
  }
  return m
}

/** numbers rounded to 6 decimals (sums added in another order differ in the last bits) */
const round = (x: unknown): unknown =>
  typeof x === 'number' ? Math.round(x * 1e6) / 1e6 : Array.isArray(x) ? x.map(round) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, round(y)])) : x

const merged = (m: Model) => mergeFeeds([...m.all.values()], [...m.tokens.values()])
const viewOf = (m: Model): MergedView => runSync(buildMergedSteps(m.cols, 64))

describe('columnar history index', () => {
  for (const seed of [1, 2, 3]) {
    const m = build(seed, 1500)
    const ref = merged(m)
    const v = viewOf(m)
    const labels = new Map([[ref.find((x) => x.counterparty)!.counterparty!, 'Payroll Key']])
    const listed = new Set(TOKENS.slice(0, 3))

    it(`merged view = mergeFeeds (seed ${seed})`, () => {
      expect(v.order.length).toBe(ref.length)
      expect([...v.order].map((b) => mergedItem(m.cols, v, b))).toEqual(ref)
    })

    it(`rows per feed (seed ${seed})`, () => {
      expect(m.cols.feedRows).toEqual({ all: m.uids.all.size, trc20: m.uids.trc20.size, usdt: m.uids.usdt.size })
      expect(m.uids.usdt.size).toBeGreaterThan(0)
    })

    it(`items rebuild exactly (seed ${seed})`, () => {
      const src = [...m.all.values(), ...m.tokens.values()]
      expect([...sourceRows(m.cols)].map((r) => itemOf(m.cols, r))).toEqual(src)
    })

    const filters: Filters[] = [
      EMPTY_FILTERS,
      { ...EMPTY_FILTERS, kinds: ['trc20'], direction: 'in' },
      { ...EMPTY_FILTERS, kinds: ['transfer', 'nope'] },
      { ...EMPTY_FILTERS, kinds: ['nope'] },
      { ...EMPTY_FILTERS, result: 'failed' },
      { ...EMPTY_FILTERS, result: 'success', direction: 'out' },
      { ...EMPTY_FILTERS, token: OTHER_TOKENS },
      { ...EMPTY_FILTERS, token: USDT },
      { ...EMPTY_FILTERS, token: '1000655' },
      { ...EMPTY_FILTERS, search: 'abc' },
      { ...EMPTY_FILTERS, search: ' TRX ' },
      { ...EMPTY_FILTERS, search: 'usdt transfer' },
      { ...EMPTY_FILTERS, search: 'payroll' },
      { ...EMPTY_FILTERS, search: 'transfer 1' },
      { ...EMPTY_FILTERS, search: ref[3].txid.slice(10, 20) },
      { ...EMPTY_FILTERS, search: 'bench-new' },
      { ...EMPTY_FILTERS, search: 'undefined' },
      { ...EMPTY_FILTERS, search: '.5' },
      { ...EMPTY_FILTERS, search: 'approve unl' },
      { ...EMPTY_FILTERS, search: 'invoice' },
      { ...EMPTY_FILTERS, search: ref[5].counterparty!.slice(3, 12).toLowerCase() }
    ]
    for (const days of [30, 200, 1000]) {
      it(`scan = filters / totals / buckets / counts (seed ${seed}, ${days} d)`, () => {
        const list = dayList(days, NOW)
        const ranged = inRangeSorted(ref, days, NOW)
        for (const f of filters) {
          const s = runSync(
            scanQuerySteps(m.cols, v, { from: NOW - days * DAY, filters: f, labels, listed, days: list, dayNums: dayNumbers(list) }, 100)
          )
          const want = applyFilters(ranged, f, labels, listed)
          expect(s.rangeTotal).toBe(ranged.length)
          expect(s.total, JSON.stringify(f)).toBe(want.length)
          expect([...s.filtered].map((i) => mergedItem(m.cols, v, v.order[i]))).toEqual(want)
          expect(s.totals).toEqual(totals(want))
          expect(s.buckets).toEqual(feeBuckets(want, list))
          expect(s.counts).toEqual([...kindCounts(ranged)])
        }
        const all = runSync(rangeTotalsSteps(m.cols, v, NOW - days * DAY, 50))
        expect(all).toEqual(totals(ranged))
        // the fixture has deposits with sender fees, so the breakdown is compared on real data
        if (days === 1000) {
          expect(all.incoming.bySender.length).toBeGreaterThan(1)
          expect(all.incoming.byAsset.length).toBeGreaterThan(1)
          expect(all.incoming.max).toBeDefined()
        }
      })
    }

    it(`day summaries add up to the unfiltered scan (seed ${seed})`, () => {
      // ADR 0053: full days from summaries (as stored), the oldest day of the range computed for its part in range
      const spans = daySpans(m.cols, v)
      expect(spans.reduce((n, d) => n + d.hi - d.lo, 0)).toBe(v.order.length)
      // as read back from SQLite (JSON)
      const sums = JSON.parse(JSON.stringify(spans.map((d) => runSync(daySumSteps(m.cols, v, d.day, d.lo, d.hi, 50)))))
      for (const days of [1, 30, 200, 1000]) {
        const from = NOW - days * DAY
        const list = dayList(days, NOW)
        const cut = rangeCount(v, m.cols.time, from)
        const parts = []
        for (let i = 0; i < spans.length; i++) {
          const d = spans[i]
          if (d.lo >= cut) break
          parts.push(d.hi <= cut ? sums[i] : runSync(daySumSteps(m.cols, v, d.day, d.lo, cut)))
        }
        const got = combineDays(parts, list, dayNumbers(list))
        const want = runSync(scanQuerySteps(m.cols, v, { from, filters: EMPTY_FILTERS, labels, listed, days: list, dayNums: dayNumbers(list) }))
        expect(got.rangeTotal).toBe(want.rangeTotal)
        expect(got.counts).toEqual(want.counts)
        expect(round(got.totals)).toEqual(round(want.totals))
        expect(round(got.buckets)).toEqual(round(want.buckets))
      }
    })

    it(`day fingerprint changes with a receipt (seed ${seed})`, () => {
      const c = new HistoryColumns()
      const t = NOW - DAY
      c.set('trc20', 'u1', { ...ref.find((x) => x.kind === 'trc20' && x.direction === 'in')!, txid: 'aa'.repeat(32), time: t, paidByMe: false, receipt: undefined })
      const v1 = runSync(buildMergedSteps(c))
      const before = dayFingerprint(c, v1, 0, 1)
      for (const r of c.tokenRows(c.txids.find('aa'.repeat(32)))) c.patchReceipt(r, { fee: 1e6, net_fee: 0, energy_fee: 1e6, energy: 10, bandwidth: 300 })
      expect(sameFingerprint(before, dayFingerprint(c, v1, 0, 1))).toBe(false)
    })

    it(`token series (seed ${seed})`, () => {
      const list = dayList(400, NOW)
      for (const [contract, trc10] of [[USDT, false], [TOKENS[1], false], ['1000655', true], ['nope', false]] as const) {
        const items = trc10 ? [...m.all.values()] : [...m.tokens.values()]
        const got = runSync(tokenSeriesSteps(m.cols, contract, trc10, 1234.5, list, dayNumbers(list), 100))
        expect(got.points).toEqual(tokenSeries(items, contract, 1234.5, list))
        expect(got.count).toBe(items.filter((x) => x.tokenContract === contract).length)
      }
    })

    it(`anomalies (seed ${seed})`, () => {
      const own = [ME, ref[0].counterparty ?? ME]
      const ctx = { own, listed: TOKENS.slice(0, 3).map((c) => ({ contract: c, symbol: SYMBOL[c] })), blacklisted: [ref[7].counterparty ?? ''] }
      for (const p of [DEFAULT_ANOMALY_PARAMS, { ...DEFAULT_ANOMALY_PARAMS, largeFactor: 1.5, burstCount: 2, minHistory: 3, poisonPrefix: 2 }]) {
        const asc = ascendingOrder(v, m.cols.time)
        const got = runSync(detectAnomaliesAscSteps(asc.length, anomalyView(m.cols, v, asc), ctx, p))
        expect(got).toEqual(detectAnomalies(ref, ctx, p))
        expect(got.length).toBeGreaterThan(0)
      }
    })
  }

  it('rows sync adds later: append, replace in place, merged view rebuilt', () => {
    const m = build(7, 300)
    const r = rng(99)
    const before = m.cols.rowsVersion
    const t = NOW - 1000
    // a new contract call, then the TRC20 transfer that overlays it, then the same transfer from the usdt feed
    const txid = hex64(r)
    const call: HistoryItem = {
      txid, time: t, type: 'TriggerSmart', kind: 'contract-call', direction: 'out', counterparty: USDT, sign: 0, result: 'SUCCESS',
      paidByMe: true, feeTrx: 3.5, fees: { ...ZERO_FEES, energy: 3.5 }, energy: 30000, bandwidth: 345, amount: 'token transfer', method: 'a9059cbb'
    }
    const send: HistoryItem = {
      txid, time: t, type: 'USDT transfer', kind: 'trc20', direction: 'out', counterparty: address(r), amount: '5 usdt', value: 5, unit: 'usdt',
      sign: -1, tokenContract: USDT, isUsdt: true, result: 'SUCCESS', paidByMe: true, feeTrx: 0, fees: { ...ZERO_FEES }, energy: 0, bandwidth: 0
    }
    for (const [feed, uid, x] of [['all', txid, call], ['trc20', `${txid}:a`, send], ['usdt', `${txid}:a`, send]] as const) {
      ;(feed === 'all' ? m.all : m.tokens).set(uid, x)
      m.cols.set(feed, uid, structuredClone(x))
    }
    expect(m.cols.rowsVersion).toBeGreaterThan(before)
    const v = viewOf(m)
    expect([...v.order].map((b) => mergedItem(m.cols, v, b))).toEqual(merged(m))
    expect(mergedItem(m.cols, v, v.order[0])).toMatchObject({ txid, kind: 'trc20', feeTrx: 3.5, value: 5, counterparty: send.counterparty })
  })

  it('txids: hex packed, others as text, lookups and growth', () => {
    const c = new HistoryColumns()
    const r = rng(5)
    const ids = Array.from({ length: 5000 }, (_, i) => (i % 7 ? hex64(r) : `x-${i}`))
    const got = ids.map((t) => c.txids.id(t))
    expect(new Set(got).size).toBe(ids.length)
    ids.forEach((t, i) => {
      expect(c.txids.find(t)).toBe(got[i])
      expect(c.txids.str(got[i])).toBe(t)
    })
    expect(c.txids.find(hex64(r))).toBe(-1)
    expect(c.txids.find('ABC')).toBe(-1)
    expect(c.txids.id(ids[10].toUpperCase())).not.toBe(got[10]) // upper-case hex is another txid (kept as text)
    expect(hash32('a')).not.toBe(hash32('b'))
  })

  it('compact keeps every row and still grows afterwards', () => {
    const m = build(11, 400)
    const ref = merged(m)
    m.cols.compact()
    expect(m.cols.time.length).toBeLessThan(1024 + 300)
    let v = viewOf(m)
    expect([...v.order].map((b) => mergedItem(m.cols, v, b))).toEqual(ref)
    const r = rng(3)
    for (let i = 0; i < 2000; i++) {
      const x: HistoryItem = {
        txid: hex64(r), time: NOW - i, type: 'Transfer', kind: 'transfer', direction: 'in', counterparty: ME, amount: '1 trx', value: 1, unit: 'trx',
        sign: 1, result: 'SUCCESS', paidByMe: false, feeTrx: 0.1, fees: { ...ZERO_FEES, bandwidth: 0.1 }, energy: 0, bandwidth: 260
      }
      m.all.set(x.txid, x)
      m.cols.set('all', x.txid, structuredClone(x))
    }
    v = viewOf(m)
    expect([...v.order].map((b) => mergedItem(m.cols, v, b))).toEqual(merged(m))
  })
})
