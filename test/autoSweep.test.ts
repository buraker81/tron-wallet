import { describe, expect, it } from 'vitest'
import {
  addSwept,
  addUsage,
  backoffMs,
  decideMember,
  defaultProfile,
  emptyUsage,
  nextUtcDay,
  profileError,
  profileKey,
  usageToday,
  type AutoMemberFacts,
  type AutoPayerFacts,
  type AutoProfile,
  type DecideContext
} from '../src/shared/autoSweep'

const DEST = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const PAYER = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const MEMBER = 'TDxz9RnLbKvZL1JwFDKgFEfbRFydMzNTBf'
const USDT = 'usdt'
const NOW = Date.UTC(2026, 11, 17, 12)

const profile = (over: Partial<AutoProfile> = {}): AutoProfile => ({ ...defaultProfile('shasta', 'dep', DEST, 1, [USDT]), settleSec: 0, ...over })
const member = (over: Partial<AutoMemberFacts> = {}): AutoMemberFacts => ({
  id: 7,
  address: MEMBER,
  canSign: true,
  activated: true,
  trx: 0,
  tokens: [{ id: USDT, symbol: 'USDT', decimals: 6, balance: 50 }],
  energyLeft: 0,
  bandwidthLeft: 600,
  ...over
})
const payer = (over: Partial<AutoPayerFacts> = {}): AutoPayerFacts => ({
  id: 1, address: PAYER, trx: 500, energyPerTrx: 10, netPerTrx: 1, maxEnergyTrx: 100_000, maxBandwidthTrx: 5000, ...over
})
const ctx = (over: Partial<DecideContext> = {}): DecideContext => ({
  now: NOW,
  payer: payer(),
  costs: { tokenEnergy: 65_000, tokenBytes: 345, tokenFeeTrx: 13.5, trxFeeTrx: 0.3, trxBytes: 270 },
  usage: emptyUsage(NOW),
  memo: {},
  ...over
})
const kinds = (d: ReturnType<typeof decideMember>) => (d.kind === 'sweep' || d.kind === 'activate' ? d.steps.map((s) => `${s.kind}:${s.asset}`) : [])

