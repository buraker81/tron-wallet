/**
 * Recipient intelligence lookups (docs/decisions/0015-recipient-intel.md):
 *  - TRC20 `isBlackListed(address)` through the configured node (always on, no third party)
 *  - Tronscan account tags and contract facts (mainnet only, only when the user enabled `publicLabels`)
 * Failures never throw: unknown simply means no finding.
 */
import { TronWeb } from 'tronweb'
import { getNetwork } from './client'
import { contractCheck } from './contract'
import { checkedFetch, throttled, type Policy } from './ratelimit'
import { tokensFor } from './tokens'
import { classifyTags, parseAccountTags, parseContractInfo, type ContractInfo, type TagLevel, type RecipientIntel, type TronscanTags } from '../shared/recipientIntel'
import type { NetworkId } from '../shared/types'
import { SENDER_TTL_MS } from '../shared/historyInputs'

const TRONSCAN = 'https://apilist.tronscanapi.com/api'
const POLICY: Policy = { concurrency: 1, minIntervalMs: 1000 }
const LABEL_TTL_MS = 24 * 3600_000
const BLACKLIST_TTL_MS = 5 * 60_000
/** history senders (W18): checked once per day (SENDER_TTL_MS), at most SENDER_BUDGET uncached lookups per sync */
export const SENDER_BUDGET = 50
/** history labels (W18): uncached lookups per request */
export const LABEL_BUDGET = 30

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
export async function blacklistStatus(
  contract: string,
  address: string,
  caller: string,
  ttl = BLACKLIST_TTL_MS
): Promise<boolean | 'unsupported' | null> {
  try {
    return await cached(blacklistCache, `${getNetwork()}:${contract}:${address}`, ttl, async () => {
      const r = await contractCheck(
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

/** Every recent blacklist hit (`network:contract:address` -> time of the check), for the history engine process. */
export function blacklistHits(): [string, number][] {
  const out: [string, number][] = []
  const now = Date.now()
  for (const [k, hit] of blacklistCache) if (hit.value === true && now - hit.at < SENDER_TTL_MS) out.push([k, hit.at])
  return out
}

/** Senders from `addresses` that a recent check found blacklisted on `contract` (cache only, never fetches). */
export function knownBlacklisted(network: string, contract: string, addresses: string[]): string[] {
  const out: string[] = []
  for (const a of addresses) {
    const hit = blacklistCache.get(`${network}:${contract}:${a}`)
    if (hit && hit.value === true && Date.now() - hit.at < SENDER_TTL_MS) out.push(a)
  }
  return out
}

/**
 * Check up to SENDER_BUDGET senders (those without a fresh answer) against the USDT blacklist.
 * Returns how many lookups were made. Stops early when `stop()` says so or the network changed.
 */
export async function checkSenders(contract: string, senders: string[], caller: string, stop: () => boolean): Promise<number> {
  const network = getNetwork()
  let n = 0
  for (const a of senders) {
    if (n >= SENDER_BUDGET || stop() || getNetwork() !== network) break
    const hit = blacklistCache.get(`${network}:${contract}:${a}`)
    if (hit && Date.now() - hit.at < SENDER_TTL_MS) continue
    await blacklistStatus(contract, a, caller, SENDER_TTL_MS)
    n++
  }
  return n
}

/** Tronscan labels for history counterparties: { address: { level, label } } for those with a tag. Budgeted. */
export async function historyLabels(addresses: string[]): Promise<Record<string, { level: TagLevel; label: string }>> {
  const out: Record<string, { level: TagLevel; label: string }> = {}
  if (!publicLabels || getNetwork() !== 'mainnet') return out
  let fetched = 0
  for (const a of [...new Set(addresses)].slice(0, LABEL_BUDGET)) {
    if (!TronWeb.isAddress(a)) continue
    const cachedHit = labelCache.get(a)
    const fresh = !!cachedHit && Date.now() - cachedHit.at < LABEL_TTL_MS
    if (!fresh && fetched >= LABEL_BUDGET) continue
    if (!fresh) fetched++
    const c = classifyTags(await publicTags(a))
    if (c.level !== 'none' && c.label) out[a] = { level: c.level, label: c.label }
  }
  return out
}
