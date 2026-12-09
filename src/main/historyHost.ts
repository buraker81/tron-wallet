/**
 * Main-process side of the history engine (ADR 0047): the inputs pushed to the engine process and the requests it
 * asks the main process to make. Every provider request of the engine is made here, through the same per-host
 * rate-limit queue (ratelimit.ts), request cache and counters as the rest of the app, with the node's API key, which
 * never leaves this process. `localHost()` wires the same functions straight into an in-process engine (benchmarks).
 */
import { BrowserWindow } from 'electron'
import { getNetwork, tw } from './client'
import { cachePath } from './cacheFile'
import { listKeys } from './key'
import { contactsFor } from './contacts'
import { tokensFor } from './tokens'
import { NETWORKS } from './networks'
import { blacklistHits, checkSenders, knownBlacklisted } from './intel'
import { balanceHistory, fetchPageText, type Feed } from './history'
import { recordSaved } from './requestStats'
import { buildLabels } from '../shared/labels'
import type { EngineInputs } from '../shared/historyInputs'
import type { EngineHost } from './historyEngine'
import type { BalanceHistory, NetworkId, PublicKey } from '../shared/types'

// ---------- inputs ----------

const readKeys = (): PublicKey[] => {
  try {
    return listKeys()
  } catch {
    return [] // keys unreadable: no labels / own addresses from keys
  }
}

/** Address -> label text for filters and the CSV: own key > contact > watch-only (shared/labels.ts, ADR 0032). */
function labelEntries(network: NetworkId, keys: PublicKey[]): [string, string][] {
  let contacts: { address: string; label: string }[] = []
  try {
    contacts = contactsFor(network)
  } catch {
    // contacts.json unreadable
  }
  return Object.entries(buildLabels({ keys, contacts })).map(([a, l]) => [a, l.text])
}

/**
 * The engine's inputs as of now. `full` adds the parts only queries / syncs use (labels, own addresses, blacklist
 * hits): reading the keys and contacts is skipped for small lookups (live alerts, send safety).
 */
export function gatherInputs(full: boolean): Partial<EngineInputs> {
  const network = getNetwork()
  const tokens: EngineInputs['tokens'] = {}
  for (const n of Object.keys(NETWORKS) as NetworkId[]) tokens[n] = tokensFor(n)
  const out: Partial<EngineInputs> = { network, cachePath: cachePath(), tokens }
  if (full) {
    const keys = readKeys()
    out.labels = { network, entries: labelEntries(network, keys) }
    out.own = keys.filter((k) => k.canSign).map((k) => k.address)
    out.blacklist = blacklistHits()
  }
  return out
}

// ---------- requests made for the engine ----------

/** syncs stopped by the user (`network:address`): the blacklist checks of that sync stop too */
const stopped = new Set<string>()
export const markStopped = (network: string, address: string): void => void stopped.add(`${network}:${address}`)
export const clearStopped = (network: string, address: string): void => void stopped.delete(`${network}:${address}`)

const sameNetwork = (network: string): void => {
  if (network !== getNetwork()) throw new Error('The network changed')
}

/** Requests the engine process may ask for, by name. Arguments are checked: the engine parses data from the network. */
export const hostRequests = {
  async fetchPage(network: string, address: string, feed: Feed, q: { fingerprint?: string; min?: number; max?: number }) {
    sameNetwork(network)
    if (feed !== 'all' && feed !== 'trc20' && feed !== 'usdt') throw new Error('Invalid feed')
    const clean = {
      fingerprint: typeof q?.fingerprint === 'string' ? q.fingerprint : undefined,
      min: typeof q?.min === 'number' ? q.min : undefined,
      max: typeof q?.max === 'number' ? q.max : undefined
    }
    return fetchPageText(String(address), feed, clean)
  },
  async txInfo(network: string, txid: string): Promise<any> {
    if (network !== getNetwork() || !/^[0-9a-fA-F]{64}$/.test(String(txid))) return undefined
    return tw().trx.getTransactionInfo(txid)
  },
  async chainParameters(): Promise<any[]> {
    return tw().trx.getChainParameters()
  },
  async checkSenders(network: string, contract: string, senders: string[], caller: string): Promise<number> {
    if (network !== getNetwork() || !Array.isArray(senders)) return 0
    const key = `${network}:${caller}`
    return checkSenders(String(contract), senders.map(String), String(caller), () => stopped.has(key))
  },
  async balanceHistory(network: string, address: string, days: number): Promise<BalanceHistory> {
    sameNetwork(network)
    return balanceHistory(String(address), Number(days))
  }
}
export type HostRequest = keyof typeof hostRequests

/** Forward a sync's progress to the windows (the renderer re-queries now and then while a sync runs). */
export function forwardProgress(p: unknown): void {
  for (const w of BrowserWindow?.getAllWindows?.() ?? []) w.webContents.send('history-progress', p)
}

/** An engine running in this process (benchmarks, equality dumps): host calls go straight to the modules above. */
export function localHost(): EngineHost {
  return {
    network: getNetwork,
    cachePath,
    tokens: (n) => tokensFor(n),
    labels: (n) => new Map(labelEntries(n, readKeys())),
    own: () => new Set(readKeys().filter((k) => k.canSign).map((k) => k.address)),
    knownBlacklisted,
    fetchPage: hostRequests.fetchPage,
    txInfo: hostRequests.txInfo,
    checkSenders: hostRequests.checkSenders,
    balanceHistory: hostRequests.balanceHistory,
    progress: forwardProgress,
    saved: recordSaved
  }
}
