/**
 * Vote reward model (pure; ADR 0012). Estimates what a voter earns per SR from the chain parameters, the SR's votes
 * and its brokerage, and suggests a vote split. Always an estimate: missed blocks, rank changes and brokerage
 * changes are not modelled.
 */
import { runSync, type Steps } from './chunked'

export interface RewardParams {
  /** TRX per block for the producing SR (getWitnessPayPerBlock) */
  blockRewardTrx: number
  /** TRX per block shared by the top `voteRankers` (getWitness127PayPerBlock) */
  voteRewardTrx: number
  blocksPerDay: number
  /** SRs that produce blocks (27) */
  activeSRs: number
  /** candidates that share the vote reward (127) */
  voteRankers: number
  /** true when a chain parameter was missing and a default was used */
  defaults?: boolean
}

export interface SrInput {
  address: string
  name: string
  votes: number
  /** share the SR keeps, 0..1; undefined = not fetched */
  brokerage?: number
}

export interface RankedSr extends SrInput {
  rank: number
}

export interface SrRewards {
  srs: RankedSr[]
  params: RewardParams
  fetchedAt: number
}

export const DEFAULT_BROKERAGE = 0.2

/** 28800 three-second slots a day, minus 2 skipped slots per maintenance period. */
export function blocksPerDay(maintenanceMs: number): number {
  const periods = maintenanceMs > 0 ? 86_400_000 / maintenanceMs : 4
  return 28_800 - 2 * periods
}

export function defaultParams(): RewardParams {
  return { blockRewardTrx: 8, voteRewardTrx: 128, blocksPerDay: blocksPerDay(21_600_000), activeSRs: 27, voteRankers: 127, defaults: true }
}

/** Chain parameter list (`[{key, value}]`, sun / ms) to model parameters. */
export function paramsFromChain(chain: { key: string; value?: number }[]): RewardParams {
  const get = (k: string) => chain.find((c) => c.key === k)?.value
  const block = get('getWitnessPayPerBlock')
  const vote = get('getWitness127PayPerBlock')
  const maint = get('getMaintenanceTimeInterval')
  if (!block || !vote || !maint) {
    const d = defaultParams()
    return {
      ...d,
      blockRewardTrx: block ? block / 1e6 : d.blockRewardTrx,
      voteRewardTrx: vote ? vote / 1e6 : d.voteRewardTrx,
      blocksPerDay: maint ? blocksPerDay(maint) : d.blocksPerDay
    }
  }
  return { blockRewardTrx: block / 1e6, voteRewardTrx: vote / 1e6, blocksPerDay: blocksPerDay(maint), activeSRs: 27, voteRankers: 127 }
}

export function rankSRs(srs: SrInput[]): RankedSr[] {
  return srs
    .map((s, i) => ({ s, i }))
    .sort((a, b) => b.s.votes - a.s.votes || a.i - b.i)
    .map(({ s }, i) => ({ ...s, rank: i + 1 }))
}

/** The list with `mine` (address -> votes) subtracted: the baseline without the user's own votes. */
export function withoutVotes(srs: SrInput[], mine: Record<string, number>): SrInput[] {
  return srs.map((s) => ({ ...s, votes: Math.max(0, s.votes - (mine[s.address] ?? 0)) }))
}

/**
 * Exact daily reward (TRX) of `alloc` (address -> votes added on top of `srs`). The votes are added, the list is
 * re-ranked, so own votes change the SR's total, the top-127 total and may move an SR across the 27 / 127 limits.
 * An unknown brokerage counts as the 20 % default.
 */
export function evaluate(params: RewardParams, srs: SrInput[], alloc: Record<string, number>): number {
  let total = 0
  for (const v of Object.values(evaluateBySr(params, srs, alloc))) total += v
  return total
}

/** `evaluate` split per SR of `alloc`: address -> TRX / day (0 for an SR outside the top `voteRankers`). */
export function evaluateBySr(params: RewardParams, srs: SrInput[], alloc: Record<string, number>): Record<string, number> {
  const withAlloc = srs.map((s) => ({ ...s, votes: s.votes + (alloc[s.address] ?? 0) }))
  const ranked = rankSRs(withAlloc)
  const top = ranked.slice(0, params.voteRankers)
  const v127 = top.reduce((s, r) => s + r.votes, 0)
  const pv = params.voteRewardTrx * params.blocksPerDay
  const pb = (params.blockRewardTrx * params.blocksPerDay) / params.activeSRs
  const out: Record<string, number> = {}
  for (const r of ranked) {
    const x = alloc[r.address] ?? 0
    if (x <= 0) continue
    if (r.rank > params.voteRankers || r.votes <= 0) {
      out[r.address] = 0
      continue
    }
    const keep = 1 - (r.brokerage ?? DEFAULT_BROKERAGE)
    let perVote = v127 > 0 ? pv / v127 : 0
    if (r.rank <= params.activeSRs) perVote += pb / r.votes
    out[r.address] = x * keep * perVote
  }
  return out
}

export type IncomePeriod = 'day' | 'week' | 'month' | 'year'
/** days per period (a month is 1/12 of a year) */
export const PERIOD_DAYS: Record<IncomePeriod, number> = { day: 1, week: 7, month: 365 / 12, year: 365 }

export interface IncomeEstimate {
  /** TRX / day of the votes on chain now */
  currentDaily: number
  /** TRX / day of `planned` (the vote form); same baseline, so the two compare directly */
  plannedDaily: number
  /** planned, per SR: address -> TRX / day */
  plannedBySr: Record<string, number>
  /** votes of `planned` on SRs whose brokerage is unknown (counted with the 20 % default) */
  assumedBrokerage: number
}

