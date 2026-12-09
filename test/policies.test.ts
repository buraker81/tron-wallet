import { describe, expect, it } from 'vitest'
import { TronWeb } from 'tronweb'
import {
  DAY_MS,
  emptyPolicy,
  evaluate,
  isLoosening,
  requestChange,
  sanitizePolicy,
  settle,
  stricter,
  type EvalContext,
  type Intent,
  type Policy,
  type PolicyState
} from '../src/shared/policies'
import { intentFromTx, type IntentEnv } from '../src/shared/policyIntent'

const ME = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'
const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const USDT = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'
const NOW = 1_800_000_000_000
const HOUR = 3_600_000

const trx = (n: number, to = A): Intent => ({ moves: [{ kind: 'trx', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: BigInt(Math.round(n * 1e6)), to }] })
const usdt = (n: number, to = A): Intent => ({ moves: [{ kind: 'trc20', unit: `trc20:${USDT}`, symbol: 'USDT', decimals: 6, raw: BigInt(Math.round(n * 1e6)), to }] })
const ctx = (over: Partial<EvalContext> = {}): EvalContext => ({ now: NOW, spent: [], own: [ME], contacts: [{ address: A, addedAt: NOW - 100 * HOUR }], ...over })
const pol = (over: Partial<Policy>): Policy => ({ ...emptyPolicy(), ...over })

describe('evaluate', () => {
  it('no rules: nothing happens', () => {
    expect(evaluate(emptyPolicy(), trx(1e9, B), ctx())).toEqual({ block: [], confirm: [] })
  })

  it('per-tx max: equal passes, above blocks, other units are not affected', () => {
    const p = pol({ perTxMax: { TRX: '100' } })
    expect(evaluate(p, trx(100), ctx()).block).toEqual([])
    expect(evaluate(p, trx(100.000001), ctx()).block.map((r) => r.rule)).toEqual(['per-tx'])
    expect(evaluate(p, usdt(1e6), ctx()).block).toEqual([])
  })

  it('daily max counts the rolling 24 h window, per unit, plus this tx', () => {
    const p = pol({ dailyMax: { TRX: '100' } })
    const spent = [
      { unit: 'TRX', raw: '60000000', at: NOW - 2 * HOUR },
      { unit: 'TRX', raw: '999000000', at: NOW - DAY_MS - 1 }, // outside the window
      { unit: `trc20:${USDT}`, raw: '999000000', at: NOW - HOUR } // other unit
    ]
    expect(evaluate(p, trx(40), ctx({ spent })).block).toEqual([])
    const v = evaluate(p, trx(40.5), ctx({ spent }))
    expect(v.block.map((r) => r.rule)).toEqual(['daily'])
    expect(v.block[0].message).toContain('60 TRX')
  })

  it('allowlist: contacts and own keys pass, others are blocked', () => {
    const p = pol({ allowlistOnly: true })
    expect(evaluate(p, trx(1, A), ctx()).block).toEqual([])
    expect(evaluate(p, trx(1, ME), ctx()).block).toEqual([])
    expect(evaluate(p, trx(1, B), ctx()).block.map((r) => r.rule)).toEqual(['allowlist'])
  })

  it('new recipient cool-down: young contact waits, old one and own key do not', () => {
    const p = pol({ newRecipientHours: 24 })
    const young = ctx({ contacts: [{ address: A, addedAt: NOW - 5 * HOUR }] })
    const v = evaluate(p, trx(1, A), young)
    expect(v.block.map((r) => r.rule)).toEqual(['cooldown'])
    expect(v.block[0].message).toContain('19 more hour')
    expect(evaluate(p, trx(1, A), ctx()).block).toEqual([])
    expect(evaluate(p, trx(1, ME), young).block).toEqual([])
    // unknown age counts as new
    expect(evaluate(p, trx(1, A), ctx({ contacts: [{ address: A }] })).block.map((r) => r.rule)).toEqual(['cooldown'])
  })

  it('confirm above is reported next to, not instead of, blocks', () => {
    const p = pol({ confirmAbove: { TRX: '50' }, perTxMax: { TRX: '500' } })
    expect(evaluate(p, trx(60), ctx())).toMatchObject({ block: [], confirm: [{ rule: 'confirm' }] })
    const both = evaluate(p, trx(600), ctx())
    expect(both.block).toHaveLength(1)
    expect(both.confirm).toHaveLength(1)
    expect(evaluate(p, trx(50), ctx()).confirm).toEqual([])
  })

  it('a token limit with more digits than the token has is rounded down', () => {
    const p = pol({ perTxMax: { [`trc20:${USDT}`]: '1.0000009' } })
    expect(evaluate(p, usdt(1), ctx()).block).toEqual([])
    expect(evaluate(p, usdt(1.000001), ctx()).block).toHaveLength(1)
  })

  it('moves without an amount only meet the recipient rules', () => {
    const nft: Intent = { moves: [{ kind: 'nft', unit: 'nft:Tx', symbol: 'nft', decimals: 0, raw: null, to: B }] }
    expect(evaluate(pol({ perTxMax: { TRX: '1' } }), nft, ctx()).block).toEqual([])
    expect(evaluate(pol({ allowlistOnly: true }), nft, ctx()).block).toHaveLength(1)
  })

  it('several moves of one unit are summed', () => {
    const two: Intent = { moves: [...trx(60).moves, ...trx(60).moves] }
    expect(evaluate(pol({ perTxMax: { TRX: '100' } }), two, ctx()).block).toHaveLength(1)
  })
})

