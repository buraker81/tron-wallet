/**
 * Insights tab backend: optimization suggestions from the account state, the last 30 days of cached history and the
 * chain's resource prices. The rules themselves are pure (src/shared/advisor.ts).
 */
import { tw } from './client'
import { balances, delegationInfo, rewardInfo } from './tron'
import { windowTotals } from './historyCache'
import { advise, type ResourcePrices, type Suggestion } from '../shared/advisor'
import type { AdviceResult } from '../shared/types'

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
  return {
    suggestions: advise({ balances: b, rewards, delegation, window, windowDays: WINDOW_DAYS, prices: pr }),
    windowDays: WINDOW_DAYS,
    window,
    prices: pr
  }
}