describe('auto sweep decision', () => {
  it('idles below the minimum and skips untrusted members', () => {
    expect(decideMember(member({ tokens: [{ id: USDT, symbol: 'USDT', decimals: 6, balance: 0.5 }] }), profile(), ctx()).kind).toBe('idle')
    expect(decideMember(member({ canSign: false }), profile(), ctx())).toEqual({ kind: 'skip', reason: 'watch-only: no key here' })
    expect(decideMember(member({ ledger: true }), profile(), ctx()).kind).toBe('skip')
    expect(decideMember(member({ address: DEST }), profile(), ctx()).kind).toBe('skip')
  })

  it('settles before sweeping', () => {
    const d = decideMember(member(), profile({ settleSec: 120 }), ctx({ memo: { firstSeen: NOW - 30_000 } }))
    expect(d).toEqual({ kind: 'settle', until: NOW + 90_000 })
    expect(decideMember(member(), profile({ settleSec: 120 }), ctx({ memo: { firstSeen: NOW - 130_000 } })).kind).toBe('sweep')
  })

  it('uses the member\'s own resources when they cover the transfers', () => {
    // 600 free bandwidth − 345 for the token = 255: too little for the TRX transfer, so zero-trx leaves the TRX
    const d = decideMember(member({ energyLeft: 80_000, trx: 3 }), profile({ gas: 'zero-trx' }), ctx())
    expect(d.kind === 'sweep' && d.gas).toBe('own')
    expect(kinds(d)).toEqual(['token:usdt'])
    // enough bandwidth for both: all of the TRX goes, nothing burned
    const both = decideMember(member({ energyLeft: 80_000, bandwidthLeft: 700, trx: 3 }), profile({ gas: 'zero-trx' }), ctx())
    expect(kinds(both)).toEqual(['token:usdt', 'trx:trx'])
    expect(both.kind === 'sweep' && both.steps[1].amount).toBe('3')
    // trx mode may burn the member's own TRX for the TRX transfer
    expect(kinds(decideMember(member({ energyLeft: 80_000, trx: 3 }), profile(), ctx()))).toEqual(['token:usdt', 'trx:trx'])
  })

  it('trx mode tops up, then sweeps tokens and the TRX left', () => {
    const d = decideMember(member({ trx: 0.2 }), profile(), ctx())
    expect(d.kind).toBe('sweep')
    if (d.kind !== 'sweep') return
    expect(d.gas).toBe('topup')
    expect(d.topUp).toBe(15.9) // 13.5 × 1.15 + 0.5 − 0.2, up to 0.1
    expect(kinds(d)).toEqual(['topup:trx', 'token:usdt', 'trx:trx'])
  })

  it('trx mode respects the daily caps', () => {
    const used = { ...emptyUsage(NOW), topupTrx: 190 }
    const d = decideMember(member(), profile(), ctx({ usage: used }))
    expect(d).toEqual({ kind: 'wait', reason: 'daily top-up cap reached', until: nextUtcDay(NOW) })
    // yesterday's usage does not count
    const old = { ...emptyUsage(NOW - 86_400_000), topupTrx: 190 }
    expect(decideMember(member(), profile(), ctx({ usage: old })).kind).toBe('sweep')
    const acts = { ...emptyUsage(NOW), activations: 20 }
    expect(decideMember(member({ activated: false }), profile(), ctx({ usage: acts })).kind).toBe('wait')
  })

  it('trx mode waits when the payer is short', () => {
    const d = decideMember(member(), profile(), ctx({ payer: payer({ trx: 5 }) }))
    expect(d.kind).toBe('wait')
  })

  it('zero-trx lends the shortfall and always reclaims', () => {
    const d = decideMember(member({ energyLeft: 20_000 }), profile({ gas: 'zero-trx' }), ctx())
    expect(d.kind).toBe('sweep')
    if (d.kind !== 'sweep') return
    expect(d.gas).toBe('lend')
    // need 65k × 1.1 = 71.5k, has 20k → 51.5k at 10 / TRX = 5150 TRX
    expect(d.lendEnergy).toBe(5150)
    expect(d.lendBandwidth).toBe(0)
    expect(kinds(d)).toEqual(['lend:energy', 'token:usdt', 'reclaim:energy'])
    expect(d.steps.some((s) => s.kind === 'topup')).toBe(false)
  })

  it('zero-trx activates a new member and lends bandwidth when transfers do not fit', () => {
    const two = [{ id: USDT, symbol: 'USDT', decimals: 6, balance: 50 }, { id: 'kk', symbol: 'KK', decimals: 10, balance: 5 }]
    const p = profile({ gas: 'zero-trx', assets: ['trx', USDT, 'kk'], min: {} })
    const d = decideMember(member({ activated: false, tokens: two, bandwidthLeft: 0 }), p, ctx())
    expect(kinds(d)).toEqual(['activate:trx', 'lend:energy', 'lend:bandwidth', 'token:usdt', 'token:kk', 'reclaim:bandwidth', 'reclaim:energy'])
  })

  it('zero-trx without lending: the payer does nothing, the member burns no TRX, it waits for its own resources', () => {
    const p = profile({ gas: 'zero-trx', lend: false, waitTimeoutMin: 30 })
    // not activated: no activation from the payer
    expect(decideMember(member({ activated: false }), p, ctx())).toEqual({ kind: 'wait', reason: 'not activated: waiting (zero trx sends nothing to it)', stuck: undefined })
    expect(decideMember(member(), p, ctx())).toEqual({ kind: 'wait', reason: 'waiting for energy', stuck: undefined })
    // energy there but no bandwidth: its TRX is not burned for the bytes
    expect(decideMember(member({ energyLeft: 80_000, bandwidthLeft: 0, trx: 50 }), p, ctx())).toEqual({ kind: 'wait', reason: 'waiting for bandwidth', stuck: undefined })
    // its own energy and bandwidth are used
    const d = decideMember(member({ energyLeft: 80_000 }), p, ctx())
    expect(d.kind === 'sweep' && d.gas).toBe('own')
    expect(d.kind === 'sweep' && d.steps.every((s) => s.signerId === 7)).toBe(true)
    const late = ctx({ memo: { waitingSince: NOW - 31 * 60_000 } })
    expect(decideMember(member(), p, late)).toEqual({ kind: 'wait', reason: 'waiting for energy: timed out', stuck: true })
    const t = decideMember(member(), { ...p, onTimeout: 'topup' }, late)
    expect(t.kind === 'sweep' && t.gas).toBe('topup')
  })

  it('zero-trx sweeps TRX alone only when bandwidth covers it', () => {
    const p = profile({ gas: 'zero-trx', lend: false })
    expect(decideMember(member({ tokens: [], trx: 12, bandwidthLeft: 100 }), p, ctx())).toEqual({ kind: 'wait', reason: 'waiting for bandwidth (free bandwidth refills daily)', stuck: undefined })
    const d = decideMember(member({ tokens: [], trx: 12 }), p, ctx())
    expect(d.kind === 'sweep' && d.steps.map((s) => `${s.kind}:${s.amount}`)).toEqual(['trx:12'])
  })

  it('zero-trx waits when the payer cannot lend enough', () => {
    const d = decideMember(member(), profile({ gas: 'zero-trx' }), ctx({ payer: payer({ maxEnergyTrx: 10 }) }))
    expect(d.kind).toBe('wait')
    const capped = decideMember(member(), profile({ gas: 'zero-trx', caps: { topupTrx: 0, activations: 0, lendTrx: 100 } }), ctx())
    expect(capped.kind).toBe('wait')
  })

  it('sweeps TRX alone above its minimum', () => {
    const d = decideMember(member({ tokens: [], trx: 12 }), profile(), ctx())
    expect(kinds(d)).toEqual(['trx:trx'])
    expect(d.kind === 'sweep' && d.steps[0].amount).toBe('11.7')
    expect(decideMember(member({ tokens: [], trx: 1.2 }), profile(), ctx()).kind).toBe('idle')
  })
})

