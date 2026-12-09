/**
 * Optimization advisor (pure): turns the account state + the last 30 days of fees into concrete suggestions,
 * each with an estimated saving when there is one. Inputs are gathered in the main process (src/main/insights.ts).
 */
import type { Totals } from './historyData'
import type { Balances, DelegationInfo, RewardInfo } from './types'

export interface ResourcePrices {
  /** sun burned per energy unit (getEnergyFee) */
  energySun: number
  /** sun burned per bandwidth byte (getTransactionFee) */
  bandwidthSun: number
  /** energy per day for 1 staked TRX (TotalEnergyLimit / TotalEnergyWeight) */
  energyPerTrx: number
  /** bandwidth per day for 1 staked TRX (TotalNetLimit / TotalNetWeight) */
  bandwidthPerTrx: number
}

export interface AdvisorInput {
  balances: Balances
  rewards?: RewardInfo
  delegation?: DelegationInfo
  /** totals of the window (fees this address paid) */
  window: Totals
  windowDays: number
  prices: ResourcePrices
  now?: number
}

export type SuggestionKind = 'save' | 'action' | 'warn' | 'info'

export interface Suggestion {
  id: string
  kind: SuggestionKind
  title: string
  detail: string
  /** estimated TRX saved per 30 days */
  saveTrx?: number
  /** tab that does it */
  tab?: 'stake' | 'vote' | 'delegate' | 'send-trx' | 'permissions' | 'rent'
}

const r2 = (n: number) => Math.round(n * 100) / 100
const n0 = (n: number) => Math.round(n).toLocaleString('en-US')

