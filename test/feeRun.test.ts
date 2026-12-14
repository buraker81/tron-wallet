import { describe, expect, it } from 'vitest'
import { PAD_BYTES, runFees, sendAllAmount, varintLen } from '../src/shared/feeRun'
import type { FeeEstimate } from '../src/shared/types'

const est = (o: { bytes: number; staked?: number; free?: number; energy?: number; energyAvail?: number; fees?: FeeEstimate['fees']; createsAccount?: boolean }): FeeEstimate => ({
  bytes: o.bytes,
  bandwidth: { source: 'free', available: { staked: o.staked ?? 0, free: o.free ?? 600 }, burnTrx: 0 },
  energy: { required: o.energy ?? 0, available: o.energyAvail ?? 0, burnTrx: 0 },
  fees: o.fees ?? [],
  totalTrx: 0,
  warnings: [],
  createsAccount: o.createsAccount,
  prices: { bandwidthSun: 1000, energySun: 100, createAccountBandwidthSun: 100_000 }
})

describe('runFees', () => {
  it('free bandwidth covers the first transfers only, later ones burn their whole size', () => {
    const trx = est({ bytes: 267 })
    const r = runFees([trx, trx, trx, trx])
    const size = (267 + PAD_BYTES) / 1000
    expect(r.each).toEqual([0, 0, size, size])
    expect(r.total).toBeCloseTo(2 * size)
  })

  it('token transfers use staked energy first, then burn the rest', () => {
    const usdt = est({ bytes: 345, energy: 64_895, energyAvail: 100_000, free: 0 })
    const r = runFees([usdt, usdt])
    const bw = (345 + PAD_BYTES) / 1000
    expect(r.each[0]).toBeCloseTo(bw)
    // 35,105 energy left for the second one, 29,790 burned at 100 sun
    expect(r.each[1]).toBeCloseTo(bw + 2.979)
  })

  it('staked bandwidth is used before free; account creation never uses free bandwidth', () => {
    const create = est({ bytes: 267, staked: 0, free: 600, createsAccount: true, fees: [{ label: 'activate new account', trx: 1 }] })
    expect(runFees([create]).total).toBeCloseTo(1.1)
    const staked = est({ bytes: 267, staked: 300, free: 0 })
    expect(runFees([staked, staked]).each).toEqual([0, (267 + PAD_BYTES) / 1000])
  })

  it('an empty run costs nothing', () => {
    expect(runFees([])).toEqual({ each: [], total: 0 })
  })
})

describe('sendAllAmount', () => {
  it('after a token transfer the free bandwidth left (255) is short: the fee of the real, longer tx is kept back', () => {
    // estimated with a 1-sun amount: 264 bytes. The real 5 TRX transfer is 3 bytes longer and burns 0.267 TRX
    const e = est({ bytes: 264, free: 255 })
    const amount = sendAllAmount(5.3, e)
    expect(5.3 - amount).toBeGreaterThanOrEqual(0.267)
    expect(amount).toBeCloseTo(5.3 - (264 + PAD_BYTES) / 1000)
  })

  it('a tx that only just fits the free bandwidth is priced as burned (the real one may be a few bytes longer)', () => {
    // 266 free, estimate 264 bytes: unpadded this would be free and send the whole balance
    const amount = sendAllAmount(2, est({ bytes: 264, free: 266 }))
    expect(amount).toBeLessThan(2 - 0.267)
  })

  it('with plenty of free bandwidth the whole balance goes; nothing left after the fee is 0', () => {
    expect(sendAllAmount(12.5, est({ bytes: 264, free: 600 }))).toBe(12.5)
    expect(sendAllAmount(0.2, est({ bytes: 264, free: 0 }))).toBe(0)
  })
})

describe('sendAllAmount with the probe amount', () => {
  it('pads by the varint growth from the probe to the balance, plus one byte', () => {
    // probe 1 sun (1 byte), balance 5.3 TRX = 5,300,000 sun (4 bytes): 3 bytes + 1
    expect(varintLen(1)).toBe(1)
    expect(varintLen(127)).toBe(1)
    expect(varintLen(128)).toBe(2)
    expect(varintLen(5_300_000)).toBe(4)
    const amount = sendAllAmount(5.3, est({ bytes: 264, free: 255 }), 0.000001)
    expect(amount).toBeCloseTo(5.3 - 0.268)
  })

  it('a probe close to the balance leaves at most one byte of dust', () => {
    // probe 4.1 TRX, balance 5.3 TRX: same varint size
    expect(sendAllAmount(5.3, est({ bytes: 267, free: 255 }), 4.1)).toBeCloseTo(5.3 - 0.268)
  })
})
