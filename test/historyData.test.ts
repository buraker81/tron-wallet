import { describe, expect, it } from 'vitest'
import {
  DAY,
  EMPTY_FILTERS,
  applyFilters,
  dayKey,
  dayList,
  feeBuckets,
  inRange,
  kindCounts,
  mergeFeeds,
  totals,
  usdtSeries
} from '../src/shared/historyData'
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
