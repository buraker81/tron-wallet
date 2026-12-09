import { describe, expect, it } from 'vitest'
import { TronWeb } from 'tronweb'
import {
  DEPOSIT_MARGIN_PERCENT, RENTAL_CONTRACTS, RENTAL_SELECTORS, amountForEnergy, burnedEnergyPerDay, compareEnergy, prepay,
  quoteRent, rentSuggestion, rentalContract, ratePerDayPercent, type RentalRates
} from '../src/shared/rental'
import { assessRent, assessReturnEnergy } from '../src/shared/reviewRules'
import { evaluate, emptyPolicy } from '../src/shared/policies'
import { intentFromTx, type IntentEnv } from '../src/shared/policyIntent'

// live mainnet values read on 2026-12-09 (see ADR 0035)
const RATES: RentalRates = {
  rentalRate: '4575020255', stableRate: '4960544818', feeRatio: '80000000000000', minFee: '20000000', liquidateThreshold: '0', paused: false
}
const TRX = 1_000_000n

describe('contract pin', () => {
  it('only mainnet, a valid address', () => {
    expect(Object.keys(RENTAL_CONTRACTS)).toEqual(['mainnet'])
    expect(rentalContract('mainnet')).toBe('TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd')
    expect(TronWeb.isAddress(rentalContract('mainnet')!)).toBe(true)
    expect(rentalContract('nile')).toBeUndefined()
    expect(rentalContract('shasta')).toBeUndefined()
  })
  it('selectors equal keccak of the signatures (and Tronscan method map)', () => {
    for (const [sig, sel] of Object.entries(RENTAL_SELECTORS)) {
      expect(TronWeb.sha3(sig).replace(/^0x/, '').slice(0, 8)).toBe(sel)
    }
  })
})

describe('prepay', () => {
  it('follows the documented formula', () => {
    const amount = 1000n * TRX
    const p = prepay(amount, 7 * 86400, RATES)
    const rate = 4960544818n // stable above rental
    const body = (amount * rate * BigInt(7 * 86400 + 86400) + 10n ** 18n - 1n) / 10n ** 18n
    expect(p.body).toBe(body)
    expect(p.fee).toBe(20_000_000n) // min fee beats 0.008 % of 1000 trx
    expect(p.total).toBe(body + 20_000_000n)
    expect(p.callValue).toBe(p.total + (p.total * DEPOSIT_MARGIN_PERCENT + 99n) / 100n)
  })
  it('fee ratio wins on big amounts', () => {
    expect(prepay(1_000_000n * TRX, 86400, RATES).fee).toBe((1_000_000n * TRX * 80000000000000n) / 10n ** 18n)
  })
  it('liquidate threshold lengthens the prepaid time', () => {
    const a = prepay(100n * TRX, 86400, RATES).body
    const b = prepay(100n * TRX, 86400, { ...RATES, liquidateThreshold: '3600' }).body
    expect(b).toBeGreaterThan(a)
  })
  it('rejects nonsense', () => {
    expect(() => prepay(0n, 86400, RATES)).toThrow()
    expect(() => prepay(1n, 0, RATES)).toThrow()
  })
})

describe('quote', () => {
  it('amount for energy rounds up to whole trx, minimum 1', () => {
    expect(amountForEnergy(65_000, 10)).toBe(6500n * TRX)
    expect(amountForEnergy(65_001, 10)).toBe(6501n * TRX)
    expect(amountForEnergy(1, 10)).toBe(1n * TRX)
    expect(amountForEnergy(0, 10)).toBe(0n)
    expect(amountForEnergy(5, 0)).toBe(0n)
  })
  it('cost = rent + fee, the deposit comes back', () => {
    const q = quoteRent(6500n * TRX, 7, 10, RATES)
    expect(q.rentPerDayTrx).toBeCloseTo(6500 * 4.575020255e-9 * 86400, 3)
    expect(q.rentTrx).toBeCloseTo(q.rentPerDayTrx * 7, 3)
    expect(q.feeTrx).toBe(20)
    expect(q.costTrx).toBeCloseTo(q.rentTrx + 20, 6)
    expect(q.callValueTrx).toBeCloseTo(q.rentTrx + q.feeTrx + q.depositTrx, 5)
    expect(q.depositTrx).toBeGreaterThan(0)
    expect(q.energy).toBeCloseTo(65_000)
  })
  it('rate in percent per day', () => {
    expect(ratePerDayPercent(RATES)).toBeCloseTo(0.03953, 4)
  })
})

