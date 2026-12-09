import { describe, expect, it } from 'vitest'
import { CSV_HEADER, historyCsv, historyCsvLine } from '../src/shared/historyCsv'
import { ZERO_FEES } from '../src/shared/txtypes'
import type { HistoryItem } from '../src/shared/types'

const base: HistoryItem = {
  txid: 'abc', time: Date.UTC(2026, 0, 2), type: 'Transfer', kind: 'transfer', direction: 'out', sign: -1,
  value: 12.5, unit: 'trx', result: 'SUCCESS', paidByMe: true, feeTrx: 1.1, fees: { ...ZERO_FEES, activation: 1.1 },
  energy: 0, bandwidth: 267, counterparty: 'TAbc'
}

describe('historyCsv', () => {
  it('writes header and signed amounts', () => {
    const [head, row] = historyCsv([base], new Map([['TAbc', '#2 savings']]), new Map([['abc', ['poisoning']]])).trim().split('\n')
    expect(head.split(',')).toEqual(CSV_HEADER)
    const cols = row.split(',')
    expect(cols[0]).toBe('2026-01-02T00:00:00.000Z')
    expect(cols[6]).toBe('#2 savings')
    expect(cols[7]).toBe('-12.5')
    expect(cols[12]).toBe('me')
    expect(row.endsWith('poisoning')).toBe(true)
  })

  it('quotes commas / quotes and neutralises formulas in notes', () => {
    const out = historyCsv([{ ...base, note: '=HYPERLINK("x"), hi' }])
    expect(out).toContain(`"'=HYPERLINK(""x""), hi"`)
  })
})

describe('historyCsvLine', () => {
  it('historyCsv is the header plus one historyCsvLine per item', () => {
    const labels = new Map([['TAbc', '#2 savings']])
    const flags = new Map([['abc', ['poisoning']]])
    const items = [base, { ...base, note: 'a,b' }]
    const lines = historyCsv(items, labels, flags).split('\n')
    expect(lines.slice(1, 3)).toEqual(items.map((x) => historyCsvLine(x, labels, flags)))
  })
})
