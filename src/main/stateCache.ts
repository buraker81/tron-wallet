/**
 * Last-known state store (ADR 0048): balances / resources, the SR list and prices per network, written after every
 * successful read and shown at once on startup, account switch and network switch while the real refresh runs.
 *
 * DISPLAY ONLY. Nothing that signs, estimates, reviews or enforces a policy may import this module (test/stateCache.test.ts
 * checks the sources). The file holds public chain data of the wallet's own addresses; it is git-ignored and may be deleted.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { keysPath, listKeys } from './key'
import type { Balances, NetworkId, SR, StateCacheSlice } from '../shared/types'

export const MAX_ADDRESSES = 200
export const MAX_SRS = 300
export const MAX_PRICES = 500
export const MAX_AGE_MS = 30 * 24 * 3600_000
const VERSION = 1
const NETWORKS: NetworkId[] = ['shasta', 'nile', 'mainnet']

interface FileShape {
  version: number
  networks: Partial<Record<NetworkId, Omit<StateCacheSlice, 'network'>>>
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

export class StateStore {
  private data?: FileShape
  private timer?: NodeJS.Timeout
  private dirty = false

  constructor(
    private path: () => string,
    private opts: { now?: () => number; debounceMs?: number } = {}
  ) {}

  private now = (): number => (this.opts.now ?? Date.now)()

  private load(): FileShape {
    if (this.data) return this.data
    const fresh: FileShape = { version: VERSION, networks: {} }
    try {
      const p = this.path()
      if (existsSync(p)) {
        const raw = JSON.parse(readFileSync(p, 'utf8'))
        if (isObj(raw) && raw.version === VERSION && isObj(raw.networks)) {
          const cutoff = this.now() - MAX_AGE_MS
          for (const n of NETWORKS) {
            const s = raw.networks[n]
            if (!isObj(s)) continue
            const out: Omit<StateCacheSlice, 'network'> = { balances: {} }
            for (const [addr, e] of Object.entries(isObj(s.balances) ? s.balances : {})) {
              if (isObj(e) && typeof e.at === 'number' && e.at > cutoff && isObj(e.value) && e.value.address === addr) {
                out.balances[addr] = { at: e.at, value: e.value as Balances }
              }
            }
            if (isObj(s.srs) && typeof s.srs.at === 'number' && s.srs.at > cutoff && Array.isArray(s.srs.value)) out.srs = { at: s.srs.at, value: s.srs.value }
            if (isObj(s.prices) && typeof s.prices.at === 'number' && s.prices.at > cutoff && isObj(s.prices.value)) out.prices = { at: s.prices.at, value: s.prices.value }
            fresh.networks[n] = out
          }
        }
      }
    } catch {
      /* corrupt or unreadable: start empty */
    }
    return (this.data = fresh)
  }

  private slot(network: NetworkId): Omit<StateCacheSlice, 'network'> {
    const d = this.load()
    return (d.networks[network] ??= { balances: {} })
  }

  /** Current slice for a network (a copy: callers cannot change the store). */
  slice(network: NetworkId): StateCacheSlice {
    return structuredClone({ network, ...this.slot(network) })
  }

  putBalance(network: NetworkId, value: Balances): void {
    const s = this.slot(network)
    s.balances[value.address] = { at: this.now(), value: structuredClone(value) }
    const keys = Object.keys(s.balances)
    if (keys.length > MAX_ADDRESSES) {
      keys.sort((a, b) => s.balances[a].at - s.balances[b].at)
      for (const k of keys.slice(0, keys.length - MAX_ADDRESSES)) delete s.balances[k]
    }
    this.touch()
  }

  putSrs(network: NetworkId, value: SR[]): void {
    this.slot(network).srs = { at: this.now(), value: structuredClone(value.slice(0, MAX_SRS)) }
    this.touch()
  }

  putPrices(network: NetworkId, value: Record<string, number>): void {
    const entries = Object.entries(value).slice(0, MAX_PRICES)
    this.slot(network).prices = { at: this.now(), value: Object.fromEntries(entries) }
    this.touch()
  }

  private touch(): void {
    this.dirty = true
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.flush()
    }, this.opts.debounceMs ?? 2000)
    this.timer.unref?.()
  }

  /** Write now (also called on quit). Failures are ignored: the cache is a convenience. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    if (!this.dirty || !this.data) return
    this.dirty = false
    try {
      const p = this.path()
      mkdirSync(dirname(p), { recursive: true })
      const tmp = `${p}.tmp`
      writeFileSync(tmp, JSON.stringify(this.data))
      renameSync(tmp, p)
    } catch {
      /* ignore */
    }
  }
}

// ---- process singleton ----

/** `state-cache.json` sits next to keys.json. Override with STATE_CACHE_FILE. Public data only. */
export function stateCachePath(): string {
  if (process.env.STATE_CACHE_FILE) return process.env.STATE_CACHE_FILE
  return join(dirname(keysPath()), 'state-cache.json')
}

export const stateStore = new StateStore(stateCachePath)

let known: { at: number; set: Set<string> } | undefined
/** Addresses of this wallet (watch-only included); a typed recipient is never stored. 5 s memo. */
export const isWalletAddress = (address: string, listAddresses?: () => string[]): boolean => {
  const t = Date.now()
  if (!known || t - known.at > 5000 || listAddresses) {
    let list: string[] = []
    try {
      list = listAddresses ? listAddresses() : listKeys().map((k) => k.address)
    } catch {
      /* no keys readable (locked vault, bad file): nothing is stored */
    }
    known = { at: t, set: new Set(list) }
  }
  return known.set.has(address)
}

export function rememberBalance(network: NetworkId, value: Balances): void {
  if (isWalletAddress(value.address)) stateStore.putBalance(network, value)
}
export const rememberSrs = (network: NetworkId, value: SR[]): void => stateStore.putSrs(network, value)
export const rememberPrices = (network: NetworkId, value: Record<string, number>): void => stateStore.putPrices(network, value)
export const stateCacheSlice = (network: NetworkId): StateCacheSlice => stateStore.slice(network)
export const flushStateCache = (): void => stateStore.flush()
