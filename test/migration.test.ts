import { describe, expect, it } from 'vitest'
import { amountString, floor6, planRotate, planSweep, type SweepInput } from '../src/shared/migration'
import type { Balances, PublicKey } from '../src/shared/types'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp'
const C = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const NOW = 1_800_000_000_000
const key = (id: number, address: string, canSign = true): PublicKey => ({ id, address, source: 'file', canSign })

const balances = (over: Partial<Balances> = {}): Balances => ({
  address: A,
  activated: true,
  trx: 100,
  usdt: 0,
  tokens: [],
  energy: { used: 0, limit: 0 },
  bandwidth: { used: 0, limit: 0 },
  frozen: [],
  unfreezing: [],
  tronPower: 0,
  votes: [],
  delegatedOut: { energy: 0, bandwidth: 0 },
  delegatedIn: { energy: 0, bandwidth: 0 },
  ...over
})

const input = (over: Partial<SweepInput> = {}): SweepInput => ({
  from: A,
  to: B,
  toActivated: true,
  balances: balances(),
  delegations: { out: [], in: [], maxDelegatable: { energy: 0, bandwidth: 0 }, maxLockPeriodBlocks: 864000 },
  rewards: { claimable: 0, lastClaim: 0, nextClaim: 0 },
  held: [key(1, A)],
  fromId: 1,
  tokenDecimals: {},
  now: NOW,
  reserveTrx: 0,
  includeUnstake: false,
  fees: {},
  ...over
})

const ids = (p: ReturnType<typeof planSweep>) => p.steps.map((s) => s.id)

describe('amountString', () => {
  it('keeps exact decimals and trims zeros', () => {
    expect(amountString(129.5, 6)).toBe('129.5')
    expect(amountString(0.3, 6)).toBe('0.3')
    expect(amountString(25, 6)).toBe('25')
  })
  it('cuts float noise of large 18-decimal balances to 15 significant digits', () => {
    expect(amountString(123456.789012345678, 18)).toBe('123456.789012345')
  })
})

describe('floor6', () => {
  it('rounds down to 6 decimals without float artifacts', () => {
    expect(floor6(1.2345679)).toBe(1.234567)
    expect(floor6(0.1 + 0.2)).toBe(0.3)
  })
})

