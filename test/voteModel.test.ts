import { describe, expect, it } from 'vitest'
import {
  aprFor, blocksPerDay, evaluate, evaluateBySr, incomeEstimate, PERIOD_DAYS, optimize, optimizeSteps, paramsFromChain, rankSRs, voteAdvice, withoutVotes,
  type RewardParams, type SrInput
} from '../src/shared/voteModel'

const P: RewardParams = { blockRewardTrx: 8, voteRewardTrx: 128, blocksPerDay: 28_792, activeSRs: 27, voteRankers: 127 }

/** n SRs, votes 1e9 - i*1e6, brokerage 20 % */
const mk = (n: number, brokerage: (i: number) => number | undefined = () => 0.2): SrInput[] =>
  Array.from({ length: n }, (_, i) => ({ address: `A${i}`, name: `sr${i}`, votes: 1_000_000_000 - i * 1_000_000, brokerage: brokerage(i) }))

describe('chain parameters', () => {
  it('blocks per day', () => {
    expect(blocksPerDay(21_600_000)).toBe(28_792)
    expect(blocksPerDay(600_000)).toBe(28_512)
  })
  it('reads sun values and falls back to defaults', () => {
    const p = paramsFromChain([
      { key: 'getWitnessPayPerBlock', value: 8_000_000 },
      { key: 'getWitness127PayPerBlock', value: 128_000_000 },
      { key: 'getMaintenanceTimeInterval', value: 21_600_000 }
    ])
    expect(p).toMatchObject({ blockRewardTrx: 8, voteRewardTrx: 128, blocksPerDay: 28_792 })
    expect(p.defaults).toBeUndefined()
    expect(paramsFromChain([]).defaults).toBe(true)
  })
})

describe('evaluate / aprFor', () => {
  it('matches the documented formula for a rank > 27 SR', () => {
    const srs = mk(130)
    const sr = srs[50]
    const v127 = srs.slice(0, 127).reduce((s, r) => s + r.votes, 0) + 1000
    const expected = 1000 * 0.8 * ((128 * 28_792) / v127)
    expect(evaluate(P, srs, { [sr.address]: 1000 })).toBeCloseTo(expected, 6)
  })
  it('top 27 add the block reward share of the SR', () => {
    const srs = mk(130)
    const v127 = srs.slice(0, 127).reduce((s, r) => s + r.votes, 0) + 1000
    const v = srs[0].votes + 1000
    const expected = 1000 * 0.8 * ((128 * 28_792) / v127 + (8 * 28_792) / 27 / v)
    expect(evaluate(P, srs, { A0: 1000 })).toBeCloseTo(expected, 6)
  })
  it('SR outside the top 127 earns nothing; one that overtakes does', () => {
    const srs = mk(140)
    expect(evaluate(P, srs, { A139: 1000 })).toBe(0)
    const big = srs[126].votes - srs[139].votes + 5_000_000
    expect(evaluate(P, srs, { A139: big })).toBeGreaterThan(0)
  })
  it('apr is per-year per vote; undefined when brokerage unknown', () => {
    const srs = mk(130, (i) => (i === 3 ? undefined : 0.2))
    expect(aprFor(P, srs, 'A3')).toBeUndefined()
    const apr = aprFor(P, srs, 'A60')!
    expect(apr).toBeGreaterThan(0.005)
    expect(apr).toBeLessThan(0.02)
  })
  it('lower brokerage pays more', () => {
    const srs = mk(130, (i) => (i === 60 ? 0 : i === 61 ? 1 : 0.2))
    expect(aprFor(P, srs, 'A60')!).toBeGreaterThan(aprFor(P, srs, 'A62')!)
    expect(aprFor(P, srs, 'A61')!).toBe(0)
  })
  it('own votes dilute the block reward share', () => {
    const srs = mk(130)
    const small = evaluate(P, srs, { A0: 1000 }) / 1000
    const big = evaluate(P, srs, { A0: 500_000_000 }) / 500_000_000
    expect(big).toBeLessThan(small)
  })
})

describe('rank / baseline', () => {
  it('ranks by votes and subtracts own votes', () => {
    const r = rankSRs([{ address: 'a', name: 'a', votes: 1 }, { address: 'b', name: 'b', votes: 5 }])
    expect(r.map((x) => x.rank)).toEqual([1, 2])
    expect(r[0].address).toBe('b')
    expect(withoutVotes(r, { b: 3 })[0].votes).toBe(2)
    expect(withoutVotes(r, { b: 30 })[0].votes).toBe(0)
  })
})

