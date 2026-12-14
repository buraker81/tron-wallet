import { describe, expect, it } from 'vitest'
import {
  DAY,
  EMPTY_FILTERS,
  INCOMING_TOP_SENDERS,
  OTHER_TOKENS,
  applyFilters,
  cutSeries,
  dayKey,
  dayList,
  feeBuckets,
  inRange,
  inRangeSorted,
  kindCounts,
  mergeFeeds,
  mergeFeedsSteps,
  tokenSeries,
  totals,
  totalsBuilder,
  usdtSeries
} from '../src/shared/historyData'
import { runSync } from '../src/shared/chunked'
import { ZERO_FEES } from '../src/shared/txtypes'
import type { HistoryItem } from '../src/shared/types'

const NOW = Date.UTC(2026, 5, 15, 12) // 2026-06-15 12:00 UTC

function item(p: Partial<HistoryItem>): HistoryItem {
  return {
    txid: 'tx',
    time: NOW,
    type: 'Transfer',
    kind: 'transfer',
    direction: 'out',
    sign: 0,
    result: 'SUCCESS',
    paidByMe: false,
    feeTrx: 0,
    fees: { ...ZERO_FEES },
    energy: 0,
    bandwidth: 0,
    ...p
  }
}

describe('mergeFeeds', () => {
  it('enriches our contract-call rows with TRC20 details and keeps their fees', () => {
    const all = [item({ txid: 'a', kind: 'contract-call', type: 'TriggerSmartContract', feeTrx: 6, time: NOW - 1000 })]
    const trc20 = [
      item({ txid: 'a', kind: 'trc20', type: 'USDT transfer', value: 5, unit: 'usdt', sign: -1, isUsdt: true }),
      item({ txid: 'b', kind: 'trc20', type: 'USDT transfer', value: 7, sign: 1, direction: 'in', time: NOW })
    ]
    const m = mergeFeeds(all, trc20)
    expect(m.map((x) => x.txid)).toEqual(['b', 'a'])
    expect(m[1]).toMatchObject({ kind: 'trc20', type: 'USDT transfer', feeTrx: 6, value: 5, isUsdt: true, sign: -1 })
  })

  it('does not overwrite rows that are not contract calls and sorts newest first', () => {
    const all = [item({ txid: 'a', kind: 'transfer', time: 1 }), item({ txid: 'c', time: 3 })]
    const m = mergeFeeds(all, [item({ txid: 'a', kind: 'trc20', time: 1 })])
    expect(m.map((x) => [x.txid, x.kind])).toEqual([
      ['c', 'transfer'],
      ['a', 'transfer']
    ])
  })
})

describe('filters', () => {
  const items = [
    item({ txid: 'in1', direction: 'in', counterparty: 'TAlice', kind: 'transfer' }),
    item({ txid: 'out1', direction: 'out', counterparty: 'TBob', kind: 'vote', result: 'REVERT', note: 'Hello' }),
    item({ txid: 'old', time: NOW - 40 * DAY })
  ]
  const labels = new Map([['TBob', 'savings key']])

  it('inRange keeps items within the window', () => {
    expect(inRange(items, 30, NOW).map((x) => x.txid)).toEqual(['in1', 'out1'])
  })

  it('filters by kind, direction, result and search (incl. labels and notes)', () => {
    expect(applyFilters(items, EMPTY_FILTERS, labels)).toHaveLength(3)
    expect(applyFilters(items, { ...EMPTY_FILTERS, kinds: ['vote'] }, labels).map((x) => x.txid)).toEqual(['out1'])
    expect(applyFilters(items, { ...EMPTY_FILTERS, direction: 'in' }, labels).map((x) => x.txid)).toEqual(['in1'])
    expect(applyFilters(items, { ...EMPTY_FILTERS, result: 'failed' }, labels).map((x) => x.txid)).toEqual(['out1'])
    expect(applyFilters(items, { ...EMPTY_FILTERS, result: 'success' }, labels)).toHaveLength(2)
    expect(applyFilters(items, { ...EMPTY_FILTERS, search: ' SAVINGS ' }, labels).map((x) => x.txid)).toEqual(['out1'])
    expect(applyFilters(items, { ...EMPTY_FILTERS, search: 'hello' }, labels).map((x) => x.txid)).toEqual(['out1'])
    expect(applyFilters(items, { ...EMPTY_FILTERS, search: 'talice' }, labels).map((x) => x.txid)).toEqual(['in1'])
  })

  it('kindCounts counts per kind', () => {
    expect([...kindCounts(items)]).toEqual([
      ['transfer', 2],
      ['vote', 1]
    ])
  })
})