describe('auto sweep profile and usage', () => {
  it('validates a profile', () => {
    expect(profileError(profile())).toBeUndefined()
    expect(profileError(profile({ destination: 'x' }))).toMatch(/Destination/)
    expect(profileError(profile({ assets: [] }))).toMatch(/asset/)
    expect(profileError(profile({ min: { trx: 'abc' } }))).toMatch(/Minimum/)
    expect(profileError(profile({ scanMin: 0 }))).toMatch(/Scan/)
  })

  it('profile key changes with anything an approval covers', () => {
    const a = profile()
    expect(profileKey(a)).toBe(profileKey({ ...a, assets: [...a.assets].reverse() }))
    expect(profileKey(a)).not.toBe(profileKey({ ...a, destination: PAYER }))
    expect(profileKey(a)).not.toBe(profileKey({ ...a, caps: { ...a.caps, topupTrx: 1 } }))
    expect(profileKey(a)).toBe(profileKey({ ...a, scanMin: 9 })) // not covered: scheduling only
  })

  it('counts usage per UTC day', () => {
    const d = decideMember(member(), profile(), ctx())
    const u = addUsage(emptyUsage(NOW), d, NOW)
    expect(u.topupTrx).toBe(16.1) // trx 0: 16.025 up to 0.1
    expect(u.activations).toBe(0)
    expect(addSwept(u, USDT, 50, NOW).swept[USDT]).toBe(50)
    expect(usageToday(u, NOW + 86_400_000).topupTrx).toBe(0)
    expect(backoffMs(1)).toBe(60_000)
    expect(backoffMs(9)).toBe(3_600_000)
  })
})
