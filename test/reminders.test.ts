import { describe, expect, it } from 'vitest'
import {
  CLAIM_INTERVAL_MS,
  INBOX_WINDOW_MS,
  UNLOCK_WINDOW_MS,
  accountReminders,
  computeReminders,
  inboxReminders,
  inText,
  reminderNotificationText,
  unnotified,
  type AccountFacts
} from '../src/shared/reminders'

const NOW = 1_800_000_000_000
const base: AccountFacts = { address: 'TAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', unfreezing: [], claimable: 0, lastClaim: 0, delegationsOut: [] }

describe('withdraw', () => {
  it('sums matured entries and ignores the ones still locked', () => {
    const r = accountReminders('shasta', { ...base, unfreezing: [
      { amount: 10, expireAt: NOW - 5000 }, { amount: 5, expireAt: NOW }, { amount: 99, expireAt: NOW + 1 }
    ] }, NOW)
    expect(r).toHaveLength(1)
    expect(r[0]).toMatchObject({ kind: 'withdraw', amount: 15, dueAt: NOW, due: true, target: { tab: 'stake' } })
    expect(r[0].id).toBe(`withdraw:shasta:${base.address}:${NOW}`)
  })
  it('nothing when no entry matured', () => {
    expect(accountReminders('shasta', { ...base, unfreezing: [{ amount: 3, expireAt: NOW + 1 }] }, NOW)).toEqual([])
  })
})

describe('reward', () => {
  it('due when never claimed and above the minimum', () => {
    const r = accountReminders('mainnet', { ...base, claimable: 1 }, NOW)
    expect(r[0]).toMatchObject({ kind: 'reward', dueAt: 0, target: { tab: 'vote' } })
  })
  it('below 1 trx is noise', () => {
    expect(accountReminders('mainnet', { ...base, claimable: 0.99 }, NOW)).toEqual([])
  })
  it('needs 24 h since the last claim (boundary inclusive)', () => {
    expect(accountReminders('mainnet', { ...base, claimable: 5, lastClaim: NOW - CLAIM_INTERVAL_MS + 1 }, NOW)).toEqual([])
    const r = accountReminders('mainnet', { ...base, claimable: 5, lastClaim: NOW - CLAIM_INTERVAL_MS }, NOW)
    expect(r).toHaveLength(1)
    expect(r[0].id).toBe(`reward:mainnet:${base.address}:${NOW - CLAIM_INTERVAL_MS}`)
  })
})

describe('unlock', () => {
  const d = (lockedUntil: number) => ({ address: 'TBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', resource: 'ENERGY' as const, amount: 100, lockedUntil })
  it('lists locks ending within 24 h, not later, not ended, not unlocked', () => {
    const f = { ...base, delegationsOut: [d(NOW + 3600_000), d(NOW + UNLOCK_WINDOW_MS), d(NOW + UNLOCK_WINDOW_MS + 1), d(NOW), d(NOW - 1), d(0)] }
    const r = accountReminders('shasta', f, NOW)
    expect(r.map((x) => x.dueAt)).toEqual([NOW + 3600_000, NOW + UNLOCK_WINDOW_MS])
    expect(r[0]).toMatchObject({ kind: 'unlock', due: false, target: { tab: 'delegate', resource: 'ENERGY' } })
    expect(r[0].message).toContain('60 min')
  })
})

describe('inbox', () => {
  const item = (expiration: number, state: 'pending' | 'ready' | 'expired' = 'pending') => ({ txid: 'ab'.repeat(32), owner: base.address, label: 'TransferContract', expiration, state })
  it('within the last hour only, never expired', () => {
    expect(inboxReminders('shasta', [item(NOW + INBOX_WINDOW_MS + 1)], NOW)).toEqual([])
    expect(inboxReminders('shasta', [item(NOW)], NOW)).toEqual([])
    expect(inboxReminders('shasta', [item(NOW + 60_000, 'expired')], NOW)).toEqual([])
    const r = inboxReminders('shasta', [item(NOW + INBOX_WINDOW_MS, 'ready')], NOW)
    expect(r).toHaveLength(1)
    expect(r[0].message).toContain('ready to broadcast')
    expect(r[0].target).toEqual({ tab: 'sign-tx', txid: 'ab'.repeat(32) })
  })
})

describe('computeReminders and notifications', () => {
  const input = {
    network: 'shasta' as const,
    now: NOW,
    accounts: [{ ...base, claimable: 3, unfreezing: [{ amount: 2, expireAt: NOW - 10 }], delegationsOut: [{ address: 'TB', resource: 'BANDWIDTH' as const, amount: 1, lockedUntil: NOW + 1000 }] }],
    inbox: [{ txid: 'cd', owner: base.address, label: 'x', expiration: NOW + 5000, state: 'pending' as const }]
  }
  it('due items first, then by time', () => {
    const r = computeReminders(input)
    expect(r.map((x) => x.kind)).toEqual(['reward', 'withdraw', 'unlock', 'inbox'])
    expect(r.filter((x) => x.due)).toHaveLength(2)
  })
  it('ids are unique and unnotified drops seen ones', () => {
    const r = computeReminders(input)
    expect(new Set(r.map((x) => x.id)).size).toBe(r.length)
    expect(unnotified(r, new Set([r[0].id])).map((x) => x.id)).toEqual(r.slice(1).map((x) => x.id))
  })
  it('notification text: single and grouped', () => {
    const r = computeReminders(input)
    expect(reminderNotificationText([r[0]]).title).toContain('reward')
    expect(reminderNotificationText(r).title).toBe('tron wallet: 4 reminders')
  })
  it('inText', () => {
    expect(inText(30_000)).toBe('30 s')
    expect(inText(600_000)).toBe('10 min')
    expect(inText(5 * 3600_000)).toBe('5 h')
  })
})
