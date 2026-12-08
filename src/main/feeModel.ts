/**
 * Pure bandwidth / energy cost math used by `estimate.ts` (no TronWeb, no network, unit tested).
 * Amounts in TRX; chain parameters are passed in sun.
 */
import type { FeeEstimate } from '../shared/types'

export const SIG_BYTES = 67
export const RESULT_BYTES = 64
const SUN = 1_000_000

/** Serialized tx size: raw_data + protobuf framing + signatures + result overhead. */
export function txBytes(rawDataHex: string, sigs: number): number {
  return rawDataHex.length / 2 + 3 + sigs * SIG_BYTES + RESULT_BYTES
}

export interface BandwidthInput {
  bytes: number
  /** staked bandwidth left */
  staked: number
  /** free daily bandwidth left */
  free: number
  /** the tx creates the receiving account (TRX / TRC10 to an inactive address) */
  createsAccount: boolean
  /** sun */
  transactionFee: number
  /** sun, bandwidth part of an account creation */
  createAccountFee: number
}

/**
 * Staked bandwidth first, then free bandwidth; if neither covers the whole tx, bytes × fee is burned.
 * Account creation can't use free bandwidth: staked, else a flat createAccountFee.
 */
export function bandwidthCost(i: BandwidthInput): FeeEstimate['bandwidth'] {
  const available = { staked: i.staked, free: i.free }
  if (i.createsAccount) {
    const burn = i.staked >= i.bytes ? 0 : i.createAccountFee / SUN
    return { source: burn ? 'burn' : 'staked', available, burnTrx: burn }
  }
  if (i.staked >= i.bytes) return { source: 'staked', available, burnTrx: 0 }
  if (i.free >= i.bytes) return { source: 'free', available, burnTrx: 0 }
  return { source: 'burn', available, burnTrx: (i.bytes * i.transactionFee) / SUN }
}

/** TRX burned for the energy not covered by the account's available energy (energyFee in sun per unit). */
export function energyBurnTrx(required: number, available: number, energyFee: number): number {
  return (Math.max(0, required - available) * energyFee) / SUN
}
