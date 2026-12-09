/**
 * Portfolio math (pure): USD values of TRX + listed tokens from a price map. A missing price means "no value":
 * the asset is left out of the total and counted as unpriced, never valued at 0 or guessed.
 */
import type { Balances } from './types'

/** Prices keyed by asset id: "_" = TRX, TRC20 contract, TRC10 id. */
export type PriceMap = Record<string, number>

/** Pick `{id: usd}` out of the Tronscan getAssetWithPriceList response, ignoring entries without a usable price. */
export function parsePriceList(json: any): PriceMap {
  const out: PriceMap = {}
  for (const x of Array.isArray(json?.data) ? json.data : []) {
    const price = Number(x?.priceInUsd)
    if (typeof x?.id === 'string' && x.id && Number.isFinite(price) && price > 0) out[x.id] = price
  }
  return out
}

export interface PortfolioValue {
  /** USD value of the TRX balance, undefined without a price */
  trx?: number
  /** USD value per token id (TokenBalance.id), undefined without a price or a balance */
  tokens: Record<string, number | undefined>
  /** sum of everything priced */
  total: number
  /** assets with a balance but no price (not in the total) */
  unpriced: number
  /** TRX locked in stake 2.0 (staked, delegated out, unstaking) and its USD value (not in `total`) */
  stakedTrx: number
  staked?: number
}

/** TRX that belongs to the account but isn't liquid: staked (incl. delegated to others) and unstaking. */
export function lockedTrx(b: Balances): number {
  const frozen = (b.frozen ?? []).reduce((s, f) => s + f.amount, 0)
  const delegated = (b.delegatedOut?.energy ?? 0) + (b.delegatedOut?.bandwidth ?? 0)
  const unstaking = (b.unfreezing ?? []).reduce((s, u) => s + u.amount, 0)
  return frozen + delegated + unstaking
}

/** Liquid balances only (TRX + listed tokens); staked / unstaking TRX is not included. */
export function valueBalances(b: Balances, prices: PriceMap): PortfolioValue {
  const out: PortfolioValue = { tokens: {}, total: 0, unpriced: 0, stakedTrx: lockedTrx(b) }
  const add = (amount: number | null, price: number | undefined): number | undefined => {
    if (amount === null || !(amount > 0)) return undefined
    if (price === undefined) {
      out.unpriced++
      return undefined
    }
    const usd = amount * price
    out.total += usd
    return usd
  }
  out.trx = add(b.trx, prices['_'])
  for (const t of b.tokens ?? []) out.tokens[t.id] = add(t.balance, prices[t.address])
  if (out.stakedTrx > 0 && prices['_'] !== undefined) out.staked = out.stakedTrx * prices['_']
  return out
}

/** Total over several addresses; `unpriced` is the sum of the unpriced assets. */
export function sumValues(list: PortfolioValue[]): { total: number; unpriced: number; staked: number } {
  return list.reduce(
    (s, v) => ({ total: s.total + v.total, unpriced: s.unpriced + v.unpriced, staked: s.staked + (v.staked ?? 0) }),
    { total: 0, unpriced: 0, staked: 0 }
  )
}

/** "$1,234.56"; tiny values keep significant digits instead of rounding to $0.00. */
export function fmtUsd(n: number): string {
  if (n > 0 && n < 0.01) return `$${n.toPrecision(2)}`
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}
