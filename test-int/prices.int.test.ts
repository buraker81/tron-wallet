// Read-only, network: historical TRX closes from the public price source (ADR 0038). Skips when it is unreachable.
import './setup'
import { describe, expect, it } from 'vitest'
import { fetchTrx, loadPrices } from '../src/main/priceHistory'

describe('historical prices', () => {
  it('TRX close of 2024-03-01 (Binance TRXUSDT) is plausible', async () => {
    let got: Record<string, number> | undefined
    try {
      got = await fetchTrx('2024-03-01', '2024-03-03', { left: 3 })
    } catch (e: any) {
      console.warn('price source unreachable, skipped:', e?.message)
      return
    }
    expect(got['2024-03-01']).toBeCloseTo(0.14148, 5)
    expect(Object.keys(got).sort()).toEqual(['2024-03-01', '2024-03-02', '2024-03-03'])
    for (const v of Object.values(got)) expect(v).toBeGreaterThan(0.05)
  }, 30_000)

  it('mainnet USDT (TRC20, CoinGecko) is about 1 USD for a recent day, looked up by contract only', async () => {
    const day = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10)
    const got = await loadPrices(new Map([['TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', [day]]]))
    if (got.warnings.length) {
      console.warn('price source unreachable, skipped:', got.warnings)
      return
    }
    const usd = got.prices['TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'][day]
    expect(usd).toBeGreaterThan(0.95)
    expect(usd).toBeLessThan(1.05)
  }, 60_000)

  it('loadPrices stores the days: the second call needs no request, today stays empty', async () => {
    const today = new Date().toISOString().slice(0, 10)
    const need = new Map([['trx', ['2024-03-01', '2024-03-02', today]]])
    const first = await loadPrices(need)
    if (first.warnings.length) {
      console.warn('price source unreachable, skipped:', first.warnings)
      return
    }
    expect(first.requests).toBeGreaterThan(0)
    expect(first.prices.trx['2024-03-01']).toBeCloseTo(0.14148, 5)
    expect(first.prices.trx[today]).toBeUndefined()
    const second = await loadPrices(need)
    expect(second.requests).toBe(0)
    expect(second.prices.trx['2024-03-02']).toBeCloseTo(0.1412, 5)
  }, 30_000)
})
