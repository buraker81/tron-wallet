import { describe, expect, it } from 'vitest'
import { RESULT_BYTES, SIG_BYTES, bandwidthCost, energyBurnTrx, txBytes } from '../src/main/feeModel'

const base = { staked: 0, free: 0, createsAccount: false, transactionFee: 1000, createAccountFee: 100_000 }

describe('txBytes', () => {
  it('adds framing, signatures and result overhead to raw_data', () => {
    expect(txBytes('ab'.repeat(200), 1)).toBe(200 + 3 + SIG_BYTES + RESULT_BYTES)
    expect(txBytes('ab'.repeat(200), 3)).toBe(200 + 3 + 3 * SIG_BYTES + RESULT_BYTES)
  })
})

describe('bandwidthCost', () => {
  it('uses staked bandwidth first', () => {
    expect(bandwidthCost({ ...base, bytes: 300, staked: 300, free: 600 })).toEqual({
      source: 'staked',
      available: { staked: 300, free: 600 },
      burnTrx: 0
    })
  })

  it('falls back to free bandwidth', () => {
    expect(bandwidthCost({ ...base, bytes: 300, staked: 299, free: 600 }).source).toBe('free')
  })

  it('burns bytes x fee when neither covers the whole tx (no partial use)', () => {
    const r = bandwidthCost({ ...base, bytes: 345, staked: 200, free: 200 })
    expect(r.source).toBe('burn')
    expect(r.burnTrx).toBeCloseTo(0.345)
  })

  it('account creation burns the flat create-account fee unless staked covers it', () => {
    const r = bandwidthCost({ ...base, bytes: 300, free: 600, createsAccount: true })
    expect(r).toMatchObject({ source: 'burn', burnTrx: 0.1 })
    expect(bandwidthCost({ ...base, bytes: 300, staked: 300, createsAccount: true })).toMatchObject({
      source: 'staked',
      burnTrx: 0
    })
  })
})

describe('energyBurnTrx', () => {
  it('burns only the energy not covered', () => {
    expect(energyBurnTrx(65_000, 0, 100)).toBeCloseTo(6.5)
    expect(energyBurnTrx(65_000, 15_000, 100)).toBeCloseTo(5)
    expect(energyBurnTrx(65_000, 100_000, 100)).toBe(0)
    expect(energyBurnTrx(0, 0, 420)).toBe(0)
  })
})
