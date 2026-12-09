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