export function advise(i: AdvisorInput): Suggestion[] {
  const out: Suggestion[] = []
  const b = i.balances
  const now = i.now ?? Date.now()
  const per30 = 30 / Math.max(1, i.windowDays)
  const w = i.window

  if (!b.activated) {
    out.push({
      id: 'inactive',
      kind: 'info',
      title: 'account not activated',
      detail: 'the first incoming TRX transfer (or AccountCreate) activates it; the sender pays 1.1 TRX for that'
    })
    return out
  }

  // energy burned → stake for energy instead
  const energyBurn = w.fees.energy * per30
  if (energyBurn >= 1 && i.prices.energySun > 0 && i.prices.energyPerTrx > 0) {
    const energyPerDay = (w.fees.energy * 1e6) / i.prices.energySun / Math.max(1, i.windowDays)
    const stake = Math.ceil(energyPerDay / i.prices.energyPerTrx)
    const can = b.trx >= stake
    out.push({
      id: 'stake-energy',
      kind: 'save',
      title: `stake ~${n0(stake)} trx for energy`,
      detail:
        `you burned ${r2(w.fees.energy)} trx for energy in ${i.windowDays} days (~${n0(energyPerDay)} energy/day). ` +
        `${n0(stake)} trx staked for energy gives that much daily. ` +
        (can ? 'the trx stays yours (14-day unstake).' : `balance is ${r2(b.trx)} trx: stake what you can, or rent / get energy delegated.`),
      saveTrx: r2(energyBurn),
      tab: 'stake'
    })
  }

  // bandwidth burned → stake for bandwidth (600 free per day first)
  const bwBurn = w.fees.bandwidth * per30
  if (bwBurn >= 1 && i.prices.bandwidthSun > 0 && i.prices.bandwidthPerTrx > 0) {
    const bytesPerDay = (w.fees.bandwidth * 1e6) / i.prices.bandwidthSun / Math.max(1, i.windowDays)
    const stake = Math.ceil(bytesPerDay / i.prices.bandwidthPerTrx)
    out.push({
      id: 'stake-bandwidth',
      kind: 'save',
      title: `stake ~${n0(stake)} trx for bandwidth`,
      detail: `${r2(w.fees.bandwidth)} trx burned for bandwidth in ${i.windowDays} days (~${n0(bytesPerDay)} bytes/day beyond the 600 free).`,
      saveTrx: r2(bwBurn),
      tab: 'stake'
    })
  }

  const claimable = i.rewards?.claimable ?? 0
  if (claimable >= 0.000001) {
    const ready = !i.rewards?.nextClaim || i.rewards.nextClaim <= now
    out.push({
      id: 'claim',
      kind: 'action',
      title: `claim ${r2(claimable)} trx voting rewards`,
      detail: ready ? 'rewards can be claimed now (once every 24 h).' : 'claimable after the 24 h claim interval.',
      tab: 'vote'
    })
  }

  const withdrawable = b.unfreezing.filter((u) => u.expireAt <= now).reduce((s, u) => s + u.amount, 0)
  if (withdrawable > 0) {
    out.push({
      id: 'withdraw',
      kind: 'action',
      title: `withdraw ${r2(withdrawable)} unstaked trx`,
      detail: 'the 14-day wait is over; the trx is not in your balance until you withdraw it.',
      tab: 'stake'
    })
  }

  const voted = b.votes.reduce((s, v) => s + v.count, 0)
  const unused = Math.floor(b.tronPower - voted)
  if (unused >= 1) {
    out.push({
      id: 'votes',
      kind: 'action',
      title: `${n0(unused)} unused votes`,
      detail: 'staked trx gives tron power; votes for a super representative earn rewards and cost nothing to keep.',
      tab: 'vote'
    })
  }

  // staked energy that is mostly idle
  const stakedEnergy = b.frozen.filter((f) => f.type === 'ENERGY').reduce((s, f) => s + f.amount, 0)
  const usedEnergyPerDay = w.energy / Math.max(1, i.windowDays)
  if (stakedEnergy >= 100 && b.energy.limit > 0 && usedEnergyPerDay < b.energy.limit * 0.1) {
    out.push({
      id: 'idle-energy',
      kind: 'info',
      title: 'staked energy mostly unused',
      detail: `you use ~${n0(usedEnergyPerDay)} of ${n0(b.energy.limit)} energy per day. delegate it to another address you use, or unstake the excess.`,
      tab: 'delegate'
    })
  }

  if (w.accountsCreated >= 3) {
    out.push({
      id: 'activations',
      kind: 'info',
      title: `${w.accountsCreated} accounts activated by you`,
      detail: `each send to a new address burns 1.1 trx (${r2(w.fees.activation)} trx in ${i.windowDays} days). USDT to an address with no USDT costs ~2× energy (about 130k vs 65k).`
    })
  }

  if (w.fees.memo > 0) {
    out.push({
      id: 'memo',
      kind: 'save',
      title: 'memos cost 1 trx each',
      detail: `${r2(w.fees.memo)} trx spent on tx notes in ${i.windowDays} days. leave the note empty when it isn't needed.`,
      saveTrx: r2(w.fees.memo * per30)
    })
  }

  if (w.fees.multisig > 0) {
    out.push({
      id: 'multisig',
      kind: 'info',
      title: 'multi-signature fee',
      detail: `${r2(w.fees.multisig)} trx in ${i.windowDays} days (1 trx per tx with more than one signature). a threshold-1 permission for routine sends avoids it.`
    })
  }

  if (w.failed > 0 && w.fee > 0) {
    out.push({
      id: 'failed',
      kind: 'warn',
      title: `${w.failed} failed txs`,
      detail: 'failed contract calls still burn energy. check the fee estimate (it simulates the call) before sending.'
    })
  }

  // runway: TRX balance vs the fees burned per day
  const perDay = w.fee / Math.max(1, i.windowDays)
  if (perDay > 0 && b.trx < perDay * 7) {
    out.push({
      id: 'runway',
      kind: 'warn',
      title: 'low trx for fees',
      detail: `${r2(b.trx)} trx left, you burn ~${r2(perDay)} trx/day: less than a week of fees.`,
      tab: 'send-trx'
    })
  }

  const locked = (i.delegation?.out ?? []).filter((d) => d.lockedUntil && d.lockedUntil > now).length
  const reclaimable = (i.delegation?.out ?? []).filter((d) => !d.lockedUntil || d.lockedUntil <= now)
  if (reclaimable.length && w.fees.energy + w.fees.bandwidth > 0) {
    out.push({
      id: 'reclaim',
      kind: 'info',
      title: `${reclaimable.length} delegations can be reclaimed`,
      detail: `you burn trx for resources while delegating to others${locked ? ` (${locked} more are still locked)` : ''}.`,
      tab: 'delegate'
    })
  }

  const order: Record<SuggestionKind, number> = { warn: 0, action: 1, save: 2, info: 3 }
  return out.sort((a, b) => order[a.kind] - order[b.kind] || (b.saveTrx ?? 0) - (a.saveTrx ?? 0))
}
