import { describe, expect, it } from 'vitest'
import { planCost } from '../src/shared/planner'

const prices = { energySun: 100, bandwidthSun: 1000, energyPerTrx: 10, bandwidthPerTrx: 1 }

describe('planCost', () => {
  it('burn and stake needed for 10 USDT sends a day with no resources', () => {
    const r = planCost({ usdtExistingPerDay: 10, usdtNewPerDay: 0, trxPerDay: 0, newAccountsPerDay: 0 }, prices, { energy: 0, bandwidth: 600 })
    expect(r.energyPerDay).toBe(650_000)
    expect(r.bytesPerDay).toBe(3450)
    expect(r.stakeEnergyTrx).toBe(65_000)
    expect(r.stakeBandwidthTrx).toBe(2850)
    expect(r.burnTrx30).toBeCloseTo((650_000 * 100 + 2850 * 1000) / 1e6 * 30)
  })
  it('covered volume burns nothing; activations stay', () => {
    const r = planCost({ usdtExistingPerDay: 1, usdtNewPerDay: 0, trxPerDay: 1, newAccountsPerDay: 2 }, prices, { energy: 100_000, bandwidth: 5000 })
    expect(r.burnTrx30).toBe(0)
    expect(r.activationTrx30).toBeCloseTo(66)
  })
})
