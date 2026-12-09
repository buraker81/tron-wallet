/**
 * Insights tab backend: optimization suggestions from the account state, the last 30 days of cached history and the
 * chain's resource prices. The rules themselves are pure (src/shared/advisor.ts).
 */
import { tw } from './client'
import { balances, delegationInfo, rewardInfo } from './tron'
import { windowTotals } from './historyCache'
import { advise, type ResourcePrices, type Suggestion } from '../shared/advisor'
import type { AdviceResult } from '../shared/types'
import { getPermissions } from './tron'
import { listKeys } from './key'
import { permissionHealth } from '../shared/permissionHealth'
import { srRewards } from './srRewards'
import { voteAdviceSteps } from '../shared/voteModel'
import { runYielding } from '../shared/chunked'
import type { Balances } from '../shared/types'
import { burnedEnergyPerDay, compareEnergy, rentSuggestion, rentalContract } from '../shared/rental'
import { readRates } from './rental'
import { getNetwork } from './client'

const WINDOW_DAYS = 30

async function prices(address: string): Promise<ResourcePrices> {
  const t = tw()
  const [params, res] = await Promise.all([
    t.trx.getChainParameters().catch(() => [] as any[]),
    t.trx.getAccountResources(address).catch(() => ({}) as any)
  ])
  const p = (k: string, d: number) => Number((params as any[]).find((x) => x.key === k)?.value ?? d)
  const r: any = res
  const ratio = (limit: unknown, weight: unknown) => (Number(weight) > 0 ? Number(limit) / Number(weight) : 0)
  return {
    energySun: p('getEnergyFee', 100),
    bandwidthSun: p('getTransactionFee', 1000),
    energyPerTrx: ratio(r.TotalEnergyLimit, r.TotalEnergyWeight),
    bandwidthPerTrx: ratio(r.TotalNetLimit, r.TotalNetWeight)
  }
}

export async function advice(address: string): Promise<AdviceResult> {
  const [b, rewards, delegation, window, pr] = await Promise.all([
    balances(address),
    rewardInfo(address).catch(() => undefined),
    delegationInfo(address).catch(() => undefined),
    windowTotals(address, WINDOW_DAYS),
    prices(address)
  ])
  const suggestions = advise({ balances: b, rewards, delegation, window, windowDays: WINDOW_DAYS, prices: pr })
  suggestions.push(...(await permissionSuggestions(address)))
  suggestions.push(...(await voteSuggestions(b)))
  suggestions.push(...(await rentSuggestions(address, window.fees.energy, pr)))
  return {
    suggestions,
    windowDays: WINDOW_DAYS,
    window,
    prices: pr
  }
}

/** W9: permission health findings (high / medium / low) as suggestions; a failed read adds nothing. */
async function permissionSuggestions(address: string): Promise<Suggestion[]> {
  try {
    const perms = await getPermissions(address)
    return permissionHealth(perms, address, listKeys())
      .filter((f) => f.severity !== 'info')
      .map((f) => ({
        id: `perm-${f.id}`,
        kind: f.severity === 'low' ? ('info' as const) : ('warn' as const),
        title: f.title,
        detail: f.detail,
        tab: 'permissions' as const
      }))
  } catch {
    return []
  }
}

/** W37: renting energy from JustLend is cheaper than burning for the energy burned (mainnet only; a failed read adds nothing). */
async function rentSuggestions(address: string, burnedFeeTrx: number, pr: ResourcePrices): Promise<Suggestion[]> {
  try {
    if (!rentalContract(getNetwork()) || !(burnedFeeTrx > 0)) return []
    const c = compareEnergy({
      energyPerDay: burnedEnergyPerDay(burnedFeeTrx, pr.energySun, WINDOW_DAYS),
      haveEnergy: 0,
      days: 30,
      energySun: pr.energySun,
      energyPerTrx: pr.energyPerTrx,
      rates: await readRates(tw(), address)
    })
    const s = rentSuggestion(c, 30)
    return s ? [{ id: 'rent-energy', kind: 'save', ...s, tab: 'rent' }] : []
  } catch {
    return []
  }
}

/** W12: the current vote split earns notably less than the optimizer's default split (an estimate, ADR 0012). */
async function voteSuggestions(b: Balances): Promise<Suggestion[]> {
  try {
    if (b.votes.length === 0 || b.tronPower < 1) return []
    const rewards = await srRewards()
    // the optimizer runs ~1 s for a full SR list: in slices, so the main process keeps answering (W45)
    const a = await runYielding(
      voteAdviceSteps({ power: b.tronPower, current: Object.fromEntries(b.votes.map((v) => [v.address, v.count])), rewards }),
      () => new Promise<void>((r) => setImmediate(r))
    )
    if (!a) return []
    const f = (n: number) => (Math.round(n * 100) / 100).toLocaleString('en-US')
    return [
      {
        id: 'vote-split',
        kind: 'action',
        title: 'vote split earns less than the optimum',
        detail:
          `estimated ${f(a.currentDaily)} trx/day now vs ${f(a.suggestedDaily)} trx/day with the optimizer's split ` +
          `(10 SRs, max 25 % each). an estimate from chain parameters and brokerage, not a guarantee; a vote replaces all votes.`,
        tab: 'vote'
      }
    ]
  } catch {
    return []
  }
}
