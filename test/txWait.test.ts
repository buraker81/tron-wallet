import { describe, expect, it } from 'vitest'
import { HISTORY_SYNC_DELAYS_MS, receiptPollDelay, touchedAddresses } from '../src/shared/txWait'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TUjAyePMcSGPyeCcsNRjTLxZkYMTF9UyAA'

describe('txWait', () => {
  it('polls every 3 s for 30 s, then every 10 s, and gives up after about 3 minutes', () => {
    const delays: number[] = []
    for (let i = 0; ; i++) {
      const d = receiptPollDelay(i)
      if (d === undefined) break
      delays.push(d)
    }
    expect(delays.slice(0, 10).every((d) => d === 3000)).toBe(true)
    const total = delays.reduce((s, d) => s + d, 0)
    expect(total).toBeGreaterThanOrEqual(150_000)
    expect(total).toBeLessThanOrEqual(200_000)
  })
  it('history syncs within seconds of the block, then once more', () => {
    expect(HISTORY_SYNC_DELAYS_MS[0]).toBeLessThanOrEqual(5_000)
    expect(HISTORY_SYNC_DELAYS_MS).toHaveLength(2)
  })
  it('touched addresses: explicit list wins, else sender + recipient, invalid ones dropped', () => {
    expect(touchedAddresses({ touch: [A, A, B], from: 'x' })).toEqual([A, B])
    expect(touchedAddresses({ from: A, to: B })).toEqual([A, B])
    expect(touchedAddresses({ from: A, to: 'not an address' })).toEqual([A])
    expect(touchedAddresses({})).toEqual([])
  })
})
