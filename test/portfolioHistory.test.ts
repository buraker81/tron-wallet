import { describe, expect, it } from 'vitest'
import { buildPortfolioSeries, lastDays, reconstructBalances } from '../src/shared/portfolioHistory'

const D = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']
const t = (day: string, h = 12) => Date.parse(`${day}T00:00:00Z`) + h * 3_600_000

describe('lastDays', () => {
  it('lists UTC days oldest first', () => {
    expect(lastDays(3, Date.parse('2026-12-09T23:00:00Z'))).toEqual(['2026-12-07', '2026-12-08', '2026-12-09'])
  })
})

describe('reconstructBalances', () => {
  it('rewinds transfers from the current balance', () => {
    const r = reconstructBalances(6, D, [{ time: t('2026-12-03'), delta: 10 }, { time: t('2026-12-04'), delta: -4 }], { complete: true })
    expect(r.amounts).toEqual({ '2026-12-01': 0, '2026-12-02': 0, '2026-12-03': 10, '2026-12-04': 6 })
    expect(r.approxUntil).toBeUndefined()
  })
  it('marks days before the oldest cached transfer as approximate', () => {
    const r = reconstructBalances(6, D, [{ time: t('2026-12-03'), delta: 10 }], { complete: false, oldest: t('2026-12-03') })
    expect(r.approxUntil).toBe('2026-12-02')
    expect(r.amounts['2026-12-03']).toBe(6)
  })
  it('without any history every day is approximate', () => {
    expect(reconstructBalances(5, D, [], { complete: false }).approxUntil).toBe('2026-12-04')
  })
})

describe('buildPortfolioSeries', () => {
  const trx = { key: 'trx', unit: 'TRX', amounts: { '2026-12-01': 100, '2026-12-02': 100, '2026-12-03': 200, '2026-12-04': 200 } }
  const usdt = { key: 'TUSDT', unit: 'USDT', amounts: { '2026-12-01': 50, '2026-12-02': 50, '2026-12-03': 50, '2026-12-04': 10 } }
  const prices = {
    trx: { '2026-12-01': 0.1, '2026-12-02': 0.1, '2026-12-03': 0.2, '2026-12-04': 0.2 },
    TUSDT: { '2026-12-01': 1, '2026-12-02': 1, '2026-12-03': 1, '2026-12-04': 1 }
  }
  it('sums value per day and computes change and contributions', () => {
    const s = buildPortfolioSeries(D, [trx, usdt], prices)
    expect(s.points.map((p) => p.total)).toEqual([60, 60, 90, 50])
    expect(s.change).toMatchObject({ from: '2026-12-01', to: '2026-12-04', startUsd: 60, endUsd: 50, abs: -10 })
    expect(s.change!.pct).toBeCloseTo(-1 / 6)
    const rows = Object.fromEntries(s.assets.map((a) => [a.key, a]))
    expect(rows.trx.changeUsd).toBeCloseTo(30)
    expect(rows.TUSDT.changeUsd).toBe(-40)
    expect(rows.trx.share! + rows.TUSDT.share!).toBeCloseTo(1)
  })
  it('leaves a gap for a missing price, no interpolation', () => {
    const p = { ...prices, trx: { ...prices.trx } as Record<string, number> }
    delete p.trx['2026-12-02']
    const s = buildPortfolioSeries(D, [trx, usdt], p)
    expect(s.points[1].total).toBeUndefined()
    expect(s.points[1].gap).toMatch(/TRX price/)
    expect(s.gaps).toBe(1)
    expect(s.points[2].total).toBe(90)
  })
  it('leaves a gap for an unknown amount', () => {
    const a = { ...trx, amounts: { ...trx.amounts } as Record<string, number> }
    delete a.amounts['2026-12-03']
    expect(buildPortfolioSeries(D, [a], prices).points[2].total).toBeUndefined()
  })
  it('excludes an asset with no price at all from the total', () => {
    const scam = { key: 'TSCAM', unit: 'SCAM', amounts: { '2026-12-01': 1e9, '2026-12-02': 1e9, '2026-12-03': 1e9, '2026-12-04': 1e9 } }
    const s = buildPortfolioSeries(D, [trx, scam], prices)
    expect(s.points[0].total).toBe(10)
    expect(s.assets.find((a) => a.key === 'TSCAM')!.unpriced).toBe(true)
  })
  it('ignores a missing price when the amount is zero', () => {
    const z = { key: 'TZ', unit: 'Z', amounts: { '2026-12-01': 0, '2026-12-02': 0, '2026-12-03': 0, '2026-12-04': 0 } }
    const s = buildPortfolioSeries(D, [trx, z], { ...prices, TZ: { '2026-12-04': 1 } })
    expect(s.points[0].total).toBe(10)
  })
  it('flags approximate days and the live day', () => {
    const s = buildPortfolioSeries(D, [trx, { ...usdt, approxUntil: '2026-12-02' }], prices, { liveDay: '2026-12-04' })
    expect(s.approximateDays).toBe(2)
    expect(s.points[3].live).toBe(true)
    expect(s.points[0].live).toBe(false)
  })
})