describe('optimize', () => {
  const srs = mk(130, (i) => (i < 60 ? (i === 40 ? 0 : i < 27 ? 0.5 : 0.2) : undefined))
  const base = { power: 10_000, maxSRs: 5, maxShare: 0.4, keepCurrent: false, current: {} as Record<string, number> }

  it('uses the whole budget, honours N and the cap, prefers the low-brokerage SR', () => {
    const r = optimize(P, srs, base)
    const vals = Object.values(r.allocation)
    expect(vals.reduce((s, v) => s + v, 0)).toBe(10_000)
    expect(vals.length).toBeLessThanOrEqual(5)
    expect(Math.max(...vals)).toBeLessThanOrEqual(4000)
    expect(r.allocation.A40).toBe(4000)
    expect(r.unallocated).toBe(0)
  })
  it('only SRs with a known brokerage are candidates', () => {
    const r = optimize(P, srs, base)
    for (const a of Object.keys(r.allocation)) expect(Number(a.slice(1))).toBeLessThan(60)
  })
  it('runs in slices (one greedy round per step) with the same result', () => {
    const g = optimizeSteps(P, srs, base)
    let steps = 0
    let r = g.next()
    while (!r.done) {
      steps++
      r = g.next()
    }
    expect(steps).toBeGreaterThan(10)
    expect(r.value).toEqual(optimize(P, srs, base))
  })
  it('reports what cannot be placed when N * cap is too tight', () => {
    const r = optimize(P, srs, { ...base, maxSRs: 2, maxShare: 0.3 })
    expect(r.unallocated).toBe(4000)
    expect(Object.values(r.allocation).reduce((s, v) => s + v, 0)).toBe(6000)
  })
  it('beats a poor current split and compares like for like', () => {
    const current = { A59: 10_000 }
    const r = optimize(P, srs, { ...base, current })
    expect(r.suggestedDaily).toBeGreaterThan(r.currentDaily)
    expect(r.currentDaily).toBeCloseTo(evaluate(P, withoutVotes(srs, current), current), 9)
  })
  it('keep current: current votes stay, only the unused power is added', () => {
    const current = { A5: 3000 }
    const r = optimize(P, srs, { ...base, current, keepCurrent: true })
    expect(r.allocation.A5).toBeGreaterThanOrEqual(3000)
    expect(Object.values(r.allocation).reduce((s, v) => s + v, 0)).toBe(10_000)
  })
})

describe('voteAdvice', () => {
  const rewards = { srs: rankSRs(mk(130, (i) => (i < 60 ? (i === 40 ? 0 : 0.2) : undefined))), params: P, fetchedAt: 0 }
  it('suggests when the current split is notably worse', () => {
    const a = voteAdvice({ power: 50_000_000, current: { A59: 50_000_000 }, rewards })
    expect(a).toBeDefined()
    expect(a!.suggestedDaily).toBeGreaterThan(a!.currentDaily)
  })
  it('stays quiet without votes, power, or when the gain is tiny', () => {
    expect(voteAdvice({ power: 0, current: {}, rewards })).toBeUndefined()
    expect(voteAdvice({ power: 1000, current: {}, rewards })).toBeUndefined()
    expect(voteAdvice({ power: 100, current: { A59: 100 }, rewards })).toBeUndefined()
  })
})

describe('income estimate', () => {
  it('per-SR split sums to evaluate; SRs past rank 127 earn 0', () => {
    const srs = mk(130)
    const alloc = { A0: 500, A50: 1000, A129: 700 }
    const by = evaluateBySr(P, srs, alloc)
    expect(by.A129).toBe(0)
    expect(by.A0 + by.A50 + by.A129).toBeCloseTo(evaluate(P, srs, alloc), 9)
  })
  it('planned equal to current gives the same income; both on the baseline without own votes', () => {
    const own = { A3: 2000, A60: 3000 }
    // the SR list from the chain already contains the account's votes
    const srs = mk(130).map((s) => ({ ...s, votes: s.votes + ((own as any)[s.address] ?? 0) }))
    const e = incomeEstimate(P, srs, own, own)
    expect(e.plannedDaily).toBeCloseTo(e.currentDaily, 9)
    expect(e.currentDaily).toBeCloseTo(evaluate(P, mk(130), own), 9)
    expect(Object.keys(e.plannedBySr).sort()).toEqual(['A3', 'A60'])
  })
  it('no votes, no income; unknown brokerage is reported', () => {
    const srs = mk(130, (i) => (i === 5 ? undefined : 0.1))
    expect(incomeEstimate(P, srs, {}, {}).plannedDaily).toBe(0)
    expect(incomeEstimate(P, srs, {}, { A5: 100, A6: 50 }).assumedBrokerage).toBe(100)
  })
  it('periods', () => {
    expect(PERIOD_DAYS.year).toBe(365)
    expect(PERIOD_DAYS.month * 12).toBeCloseTo(365, 9)
  })
})