describe('totals', () => {
  it('counts fees only for txs we paid and flows only for successful TRX / real USDT', () => {
    const t = totals([
      item({ paidByMe: true, feeTrx: 1.1, fees: { ...ZERO_FEES, activation: 1.1 }, createdAccount: true, value: 10, sign: -1, bandwidth: 0 }),
      item({ value: 3, sign: 1, direction: 'in' }),
      item({ type: 'USDT transfer', kind: 'trc20', isUsdt: true, value: 5, sign: 1, paidByMe: false }),
      item({
        type: 'USDT transfer',
        kind: 'trc20',
        isUsdt: true,
        value: 2,
        sign: -1,
        paidByMe: true,
        feeTrx: 6.5,
        fees: { ...ZERO_FEES, energy: 6.5 },
        energy: 65_000,
        bandwidth: 345
      }),
      item({ type: 'USDT transfer', kind: 'trc20', isUsdt: false, value: 1000, sign: 1 }),
      item({ value: 50, sign: -1, result: 'OUT_OF_ENERGY', paidByMe: true, feeTrx: 0.3, fees: { ...ZERO_FEES, bandwidth: 0.3 } })
    ])
    expect(t.txs).toBe(6)
    expect(t.paid).toBe(3)
    expect(t.fee).toBeCloseTo(7.9)
    expect(t.fees.activation).toBeCloseTo(1.1)
    expect(t.fees.energy).toBeCloseTo(6.5)
    expect(t.fees.bandwidth).toBeCloseTo(0.3)
    expect(t.feeTxs).toMatchObject({ activation: 1, energy: 1, bandwidth: 1, memo: 0 })
    expect(t.accountsCreated).toBe(1)
    expect(t.energy).toBe(65_000)
    expect(t.bandwidth).toBe(345)
    expect(t.trxIn).toBe(3)
    expect(t.trxOut).toBe(10)
    expect(t.usdtIn).toBe(5)
    expect(t.usdtOut).toBe(2)
    expect(t.failed).toBe(1)
  })
})

