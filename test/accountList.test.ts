import { describe, it, expect } from 'vitest'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  arrangeRows, isZeroBalance, matchesQuery, normalizeGroup, rowOffsets, scrollToRow, sortKeys, visibleWindow, VIRTUAL_THRESHOLD, type Row
} from '../src/shared/accountList'
import type { PublicKey } from '../src/shared/types'
import { readGroupFile, writeGroupFile } from '../src/main/groupsFile'

const key = (id: number, o: Partial<PublicKey> = {}): PublicKey => ({ id, address: `TAddr${id}XYZ`, source: 'hd', canSign: true, ...o })
const none = new Set<string>()
const base = { query: '', sort: 'default' as const, hideZero: false, collapsed: none }
const idsOf = (rows: Row[]) => rows.map((r) => (r.type === 'key' ? r.key.id : `g:${r.group}`))

describe('normalizeGroup', () => {
  it('trims, collapses spaces, allows empty', () => {
    expect(normalizeGroup('  cold   storage ')).toBe('cold storage')
    expect(normalizeGroup('   ')).toBe('')
  })
  it('rejects control characters and long names', () => {
    expect(() => normalizeGroup('a\nb')).toThrow(/control/)
    expect(() => normalizeGroup('x'.repeat(41))).toThrow(/longer/)
  })
})

describe('search', () => {
  const k = key(7, { label: 'Treasury Hot', group: 'Ops' })
  it('matches address, label, group, id case-insensitively', () => {
    expect(matchesQuery(k, 'taddr7')).toBe(true)
    expect(matchesQuery(k, 'treasury')).toBe(true)
    expect(matchesQuery(k, 'OPS')).toBe(true)
    expect(matchesQuery(k, '#7')).toBe(true)
    expect(matchesQuery(k, 'nope')).toBe(false)
    expect(matchesQuery(k, '  ')).toBe(true)
  })
})

describe('isZeroBalance', () => {
  it('only a loaded all-zero balance is zero', () => {
    expect(isZeroBalance(undefined)).toBe(false)
    expect(isZeroBalance({ trx: 0, tokens: [{ balance: 0 }, { balance: null }] })).toBe(true)
    expect(isZeroBalance({ trx: 0, tokens: [{ balance: 5 }] })).toBe(false)
    expect(isZeroBalance({ trx: 1 })).toBe(false)
  })
})

describe('sortKeys', () => {
  const ks = [key(1, { label: 'b' }), key(2), key(3, { label: 'A' }), key(4, { label: 'c' })]
  const bal = { TAddr1XYZ: { trx: 5 }, TAddr3XYZ: { trx: 50 }, TAddr4XYZ: { trx: 5 } }
  it('balance desc, unloaded last, ties by id', () => {
    expect(sortKeys(ks, 'balance', bal).map((k) => k.id)).toEqual([3, 1, 4, 2])
  })
  it('label case-insensitive, unlabelled last', () => {
    expect(sortKeys(ks, 'label', bal).map((k) => k.id)).toEqual([3, 1, 4, 2])
  })
  it('default keeps order', () => expect(sortKeys(ks, 'default', bal)).toBe(ks))
})

describe('arrangeRows', () => {
  const ks = [
    key(1), key(2, { group: 'cold', label: 'a' }), key(3, { group: 'cold', canSign: false, source: 'watch' }),
    key(4, { group: 'ops' }), key(5)
  ]
  const bal = { TAddr1XYZ: { trx: 0 }, TAddr2XYZ: { trx: 10 }, TAddr3XYZ: { trx: 1000 }, TAddr4XYZ: { trx: 0 }, TAddr5XYZ: { trx: 3 } }
  it('flat without groups', () => {
    expect(idsOf(arrangeRows([key(1), key(2)], {}, base).rows)).toEqual([1, 2])
  })
  it('ungrouped first, then groups alphabetically, with headers', () => {
    expect(idsOf(arrangeRows(ks, bal, base).rows)).toEqual(['g:', 1, 5, 'g:cold', 2, 3, 'g:ops', 4])
  })
  it('group totals count signable keys only', () => {
    const cold = arrangeRows(ks, bal, base).rows.find((r) => r.type === 'group' && r.group === 'cold')
    expect(cold).toMatchObject({ count: 2, totalTrx: 10 })
  })
  it('collapsed groups hide members but keep the header', () => {
    expect(idsOf(arrangeRows(ks, bal, { ...base, collapsed: new Set(['cold']) }).rows)).toEqual(['g:', 1, 5, 'g:cold', 'g:ops', 4])
  })
  it('search expands groups with hits and drops empty ones', () => {
    const r = arrangeRows(ks, bal, { ...base, query: 'taddr3', collapsed: new Set(['cold']) })
    expect(idsOf(r.rows)).toEqual(['g:cold', 3])
    expect(r.shown).toBe(1)
    expect(r.total).toBe(5)
  })
  it('a group name match keeps the whole group', () => {
    expect(idsOf(arrangeRows(ks, bal, { ...base, query: 'COLD' }).rows)).toEqual(['g:cold', 2, 3])
  })
  it('hide zero keeps unloaded and the selected key', () => {
    const r = arrangeRows(ks, { ...bal, TAddr5XYZ: undefined }, { ...base, hideZero: true, selectedId: 4 })
    expect(idsOf(r.rows)).toEqual(['g:', 5, 'g:cold', 2, 3, 'g:ops', 4])
    expect(idsOf(arrangeRows(ks, bal, { ...base, hideZero: true }).rows)).toEqual(['g:', 5, 'g:cold', 2, 3])
  })
  it('sort applies inside groups', () => {
    expect(idsOf(arrangeRows(ks, bal, { ...base, sort: 'balance' }).rows)).toEqual(['g:', 5, 1, 'g:cold', 3, 2, 'g:ops', 4])
  })
})

describe('virtual window', () => {
  const rows: Row[] = Array.from({ length: 200 }, (_, i) => ({ type: 'key', key: key(i) }))
  const off = rowOffsets(rows)
  it('renders everything below the threshold', () => {
    const small = rowOffsets(rows.slice(0, VIRTUAL_THRESHOLD))
    expect(visibleWindow(small, 0, 500)).toEqual({ start: 0, end: VIRTUAL_THRESHOLD })
  })
  it('renders a small window around the scroll position', () => {
    const w = visibleWindow(off, 62 * 100, 620)
    expect(w.start).toBeLessThanOrEqual(100)
    expect(w.end).toBeGreaterThanOrEqual(110)
    expect(w.end - w.start).toBeLessThan(30)
  })
  it('clamps at the end', () => {
    expect(visibleWindow(off, off[200], 600).end).toBe(200)
  })
  it('scrollToRow moves only when needed', () => {
    expect(scrollToRow(off, 10, 0, 620)).toBe(off[11] - 620)
    expect(scrollToRow(off, 1, 0, 620)).toBe(0)
    expect(scrollToRow(off, 2, 500, 620)).toBe(off[2])
  })
})

describe('groups file', () => {
  it('round-trips, ignores junk, survives a damaged file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'groups-'))
    const p = join(dir, 'groups.json')
    expect(readGroupFile(p)).toEqual({})
    writeGroupFile(p, { TA: 'cold' })
    expect(readGroupFile(p)).toEqual({ TA: 'cold' })
    writeFileSync(p, '{"TB": 5, "TC": "x", "": ""}')
    expect({ ...readGroupFile(p) }).toEqual({ TC: 'x' })
    writeFileSync(p, 'not json')
    expect(readGroupFile(p)).toEqual({})
  })
})
