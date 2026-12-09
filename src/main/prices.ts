/**
 * USD prices of TRX and listed tokens (mainnet only) from the public Tronscan price list, no key:
 *   GET https://apilist.tronscanapi.com/api/getAssetWithPriceList  ->  { data: [{ id, abbr, type, priceInUsd }] }
 * `id` is "_" for TRX, the contract for TRC20, the token id for TRC10. One call covers every asset (edge cached
 * ~2 min server side), cached here for 5 min. Own queue key so it never competes with the TronGrid host queue.
 * A missing price means "no value": nothing is guessed or defaulted to 0. See docs/decisions/0006-*.md.
 */
import { getNetwork } from './client'
import { checkedFetch, throttled, type Policy } from './ratelimit'
import { rememberPrices } from './stateCache'
import { parsePriceList } from '../shared/portfolio'
import type { NetworkId, PriceResult } from '../shared/types'

export const PRICE_URL = 'https://apilist.tronscanapi.com/api/getAssetWithPriceList'
const TTL_MS = 5 * 60_000
const DROP_STALE_MS = 60 * 60_000
const POLICY: Policy = { concurrency: 1, minIntervalMs: 1000 }

let cache: { time: number; prices: Record<string, number> } | undefined
let inflight: Promise<PriceResult> | undefined

async function fetchPrices(): Promise<Record<string, number>> {
  return throttled('price:tronscan', POLICY, async () => {
    const res = await checkedFetch(PRICE_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) throw new Error(`price source answered HTTP ${res.status}`)
    const prices = parsePriceList(await res.json())
    if (!Object.keys(prices).length) throw new Error('price source returned no prices')
    return prices
  })
}

async function mainnetPrices(): Promise<PriceResult> {
  if (cache && Date.now() - cache.time < TTL_MS) return { network: 'mainnet', prices: cache.prices, time: cache.time }
  inflight ??= fetchPrices()
    .then((prices): PriceResult => {
      cache = { time: Date.now(), prices }
      rememberPrices('mainnet', prices)
      return { network: 'mainnet', prices, time: cache.time }
    })
    .catch((e: any): PriceResult => {
      const error = e?.message ?? String(e)
      if (cache && Date.now() - cache.time < DROP_STALE_MS) {
        return { network: 'mainnet', prices: cache.prices, time: cache.time, stale: true, error }
      }
      cache = undefined
      return { network: 'mainnet', prices: {}, error }
    })
    .finally(() => {
      inflight = undefined
    })
  return inflight
}

/** Prices for the current network: testnet tokens have no market value. */
export async function getPrices(network: NetworkId = getNetwork()): Promise<PriceResult> {
  if (network !== 'mainnet') return { network, prices: {}, unsupported: true }
  return mainnetPrices()
}

/** Forget the cache (tests). */
export function resetPriceCache(): void {
  cache = undefined
  inflight = undefined
}
