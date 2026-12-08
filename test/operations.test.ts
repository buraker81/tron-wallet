import { describe, expect, it } from 'vitest'
import { DEFAULT_OPS, OPERATIONS, PRESETS, decodeOperations, encodeOperations } from '../src/shared/operations'

const sorted = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b)

describe('operations bitmask', () => {
  it('encodes ids LSB first per byte', () => {
    const hex = encodeOperations([0, 1, 8, 255])
    expect(hex).toHaveLength(64)
    expect(hex.slice(0, 2)).toBe('03')
    expect(hex.slice(2, 4)).toBe('01')
    expect(hex.slice(62)).toBe('80')
  })

  it('decodes the wallet-cli default active mask', () => {
    const ids = decodeOperations('7fff1fc0033e0000000000000000000000000000000000000000000000000000')!
    expect(ids).toContain(1)
    expect(ids).toContain(31)
    expect(ids).not.toContain(46)
  })

  it('round trips every preset and the full list', () => {
    for (const p of PRESETS) expect(decodeOperations(encodeOperations(p.ids))).toEqual(sorted(p.ids))
    const all = sorted(OPERATIONS.map((o) => o.id))
    expect(decodeOperations(encodeOperations(all))).toEqual(all)
  })

  it('operation ids are unique', () => {
    expect(sorted(OPERATIONS.map((o) => o.id))).toHaveLength(OPERATIONS.length)
  })

  it('ignores out-of-range ids and duplicates', () => {
    expect(decodeOperations(encodeOperations([-1, 256, 3, 3]))).toEqual([3])
  })

  it('default excludes permission update', () => {
    const ids = decodeOperations(DEFAULT_OPS)!
    expect(ids).not.toContain(46)
    expect(ids).toContain(1)
  })

  it('decode accepts 0x / upper case / whitespace and rejects bad input', () => {
    const hex = encodeOperations([1, 2])
    expect(decodeOperations(`  0x${hex.toUpperCase()} `)).toEqual([1, 2])
    expect(decodeOperations('00')).toBeNull()
    expect(decodeOperations('zz'.repeat(32))).toBeNull()
    expect(decodeOperations('')).toBeNull()
  })
})
