import { describe, expect, it } from 'vitest'
import { classifyApproval, collectPairs, formatAllowance, isUnlimited, riskyRows, STALE_DAYS, UNLIMITED_AT } from '../src/shared/approvals'
import type { ApprovalRow } from '../src/shared/types'

const DAY = 86_400_000
const NOW = 1_800_000_000_000
const item = (txid: string, time: number, token: string, spender: string, over: any = {}) => ({
  txid,
  time,
  result: 'SUCCESS',
  tokenContract: token,
  approval: { spender, unlimited: false, amount: '5', ...over }
})

describe('collectPairs', () => {
  it('groups by token + spender and keeps the newest approve', () => {
    const pairs = collectPairs([
      item('a', 100, 'T1', 'S1', { amount: '10' }),
      item('b', 300, 'T1', 'S1', { amount: '20', unlimited: true }),
      item('c', 200, 'T1', 'S2'),
      item('d', 150, 'T2', 'S1')
    ])
    expect(pairs.map((p) => `${p.token}/${p.spender}`)).toEqual(['T1/S1', 'T1/S2', 'T2/S1'])
    expect(pairs[0]).toMatchObject({ lastTxid: 'b', lastAmount: '20', lastUnlimited: true, count: 2 })
  })

  it('ignores failed approves and rows without approval', () => {
    const pairs = collectPairs([
      { ...item('a', 1, 'T1', 'S1'), result: 'REVERT' },
      { txid: 'x', time: 2, result: 'SUCCESS', tokenContract: 'T1' }
    ])
    expect(pairs).toEqual([])
  })

  it('adds manual pairs last and does not duplicate', () => {
    const pairs = collectPairs([item('a', 100, 'T1', 'S1')], [{ token: 'T1', spender: 'S1' }, { token: 'T9', spender: 'S9' }])
    expect(pairs.map((p) => p.token)).toEqual(['T1', 'T9'])
    expect(pairs[1]).toMatchObject({ lastTime: 0, count: 0 })
  })
})

describe('classifyApproval', () => {
  const base = { allowance: 1000n, lastTime: NOW - DAY, lastUnlimited: false, spender: { isContract: true, label: 'sunswap' }, tokenListed: true, now: NOW }

  it('known contract, limited, recent is ok', () => {
    expect(classifyApproval(base)).toEqual({ flags: [], risk: 'ok' })
  })
  it('zero allowance is never risky', () => {
    expect(classifyApproval({ ...base, allowance: 0n, spender: { isContract: false } })).toEqual({ flags: [], risk: 'ok' })
  })
  it('unlimited to an unknown spender is high', () => {
    const r = classifyApproval({ ...base, allowance: UNLIMITED_AT, spender: { isContract: true } })
    expect(r.flags).toEqual(['unlimited', 'unknown-spender'])
    expect(r.risk).toBe('high')
  })
  it('unlimited to a known spender is only medium', () => {
    expect(classifyApproval({ ...base, allowance: 2n ** 256n - 1n }).risk).toBe('medium')
  })
  it('spender that is not a contract is high', () => {
    expect(classifyApproval({ ...base, spender: { isContract: false, label: 'friend' } })).toMatchObject({ flags: ['not-contract'], risk: 'high' })
  })
  it('unknown contract spender is medium; unreadable contract fact adds no flag', () => {
    expect(classifyApproval({ ...base, spender: { isContract: null } })).toMatchObject({ flags: ['unknown-spender'], risk: 'medium' })
  })
  it('stale: old open allowance; known spender only low', () => {
    const old = NOW - (STALE_DAYS + 1) * DAY
    expect(classifyApproval({ ...base, lastTime: old })).toMatchObject({ flags: ['stale'], risk: 'low' })
    expect(classifyApproval({ ...base, lastTime: old, spender: { isContract: true } }).risk).toBe('medium')
    expect(classifyApproval({ ...base, lastTime: 0 }).flags).toEqual([])
  })
  it('unreadable allowance falls back to the last approve', () => {
    expect(classifyApproval({ ...base, allowance: null, lastUnlimited: true }).flags).toContain('unlimited')
    expect(classifyApproval({ ...base, allowance: null }).flags).toEqual([])
  })
  it('unlisted token is a low note', () => {
    expect(classifyApproval({ ...base, tokenListed: false })).toMatchObject({ flags: ['unlisted-token'], risk: 'low' })
  })
  it('isUnlimited threshold', () => {
    expect(isUnlimited(UNLIMITED_AT - 1n)).toBe(false)
    expect(isUnlimited(UNLIMITED_AT)).toBe(true)
    expect(isUnlimited(null)).toBe(false)
  })
})

describe('riskyRows', () => {
  const row = (spender: string, risk: ApprovalRow['risk'], allowance: string | null = '5', lastTime = 1): ApprovalRow => ({
    token: 'T1', symbol: 'X', decimals: 6, spender, spenderIsContract: true, allowance, unlimited: false, lastTime, lastTxid: '', flags: [], risk
  })
  const rows = [row('a', 'medium'), row('b', 'high', '5', 1), row('c', 'high', '5', 9), row('d', 'high', '0'), row('e', 'low'), row('f', 'high', null)]
  it('high only by default, newest first, skipping revoked, keeping unreadable', () => {
    expect(riskyRows(rows, false).map((r) => r.spender).sort()).toEqual(['b', 'c', 'f'])
    expect(riskyRows(rows, false)[0].spender).toBe('c')
  })
  it('includeMedium adds medium after the high ones', () => {
    const s = riskyRows(rows, true).map((r) => r.spender)
    expect(s.slice(-1)).toEqual(['a'])
    expect(s).not.toContain('e')
  })
})

describe('formatAllowance', () => {
  it('applies decimals', () => {
    expect(formatAllowance('1500000', 6)).toBe('1.5')
    expect(formatAllowance('1000000', 6)).toBe('1')
    expect(formatAllowance('1', 6)).toBe('0.000001')
    expect(formatAllowance('12345', 0)).toBe('12,345')
    expect(formatAllowance('12345', null)).toBe('12,345')
    expect(formatAllowance('1000000000000000000', 18)).toBe('1')
  })
})
