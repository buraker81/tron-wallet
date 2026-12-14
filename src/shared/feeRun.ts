/**
 * Fees of a run of transactions from one sender, and the TRX a "send everything" transfer can move.
 *
 * One `estimateTx` prices a tx against the sender's resources as they are now. A run of N txs shares them: the
 * free daily bandwidth (600) covers the first one or two, every later tx burns its whole size, and staked energy is
 * used up the same way. Multiplying one estimate by N undercounts; `runFees` replays the run in order instead.
 *
 * A tx's size depends on its amount (protobuf varint), so an estimate built with one amount can be a few bytes
 * short of another: every tx is padded by `PAD_BYTES`. TRON burns the whole size when the bandwidth left does not
 * cover it, so a few bytes can decide between 0 and ~0.27 TRX.
 */
import type { FeeEstimate } from './types'

/** varint growth of an amount (1 sun is 1 byte, up to 2^63 sun is 9), and a safety byte */
export const PAD_BYTES = 9
const SUN = 1_000_000

/** chain prices used when an estimate does not carry them (current values on all networks) */
const DEFAULT_PRICES = { bandwidthSun: 1000, energySun: 100, createAccountBandwidthSun: 100_000 }

const prices = (e: FeeEstimate) => ({ ...DEFAULT_PRICES, ...e.prices })
const createsAccount = (e: FeeEstimate) => e.createsAccount ?? e.fees.some((f) => f.label === 'activate new account')

export interface RunFees {
  /** TRX burned by each tx, in run order */
  each: number[]
  total: number
}

/**
 * Replay a run: `txs[i]` is the estimate standing for the i-th tx (one estimate per shape is enough). The sender's
 * starting resources are taken from the first estimate (all estimates come from the same sender at the same time).
 */
export function runFees(txs: FeeEstimate[], pad = PAD_BYTES): RunFees {
  if (!txs.length) return { each: [], total: 0 }
  const first = txs[0]
  let staked = first.bandwidth.available.staked
  let free = first.bandwidth.available.free
  let energy = first.energy.available
  const each = txs.map((e) => {
    const p = prices(e)
    const bytes = e.bytes + pad
    let trx = e.fees.reduce((s, f) => s + f.trx, 0)
    // bandwidth: staked first, then free (not for creating an account), else the whole size is burned
    if (staked >= bytes) staked -= bytes
    else if (createsAccount(e)) trx += p.createAccountBandwidthSun / SUN
    else if (free >= bytes) free -= bytes
    else trx += (bytes * p.bandwidthSun) / SUN
    // energy: what is staked first, the rest burned
    const use = Math.min(energy, e.energy.required)
    energy -= use
    trx += ((e.energy.required - use) * p.energySun) / SUN
    return trx
  })
  return { each, total: each.reduce((s, x) => s + x, 0) }
}

/** protobuf varint size of an amount in sun */
export const varintLen = (sun: number): number => {
  let n = 1
  for (let v = Math.max(0, Math.floor(sun)); v >= 128; v = Math.floor(v / 128)) n++
  return n
}

/**
 * The TRX a member can send when it sends everything it holds: its balance minus the fee of that very transfer.
 * `probeTrx` is the amount the estimate was built with: the real tx is longer by the difference in varint size
 * (sized for the whole balance, the largest the amount can be) plus one safety byte. Without it the generic pad
 * applies. 0 when nothing is left.
 */
export function sendAllAmount(balanceTrx: number, estimate: FeeEstimate, probeTrx?: number): number {
  const pad = probeTrx === undefined ? PAD_BYTES : 1 + Math.max(0, varintLen(balanceTrx * SUN) - varintLen(probeTrx * SUN))
  const fee = runFees([estimate], pad).total
  return Math.max(0, Math.floor((balanceTrx - fee) * SUN + 1e-6) / SUN)
}
