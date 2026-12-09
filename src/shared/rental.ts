/**
 * Energy rental (W37, ADR 0035), pure: the JustLend DAO rental contract's price model and the burn / rent / stake
 * comparison. Chain reads and the tx builders live in src/main/rental.ts.
 *
 * Contract model (docs.justlend.org/developers/energy_rental, live reads): `amount` is delegated TRX in sun; rates are
 * per second per sun, scaled by 1e18; the prepayment (msg.value) is rent + a deposit + a fee reserve; rent accrues
 * while the order is open and what is left of the deposit comes back on return. Everything here is an estimate.
 */
import type { NetworkId } from './types'

/** the official JustLend DAO energy rental contract per network (verified, ADR 0035); never user supplied */
export const RENTAL_CONTRACTS: Partial<Record<NetworkId, string>> = {
  mainnet: 'TU2MJ5Veik1LRAgjeSzEdvmDYx7mefJZvd'
}
export const rentalContract = (network: NetworkId): string | undefined => RENTAL_CONTRACTS[network]

/** resourceType argument of the contract */
export const RESOURCE_ENERGY = 1

/** selectors of the methods used, cross-checked with Tronscan's method map of the verified contract */
export const RENTAL_SELECTORS = {
  'rentResource(address,uint256,uint256)': 'fd8527a1',
  'returnResource(address,uint256,uint256)': 'af6f4896',
  'returnResourceByReceiver(address,uint256,uint256)': 'f4017964',
  'liquidate(address,address,uint256)': '26c01303'
} as const

const SUN = 1_000_000n
const E18 = 10n ** 18n
const DAY = 86_400
/** extra prepayment on top of the documented formula; the excess stays in the deposit and is refunded on return */
export const DEPOSIT_MARGIN_PERCENT = 1n
/** assumed yearly yield of staked TRX, only used to put a price on locking TRX (an assumption, shown as such) */
export const STAKE_APR_ASSUMPTION = 0.04
/** smallest delegation worth asking for: the contract wants more than 1 trx on a top-up */
export const MIN_RENT_TRX = 1