/**
 * Daily voting income of the current votes and of a planned vote set. Both are evaluated on the SR list without the
 * account's current votes (a vote tx replaces them), so planned = current gives the same number.
 */
export function incomeEstimate(
  params: RewardParams,
  srs: SrInput[],
  current: Record<string, number>,
  planned: Record<string, number>
): IncomeEstimate {
  const base = withoutVotes(srs, current)
  const plannedBySr = evaluateBySr(params, base, planned)
  let plannedDaily = 0
  for (const v of Object.values(plannedBySr)) plannedDaily += v
  const known = new Map(srs.map((s) => [s.address, s.brokerage]))
  let assumedBrokerage = 0
  for (const [a, v] of Object.entries(planned)) if (v > 0 && known.get(a) === undefined) assumedBrokerage += v
  return { currentDaily: evaluate(params, base, current), plannedDaily, plannedBySr, assumedBrokerage }
}

/** Estimated APR (fraction, 0.04 = 4 %) of one more vote for `address`; undefined when the brokerage is unknown. */
export function aprFor(params: RewardParams, srs: SrInput[], address: string): number | undefined {
  const sr = srs.find((s) => s.address === address)
  if (!sr || sr.brokerage === undefined) return undefined
  return evaluate(params, srs, { [address]: 1 }) * 365
}

export interface OptimizeOptions {
  /** total tron power (votes) */
  power: number
  maxSRs: number
  /** max share of `power` per SR, 0..1 */
  maxShare: number
  /** keep the current votes and place only the unused power */
  keepCurrent: boolean
  /** current votes: address -> count */
  current: Record<string, number>
}

export interface OptimizeResult {
  /** complete new vote set (includes kept votes) */
  allocation: Record<string, number>
  /** TRX / day with the suggested split */
  suggestedDaily: number
  /** TRX / day with the current split */
  currentDaily: number
  /** votes that could not be placed (cap / N too tight) */
  unallocated: number
}

export function optimize(params: RewardParams, srs: SrInput[], o: OptimizeOptions): OptimizeResult {
  return runSync(optimizeSteps(params, srs, o))
}

/**
 * `optimize` in slices (chunked.ts): yields after every greedy round. A round re-ranks the SR list once per candidate,
 * so the whole run took ~1 s in the main process (insights advice, W45); it also yields every 8 candidates (W50).
 */
export function* optimizeSteps(params: RewardParams, srs: SrInput[], o: OptimizeOptions): Steps<OptimizeResult> {
  const current = Object.fromEntries(Object.entries(o.current).filter(([, v]) => v > 0))
  const base = withoutVotes(srs, current)
  const currentDaily = evaluate(params, base, current)
  const alloc: Record<string, number> = o.keepCurrent ? { ...current } : {}
  const used = Object.values(alloc).reduce((s, v) => s + v, 0)
  let budget = Math.max(0, Math.floor(o.power) - used)
  const cap = Math.max(1, Math.floor(o.maxShare * o.power))
  const maxSRs = Math.max(1, Math.floor(o.maxSRs))
  const candidates = srs.filter((s) => s.brokerage !== undefined).map((s) => s.address)
  const step = Math.max(1, Math.ceil(budget / 300))
  let cur = evaluate(params, base, alloc)

  while (budget > 0) {
    const have = Object.keys(alloc).filter((a) => alloc[a] > 0)
    let best: string | undefined
    let bestVal = -Infinity
    let bestAdd = 0
    let tried = 0
    for (const a of candidates) {
      // W50: a whole round still took 15-30 ms in the main process (one ranking per candidate): yield within it too
      if (++tried % 8 === 0) yield
      const room = cap - (alloc[a] ?? 0)
      if (room <= 0) continue
      if (!have.includes(a) && have.length >= maxSRs) continue
      const add = Math.min(step, budget, room)
      const val = evaluate(params, base, { ...alloc, [a]: (alloc[a] ?? 0) + add })
      if ((val - cur) / add > bestVal) {
        bestVal = (val - cur) / add
        best = a
        bestAdd = add
      }
    }
    if (!best) break
    alloc[best] = (alloc[best] ?? 0) + bestAdd
    budget -= bestAdd
    cur = evaluate(params, base, alloc)
    yield
  }
  const allocation = Object.fromEntries(Object.entries(alloc).filter(([, v]) => v > 0))
  return { allocation, suggestedDaily: evaluate(params, base, allocation), currentDaily, unallocated: budget }
}

export interface VoteAdviceInput {
  power: number
  current: Record<string, number>
  rewards: SrRewards
}

export const ADVICE_MIN_GAIN = 0.15
export const ADVICE_MIN_DAILY = 0.5

/** Advisor rule: the current split earns notably less than the optimizer's default suggestion. */
export function voteAdvice(i: VoteAdviceInput): { currentDaily: number; suggestedDaily: number } | undefined {
  return runSync(voteAdviceSteps(i))
}

/** `voteAdvice` in slices (see optimizeSteps). */
export function* voteAdviceSteps(i: VoteAdviceInput): Steps<{ currentDaily: number; suggestedDaily: number } | undefined> {
  const voted = Object.values(i.current).reduce((s, v) => s + v, 0)
  if (i.power < 1 || voted <= 0) return undefined
  const r = yield* optimizeSteps(i.rewards.params, i.rewards.srs, { power: i.power, maxSRs: 10, maxShare: 0.25, keepCurrent: false, current: i.current })
  const gain = r.suggestedDaily - r.currentDaily
  if (gain < ADVICE_MIN_DAILY || r.suggestedDaily < r.currentDaily * (1 + ADVICE_MIN_GAIN)) return undefined
  return { currentDaily: r.currentDaily, suggestedDaily: r.suggestedDaily }
}
