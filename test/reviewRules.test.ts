import { describe, expect, it } from 'vitest'
import {
  assessAccountName,
  assessActivate,
  assessCall,
  assessCancel,
  assessClaim,
  assessDelegate,
  assessPermissionUpdate,
  assessStake,
  assessUndelegate,
  assessUnstake,
  assessVotes,
  assessWithdraw,
  describePermission,
  permissionChanged
} from '../src/shared/reviewRules'
import type { Permission } from '../src/shared/types'

const perm = (threshold: number, keys: [string, number][], name = 'owner'): Permission => ({
  type: 0,
  permission_name: name,
  threshold,
  keys: keys.map(([address, weight]) => ({ address, weight }))
})

describe('stake / unstake', () => {
  it('flags amount above balance and nearly all of it', () => {
    expect(assessStake(10, 5)[0].severity).toBe('high')
    expect(assessStake(9.5, 10)[0].severity).toBe('medium')
    expect(assessStake(5, 10)).toEqual([])
    expect(assessStake(5, null)).toEqual([])
  })
  it('unstake: above staked and vote reduction', () => {
    expect(assessUnstake(5, 3, 10, 0)[0].severity).toBe('high')
    expect(assessUnstake(5, 10, 10, 8).map((x) => x.rule)).toEqual(['resource'])
    expect(assessUnstake(1, 10, 10, 5)).toEqual([])
  })
  it('withdraw / cancel notes', () => {
    expect(assessWithdraw(0)).toHaveLength(1)
    expect(assessWithdraw(2)).toEqual([])
    expect(assessCancel(0)).toHaveLength(1)
    expect(assessCancel(1)).toEqual([])
  })
})

describe('delegate / vote / claim', () => {
  it('delegate over max and lock', () => {
    expect(assessDelegate(5, 3, 0)[0].severity).toBe('high')
    expect(assessDelegate(1, 3, 3)[0].severity).toBe('medium')
    expect(assessDelegate(1, 3, 0)).toEqual([])
  })
  it('undelegate over delegated', () => {
    expect(assessUndelegate(5, 4)).toHaveLength(1)
    expect(assessUndelegate(4, 4)).toEqual([])
  })
  it('votes above power, unused power, replace note', () => {
    expect(assessVotes(11, 10)[0].severity).toBe('high')
    expect(assessVotes(7, 10).map((x) => x.severity)).toEqual(['low', 'info'])
    expect(assessVotes(10, 10).map((x) => x.severity)).toEqual(['info'])
  })
  it('claim window', () => {
    expect(assessClaim(5, 2000, 1000)[0].severity).toBe('high')
    expect(assessClaim(0, 0, 1000)[0].severity).toBe('low')
    expect(assessClaim(5, 0, 1000)).toEqual([])
  })
})

describe('contract call', () => {
  const max = (2n ** 256n - 1n).toString()
  it('unlimited approve needs confirm', () => {
    expect(assessCall('approve(address,uint256)', ['TX', max], 0)[0].needsConfirm).toBe(true)
    expect(assessCall('approve(address,uint256)', ['TX', '1000'], 0)).toEqual([])
    expect(assessCall('setApprovalForAll(address,bool)', ['TX', 'true'], 0)[0].needsConfirm).toBe(true)
  })
  it('call value', () => {
    expect(assessCall('deposit()', [], 2_500_000)[0].message).toContain('2.5 trx')
    expect(assessCall('deposit()', [], 0n)).toEqual([])
  })
})

describe('permissions', () => {
  it('describes and detects changes', () => {
    const p = perm(2, [['A', 1], ['B', 1]])
    expect(describePermission(p, (a) => `#${a}`)).toBe('thr 2: #A w1, #B w1')
    expect(permissionChanged(p, perm(2, [['B', 1], ['A', 1]]))).toBe(false)
    expect(permissionChanged(p, perm(1, [['A', 1], ['B', 1]]))).toBe(true)
    expect(permissionChanged(p, null)).toBe(true)
  })
  it('unreachable threshold and lock-out need confirm', () => {
    expect(assessPermissionUpdate(perm(3, [['A', 1], ['B', 1]]), [], ['A'])[0].needsConfirm).toBe(true)
    expect(assessPermissionUpdate(perm(1, [['X', 1]]), [], ['A'])[0].needsConfirm).toBe(true)
    expect(assessPermissionUpdate(perm(1, [['A', 1]]), [], ['A'])).toEqual([])
  })
  it('other signers needed is only a note', () => {
    const r = assessPermissionUpdate(perm(2, [['A', 1], ['X', 1]]), [], ['A'])
    expect(r).toHaveLength(1)
    expect(r[0].needsConfirm).toBe(false)
    const act = assessPermissionUpdate(perm(1, [['A', 1]]), [perm(2, [['A', 1], ['X', 1]], 'ops')], ['A'])
    expect(act[0].severity).toBe('low')
  })
})

describe('W22 account name and activation', () => {
  it('an existing name fails; a new name needs the permanence confirm', () => {
    expect(assessAccountName('old')[0].severity).toBe('high')
    const f = assessAccountName(null)
    expect(f[0].needsConfirm).toBe(true)
  })
  it('activating an existing account or itself fails; unknown state is a note', () => {
    expect(assessActivate(true, false)[0].severity).toBe('high')
    expect(assessActivate(false, true)[0].severity).toBe('high')
    expect(assessActivate(null, false)[0].severity).toBe('low')
    expect(assessActivate(false, false)).toEqual([])
  })
})
