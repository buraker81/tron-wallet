import { describe, expect, it } from 'vitest'
import { TRX, buildAccounting, dayOf, neededDays, rowsCsv, summaryCsv, type PriceMap } from '../src/shared/accounting'
import { ZERO_FEES } from '../src/shared/txtypes'
import type { HistoryItem } from '../src/shared/types'

const T = (m: number, d: number, y = 2025) => Date.UTC(y, m - 1, d, 12)
let n = 0
const item = (o: Partial<HistoryItem>): HistoryItem => ({
  txid: `tx${++n}`, time: T(1, 1), type: 'Transfer', kind: 'transfer', direction: 'in', sign: 1, value: 100, unit: TRX,
  result: 'SUCCESS', paidByMe: false, feeTrx: 0, fees: { ...ZERO_FEES }, energy: 0, bandwidth: 0, counterparty: 'TX', ...o
})
const out = (o: Partial<HistoryItem>) => item({ direction: 'out', sign: -1, ...o })
const prices: PriceMap = {
  trx: { '2025-01-01': 0.1, '2025-02-01': 0.2, '2025-03-01': 0.3, '2026-01-05': 0.5 },
  TUSD: { '2025-01-01': 1, '2025-02-01': 1.01 }
}
const range = { from: Date.UTC(2025, 0, 1), to: Date.UTC(2027, 0, 1) }