describe('day series', () => {
  it('dayList returns UTC days oldest first ending today', () => {
    expect(dayList(3, NOW)).toEqual(['2026-06-13', '2026-06-14', '2026-06-15'])
    expect(dayKey(NOW)).toBe('2026-06-15')
  })

  it('usdtSeries rebuilds end-of-day balances backwards from the current balance', () => {
    const days = dayList(3, NOW)
    const items = [
      item({ isUsdt: true, value: 10, sign: 1, time: NOW }), // today +10
      item({ isUsdt: true, value: 4, sign: -1, time: NOW - DAY }), // yesterday -4
      item({ isUsdt: true, value: 99, sign: 1, time: NOW - DAY, result: 'REVERT' }), // ignored
      item({ isUsdt: false, value: 99, sign: 1, time: NOW }) // ignored
    ]
    expect(usdtSeries(items, 100, days)).toEqual([
      { day: '2026-06-13', value: 94 },
      { day: '2026-06-14', value: 90 },
      { day: '2026-06-15', value: 100 }
    ])
  })

  it('usdtSeries never goes below zero', () => {
    const days = dayList(2, NOW)
    expect(usdtSeries([item({ isUsdt: true, value: 50, sign: 1, time: NOW })], 10, days)[0].value).toBe(0)
  })

  it('feeBuckets sums our fees per day', () => {
    const days = dayList(3, NOW)
    const b = feeBuckets(
      [
        item({ paidByMe: true, feeTrx: 1, fees: { ...ZERO_FEES, memo: 1 }, time: NOW }),
        item({ paidByMe: true, feeTrx: 2, fees: { ...ZERO_FEES, bandwidth: 2 }, time: NOW }),
        item({ paidByMe: false, feeTrx: 5, time: NOW - DAY }),
        item({ paidByMe: true, feeTrx: 9, time: NOW - 10 * DAY })
      ],
      days
    )
    expect(b.map((x) => [x.start, x.fee, x.txs])).toEqual([
      ['2026-06-13', 0, 0],
      ['2026-06-14', 0, 0],
      ['2026-06-15', 3, 2]
    ])
    expect(b[2].fees).toMatchObject({ memo: 1, bandwidth: 2 })
  })

  it('feeBuckets groups by week for long ranges', () => {
    const days = dayList(365, NOW)
    const b = feeBuckets([item({ paidByMe: true, feeTrx: 1, time: NOW }), item({ paidByMe: true, feeTrx: 2, time: NOW - 364 * DAY })], days)
    expect(b).toHaveLength(Math.ceil(365 / 7))
    expect(b[0]).toMatchObject({ start: days[0], fee: 2, txs: 1 })
    expect(b[b.length - 1]).toMatchObject({ fee: 1, txs: 1 })
  })
})

describe('tokens', () => {
  const USDT = 'TUsdt'
  const KK = 'TKkusdt'
  const days = dayList(5, NOW)
  const transfers = [
    item({ txid: 'u1', kind: 'trc20', tokenContract: USDT, isUsdt: true, sign: 1, value: 10, unit: 'usdt', time: NOW - 3 * DAY }),
    item({ txid: 'k1', kind: 'trc20', tokenContract: KK, sign: 1, value: 50, unit: 'kkusdt', time: NOW - 3 * DAY }),
    item({ txid: 'k2', kind: 'trc20', tokenContract: KK, sign: -1, value: 20, unit: 'kkusdt', time: NOW - DAY }),
    item({ txid: 'k3', kind: 'trc20', tokenContract: KK, sign: -1, value: 99, unit: 'kkusdt', time: NOW - DAY, result: 'REVERT' }),
    item({ txid: 'f1', kind: 'trc20', tokenContract: 'TFake', sign: 1, value: 0.001, unit: 'usdt', time: NOW - 2 * DAY }),
    item({ txid: 't10', kind: 'trc10', tokenContract: '1000655', sign: 1, value: 7, unit: 'jp', time: NOW - 2 * DAY }),
    item({ txid: 'trx', kind: 'transfer', sign: 1, value: 3, unit: 'trx', time: NOW - 2 * DAY })
  ]

  it('tokenSeries rebuilds one contract backwards from the current balance', () => {
    expect(tokenSeries(transfers, KK, 100, days).map((p) => p.value)).toEqual([70, 120, 120, 100, 100])
    expect(tokenSeries(transfers, '1000655', 7, days).map((p) => p.value)).toEqual([0, 0, 7, 7, 7])
  })

  it('tokenSeries with the USDT contract matches usdtSeries', () => {
    expect(tokenSeries(transfers, USDT, 25, days)).toEqual(usdtSeries(transfers, 25, days))
  })

  it('cutSeries keeps days from the oldest cached row of an incomplete feed', () => {
    const pts = tokenSeries(transfers, KK, 100, days)
    expect(cutSeries(pts, { complete: true, oldest: NOW - DAY }, days)).toEqual({ points: pts })
    expect(cutSeries(pts, { complete: false, oldest: NOW - 10 * DAY }, days)).toEqual({ points: pts })
    const cut = cutSeries(pts, { complete: false, oldest: NOW - DAY }, days)
    expect(cut.cutFrom).toBe(dayKey(NOW - DAY))
    expect(cut.points.map((p) => p.day)).toEqual(days.slice(-2))
  })

  it('token filter: one contract, other (unlisted) tokens, none', () => {
    const listed = new Set([USDT, KK, '1000655'])
    const ids = (token: string) => applyFilters(transfers, { ...EMPTY_FILTERS, token }, new Map(), listed).map((x) => x.txid)
    expect(ids(KK)).toEqual(['k1', 'k2', 'k3'])
    expect(ids('1000655')).toEqual(['t10'])
    expect(ids(OTHER_TOKENS)).toEqual(['f1'])
    expect(ids('')).toHaveLength(transfers.length)
    expect(applyFilters(transfers, { ...EMPTY_FILTERS, token: undefined }, new Map())).toHaveLength(transfers.length)
  })

  it('totals: in / out per token, successful transfers only; usdt figures stay official-only', () => {
    const t = totals(transfers)
    expect(t.tokens.find((f) => f.contract === KK)).toEqual({ contract: KK, unit: 'kkusdt', in: 50, out: 20 })
    expect(t.tokens.find((f) => f.contract === 'TFake')?.in).toBe(0.001)
    expect(t.usdtIn).toBe(10)
    expect(t.tokens.map((f) => f.contract).sort()).toEqual(['1000655', KK, 'TFake', USDT].sort())
  })
})

