/**
 * Read-request sharing for provider calls (ADR 0043): a request that is already in flight is shared by every
 * caller, and a few read-only endpoints are also served from a short TTL cache. Only the endpoints listed in
 * `TTL_MS` are ever cached; builders (create / trigger smart contract, getnowblock, getsignweight, broadcast) are not.
 *
 * - Errors are never cached.
 * - Results are cloned for every caller (no caller can change what another one sees).
 * - `fresh()` runs a function with the cache bypassed for reads (signing, explicit refresh, contract reads); the
 *   result still refreshes the cache.
 * - Account-level entries (short TTL) are flushed when a transaction is broadcast and when a new block is seen.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { recordSaved } from './requestStats'
import { currentPriority, type Priority } from './ratelimit'

/** One block is 3 s: account state read within that window cannot have changed unless we changed it ourselves. */
export const BLOCK_MS = 3_000
const ACCOUNT_MS = 4_000

/** path (lower case, no leading slash) -> TTL */
const TTL_MS: Record<string, number> = {}
for (const base of ['wallet', 'walletsolidity']) {
  for (const p of [
    'getaccount',
    'getaccountresource',
    'getaccountnet',
    'getreward',
    'getcandelegatedmaxsize',
    'getdelegatedresourceaccountindexv2',
    'getdelegatedresourcev2',
    'triggerconstantcontract',
    'estimateenergy'
  ]) TTL_MS[`${base}/${p}`] = ACCOUNT_MS
  TTL_MS[`${base}/getchainparameters`] = 60_000
  TTL_MS[`${base}/listwitnesses`] = 30_000
  TTL_MS[`${base}/listproposals`] = 30_000
  TTL_MS[`${base}/getbrokerage`] = 3_600_000 // an SR changes its brokerage rarely; srRewards(force) refreshes
  TTL_MS[`${base}/getcontract`] = 30_000
}

const normPath = (path: string): string => path.replace(/^\/+/, '').split('?')[0].toLowerCase()
/** TTL of an endpoint, or undefined when it must never be cached. */
export const ttlFor = (path: string): number | undefined => TTL_MS[normPath(path)]
/** A broadcast changes account state: drop the short-lived entries. */
export const isBroadcast = (path: string): boolean => /broadcast/i.test(path)

interface Entry {
  at: number
  ttl: number
  value?: unknown
  pending?: Promise<unknown>
  /** queue class of the request in flight */
  priority: Priority
}

const RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 }

const bypass = new AsyncLocalStorage<boolean>()
/** Run `fn` with reads bypassing the cache (their results still refresh it). */
export const fresh = <T>(fn: () => Promise<T>): Promise<T> => bypass.run(true, fn)

const clone = <T>(v: T): T => (v !== null && typeof v === 'object' ? structuredClone(v) : v)

export class RequestCache {
  private entries = new Map<string, Entry>()
  constructor(private now: () => number = Date.now) {}

  /** `scope` separates nodes / networks, `path` + `payload` identify the request. */
  async run<T>(scope: string, path: string, payload: unknown, method: string | undefined, fn: () => Promise<T>): Promise<T> {
    const ttl = ttlFor(path)
    if (ttl === undefined) {
      if (isBroadcast(path)) this.flushShort()
      return fn()
    }
    const key = `${scope}|${method ?? ''}|${normPath(path)}|${JSON.stringify(payload ?? null)}`
    const hit = this.entries.get(key)
    if (hit && !bypass.getStore()) {
      // a pending request queued in a lower class must not hold up a higher-class caller (ADR 0048): start its own
      if (hit.pending && RANK[currentPriority()] >= RANK[hit.priority]) {
        recordSaved(path)
        return clone(await (hit.pending as Promise<T>))
      }
      if (!hit.pending && this.now() - hit.at < hit.ttl) {
        recordSaved(path)
        return clone(hit.value as T)
      }
    }
    const entry: Entry = { at: this.now(), ttl, priority: currentPriority() }
    const pending = fn().then(
      (value) => {
        entry.value = value
        entry.at = this.now()
        entry.pending = undefined
        return value
      },
      (err) => {
        if (this.entries.get(key) === entry) this.entries.delete(key)
        throw err
      }
    )
    entry.pending = pending
    this.entries.set(key, entry)
    return clone(await pending)
  }

  /** Drop account-level entries (short TTL), pending ones too: a read started before the change must not be shared. */
  flushShort(): void {
    for (const [k, e] of this.entries) if (e.ttl <= ACCOUNT_MS) this.entries.delete(k)
  }

  clear(): void {
    this.entries.clear()
  }

  get size(): number {
    return this.entries.size
  }
}

export const requestCache = new RequestCache()
/** A new block is known (live mode): account state may have changed. */
export const onNewBlock = (): void => requestCache.flushShort()
