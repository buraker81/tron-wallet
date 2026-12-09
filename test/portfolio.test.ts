import { describe, expect, it } from 'vitest'
import { fmtUsd, parsePriceList, sumValues, valueBalances } from '../src/shared/portfolio'
import type { Balances } from '../src/shared/types'

const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const bal = (trx: number, tokens: Balances['tokens'] = []): Balances =>
  ({ address: 'T', activated: true, trx, usdt: null, tokens }) as unknown as Balances
const tok = (address: string, balance: number | null, symbol = 'X') => ({
  id: `mainnet:trc20:${address}`,
  address,
  symbol,
  type: 'trc20' as const,
  balance
})

describe('parsePriceList', () => {
  it('maps ids to prices and skips unusable entries', () => {
    const json = {
      data: [
        { id: '_', priceInUsd: 0.27 },
        { id: USDT, priceInUsd: '0.9993' },
        { id: 'A', priceInUsd: 0 },
        { id: 'B', priceInUsd: null },
        { id: 'C' },
        { priceInUsd: 1 }
      ]
    }
    expect(parsePriceList(json)).toEqual({ _: 0.27, [USDT]: 0.9993 })
  })

  it('tolerates garbage', () => {
    expect(parsePriceList(undefined)).toEqual({})
    expect(parsePriceList({ data: 'x' })).toEqual({})
  })
})

describe('valueBalances', () => {
  const prices = { _: 0.25, [USDT]: 1 }

  it('values TRX and priced tokens and sums them', () => {
    const v = valueBalances(bal(100, [tok(USDT, 50)]), prices)
    expect(v.trx).toBe(25)
    expect(v.tokens[`mainnet:trc20:${USDT}`]).toBe(50)
    expect(v.total).toBe(75)
    expect(v.unpriced).toBe(0)
  })

  it('leaves unpriced tokens out of the total and counts them', () => {
    const v = valueBalances(bal(0, [tok('TNOPRICE', 1000), tok(USDT, 2)]), prices)
    expect(v.total).toBe(2)
    expect(v.unpriced).toBe(1)
    expect(v.tokens['mainnet:trc20:TNOPRICE']).toBeUndefined()
  })

  it('ignores zero and unreadable balances, and a missing TRX price', () => {
    const v = valueBalances(bal(5, [tok(USDT, 0), tok('TX', null)]), {})
    expect(v.total).toBe(0)
    expect(v.unpriced).toBe(1)
    expect(v.trx).toBeUndefined()
  })

  it('sumValues adds totals and unpriced counts', () => {
    const a = valueBalances(bal(100), prices)
    const b = valueBalances(bal(0, [tok('TNOPRICE', 3)]), prices)
    expect(sumValues([a, b])).toEqual({ total: 25, unpriced: 1, staked: 0 })
  })
})

describe('fmtUsd', () => {
  it('formats normal and tiny values', () => {
    expect(fmtUsd(1234.5)).toBe('$1,234.50')
    expect(fmtUsd(0)).toBe('$0.00')
    expect(fmtUsd(0.00123)).toBe('$0.0012')
  })
})

describe('staked value', () => {
  it('values staked + delegated + unstaking TRX separately from the liquid total', async () => {
    const { valueBalances, lockedTrx } = await import('../src/shared/portfolio')
    const b: any = {
      trx: 100, tokens: [], frozen: [{ type: 'ENERGY', amount: 50 }], unfreezing: [{ amount: 10, expireAt: 0 }],
      delegatedOut: { energy: 20, bandwidth: 0 }
    }
    expect(lockedTrx(b)).toBe(80)
    const v = valueBalances(b, { _: 0.5 })
    expect(v.total).toBe(50)
    expect(v.staked).toBe(40)
  })
})
