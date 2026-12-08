import { describe, expect, it } from 'vitest'
import { MAX_HD_INDEX, formatRanges, hdGaps, parseHdIndex } from '../src/shared/hd'

describe('parseHdIndex', () => {
  it('accepts non-negative integers up to 2^31 - 1', () => {
    expect(parseHdIndex('0')).toEqual({ index: 0 })
    expect(parseHdIndex(' 42 ')).toEqual({ index: 42 })
    expect(parseHdIndex(7)).toEqual({ index: 7 })
    expect(parseHdIndex(String(MAX_HD_INDEX))).toEqual({ index: 2147483647 })
  })

  it('rejects out-of-range and malformed input', () => {
    expect(parseHdIndex(String(MAX_HD_INDEX + 1)).error).toMatch(/between 0 and 2147483647/)
    expect(parseHdIndex('99999999999999999999').error).toMatch(/between/)
    for (const bad of ['', '-1', '1.5', '1e3', 'abc', "0'"]) expect(parseHdIndex(bad).error, bad).toMatch(/non-negative/)
  })
})

describe('hdGaps', () => {
  it('lists indexes below nextIndex without a key', () => {
    expect(hdGaps([0, 1, 3, 6], 7)).toEqual([2, 4, 5])
    expect(hdGaps([2, 0], 3)).toEqual([1])
    expect(hdGaps([0, 1, 2], 3)).toEqual([])
    expect(hdGaps([], 0)).toEqual([])
  })

  it('ignores keys at or above nextIndex (derived at a specific index)', () => {
    expect(hdGaps([0, 100], 2)).toEqual([1])
  })
})

describe('formatRanges', () => {
  it('compacts consecutive runs', () => {
    expect(formatRanges([0, 1, 2, 5, 7, 8])).toBe('0-2, 5, 7-8')
    expect(formatRanges([3])).toBe('3')
    expect(formatRanges([])).toBe('')
    expect(formatRanges([1, 2])).toBe('1-2')
  })

  it('formats hdGaps output', () => {
    expect(formatRanges(hdGaps([0, 4], 10))).toBe('1-3, 5-9')
  })
})