describe('sliced variants (same result as the one-shot functions)', () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      item({
        txid: `t${i % (n - 3)}`, // a few duplicate txids: the same tx in both feeds
        time: NOW - ((i * 7919) % 50) * 3_600_000, // equal times on purpose
        kind: i % 5 === 0 ? 'contract-call' : i % 7 === 0 ? 'trc20' : 'transfer',
        direction: i % 3 === 0 ? 'in' : 'out',
        paidByMe: i % 3 !== 0,
        sign: i % 3 === 0 ? 1 : -1,
        value: i % 11 ? i : 0,
        unit: 'trx',
        type: i % 2 ? 'Transfer' : 'Other',
        feeTrx: i % 4 ? 0.5 : 0,
        fees: { ...ZERO_FEES, bandwidth: i % 4 ? 0.5 : 0 },
        tokenContract: i % 7 === 0 ? 'TTok' : undefined
      })
    )

  it('mergeFeedsSteps = mergeFeeds', () => {
    const all = many(300)
    const trc = many(120).map((x, i) => ({ ...x, kind: 'trc20' as const, txid: `t${i * 2}` }))
    expect(runSync(mergeFeedsSteps(all, trc, 16))).toEqual(mergeFeeds(all, trc))
  })

  it('totalsBuilder over pieces = totals over everything', () => {
    const xs = many(500)
    const b = totalsBuilder()
    for (let i = 0; i < xs.length; i += 64) b.add(xs.slice(i, i + 64))
    expect(b.result()).toEqual(totals(xs))
  })

  it('kindCounts accumulates into a map', () => {
    const xs = many(100)
    const m = kindCounts(xs.slice(0, 40))
    kindCounts(xs.slice(40), m)
    expect(m).toEqual(kindCounts(xs))
  })

  it('inRangeSorted = inRange on a newest-first list', () => {
    const xs = many(400).sort((a, b) => b.time - a.time)
    for (const days of [0, 1, 2, 30, 1000]) expect(inRangeSorted(xs, days, NOW)).toEqual(inRange(xs, days, NOW))
    expect(inRangeSorted([], 5, NOW)).toEqual([])
  })
})

