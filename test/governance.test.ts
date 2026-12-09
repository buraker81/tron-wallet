import { describe, expect, it } from 'vitest'
import {
  FEE_MODEL_KEYS,
  PARAMS,
  duration,
  expiresIn,
  filterProposals,
  formatById,
  formatParam,
  lastChanges,
  paramById,
  paramByKey,
  paramRows,
  proposalStatus,
  statusCounts
} from '../src/shared/governance'

const NOW = 1_800_000_000_000
const DAY = 86_400_000
const p = (id: number, state: string, create: number, exp: number, changes: { id: number; value: number }[] = []) => ({
  id,
  state,
  createTime: create,
  expiration: exp,
  changes
})

describe('parameter table', () => {
  it('ids and keys are unique', () => {
    expect(new Set(PARAMS.map((x) => x.id)).size).toBe(PARAMS.length)
    expect(new Set(PARAMS.map((x) => x.key)).size).toBe(PARAMS.length)
  })
  it('knows the fee parameters by id and key', () => {
    expect(paramById(3)?.key).toBe('getTransactionFee')
    expect(paramById(11)?.key).toBe('getEnergyFee')
    expect(paramById(68)?.key).toBe('getMemoFee')
    expect(paramById(78)?.key).toBe('getMaxDelegateLockPeriod')
    expect(paramByKey('getMultiSignFee')?.id).toBe(23)
  })
  it('every fee-model key is in the table (a rename must not drop the marker)', () => {
    for (const k of FEE_MODEL_KEYS) expect(paramByKey(k), k).toBeTruthy()
  })
})

describe('formatting', () => {
  it('sun to trx without float noise', () => {
    expect(formatParam('trx', 100_000_000)).toBe('100 trx')
    expect(formatParam('trx', 1_100_000)).toBe('1.1 trx')
    expect(formatParam('trx', 100_000)).toBe('0.1 trx')
    expect(formatParam('trx', 15_000_000_000)).toBe('15,000 trx')
    expect(formatParam('trx', 0)).toBe('0 trx')
  })
  it('sun per unit, bool, days, count', () => {
    expect(formatById(3, 1000).display).toBe('1,000 sun / byte')
    expect(formatById(11, 420).display).toBe('420 sun / energy')
    expect(formatParam('bool', 1)).toBe('on')
    expect(formatParam('bool', 0)).toBe('off')
    expect(formatById(70, 14).display).toBe('14 days')
    expect(formatById(61, 600).display).toBe('600 bandwidth')
  })
  it('durations from ms and blocks', () => {
    expect(duration(21_600_000)).toBe('6 h')
    expect(duration(259_200_000)).toBe('3 d')
    expect(duration(90_000)).toBe('1 m 30 s')
    expect(duration(33)).toBe('33 ms')
    expect(duration(0)).toBe('0 s')
    expect(formatById(78, 864_000).display).toBe('864,000 blocks (30 d)')
  })
  it('unknown ids fall back to a visible raw value', () => {
    const f = formatById(200, 7)
    expect(f.known).toBe(false)
    expect(f.label).toBe('parameter #200')
    expect(f.display).toBe('7 (raw)')
  })
})