describe('accounting', () => {
  it('values a transfer at the daily close and computes FIFO gain over partial lots', () => {
    const r = buildAccounting([item({ time: T(1, 1) }), item({ time: T(2, 1) }), out({ time: T(3, 1), value: 150 })], prices, range)
    const sent = r.rows[2]
    expect(sent.amount).toBe(-150)
    expect(sent.valueUsd).toBeCloseTo(45) // 150 * 0.3
    expect(sent.basisUsd).toBeCloseTo(20) // 100 * 0.1 + 50 * 0.2
    expect(sent.gainUsd).toBeCloseTo(25)
    expect(r.summary).toHaveLength(1)
    expect(r.summary[0]).toMatchObject({ year: 2025, received: 200, sent: 150 })
    expect(r.summary[0].gainUsd).toBeCloseTo(25)
  })

  it('keeps the remaining lot for the next send and sums years separately', () => {
    const r = buildAccounting(
      [item({ time: T(1, 1) }), out({ time: T(3, 1), value: 40 }), out({ time: Date.UTC(2026, 0, 5, 9), value: 60 })],
      prices,
      range
    )
    expect(r.rows[2].gainUsd).toBeCloseTo(24) // 60 * 0.5 - 60 * 0.1
    expect(r.summary.map((s) => s.year)).toEqual([2025, 2026])
    expect(r.summary[1].gainUsd).toBeCloseTo(24)
  })

  it('uses history before the range for the basis but only emits rows inside it', () => {
    const r = buildAccounting([item({ time: T(1, 1) }), out({ time: T(3, 1), value: 10 })], prices, { from: Date.UTC(2025, 2, 1), to: range.to })
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0].basisUsd).toBeCloseTo(1)
    expect(r.summary[0].received).toBe(0)
  })

  it('leaves missing prices empty and the gain unknown, never guessing', () => {
    const r = buildAccounting(
      [item({ time: T(1, 1), value: 10 }), item({ time: T(4, 9), value: 10 }), out({ time: T(5, 5), value: 15 })],
      prices,
      range
    )
    expect(r.rows[1].priceUsd).toBeUndefined()
    expect(r.rows[1].valueUsd).toBeUndefined()
    expect(r.rows[2].gainUsd).toBeUndefined()
    expect(r.rows[2].gainNote).toBe('unknown-basis')
    expect(r.missingPrices).toBe(2)
    expect(r.unknownGains).toBe(1)
    expect(rowsCsv(r.rows)).toContain(',,unknown-basis,')
  })

  it('marks sends above the known lots as unmatched', () => {
    const r = buildAccounting([item({ time: T(1, 1), value: 5 }), out({ time: T(2, 1), value: 8 })], prices, range)
    expect(r.rows[1].gainNote).toBe('unmatched')
    expect(r.rows[1].gainUsd).toBeUndefined()
    expect(r.unmatchedAmount).toBe(true)
    expect(r.summary[0].unmatched).toBeCloseTo(3)
  })

  it('counts only fees paid by this account, in TRX and USD, and takes them out of the lots', () => {
    const items = [
      item({ time: T(1, 1) }),
      out({ time: T(2, 1), value: 10, paidByMe: true, feeTrx: 1.5 }),
      item({ time: T(2, 1), value: 5, feeTrx: 2 }) // fee paid by the sender
    ]
    const r = buildAccounting(items, prices, range)
    expect(r.rows[0].feeTrx).toBe(0)
    expect(r.rows[1].feeTrx).toBe(1.5)
    expect(r.rows[1].feeUsd).toBeCloseTo(0.3)
    expect(r.rows[2].feeTrx).toBe(0)
    expect(r.summary[0].feeTrx).toBeCloseTo(1.5)
    expect(r.summary[0].feeUsd).toBeCloseTo(0.3)
    // lots left: 100 - 10 - 1.5 + 5 = 93.5
    const ok = buildAccounting([...items, out({ time: T(3, 1), value: 93.5 })], prices, range)
    expect(ok.rows.at(-1)!.gainNote).toBeUndefined()
    const over = buildAccounting([...items, out({ time: T(3, 1), value: 94 })], prices, range)
    expect(over.rows.at(-1)!.gainNote).toBe('unmatched')
  })

  it('emits a fee-only row for a non transfer tx and for a failed transfer', () => {
    const r = buildAccounting(
      [
        item({ time: T(1, 1) }),
        out({ time: T(2, 1), type: 'FreezeBalanceV2', kind: 'stake', sign: 0, value: undefined, paidByMe: true, feeTrx: 0.4 }),
        out({ time: T(3, 1), value: 50, result: 'REVERT', paidByMe: true, feeTrx: 2 })
      ],
      prices,
      range
    )
    expect(r.rows).toHaveLength(3)
    expect(r.rows[1].amount).toBe(0)
    expect(r.rows[2].amount).toBe(0)
    expect(r.rows[2].feeUsd).toBeCloseTo(0.6)
    expect(r.summary[0].sent).toBe(0)
  })

  it('tracks tokens separately by contract', () => {
    const r = buildAccounting(
      [item({ time: T(1, 1), unit: 'usdt', tokenContract: 'TUSD' }), out({ time: T(2, 1), unit: 'usdt', tokenContract: 'TUSD' })],
      prices,
      range
    )
    expect(r.rows[1].gainUsd).toBeCloseTo(1) // 100 * 1.01 - 100 * 1
    expect(r.summary[0]).toMatchObject({ token: 'TUSD', unit: 'usdt' })
  })

  it('lists the days that need prices up to the end of the range', () => {
    const need = neededDays(
      [
        item({ time: T(1, 1) }),
        item({ time: T(1, 1), tokenContract: 'TUSD', unit: 'usdt' }),
        item({ time: T(9, 9, 2030) }),
        item({ type: 'Vote', sign: 0, paidByMe: true, feeTrx: 1, time: T(2, 1) })
      ],
      range.to
    )
    expect(need.get('trx')).toEqual(['2025-01-01', '2025-02-01'])
    expect(need.get('TUSD')).toEqual(['2025-01-01'])
  })

  it('csv neutralises formulas and the summary carries the notes', () => {
    const r = buildAccounting([item({ value: 1, note: '=1+1' })], prices, range)
    expect(rowsCsv(r.rows)).toContain("'=1+1")
    expect(summaryCsv(r.summary, '2026-12-09')).toContain('Not tax advice')
    expect(dayOf(T(1, 1))).toBe('2025-01-01')
  })
})