describe('changing a policy', () => {
  const cur = pol({ perTxMax: { TRX: '100' }, dailyMax: { TRX: '500' }, allowlistOnly: true, newRecipientHours: 12 })
  const state: PolicyState = { current: cur }

  it('tightening applies at once', () => {
    const next = requestChange(state, pol({ ...cur, perTxMax: { TRX: '50' }, newRecipientHours: 48 }), NOW)
    expect(next.pending).toBeUndefined()
    expect(next.current.perTxMax.TRX).toBe('50')
    expect(next.current.newRecipientHours).toBe(48)
  })

  it('a new limit on another unit is a tightening', () => {
    const next = requestChange(state, { ...cur, dailyMax: { TRX: '500', [`trc20:${USDT}`]: '10' } }, NOW)
    expect(next.pending).toBeUndefined()
    expect(next.current.dailyMax[`trc20:${USDT}`]).toBe('10')
  })

  it('loosening is scheduled and the current policy keeps its limits', () => {
    const desired = pol({ ...cur, perTxMax: { TRX: '1000' } })
    expect(isLoosening(cur, desired)).toBe(true)
    const next = requestChange(state, desired, NOW)
    expect(next.current.perTxMax.TRX).toBe('100')
    expect(next.pending?.effectiveAt).toBe(NOW + 24 * HOUR)
    expect(settle(next, NOW + 24 * HOUR - 1)).toBe(next)
    expect(settle(next, NOW + 24 * HOUR).current.perTxMax.TRX).toBe('1000')
    expect(settle(next, NOW + 24 * HOUR).pending).toBeUndefined()
  })

  it('removing a rule, turning the allowlist off and lowering the delay are loosenings', () => {
    expect(isLoosening(cur, pol({ ...cur, dailyMax: {} }))).toBe(true)
    expect(isLoosening(cur, pol({ ...cur, allowlistOnly: false }))).toBe(true)
    expect(isLoosening(cur, pol({ ...cur, coolDownHours: 1 }))).toBe(true)
    expect(isLoosening(cur, pol({ ...cur, coolDownHours: 48 }))).toBe(false)
  })

  it('a mixed request applies the tight part now and schedules the rest', () => {
    const desired = pol({ ...cur, perTxMax: { TRX: '10' }, dailyMax: { TRX: '9000' } })
    const next = requestChange(state, desired, NOW)
    expect(next.current.perTxMax.TRX).toBe('10')
    expect(next.current.dailyMax.TRX).toBe('500')
    expect(next.pending?.next.dailyMax.TRX).toBe('9000')
  })

  it('the delay used is the one of the current policy', () => {
    const slow = pol({ ...cur, coolDownHours: 72 })
    const next = requestChange({ current: slow }, pol({ ...slow, allowlistOnly: false, coolDownHours: 1 }), NOW)
    expect(next.pending?.effectiveAt).toBe(NOW + 72 * HOUR)
  })

  it('stricter is symmetric on limits', () => {
    const a = pol({ perTxMax: { TRX: '10.5' } })
    const b = pol({ perTxMax: { TRX: '9', [`trc10:5`]: '1' } })
    expect(stricter(a, b)).toEqual(stricter(b, a))
    expect(stricter(a, b).perTxMax).toEqual({ TRX: '9', 'trc10:5': '1' })
  })
})

