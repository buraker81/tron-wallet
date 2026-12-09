import { describe, expect, it } from 'vitest'
import { expiresText, inboxState, mergeSignatures, progressText, remainingLocal, weightOf } from '../src/shared/inbox'

const tx = (sig?: string[], hex = 'aa') => ({ txID: 'abc', raw_data_hex: hex, raw_data: {}, ...(sig ? { signature: sig } : {}) })
const keys = [
  { address: 'TA', weight: 1 },
  { address: 'TB', weight: 1 },
  { address: 'TC', weight: 2 }
]

describe('mergeSignatures', () => {
  it('unions signatures, keeps order, drops case-insensitive duplicates', () => {
    const m = mergeSignatures(tx(['AA11', 'bb22']), tx(['aa11', 'cc33']))
    expect(m.signature).toEqual(['AA11', 'bb22', 'cc33'])
  })
  it('works when one side is unsigned', () => {
    expect(mergeSignatures(tx(), tx(['s1'])).signature).toEqual(['s1'])
    expect(mergeSignatures(tx(), tx()).signature).toBeUndefined()
  })
  it('does not mutate the inputs', () => {
    const a = tx(['s1'])
    mergeSignatures(a, tx(['s2']))
    expect(a.signature).toEqual(['s1'])
  })
  it('refuses another txID or another raw_data_hex', () => {
    expect(() => mergeSignatures(tx(['s']), { ...tx(['t']), txID: 'zzz' })).toThrow(/txID/)
    expect(() => mergeSignatures(tx(['s']), tx(['t'], 'bb'))).toThrow(/raw_data_hex/)
  })
})

describe('weight and state', () => {
  it('sums the weights of signers that are keys, once each', () => {
    expect(weightOf(keys, ['TA', 'TC', 'TA', 'TX'])).toBe(3)
    expect(weightOf(keys, [])).toBe(0)
  })
  it('is unknown without keys', () => {
    expect(weightOf([], ['TA'])).toBeUndefined()
  })
  it('state: expired wins, then ready, else pending', () => {
    expect(inboxState(2, 2, 1000, 500)).toBe('ready')
    expect(inboxState(1, 2, 1000, 500)).toBe('pending')
    expect(inboxState(2, 2, 400, 500)).toBe('expired')
    expect(inboxState(undefined, 0, 1000, 500)).toBe('pending')
  })
  it('progress text', () => {
    expect(progressText(1, 2, 1)).toBe('1 / 2 weight')
    expect(progressText(undefined, 0, 1)).toBe('1 signature (weight unknown)')
    expect(progressText(undefined, 0, 3)).toBe('3 signatures (weight unknown)')
  })
})

describe('remainingLocal / expiresText', () => {
  it('lists permission keys held here that have not signed', () => {
    expect(remainingLocal(keys, ['TA'], ['TA', 'TB', 'TZ'])).toEqual(['TB'])
    expect(remainingLocal(keys, [], [])).toEqual([])
  })
  it('formats time left', () => {
    expect(expiresText(500, 1000)).toBe('expired')
    expect(expiresText(31_000, 1000)).toBe('30s')
    expect(expiresText(1000 + 600_000, 1000)).toBe('10 min')
    expect(expiresText(1000 + 3 * 3_600_000, 1000)).toBe('3.0 h')
    expect(expiresText(1000 + 5 * 86_400_000, 1000)).toBe('5 d')
  })
})
