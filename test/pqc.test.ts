import { describe, expect, it } from 'vitest'
import { anchorMemo, auditSummary, buildStatement, classifyExposure, parseStatement, sortByRisk } from '../src/shared/pqc'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const input = (o: Partial<Parameters<typeof classifyExposure>[0]> = {}) => ({
  address: A,
  canSign: true,
  firstSentAt: null as number | null | undefined,
  trx: 0 as number | undefined,
  tokens: [],
  ...o
})

describe('classifyExposure', () => {
  it('never signed and empty: hash-only, none', () => {
    const r = classifyExposure(input())
    expect(r.status).toBe('hash-only')
    expect(r.risk).toBe('none')
  })
  it('never signed with funds: hash-only, low', () => {
    expect(classifyExposure(input({ trx: 50 })).risk).toBe('low')
    expect(classifyExposure(input({ tokens: [{ symbol: 'USDT', balance: 5 }] })).risk).toBe('low')
  })
  it('signed and empty: exposed, low', () => {
    const r = classifyExposure(input({ firstSentAt: 1000 }))
    expect(r.status).toBe('exposed')
    expect(r.risk).toBe('low')
    expect(r.firstSentAt).toBe(1000)
  })
  it('signed with some TRX: medium; >= 1000 TRX or any token: high', () => {
    expect(classifyExposure(input({ firstSentAt: 1, trx: 10 })).risk).toBe('medium')
    expect(classifyExposure(input({ firstSentAt: 1, trx: 1000 })).risk).toBe('high')
    const t = classifyExposure(input({ firstSentAt: 1, trx: 1, tokens: [{ symbol: 'USDT', balance: 0.5 }] }))
    expect(t.risk).toBe('high')
    expect(t.tokenSymbols).toEqual(['USDT'])
  })
  it('zero token balances do not count', () => {
    expect(classifyExposure(input({ firstSentAt: 1, trx: 1, tokens: [{ symbol: 'USDT', balance: 0 }] })).risk).toBe('medium')
  })
  it('lookup failure is unknown', () => {
    const r = classifyExposure(input({ firstSentAt: undefined }))
    expect(r.status).toBe('unknown')
    expect(r.risk).toBe('unknown')
  })
  it('unreadable balance is unknown risk but keeps the status', () => {
    const r = classifyExposure(input({ firstSentAt: 5, trx: undefined }))
    expect(r.status).toBe('exposed')
    expect(r.risk).toBe('unknown')
  })
  it('watch-only advice differs', () => {
    expect(classifyExposure(input({ firstSentAt: 1, trx: 5, canSign: false })).advice).toMatch(/watch-only/)
  })
})

describe('summary and sorting', () => {
  const rows = [
    classifyExposure(input({ address: 'a', firstSentAt: null })),
    classifyExposure(input({ address: 'b', firstSentAt: 1, trx: 5000 })),
    classifyExposure(input({ address: 'c', firstSentAt: 1, trx: 10 })),
    classifyExposure(input({ address: 'd', firstSentAt: undefined }))
  ]
  it('sorts by risk then balance', () => {
    expect(sortByRisk(rows).map((r) => r.address)).toEqual(['b', 'c', 'd', 'a'])
  })
  it('sums TRX on exposed addresses only', () => {
    expect(auditSummary(rows)).toEqual({ exposed: 2, hashOnly: 1, unknown: 1, trxAtRisk: 5010 })
  })
})

describe('commitment statement', () => {
  const hash = 'ab'.repeat(32)
  const iso = '2026-12-09T12:00:00.000Z'
  it('round-trips', () => {
    const s = buildStatement(A, hash, iso)
    expect(s.split('\n')).toHaveLength(4)
    expect(parseStatement(s)).toEqual({ address: A, publicKeySha256: hash, created: iso })
  })
  it('rejects extra lines, bad hash, bad address, bad time', () => {
    const s = buildStatement(A, hash, iso)
    expect(() => parseStatement(s + '\nextra: 1')).toThrow()
    expect(() => parseStatement(buildStatement(A, 'AB'.repeat(32), iso))).toThrow(/hash/)
    expect(() => parseStatement(buildStatement('0x123', hash, iso))).toThrow(/address/)
    expect(() => parseStatement(buildStatement(A, hash, 'yesterday'))).toThrow(/timestamp/)
    expect(() => parseStatement('hello')).toThrow()
  })
  it('anchor memo is short enough for a tx note', () => {
    expect(new TextEncoder().encode(anchorMemo(hash)).length).toBe(69)
  })
})

describe('classifyExposure with a signer scan', () => {
  it('owner moved: account sent txs, its own key never signed → hash-only', () => {
    const r = classifyExposure(input({ firstSentAt: 1, trx: 5000, signature: { forAccounts: [], complete: true } }))
    expect(r.status).toBe('hash-only')
    expect(r.basis).toBe('signatures')
    expect(r.advice).toMatch(/signed by other keys/)
  })
  it('incomplete scan without the key falls back to sent txs (conservative)', () => {
    expect(classifyExposure(input({ firstSentAt: 1, trx: 5000, signature: { forAccounts: [], complete: false } })).status).toBe('exposed')
  })
  it('co-signer of another account is exposed even if its own account never sent', () => {
    const r = classifyExposure(input({ address: 'K', firstSentAt: null, trx: 5000, signature: { seenAt: 7, forAccounts: ['A'], complete: true } }))
    expect(r.status).toBe('exposed')
    expect(r.risk).toBe('high')
    expect(r.exposedVia).toEqual(['A'])
    expect(r.advice).toMatch(/Co-signed for 1 other account/)
  })
})