describe('sanitizePolicy', () => {
  it('normalizes and rejects bad input', () => {
    expect(sanitizePolicy({ perTxMax: { TRX: '010.50', 'trc10:1': ' ' } }).perTxMax).toEqual({ TRX: '10.5' })
    expect(() => sanitizePolicy({ perTxMax: { TRX: '0' } })).toThrow(/above 0/)
    expect(() => sanitizePolicy({ perTxMax: { TRX: '-1' } })).toThrow(/Invalid/)
    expect(() => sanitizePolicy({ perTxMax: { nope: '1' } })).toThrow(/Unknown unit/)
    expect(() => sanitizePolicy({ coolDownHours: 5 })).toThrow(/delay/)
    expect(() => sanitizePolicy({ newRecipientHours: -1 })).toThrow()
    expect(sanitizePolicy({}).coolDownHours).toBe(24)
  })
})

describe('intentFromTx', () => {
  const hex = (b58: string) => TronWeb.address.toHex(b58)
  const env: IntentEnv = {
    toBase58: (h) => TronWeb.address.fromHex(h),
    trc20: (h) => (TronWeb.address.fromHex(h) === USDT ? { symbol: 'USDT', decimals: 6 } : undefined),
    trc10: (id) => (id === '1000655' ? { symbol: 'TT', decimals: 6 } : undefined)
  }
  const tx = (type: string, value: object) => ({ raw_data: { contract: [{ type, parameter: { value } }] } })
  const word = (n: bigint) => n.toString(16).padStart(64, '0')
  const addrWord = (b58: string) => hex(b58).slice(2).padStart(64, '0')

  it('trx transfer', () => {
    const i = intentFromTx(tx('TransferContract', { to_address: hex(A), amount: 2_500_000 }), env)
    expect(i.moves).toEqual([{ kind: 'trx', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: 2_500_000n, to: A }])
  })

  it('trc10 transfer (hex asset name)', () => {
    const i = intentFromTx(tx('TransferAssetContract', { to_address: hex(A), amount: 7, asset_name: '31303030363535' }), env)
    expect(i.moves[0]).toMatchObject({ unit: 'trc10:1000655', symbol: 'TT', raw: 7n, to: A })
  })

  it('trc20 transfer, approve and nft transfer', () => {
    const base = { contract_address: hex(USDT) }
    const t = intentFromTx(tx('TriggerSmartContract', { ...base, data: 'a9059cbb' + addrWord(B) + word(1_500_000n) }), env)
    expect(t.moves).toEqual([{ kind: 'trc20', unit: `trc20:${USDT}`, symbol: 'USDT', decimals: 6, raw: 1_500_000n, to: B }])
    const a = intentFromTx(tx('TriggerSmartContract', { ...base, data: '095ea7b3' + addrWord(B) + word(2n ** 255n) }), env)
    expect(a.moves[0]).toMatchObject({ kind: 'approve', raw: null, to: B })
    const n = intentFromTx(tx('TriggerSmartContract', { ...base, data: '42842e0e' + addrWord(ME) + addrWord(B) + word(5n) }), env)
    expect(n.moves[0]).toMatchObject({ kind: 'nft', raw: null, to: B })
  })

  it('call value moves trx to the contract; other calls are a plain call', () => {
    const c = hex(USDT)
    const withValue = intentFromTx(tx('TriggerSmartContract', { contract_address: c, call_value: 3_000_000, data: 'd0e30db0' }), env)
    expect(withValue.moves).toEqual([{ kind: 'call', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: 3_000_000n, to: USDT }])
    const plain = intentFromTx(tx('TriggerSmartContract', { contract_address: c, data: 'deadbeef' }), env)
    expect(plain.moves[0]).toMatchObject({ kind: 'call', raw: null, to: USDT })
  })

  it('contracts that move nothing give no moves', () => {
    expect(intentFromTx(tx('FreezeBalanceV2Contract', { frozen_balance: 1 }), env).moves).toEqual([])
    expect(intentFromTx(tx('VoteWitnessContract', {}), env).moves).toEqual([])
  })
})