/** Live contract parameters, as decimal strings (bigint does not cross IPC). */
export interface RentalRates {
  /** per second per sun of delegated trx, scaled by 1e18 (`_rentalRate`) */
  rentalRate: string
  /** floor used for the prepayment (`_stableRate`) */
  stableRate: string
  /** `feeRatio()`, scaled by 1e18 */
  feeRatio: string
  /** `minFee()`, sun */
  minFee: string
  /** `liquidateThreshold()`, seconds */
  liquidateThreshold: string
  paused: boolean
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b
const trx = (sun: bigint) => Number(sun) / 1e6

export interface RentQuote {
  amountSun: string
  amountTrx: number
  /** energy per day the delegation gives at the current stake ratio */
  energy: number
  days: number
  /** msg.value of rentResource: prepayment + margin */
  callValueSun: string
  callValueTrx: number
  /** estimated rent for the whole period at today's rate */
  rentTrx: number
  rentPerDayTrx: number
  /** fee reserve, counted as spent (the docs do not promise a refund) */
  feeTrx: number
  /** deposit above the rent: comes back on return (minus nothing, if the period is not exceeded) */
  depositTrx: number
  /** what is estimated to come back when the order is returned after `days` */
  refundTrx: number
  /** rent + fee: what the period really costs */
  costTrx: number
}

/** The prepayment of the docs: ceil(amount * max(rate, stable) * (duration + 1 day + threshold) / 1e18) + fee. */
export function prepay(amountSun: bigint, durationSec: number, r: RentalRates) {
  if (amountSun <= 0n) throw new Error('amount must be positive')
  if (!(durationSec > 0)) throw new Error('duration must be positive')
  const rental = BigInt(r.rentalRate)
  const rate = rental > BigInt(r.stableRate) ? rental : BigInt(r.stableRate)
  const secs = BigInt(Math.ceil(durationSec)) + BigInt(DAY) + BigInt(r.liquidateThreshold)
  const body = ceilDiv(amountSun * rate * secs, E18)
  const feeByRatio = ceilDiv(amountSun * BigInt(r.feeRatio), E18)
  const minFee = BigInt(r.minFee)
  const fee = feeByRatio > minFee ? feeByRatio : minFee
  const rent = ceilDiv(amountSun * rental * BigInt(Math.ceil(durationSec)), E18)
  const total = body + fee
  const callValue = total + ceilDiv(total * DEPOSIT_MARGIN_PERCENT, 100n)
  return { body, fee, rent, total, callValue, rate }
}

/** delegated TRX (whole trx, in sun) that gives `energy` per day at `energyPerTrx` */
export function amountForEnergy(energy: number, energyPerTrx: number): bigint {
  if (!(energy > 0) || !(energyPerTrx > 0)) return 0n
  return BigInt(Math.max(MIN_RENT_TRX, Math.ceil(energy / energyPerTrx))) * SUN
}

export function quoteRent(amountSun: bigint, days: number, energyPerTrx: number, r: RentalRates): RentQuote {
  const secs = days * DAY
  const p = prepay(amountSun, secs, r)
  const deposit = p.callValue - p.fee - p.rent
  return {
    amountSun: amountSun.toString(),
    amountTrx: trx(amountSun),
    energy: trx(amountSun) * energyPerTrx,
    days,
    callValueSun: p.callValue.toString(),
    callValueTrx: trx(p.callValue),
    rentTrx: trx(p.rent),
    rentPerDayTrx: days > 0 ? trx(p.rent) / days : 0,
    feeTrx: trx(p.fee),
    depositTrx: trx(deposit),
    refundTrx: trx(deposit),
    costTrx: trx(p.rent + p.fee)
  }
}

export interface CompareInput {
  /** energy used per day (from the cached history) */
  energyPerDay: number
  /** energy per day already available (staked + delegated in) */
  haveEnergy: number
  days: number
  energySun: number
  energyPerTrx: number
  rates?: RentalRates
  stakeApr?: number
}

export type EnergyOption = 'burn' | 'rent' | 'stake'

export interface Comparison {
  /** energy per day the options have to cover */
  shortPerDay: number
  burnTrx: number
  /** undefined: no rental on this network, or paused */
  rent?: RentQuote
  /** TRX to lock for the same energy, and the yield given up while it is locked */
  stakeLockTrx: number
  stakeOpportunityTrx: number
  /** cheapest by cost over the period (stake counts the yield given up, not the locked TRX) */
  best: EnergyOption | 'none'
}

export function compareEnergy(i: CompareInput): Comparison {
  const n = (x: number) => (Number.isFinite(x) && x > 0 ? x : 0)
  const days = Math.max(1, n(i.days))
  const shortPerDay = Math.max(0, n(i.energyPerDay) - n(i.haveEnergy))
  const burnTrx = (shortPerDay * n(i.energySun) * days) / 1e6
  const lock = n(i.energyPerTrx) > 0 ? Math.ceil(shortPerDay / i.energyPerTrx) : 0
  const stakeOpportunityTrx = (lock * (i.stakeApr ?? STAKE_APR_ASSUMPTION) * days) / 365
  let rent: RentQuote | undefined
  if (i.rates && !i.rates.paused && shortPerDay > 0 && n(i.energyPerTrx) > 0) {
    rent = quoteRent(amountForEnergy(shortPerDay, i.energyPerTrx), days, i.energyPerTrx, i.rates)
  }
  let best: Comparison['best'] = 'none'
  if (shortPerDay > 0) {
    const options: [EnergyOption, number][] = [['burn', burnTrx], ['stake', stakeOpportunityTrx]]
    if (rent) options.push(['rent', rent.costTrx])
    options.sort((a, b) => a[1] - b[1])
    best = options[0][0]
  }
  return { shortPerDay, burnTrx, rent, stakeLockTrx: lock, stakeOpportunityTrx, best }
}

/** One order of the contract: `rentals(renter, receiver, 1)` plus `getRentInfo`. */
export interface RentalOrder {
  renter: string
  receiver: string
  /** delegated trx (sun as string) */
  amountSun: string
  amountTrx: number
  /** energy per day at today's stake ratio */
  energy: number
  /** deposit after accrued rent, trx */
  depositTrx: number
  liquidatable: boolean
}

export interface RentalInfo {
  network: NetworkId
  /** pinned contract of this network; undefined = no rental here (planner only) */
  contract?: string
  rates?: RentalRates
  energyPerTrx: number
  /** contract-wide unpaid bad debt, sun (shown when above zero) */
  badDebtTrx?: number
  orders: RentalOrder[]
}

/** rate shown as percent of the delegated trx per day */
export const ratePerDayPercent = (r: RentalRates) => (Number((BigInt(r.rentalRate) * BigInt(DAY) * 10n ** 8n) / E18) / 1e8) * 100

/** Energy per day this account burned TRX for (the part staking did not cover), from the window's fee totals. */
export function burnedEnergyPerDay(burnedEnergyFeeTrx: number, energySun: number, windowDays: number): number {
  if (!(burnedEnergyFeeTrx > 0) || !(energySun > 0)) return 0
  return (burnedEnergyFeeTrx * 1e6) / energySun / Math.max(1, windowDays)
}

/** Advisor suggestion: renting would cost less than burning for the energy burned in the window (mainnet, ADR 0035). */
export function rentSuggestion(c: Comparison, days: number): { title: string; detail: string; saveTrx: number } | undefined {
  if (!c.rent || c.shortPerDay <= 0 || c.rent.costTrx >= c.burnTrx) return undefined
  const f = (n: number) => (Math.round(n * 100) / 100).toLocaleString('en-US')
  return {
    title: `rent ~${Math.round(c.shortPerDay).toLocaleString('en-US')} energy/day instead of burning`,
    detail:
      `burning costs ${f(c.burnTrx)} trx per ${days} days; renting from justlend costs about ${f(c.rent.costTrx)} trx ` +
      `(rent ${f(c.rent.rentTrx)} + fee reserve ${f(c.rent.feeTrx)}), with ${f(c.rent.callValueTrx)} trx prepaid and the unused deposit refunded on return. ` +
      `staking ${c.stakeLockTrx.toLocaleString('en-US')} trx would cover it too, but locks that trx. an estimate: the rental rate moves.`,
    saveTrx: Math.round((c.burnTrx - c.rent.costTrx) * (30 / Math.max(1, days)) * 100) / 100
  }
}
