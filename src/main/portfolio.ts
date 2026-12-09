/**
 * Portfolio over time (ADR 0041), mainnet only. Per account: daily TRX balance (Tronscan analysis, cached; this sends
 * the address to Tronscan like history v2), TRC20 balances rebuilt backwards from the current balance and the cached
 * transfers, prices from the token + date price cache (priceHistory.ts, no address). Accounts are summed per asset and
 * the pure series math lives in shared/portfolioHistory.ts. Long loops are sliced so the event loop keeps running.
 */
import { getNetwork } from './client'
import { signableKeys, watchOnlyKeys } from './key'
import { balances } from './tron'
import { balanceHistoryCached, historyAll } from './historyCache'
import { loadPrices } from './priceHistory'
import { getPrices } from './prices'
import { tokensFor } from './tokens'
import { runYielding, type Steps } from '../shared/chunked'
import {
  buildPortfolioSeries,
  lastDays,
  reconstructBalances,
  type BalanceDelta,
  type DayPrices,
  type PortfolioAssetInput
} from '../shared/portfolioHistory'
import type { HistoryItem, PortfolioHistory, PortfolioRange } from '../shared/types'

const TRC20 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const RANGE_DAYS: Record<PortfolioRange, number> = { '30d': 30, '90d': 90, '1y': 365 }
const TTL_MS = 10 * 60_000
const SLICE = 5000

const yieldNow = () => new Promise<void>((r) => setImmediate(r))

const cache = new Map<string, { time: number; value: PortfolioHistory }>()

/** Signed transfers per TRC20 contract (successful only) plus the oldest cached item. Sliced. */
function* deltasByToken(items: HistoryItem[], listed: Set<string>): Steps<{ byToken: Map<string, BalanceDelta[]>; oldest?: number }> {
  const byToken = new Map<string, BalanceDelta[]>()
  let oldest: number | undefined
  for (let i = 0; i < items.length; i++) {
    const x = items[i]
    if (oldest === undefined || x.time < oldest) oldest = x.time
    if (x.tokenContract && x.sign !== 0 && x.result === 'SUCCESS' && x.value !== undefined && TRC20.test(x.tokenContract) && listed.has(x.tokenContract)) {
      let l = byToken.get(x.tokenContract)
      if (!l) byToken.set(x.tokenContract, (l = []))
      l.push({ time: x.time, delta: x.sign * x.value })
    }
    if (i % SLICE === SLICE - 1) yield
  }
  return { byToken, oldest }
}

export async function portfolioHistory(range: PortfolioRange, includeWatch: boolean): Promise<PortfolioHistory> {
  const network = getNetwork()
  if (network !== 'mainnet') throw new Error('The portfolio history needs mainnet: testnet tokens have no market value')
  const keys = [...signableKeys(), ...(includeWatch ? watchOnlyKeys() : [])]
  const addresses = [...new Set(keys.map((k) => k.address))]
  const watchCount = watchOnlyKeys().length
  const cacheKey = `${range}|${includeWatch}|${addresses.slice().sort().join(',')}`
  const hit = cache.get(cacheKey)
  if (hit && Date.now() - hit.time < TTL_MS) return hit.value

  const days = lastDays(RANGE_DAYS[range])
  const rangeStart = Date.parse(`${days[0]}T00:00:00Z`)
  const today = days[days.length - 1]
  const warnings: string[] = []
  const listed = new Set(tokensFor(network).filter((t) => t.type === 'trc20').map((t) => t.address))
  const symbol = new Map(tokensFor(network).map((t) => [t.address, t.symbol]))

  // asset key -> per-day sums over accounts
  const trxSum: Record<string, number> = {}
  const trxSeen: Record<string, number> = {}
  const tokenSum = new Map<string, { amounts: Record<string, number>; approxUntil?: string; notSynced: boolean }>()
  let okAccounts = 0

  for (const address of addresses) {
    try {
      const [bal, daily, hist] = await Promise.all([balances(address), balanceHistoryCached(address, days.length), historyAll(address)])
      okAccounts++
      const trxDays = new Map(daily.points.map((p) => [p.day, p.trx]))
      for (const d of days) {
        const v = trxDays.get(d)
        if (v === undefined) continue
        trxSum[d] = (trxSum[d] ?? 0) + v
        trxSeen[d] = (trxSeen[d] ?? 0) + 1
      }
      const { byToken, oldest } = await runYielding(deltasByToken(hist.items, listed), yieldNow)
      const synced = hist.items.length > 0
      if (!synced) warnings.push(`${address.slice(0, 6)}…${address.slice(-4)}: history not synced, token amounts before today are unknown (open the history tab and sync)`)
      const wanted = new Set<string>()
      for (const t of bal.tokens) if (t.type === 'trc20' && t.balance && t.balance > 0 && TRC20.test(t.address)) wanted.add(t.address)
      for (const [c, l] of byToken) if (l.some((x) => x.time >= rangeStart)) wanted.add(c)
      for (const c of wanted) {
        const current = bal.tokens.find((t) => t.address === c)?.balance ?? 0
        const r = reconstructBalances(current, days, byToken.get(c) ?? [], { complete: hist.complete, oldest })
        const acc = tokenSum.get(c) ?? { amounts: {}, notSynced: false }
        for (const d of days) acc.amounts[d] = (acc.amounts[d] ?? 0) + (r.amounts[d] ?? 0)
        if (r.approxUntil && (!acc.approxUntil || r.approxUntil > acc.approxUntil)) acc.approxUntil = r.approxUntil
        if (!synced) acc.notSynced = true
        tokenSum.set(c, acc)
      }
    } catch (e: any) {
      warnings.push(`${address.slice(0, 6)}…${address.slice(-4)}: ${e?.message ?? e} (left out)`)
    }
  }

  // TRX: a day counts only when every account that loaded has a value for it
  const trxAmounts: Record<string, number> = {}
  for (const d of days) if (trxSeen[d] === okAccounts && okAccounts > 0) trxAmounts[d] = trxSum[d]
  const assets: PortfolioAssetInput[] = [{ key: 'trx', unit: 'TRX', amounts: trxAmounts }]
  for (const [c, a] of tokenSum) assets.push({ key: c, unit: symbol.get(c) ?? c.slice(0, 6), amounts: a.amounts, approxUntil: a.approxUntil, notSynced: a.notSynced })

  const needed = new Map<string, string[]>(assets.map((a) => [a.key, days]))
  const loaded = await loadPrices(needed)
  warnings.push(...loaded.warnings)
  const prices: DayPrices = { ...loaded.prices }

  // the day in progress has no close: use the live price list (token + nothing else), flagged live
  let liveDay: string | undefined
  const live = await getPrices(network).catch(() => undefined)
  if (live && !live.error && !live.stale) {
    for (const a of assets) {
      const p = live.prices[a.key === 'trx' ? '_' : a.key]
      if (p !== undefined) (prices[a.key] ??= {})[today] = p
    }
    liveDay = today
  } else if (live?.error) warnings.push('live prices unavailable: today has no value')

  const series = buildPortfolioSeries(days, assets, prices, { liveDay })
  const value: PortfolioHistory = {
    range,
    accounts: okAccounts,
    includeWatch,
    watchOnlyCount: watchCount,
    series,
    warnings,
    time: Date.now()
  }
  cache.set(cacheKey, { time: Date.now(), value })
  return value
}

/** Forget cached results (tests, after a history clear). */
export function resetPortfolioCache(): void {
  cache.clear()
}
