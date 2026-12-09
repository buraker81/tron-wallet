import { describe, expect, it } from 'vitest'
import { dayStart, dayString, parseBinanceKlines, parseCoinGeckoRange, parseCoinId, span } from '../src/shared/priceHistory'

describe('priceHistory', () => {
  it('reads Binance klines: the candle of day D gives the close of D', () => {
    const d = dayStart('2024-03-01')
    const out = parseBinanceKlines([
      [d, '0.14049', '0.1415', '0.13399', '0.14148', '1'],
      [d + 86_400_000, '0.14147', '0.14176', '0.14012', '0.14120', '1'],
      [d + 5, '1', '1', '1', '1'], // not a daily candle
      ['x']
    ])
    expect(out).toEqual({ '2024-03-01': 0.14148, '2024-03-02': 0.1412 })
  })

  it('reads CoinGecko ranges: the midnight point of D+1 is the close of D, hourly and partial points are ignored', () => {
    const d = dayStart('2026-06-02')
    const out = parseCoinGeckoRange({ prices: [[d, 0.9988], [d + 86_400_000, 0.9991], [d + 86_400_000 + 3_600_000, 0.5], [d + 2 * 86_400_000, 0]] })
    expect(out).toEqual({ '2026-06-01': 0.9988, '2026-06-02': 0.9991 })
  })

  it('tolerates garbage', () => {
    expect(parseBinanceKlines({})).toEqual({})
    expect(parseCoinGeckoRange(null)).toEqual({})
    expect(parseCoinId({ id: 'tether' })).toBe('tether')
    expect(parseCoinId({ id: '../x y' })).toBeUndefined()
    expect(parseCoinId({ error: 'not found' })).toBeUndefined()
  })

  it('helpers', () => {
    expect(dayString(dayStart('2025-02-03'))).toBe('2025-02-03')
    expect(span(['2025-01-01', '2025-01-09'])).toEqual({ from: '2025-01-01', to: '2025-01-09' })
    expect(span([])).toBeUndefined()
  })
})
