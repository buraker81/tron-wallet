/**
 * Recipient intelligence lookups (docs/decisions/0015-recipient-intel.md):
 *  - TRC20 `isBlackListed(address)` through the configured node (always on, no third party)
 *  - Tronscan account tags and contract facts (mainnet only, only when the user enabled `publicLabels`)
 * Failures never throw: unknown simply means no finding.
 */
import { TronWeb } from 'tronweb'
import { getNetwork } from './client'
import { contractRead } from './contract'
import { checkedFetch, throttled, type Policy } from './ratelimit'
import { tokensFor } from './tokens'
import { parseAccountTags, parseContractInfo, type ContractInfo, type RecipientIntel, type TronscanTags } from '../shared/recipientIntel'
import type { NetworkId } from '../shared/types'

const TRONSCAN = 'https://apilist.tronscanapi.com/api'
const POLICY: Policy = { concurrency: 1, minIntervalMs: 1000 }
const LABEL_TTL_MS = 24 * 3600_000
const BLACKLIST_TTL_MS = 5 * 60_000

let publicLabels = false
export function configureIntel(s: { publicLabels: boolean }): void {
  publicLabels = !!s?.publicLabels
}

type Cached<T> = { at: number; value: T }
const labelCache = new Map<string, Cached<TronscanTags | null>>()
const contractCache = new Map<string, Cached<ContractInfo | null>>()
const blacklistCache = new Map<string, Cached<boolean | 'unsupported'>>()

export function resetIntelCache(): void {
  labelCache.clear()
  contractCache.clear()
  blacklistCache.clear()
}

async function cached<T>(map: Map<string, Cached<T>>, key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = map.get(key)
  if (hit && Date.now() - hit.at < ttl) return hit.value
  const value = await load()
  map.set(key, { at: Date.now(), value })
  return value
}

async function tronscanJson(path: string): Promise<unknown> {
  return throttled('intel:tronscan', POLICY, async () => {
    const res = await checkedFetch(`${TRONSCAN}/${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new Error(`tronscan answered HTTP ${res.status}`)
    return res.json()
  })
}

/** isBlackListed(address) of a TRC20: true / false, 'unsupported' when the token has no such method, null on failure */
export async function blacklistStatus(contract: string, address: string, caller: string): Promise<boolean | 'unsupported' | null> {
  try {
    return await cached(blacklistCache, `${getNetwork()}:${contract}:${address}`, BLACKLIST_TTL_MS, async () => {
      const r = await contractRead(
        { contract, signature: 'isBlackListed(address)', values: [address], callValue: '0', feeLimit: '100' },
        caller,
        'bool'
      )
      if (!r.ok) return 'unsupported' as const
      const v = r.decoded?.[0]?.value
      if (v === 'true') return true
      if (v === 'false') return false
      return 'unsupported' as const
    })
  } catch {
    return null
  }
}

/** Tronscan tags (null = none / failed); only on mainnet with the setting on */
export async function publicTags(address: string): Promise<TronscanTags | null | undefined> {
  if (!publicLabels || getNetwork() !== 'mainnet') return undefined
  try {
    return await cached(labelCache, address, LABEL_TTL_MS, async () => parseAccountTags(await tronscanJson(`account/tag?address=${address}`)))
  } catch {
    return null
  }
}

export async function contractFacts(address: string): Promise<ContractInfo | null | undefined> {
  if (!publicLabels || getNetwork() !== 'mainnet') return undefined
  try {
    return await cached(contractCache, address, LABEL_TTL_MS, async () => parseContractInfo(await tronscanJson(`contract?contract=${address}`)))
  } catch {
    return null
  }
}

/** TRC20 contract + symbol for a token config id or a bare contract address */
function resolveToken(net: NetworkId, token: string | undefined): { contract: string; symbol?: string } | undefined {
  if (!token) return undefined
  const t = tokensFor(net).find((x) => x.id === token)
  if (t) return t.type === 'trc20' ? { contract: t.address, symbol: t.symbol } : undefined
  return TronWeb.isAddress(token) ? { contract: token } : undefined
}

/** Everything the optional checks know about a recipient. */
export async function gatherIntel(from: string, to: string, kind: string, token: string | undefined, isContract: boolean | null): Promise<RecipientIntel> {
  const tk = kind === 'token' ? resolveToken(getNetwork(), token) : undefined
  const [blacklisted, tags, contract] = await Promise.all([
    tk ? blacklistStatus(tk.contract, to, from) : Promise.resolve(undefined),
    publicTags(to),
    isContract ? contractFacts(to) : Promise.resolve(undefined)
  ])
  return { ...(tk ? { blacklisted, symbol: tk.symbol } : {}), tags, contract }
}