describe('deposit fees (burned by senders of incoming txs)', () => {
  const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
  const A = 'TAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const B = 'TBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const usdtIn = (txid: string, from: string, fee: number | undefined, p: Partial<HistoryItem> = {}) =>
    item({
      txid, kind: 'trc20', type: 'USDT transfer', direction: 'in', sign: 1, value: 10, unit: 'usdt', counterparty: from,
      tokenContract: USDT, isUsdt: true,
      ...(fee === undefined ? {} : { receipt: true, feeTrx: fee, fees: { ...ZERO_FEES, energy: fee }, energy: 64285, bandwidth: 345 }),
      ...p
    })
  const trxIn = (txid: string, from: string, fee: number, value = 100) =>
    item({ txid, direction: 'in', sign: 1, value, unit: 'trx', counterparty: from, feeTrx: fee, fees: { ...ZERO_FEES, bandwidth: fee }, bandwidth: 268 })

  it('breaks the sender fees down per sender and per asset, once per txid, without unknown receipts', () => {
    const inc = totals([
      usdtIn('u1', A, 13.39),
      usdtIn('u1', A, 13.39), // same tx twice (two feeds)
      usdtIn('u2', A, 27.33, { time: NOW - DAY }),
      usdtIn('u3', B, 0), // the sender used staked energy
      usdtIn('u4', B, undefined), // no receipt yet
      trxIn('t1', B, 0.268, 50),
      item({ txid: 'd1', type: 'DelegateResource', kind: 'delegate', direction: 'in', counterparty: A }), // other incoming
      item({ txid: 'o1', direction: 'out', paidByMe: true, feeTrx: 1, counterparty: A }) // ours: not a deposit
    ]).incoming
    expect(inc.txs).toBe(5)
    expect(inc.unknown).toBe(1)
    expect(inc.fee).toBeCloseTo(40.988)
    expect(inc.zeroFee).toBe(2) // u3 and the delegation
    expect(inc.max).toEqual({ txid: 'u2', fee: 27.33, time: NOW - DAY })
    expect(inc.bySender.map((s) => [s.address, s.txs, +s.fee.toFixed(3)])).toEqual([
      [A, 3, 40.72],
      [B, 2, 0.268]
    ])
    expect(inc.byAsset.map((a) => [a.asset, a.unit, a.txs, +a.fee.toFixed(3), a.amount])).toEqual([
      [USDT, 'usdt', 3, 40.72, 30],
      ['trx', 'trx', 1, 0.268, 50],
      ['other', '', 1, 0, 0]
    ])
    expect(inc.otherSenders).toEqual({ senders: 0, txs: 0, fee: 0 })
  })

  it('keeps the top senders and adds up the rest', () => {
    const xs = Array.from({ length: INCOMING_TOP_SENDERS + 3 }, (_, i) => trxIn(`t${i}`, `TSender${String(i).padStart(2, '0')}`, i + 1))
    const inc = totals(xs).incoming
    expect(inc.bySender).toHaveLength(INCOMING_TOP_SENDERS)
    expect(inc.bySender[0].fee).toBe(INCOMING_TOP_SENDERS + 3)
    expect(inc.otherSenders).toEqual({ senders: 3, txs: 3, fee: 1 + 2 + 3 })
  })

  it('failed deposits count their fee but no amount', () => {
    const inc = totals([usdtIn('f1', A, 5, { result: 'REVERT' })]).incoming
    expect(inc.byAsset[0]).toMatchObject({ txs: 1, fee: 5, amount: 0 })
  })

  it('feeBuckets add the sender fees per day next to ours', () => {
    const days = dayList(3, NOW)
    const b = feeBuckets([usdtIn('u1', A, 13), usdtIn('u1', A, 13), usdtIn('u2', B, undefined), trxIn('t1', B, 0.5, 1), item({ paidByMe: true, feeTrx: 2, time: NOW - DAY })], days)
    expect(b.map((x) => [x.start, x.fee, x.inFee, x.inTxs])).toEqual([
      ['2026-06-13', 0, 0, 0],
      ['2026-06-14', 2, 0, 0],
      ['2026-06-15', 0, 13.5, 2]
    ])
  })
})