describe('planSweep', () => {
  it('sends only TRX for a plain account', () => {
    const p = planSweep(input({ fees: { trx: 0.1 } }))
    expect(ids(p)).toEqual(['trx'])
    expect(p.trxAmount).toBe(99.9)
    expect(p.steps[0].args).toEqual([B, 99.9])
  })

  it('orders claim, withdraw, undelegate, tokens, unstake, trx and adds incoming TRX', () => {
    const p = planSweep(
      input({
        balances: balances({
          trx: 10,
          unfreezing: [{ amount: 5, expireAt: NOW - 1 }],
          frozen: [{ type: 'ENERGY', amount: 50 }],
          tokens: [
            { id: 'u', address: C, symbol: 'USDT', type: 'trc20', balance: 12.5 },
            { id: 'z', address: 'T0', symbol: 'ZERO', type: 'trc20', balance: 0 },
            { id: 'n', address: 'T1', symbol: 'BAD', type: 'trc20', balance: null }
          ]
        }),
        delegations: {
          out: [{ address: C, resource: 'ENERGY', amount: 20, lockedUntil: 0 }],
          in: [],
          maxDelegatable: { energy: 0, bandwidth: 0 },
          maxLockPeriodBlocks: 1
        },
        rewards: { claimable: 3, lastClaim: 0, nextClaim: NOW - 1 },
        includeUnstake: true,
        fees: { claim: 0.1, withdraw: 0.2, [`undelegate:${C}:ENERGY`]: 0.3, 'token:u': 1.4, 'unstake:ENERGY': 0.5, trx: 0.1 }
      })
    )
    expect(ids(p)).toEqual(['claim', 'withdraw', `undelegate:${C}:ENERGY`, 'token:u', 'unstake:ENERGY', 'trx'])
    // 10 + 3 + 5 - (0.1 + 0.2 + 0.3 + 1.4 + 0.5) - 0.1 = 15.4
    expect(p.trxAmount).toBe(15.4)
    expect(p.steps.find((s) => s.id === 'token:u')?.args).toEqual(['u', B, '12.5'])
    expect(p.notes.some((n) => n.includes('BAD'))).toBe(true)
  })

  it('blocks locked delegations and keeps their stake out of the unstake amount', () => {
    const p = planSweep(
      input({
        balances: balances({ frozen: [{ type: 'BANDWIDTH', amount: 100 }] }),
        delegations: {
          out: [{ address: C, resource: 'BANDWIDTH', amount: 30, lockedUntil: NOW + 86_400_000 }],
          in: [],
          maxDelegatable: { energy: 0, bandwidth: 0 },
          maxLockPeriodBlocks: 1
        }
      })
    )
    expect(p.steps.find((s) => s.kind === 'undelegate')?.blocked).toMatch(/locked until/)
    const unstake = p.steps.find((s) => s.kind === 'unstake')!
    expect(unstake.args).toEqual([70, 'BANDWIDTH'])
    expect(unstake.enabled).toBe(false) // optional, off by default
    expect(unstake.optional).toBe(true)
  })

  it('unstake only costs when enabled', () => {
    const base = input({ balances: balances({ frozen: [{ type: 'ENERGY', amount: 10 }] }), fees: { 'unstake:ENERGY': 1, trx: 0 } })
    expect(planSweep(base).trxAmount).toBe(100)
    expect(planSweep({ ...base, includeUnstake: true }).trxAmount).toBe(99)
  })

  it('blocks claiming before the 24 h window and does not count the reward', () => {
    const p = planSweep(input({ rewards: { claimable: 4, lastClaim: NOW - 1, nextClaim: NOW + 3_600_000 } }))
    expect(p.steps[0].blocked).toMatch(/next claim/)
    expect(p.trxAmount).toBe(100)
  })

  it('lists unexpired unstakes as notes, not steps', () => {
    const p = planSweep(input({ balances: balances({ unfreezing: [{ amount: 7, expireAt: NOW + 1000 }] }) }))
    expect(ids(p)).toEqual(['trx'])
    expect(p.notes.some((n) => n.includes('7 trx is still unstaking'))).toBe(true)
  })

  it('honours the reserve and blocks the TRX step when nothing is left', () => {
    expect(planSweep(input({ reserveTrx: 5, fees: { trx: 1 } })).trxAmount).toBe(94)
    const p = planSweep(input({ balances: balances({ trx: 0.05 }), fees: { trx: 0.1 } }))
    expect(p.trxAmount).toBe(0)
    expect(p.steps[0].blocked).toMatch(/nothing left/)
  })

  it('notes votes and warns about an inactive destination and a self sweep', () => {
    const p = planSweep(input({ toActivated: false, to: A, balances: balances({ votes: [{ address: C, count: 10 }] }) }))
    expect(p.notes.some((n) => n.includes('vote again'))).toBe(true)
    expect(p.warnings.some((w) => w.includes('not activated'))).toBe(true)
    expect(p.warnings.some((w) => w.includes('source address'))).toBe(true)
  })

  it('blocks everything when no held key can sign for the owner permission', () => {
    const p = planSweep(
      input({
        permissions: { owner: { type: 0, permission_name: 'owner', threshold: 1, keys: [{ address: C, weight: 1 }] }, witness: null, actives: [] }
      })
    )
    expect(p.steps.every((s) => s.blocked)).toBe(true)
    expect(p.warnings.join(' ')).toMatch(/No key in this app/)
  })

  it('warns when a multisig owner is not fully held (steps stay pending)', () => {
    const p = planSweep(
      input({
        permissions: {
          owner: { type: 0, permission_name: 'owner', threshold: 2, keys: [{ address: A, weight: 1 }, { address: C, weight: 1 }] },
          witness: null,
          actives: []
        }
      })
    )
    expect(p.warnings.some((w) => w.includes('partially signed'))).toBe(true)
    expect(p.steps[0].blocked).toBeUndefined()
  })
})

