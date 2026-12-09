/**
 * Resource cost planner (pure): given a planned daily volume, how much energy / bandwidth it needs, what burning
 * would cost per 30 days, and how much TRX staked would cover it. Uses the chain's current prices (ResourcePrices).
 */
import type { ResourcePrices } from './advisor'

/** Typical per-tx usage on TRON (energy of USDT transfer, bytes of a signed tx). */
export const TYPICAL = {
  /** USDT transfer to an address that already holds USDT */
  usdtExisting: { energy: 65_000, bytes: 345 },
  /** USDT transfer to an address with no USDT balance (storage slot created) */
  usdtNew: { energy: 130_000, bytes: 345 },
  trx: { energy: 0, bytes: 267 },
  /** sending TRX to an address that doesn't exist yet: 1 TRX + 0.1 TRX bandwidth fee instead of bytes */
  activationTrx: 1.1
}

export interface PlanInput {
  usdtExistingPerDay: number
  usdtNewPerDay: number
  trxPerDay: number
  newAccountsPerDay: number
}

export interface PlanAvailable {
  /** daily energy limit already available (staked + delegated in) */
  energy: number
  /** daily bandwidth: staked + 600 free */
  bandwidth: number
}

export interface PlanResult {
  energyPerDay: number
  bytesPerDay: number
  /** what is not covered by the current resources, per day */
  energyShort: number
  bytesShort: number
  /** TRX burned per 30 days at current resources */
  burnTrx30: number
  /** activation fees per 30 days (not avoidable by staking) */
  activationTrx30: number
  /** extra TRX to stake so energy / bandwidth are fully covered */
  stakeEnergyTrx: number
  stakeBandwidthTrx: number
}

export function planCost(i: PlanInput, p: ResourcePrices, have: PlanAvailable): PlanResult {
  const n = (x: number) => (Number.isFinite(x) && x > 0 ? x : 0)
  const energyPerDay = n(i.usdtExistingPerDay) * TYPICAL.usdtExisting.energy + n(i.usdtNewPerDay) * TYPICAL.usdtNew.energy
  const txs = n(i.usdtExistingPerDay) + n(i.usdtNewPerDay) + n(i.trxPerDay)
  const bytesPerDay = txs * TYPICAL.trx.bytes + (n(i.usdtExistingPerDay) + n(i.usdtNewPerDay)) * (TYPICAL.usdtExisting.bytes - TYPICAL.trx.bytes)
  const energyShort = Math.max(0, energyPerDay - n(have.energy))
  const bytesShort = Math.max(0, bytesPerDay - n(have.bandwidth))
  const burnTrx30 = ((energyShort * p.energySun + bytesShort * p.bandwidthSun) / 1e6) * 30
  return {
    energyPerDay,
    bytesPerDay,
    energyShort,
    bytesShort,
    burnTrx30,
    activationTrx30: n(i.newAccountsPerDay) * TYPICAL.activationTrx * 30,
    stakeEnergyTrx: p.energyPerTrx > 0 ? Math.ceil(energyShort / p.energyPerTrx) : 0,
    stakeBandwidthTrx: p.bandwidthPerTrx > 0 ? Math.ceil(bytesShort / p.bandwidthPerTrx) : 0
  }
}
