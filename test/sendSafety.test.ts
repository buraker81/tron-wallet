import { describe, expect, it } from 'vitest'
import { assessRecipient, needsConfirm, type SafetyInput } from '../src/shared/sendSafety'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'
const C = 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp'
// same first 3 after T and same last 4 as C
const C_FAKE = 'TGzz' + 'A'.repeat(26) + C.slice(-4)
const NEW = 'TQpzvGQ9Xzn2UfVTn9uvBRV9riqSjvZ1U7'

const base = (over: Partial<SafetyInput> = {}): SafetyInput => ({
  to: NEW,
  from: A,
  kind: 'trx',
  own: [{ address: A }, { address: B, label: 'second' }],
  contacts: [{ address: C, label: 'exchange' }],
  past: [],
  historyKnown: true,
  facts: { activated: true, isContract: false },
  ...over
})
const rules = (i: SafetyInput) => assessRecipient(i).map((f) => f.rule)

describe('assessRecipient', () => {
  it('stays quiet while the address is being typed', () => {
    expect(assessRecipient(base({ to: '' }))).toEqual([])
    expect(assessRecipient(base({ to: 'TXyZ' }))).toEqual([])
  })
  it('flags a full-length invalid address', () => {
    expect(rules(base({ to: 'T' + '0'.repeat(33) }))).toEqual(['invalid'])
    expect(rules(base({ checksumOk: false }))).toEqual(['invalid'])
  })
  it('first time recipient is a low note', () => {
    const f = assessRecipient(base())
    expect(f.map((x) => x.rule)).toEqual(['first-time'])
    expect(f[0].severity).toBe('low')
    expect(needsConfirm(f)).toBe(false)
  })
  it('mentions the missing history instead of claiming first time', () => {
    const f = assessRecipient(base({ historyKnown: false }))
    expect(f[0].message).toContain('no synced history')
  })
  it('knows contacts, own keys and past recipients', () => {
    expect(rules(base({ to: C }))).toEqual(['known'])
    expect(rules(base({ to: B }))).toEqual(['known'])
    expect(rules(base({ past: [NEW] }))).toEqual([])
  })
  it('flags self', () => {
    expect(rules(base({ to: A }))).toEqual(['self'])
  })
  it('lookalike of a contact needs a confirm', () => {
    const f = assessRecipient(base({ to: C_FAKE }))
    expect(f[0].rule).toBe('lookalike')
    expect(f[0].severity).toBe('high')
    expect(f[0].similarTo).toBe(C)
    expect(needsConfirm(f)).toBe(true)
  })
  it('lookalike of an own key or a past recipient', () => {
    const ownFake = 'TXyZ' + 'B'.repeat(26) + A.slice(-4)
    expect(assessRecipient(base({ to: ownFake }))[0].similarTo).toBe(A)
    const pastFake = 'TQpz' + 'B'.repeat(26) + NEW.slice(-4)
    expect(assessRecipient(base({ to: pastFake, past: [NEW] }))[0].similarTo).toBe(NEW)
  })
  it('the real trusted address is never a lookalike of itself', () => {
    expect(rules(base({ to: C }))).not.toContain('lookalike')
    expect(rules(base({ to: NEW, past: [NEW] }))).not.toContain('lookalike')
  })
  it('contract recipient: high for TRX, medium for tokens, silent for contract calls', () => {
    const facts = { activated: true, isContract: true }
    expect(needsConfirm(assessRecipient(base({ facts })))).toBe(true)
    const tok = assessRecipient(base({ facts, kind: 'token' })).find((f) => f.rule === 'contract')!
    expect(tok.severity).toBe('medium')
    expect(tok.needsConfirm).toBe(false)
    expect(rules(base({ facts, kind: 'call' }))).toEqual([])
  })
  it('unactivated recipient shows the activation fee', () => {
    const f = assessRecipient(base({ facts: { activated: false, isContract: false } }))
    expect(f.find((x) => x.rule === 'inactive')!.message).toContain('1.1 TRX')
  })
  it('unknown facts add nothing', () => {
    expect(rules(base({ facts: { activated: null, isContract: null } }))).toEqual(['first-time'])
  })
  it('sorts most severe first', () => {
    const f = assessRecipient(base({ to: C_FAKE, facts: { activated: false, isContract: false } }))
    expect(f.map((x) => x.severity)).toEqual(['high', 'medium', 'low'])
  })
})

describe('watch-only recipients', () => {
  const W = 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL'
  const W_FAKE = 'TNPe' + 'X'.repeat(26) + W.slice(-4)

  it('a watch-only address is not trusted like an own key', () => {
    const r = rules(base({ to: W, watched: [{ address: W, label: 'cold?' }] }))
    expect(r).toContain('watch-only')
    expect(r).not.toContain('known')
    expect(r).toContain('first-time')
  })
  it('paid before: no first-time, but still the watch-only note', () => {
    const r = rules(base({ to: W, watched: [{ address: W }], past: [W] }))
    expect(r).toEqual(['watch-only'])
  })
  it('a lookalike of a watch-only address is flagged', () => {
    const f = assessRecipient(base({ to: W_FAKE, watched: [{ address: W }] }))
    expect(f.find((x) => x.rule === 'lookalike')?.similarTo).toBe(W)
  })
})