describe('planRotate', () => {
  const base = { address: A, held: [key(1, A), key(2, B)], trx: 500, feeTrx: 100, threshold: 1 }

  it('sets owner and every active permission to the new keys', () => {
    const r = planRotate({
      ...base,
      newKeys: [{ address: B, weight: 1 }],
      current: {
        owner: null,
        witness: null,
        actives: [{ type: 2, id: 2, permission_name: 'trading', threshold: 1, operations: 'ab', keys: [{ address: A, weight: 1 }] }]
      }
    })
    expect(r.blocked).toBeUndefined()
    expect(r.owner.keys).toEqual([{ address: B, weight: 1 }])
    expect(r.actives).toHaveLength(1)
    expect(r.actives[0]).toMatchObject({ permission_name: 'trading', operations: 'ab', keys: [{ address: B, weight: 1 }] })
    expect(r.warnings).toEqual([])
  })

  it('creates a default active permission when there is none', () => {
    const r = planRotate({ ...base, newKeys: [{ address: B, weight: 1 }] })
    expect(r.actives).toHaveLength(1)
    expect(r.actives[0].permission_name).toBe('active0')
  })

  it('warns when the old key stays or nobody in the app can sign for the new owner', () => {
    const stays = planRotate({ ...base, newKeys: [{ address: A, weight: 1 }, { address: B, weight: 1 }] })
    expect(stays.warnings.some((w) => w.includes('old key is still'))).toBe(true)
    const external = planRotate({ ...base, newKeys: [{ address: C, weight: 1 }] })
    expect(external.warnings.some((w) => w.includes('external signer'))).toBe(true)
    const witness = planRotate({
      ...base,
      newKeys: [{ address: B, weight: 1 }],
      current: { owner: null, actives: [], witness: { type: 1, permission_name: 'witness', threshold: 1, keys: [{ address: A, weight: 1 }] } }
    })
    expect(witness.warnings.some((w) => w.includes('witness'))).toBe(true)
  })

  it('blocks invalid input', () => {
    expect(planRotate({ ...base, newKeys: [] }).blocked).toBeTruthy()
    expect(planRotate({ ...base, newKeys: [{ address: 'nope', weight: 1 }] }).blocked).toMatch(/valid address/)
    expect(planRotate({ ...base, newKeys: [{ address: B, weight: 1 }], threshold: 2 }).blocked).toMatch(/threshold/)
    expect(planRotate({ ...base, newKeys: [{ address: B, weight: 1 }, { address: B, weight: 1 }] }).blocked).toMatch(/twice/)
    expect(planRotate({ ...base, trx: 10, newKeys: [{ address: B, weight: 1 }] }).blocked).toMatch(/not enough trx/)
  })
})

describe('rotate onto watch-only keys', () => {
  const base = { address: A, held: [key(1, A), key(2, B, false)], trx: 500, feeTrx: 100, threshold: 1 }
  it('a new key that is only watch-only here warns and needs the explicit tick', () => {
    const r = planRotate({ ...base, newKeys: [{ address: B, weight: 1 }] })
    expect(r.blocked).toBeUndefined()
    expect(r.warnings.some((w) => w.includes('watch-only'))).toBe(true)
    expect(r.needsConfirm).toBe(true)
  })
  it('a signable new key needs no tick', () => {
    const r = planRotate({ ...base, held: [key(1, A), key(3, C)], newKeys: [{ address: C, weight: 1 }] })
    expect(r.needsConfirm).toBe(false)
  })
})