describe('proposal status and filters', () => {
  it('node state wins, pending past expiry is expired', () => {
    expect(proposalStatus({ state: 'APPROVED', expiration: NOW - DAY }, NOW)).toBe('approved')
    expect(proposalStatus({ state: 'DISAPPROVED', expiration: NOW + DAY }, NOW)).toBe('rejected')
    expect(proposalStatus({ state: 'CANCELED', expiration: NOW + DAY }, NOW)).toBe('rejected')
    expect(proposalStatus({ state: 'PENDING', expiration: NOW + DAY }, NOW)).toBe('open')
    expect(proposalStatus({ state: 'PENDING', expiration: NOW - 1 }, NOW)).toBe('expired')
    expect(proposalStatus({ state: 'PENDING', expiration: NOW }, NOW)).toBe('expired')
  })
  const list = [
    p(1, 'APPROVED', NOW - 10 * DAY, NOW - 7 * DAY),
    p(3, 'PENDING', NOW - DAY, NOW + 2 * DAY),
    p(2, 'PENDING', NOW - 5 * DAY, NOW - 2 * DAY),
    p(4, 'DISAPPROVED', NOW - 2 * DAY, NOW + DAY)
  ]
  it('filters, newest first, counts', () => {
    expect(filterProposals(list, 'all', NOW).map((x) => x.id)).toEqual([4, 3, 2, 1])
    expect(filterProposals(list, 'open', NOW).map((x) => x.id)).toEqual([3])
    expect(filterProposals(list, 'expired', NOW).map((x) => x.id)).toEqual([2])
    expect(filterProposals(list, 'approved', NOW).map((x) => x.id)).toEqual([1])
    expect(filterProposals(list, 'rejected', NOW).map((x) => x.id)).toEqual([4])
    expect(statusCounts(list, NOW)).toEqual({ all: 4, open: 1, approved: 1, expired: 1, rejected: 1 })
  })
  it('time left only for open proposals', () => {
    expect(expiresIn({ state: 'PENDING', expiration: NOW + DAY + 2 * 3_600_000 }, NOW)).toBe('1 d 2 h')
    expect(expiresIn({ state: 'APPROVED', expiration: NOW + DAY }, NOW)).toBe('')
  })
})

describe('last change per parameter', () => {
  const list = [
    p(10, 'APPROVED', 1000, 2000, [{ id: 3, value: 10 }]),
    p(20, 'APPROVED', 3000, 4000, [
      { id: 3, value: 1000 },
      { id: 68, value: 5 }
    ]),
    p(30, 'DISAPPROVED', 5000, 6000, [{ id: 3, value: 99 }]),
    p(25, 'PENDING', 4500, 9000, [{ id: 11, value: 7 }])
  ]
  it('uses only approved proposals and the newest one', () => {
    const m = lastChanges(list)
    expect(m.get(3)).toEqual({ proposalId: 20, time: 3000, value: 1000 })
    expect(m.get(68)?.proposalId).toBe(20)
    expect(m.has(11)).toBe(false)
  })
  it('joins with chain parameters, marks fee model keys and unknown keys', () => {
    const rows = paramRows(
      [
        { key: 'getTransactionFee', value: 1000 },
        { key: 'getAllowTvmOsaka' },
        { key: 'getTotalEnergyAverageUsage', value: 5 },
        { key: 'getMemoFee', value: 1_000_000 }
      ],
      lastChanges(list)
    )
    const fee = rows.find((r) => r.key === 'getTransactionFee')!
    expect(fee.usedByApp).toBe(true)
    expect(fee.changedBy?.proposalId).toBe(20)
    expect(rows.find((r) => r.key === 'getAllowTvmOsaka')).toMatchObject({ value: 0, display: 'off', usedByApp: false })
    const state = rows.find((r) => r.key === 'getTotalEnergyAverageUsage')!
    expect(state).toMatchObject({ known: false, label: 'total energy average usage', display: '5' })
    expect(state.id).toBeUndefined()
    expect(rows.find((r) => r.key === 'getMemoFee')?.display).toBe('1 trx')
  })
})

describe('fee model keys', () => {
  it('lists every chain parameter the main process reads', async () => {
    const { readFileSync, readdirSync } = await import('node:fs')
    const dir = new URL('../src/main/', import.meta.url)
    const used = new Set<string>()
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/\bp\('(get[A-Za-z]+)'/g)) used.add(m[1])
    }
    expect(used.size).toBeGreaterThan(0)
    for (const k of used) expect(FEE_MODEL_KEYS, `${k} is read by the fee model`).toContain(k)
  })
})