describe('compareEnergy', () => {
  const base = { energyPerDay: 65_000, haveEnergy: 0, days: 30, energySun: 100, energyPerTrx: 10, rates: RATES }
  it('burn, rent and stake for the same shortfall', () => {
    const c = compareEnergy(base)
    expect(c.shortPerDay).toBe(65_000)
    expect(c.burnTrx).toBeCloseTo((65_000 * 100 * 30) / 1e6)
    expect(c.stakeLockTrx).toBe(6500)
    expect(c.stakeOpportunityTrx).toBeCloseTo((6500 * 0.04 * 30) / 365)
    expect(c.rent?.amountTrx).toBe(6500)
    expect(c.best).toBe('stake')
  })
  it('energy already available is not paid for twice', () => {
    const c = compareEnergy({ ...base, haveEnergy: 70_000 })
    expect(c.shortPerDay).toBe(0)
    expect(c.best).toBe('none')
    expect(c.rent).toBeUndefined()
  })
  it('no rates or paused: no rent option', () => {
    expect(compareEnergy({ ...base, rates: undefined }).rent).toBeUndefined()
    expect(compareEnergy({ ...base, rates: { ...RATES, paused: true } }).rent).toBeUndefined()
  })
  it('cheapest wins by cost', () => {
    // a 100 % yearly yield makes locking trx dearer than renting
    expect(compareEnergy({ ...base, stakeApr: 1 }).best).toBe('rent')
  })
  it('burned energy per day from fees', () => {
    expect(burnedEnergyPerDay(195, 100, 30)).toBeCloseTo(65_000)
    expect(burnedEnergyPerDay(0, 100, 30)).toBe(0)
  })
  it('suggestion only when renting beats burning', () => {
    const dearBurn = compareEnergy({ ...base, energySun: 420 })
    expect(rentSuggestion(dearBurn, 30)?.saveTrx).toBeGreaterThan(0)
    expect(rentSuggestion(compareEnergy({ ...base, energySun: 1 }), 30)).toBeUndefined()
    expect(rentSuggestion(compareEnergy({ ...base, rates: undefined }), 30)).toBeUndefined()
  })
})

describe('review rules', () => {
  const q = quoteRent(6500n * TRX, 7, 10, RATES)
  it('balance too low is a high finding', () => {
    expect(assessRent(q, 10, 0).some((f) => f.severity === 'high')).toBe(true)
    expect(assessRent(q, 100_000, 0).some((f) => f.severity === 'high')).toBe(false)
  })
  it('explains per second rent, and warns when dearer than burning', () => {
    expect(assessRent(q, null, 0).map((f) => f.message).join(' ')).toMatch(/per second/)
    expect(assessRent(q, null, 0.01).some((f) => f.severity === 'medium')).toBe(true)
  })
  it('liquidatable return', () => {
    expect(assessReturnEnergy(true)).toHaveLength(1)
    expect(assessReturnEnergy(false)).toHaveLength(0)
  })
})

describe('policy sees the prepayment', () => {
  const hex = (b58: string) => TronWeb.address.toHex(b58)
  const env: IntentEnv = { toBase58: (h) => TronWeb.address.fromHex(h), trc20: () => undefined, trc10: () => undefined }
  const contract = rentalContract('mainnet')!
  const ME = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'
  const w = (n: bigint) => n.toString(16).padStart(64, '0')
  const data = 'fd8527a1' + hex(ME).slice(2).padStart(64, '0') + w(6500n * TRX) + w(1n)
  const tx = (callValue: number, d = data) => ({
    raw_data: { contract: [{ type: 'TriggerSmartContract', parameter: { value: { contract_address: hex(contract), call_value: callValue, data: d } } }] }
  })
  const ctx = { now: 1, spent: [], own: [ME], contacts: [] }

  it('call value is a TRX move to the rental contract', () => {
    const i = intentFromTx(tx(250_000_000), env)
    expect(i.moves).toEqual([{ kind: 'call', unit: 'TRX', symbol: 'TRX', decimals: 6, raw: 250_000_000n, to: contract }])
  })
  it('per-tx limit blocks it, and so does an allow-list without the contract', () => {
    const i = intentFromTx(tx(250_000_000), env)
    expect(evaluate({ ...emptyPolicy(), perTxMax: { TRX: '100' } }, i, ctx).block.map((r) => r.rule)).toEqual(['per-tx'])
    expect(evaluate({ ...emptyPolicy(), allowlistOnly: true }, i, ctx).block.map((r) => r.rule)).toEqual(['allowlist'])
    expect(evaluate({ ...emptyPolicy(), perTxMax: { TRX: '1000' } }, i, ctx).block).toEqual([])
  })
  it('a return moves no value', () => {
    const t = tx(0, 'af6f4896' + hex(ME).slice(2).padStart(64, '0') + w(1n) + w(1n))
    expect(intentFromTx(t, env).moves[0]).toMatchObject({ kind: 'call', unit: `call:${contract}`, raw: null })
  })
})
