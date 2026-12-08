import { describe, expect, it } from 'vitest'
import { fromRawUnits, toRawUnits, trc10Id, validAmount } from '../src/shared/units'

describe('toRawUnits', () => {
  it('converts decimal strings without float rounding', () => {
    expect(toRawUnits('12.5', 6)).toBe(12_500_000n)
    expect(toRawUnits('0.000001', 6)).toBe(1n)
    expect(toRawUnits('1', 0)).toBe(1n)
    expect(toRawUnits(3, 6)).toBe(3_000_000n)
    expect(toRawUnits(' 7 ', 2)).toBe(700n)
    expect(toRawUnits('.5', 1)).toBe(5n)
    expect(toRawUnits('5.', 2)).toBe(500n)
  })

  it('handles 18 decimals exactly', () => {
    expect(toRawUnits('1.000000000000000001', 18)).toBe(1_000_000_000_000_000_001n)
    expect(toRawUnits('123456789.123456789123456789', 18)).toBe(123456789123456789123456789n)
  })

  it('ignores trailing zeros past the token decimals', () => {
    expect(toRawUnits('1.5000000', 2)).toBe(150n)
    expect(toRawUnits('2.0', 0)).toBe(2n)
  })

  it('rejects too many decimals', () => {
    expect(() => toRawUnits('0.0000001', 6)).toThrow(/Too many decimals/)
    expect(() => toRawUnits('1.5', 0)).toThrow(/Too many decimals/)
  })

  it('rejects malformed input', () => {
    for (const bad of ['', '.', '-1', '1e6', 'abc', '1.2.3', '1,5', '0x10']) {
      expect(() => toRawUnits(bad, 6), bad).toThrow(/Invalid amount/)
    }
  })
})

describe('fromRawUnits', () => {
  it('converts raw units to a display number', () => {
    expect(fromRawUnits(12_500_000n, 6)).toBe(12.5)
    expect(fromRawUnits('1', 6)).toBe(0.000001)
    expect(fromRawUnits(42n, 0)).toBe(42)
    expect(fromRawUnits(0n, 18)).toBe(0)
    expect(fromRawUnits(1_500_000_000_000_000_000n, 18)).toBe(1.5)
  })

  it('round trips with toRawUnits', () => {
    const cases: [string, number][] = [
      ['0.5', 6],
      ['1234.567891', 6],
      ['0.001', 18],
      ['99', 10]
    ]
    for (const [s, d] of cases) expect(fromRawUnits(toRawUnits(s, d), d)).toBe(Number(s))
  })
})

describe('validAmount', () => {
  it('accepts positive representable amounts only', () => {
    expect(validAmount('1', 6)).toBe(true)
    expect(validAmount('0.000001', 6)).toBe(true)
    expect(validAmount('0', 6)).toBe(false)
    expect(validAmount('0.0', 6)).toBe(false)
    expect(validAmount('0.0000001', 6)).toBe(false)
    expect(validAmount('', 6)).toBe(false)
    expect(validAmount('-1', 6)).toBe(false)
    expect(validAmount('1e3', 6)).toBe(false)
  })
})

describe('trc10Id', () => {
  it('decodes hex encoded ids', () => {
    expect(trc10Id('31303030363535')).toBe('1000655')
    expect(trc10Id('31303030303031')).toBe('1000001')
  })

  it('keeps plain ids', () => {
    expect(trc10Id('1000655')).toBe('1000655')
    expect(trc10Id(1000655)).toBe('1000655')
  })

  it('decodes generic hex names and passes through anything else', () => {
    expect(trc10Id('544f4b454e')).toBe('TOKEN')
    expect(trc10Id('TRX')).toBe('TRX')
    expect(trc10Id(undefined)).toBe('')
    expect(trc10Id(null)).toBe('')
  })
})
