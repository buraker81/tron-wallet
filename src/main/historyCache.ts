/**
 * History cache, main-process side (ADR 0047): a thin proxy to the history engine, which runs in an Electron utility
 * process (historyWorker.ts -> historyEngine.ts) so that loading, merging, filtering and exporting a large history
 * never blocks the main process (and with it the window). The exported functions keep the signatures the IPC handlers
 * and other main modules used before; each one is a message to the engine process.
 *
 * - Inputs (network, cache path, listed tokens, labels, own addresses, blacklist hits) are gathered here and pushed
 *   before a call, only the parts that changed (historyHost.ts). The engine never sees keys, the vault or node
 *   settings; its provider requests are made here, through the app's per-host rate-limit queues (historyHost.ts).
 * - The engine process is started at app ready and restarted when it dies; calls in flight fail with a message,
 *   later calls wait for the new process. The windows get `history-engine` events ({ state, restarts }), so the
 *   history tab can show that it is reloading.
 */
import { app, BrowserWindow, utilityProcess, type UtilityProcess } from 'electron'
import { join } from 'node:path'
import { RpcPeer, type RpcHandler } from '../shared/rpc'
import { changedParts, type InputPart } from '../shared/historyInputs'
import { getNetwork, onNetworkChange } from './client'
import { clearStopped, forwardProgress, gatherInputs, hostRequests, markStopped } from './historyHost'
import { recordSaved } from './requestStats'
import type { AnomalyParams, AnomalyResult } from '../shared/anomaly'
import type { PriceMap } from '../shared/accounting'
import type { LagStats } from '../shared/diagnostics'
import type { Totals } from '../shared/historyData'
import type {
  BalanceHistory,
  CounterpartyResult,
  CounterpartySort,
  HistoryFeedStatus,
  HistoryItem,
  HistoryQuery,
  HistoryQueryResult,
  HistorySummary
} from '../shared/types'
import type * as Engine from './historyEngine'

export { cachePath } from './cacheFile'

export type EngineState = 'stopped' | 'starting' | 'ready' | 'restarting' | 'failed'

/** more than this many exits within CRASH_WINDOW_MS: stop restarting for FAILED_RETRY_MS */
const MAX_CRASHES = 5
const CRASH_WINDOW_MS = 60_000
const FAILED_RETRY_MS = 30_000

let proc: UtilityProcess | undefined
let peer: RpcPeer | undefined
let state: EngineState = 'stopped'
let restarts = 0
let quitting = false
const crashes: number[] = []
const waiting: { resolve(): void; reject(e: Error): void }[] = []
/** JSON of each input part as last pushed to the current engine process */
let sent: Partial<Record<InputPart, string>> = {}

/** Requests the engine process may make of this process (see historyHost.ts). */
const requestHandlers: Record<string, RpcHandler> = Object.fromEntries(
  Object.entries(hostRequests).map(([name, fn]) => [name, (args: unknown[]) => (fn as (...a: unknown[]) => unknown)(...args)])
)

function notify(): void {
  for (const w of BrowserWindow?.getAllWindows?.() ?? []) w.webContents.send('history-engine', { state, restarts })
}

function setState(s: EngineState): void {
  state = s
  if (s === 'ready') for (const w of waiting.splice(0)) w.resolve()
  if (s === 'failed') for (const w of waiting.splice(0)) w.reject(new Error('The history engine is not available right now; try again in a moment'))
  notify()
}

function spawn(): void {
  if (quitting) return
  setState(state === 'stopped' ? 'starting' : 'restarting')
  sent = {}
  const child = utilityProcess.fork(join(__dirname, 'historyWorker.js'), [], { serviceName: 'tron-wallet history engine', stdio: 'inherit' })
  const p = new RpcPeer(
    (m) => child.postMessage(m),
    requestHandlers,
    (name, payload) => {
      if (name === 'ready') setState('ready')
      else if (name === 'progress') forwardProgress(payload)
      else if (name === 'saved') recordSaved(String(payload))
    }
  )
  child.on('message', (m) => p.receive(m))
  child.on('exit', (code) => {
    if (proc !== child) return
    proc = undefined
    peer = undefined
    p.failAll(new Error('The history engine stopped and is restarting; try again'))
    if (quitting) return
    console.warn(`[history-engine] exited (code ${code}), restarting`)
    restarts++
    const now = Date.now()
    crashes.push(now)
    while (crashes.length && now - crashes[0] > CRASH_WINDOW_MS) crashes.shift()
    if (crashes.length > MAX_CRASHES) {
      setState('failed')
      setTimeout(spawn, FAILED_RETRY_MS)
    } else {
      setState('restarting')
      setTimeout(spawn, 200 * 2 ** (crashes.length - 1))
    }
  })
  proc = child
  peer = p
}

/** Start the engine process (app ready). Idempotent. */
export function startHistoryEngine(): void {
  if (proc || state !== 'stopped') return
  app.on('before-quit', () => {
    quitting = true
  })
  onNetworkChange(() => {
    // a running sync checks the network between pages: tell the engine at once
    if (state === 'ready') push(false)
  })
  spawn()
}

/** Kill the engine process (tests of the restart path; app quit kills it anyway). */
export function killHistoryEngine(): boolean {
  return proc?.kill() ?? false
}

export const historyEngineState = (): { state: EngineState; restarts: number } => ({ state, restarts })

function whenReady(): Promise<void> {
  if (state === 'stopped') startHistoryEngine()
  if (state === 'ready') return Promise.resolve()
  if (state === 'failed') return Promise.reject(new Error('The history engine is not available right now; try again in a moment'))
  return new Promise((resolve, reject) => waiting.push({ resolve, reject }))
}

function push(full: boolean): void {
  const parts = changedParts(gatherInputs(full), sent)
  if (Object.keys(parts).length) peer?.emit('inputs', parts)
}

/**
 * Outside Electron (vitest integration suite, ad-hoc `npx tsx` scripts) there is no utility process: the engine is
 * loaded into this process with its host wired to the main-process modules, as the benchmark does.
 */
const inElectron = !!process.versions.electron && typeof utilityProcess?.fork === 'function'
let local: Promise<Record<string, (...a: unknown[]) => unknown>> | undefined
function localEngine(): Promise<Record<string, (...a: unknown[]) => unknown>> {
  local ??= Promise.all([import('./historyEngine'), import('./historyHost')]).then(([engine, h]) => {
    engine.setHost(h.localHost())
    return engine as unknown as Record<string, (...a: unknown[]) => unknown>
  })
  return local
}

/** Call the engine; `full` pushes the inputs queries need (labels, own addresses, blacklist hits) first. */
async function call<T>(method: string, args: unknown[], full = false, stream = false): Promise<T> {
  if (!inElectron) return (await localEngine())[method](...args) as T
  await whenReady()
  if (!peer) throw new Error('The history engine stopped and is restarting; try again')
  push(full)
  return peer.call<T>(method, args, { stream })
}

// ---------- the history API (same signatures as the in-process engine) ----------

/** Fetch new rows and continue the backfill for every feed. Concurrent calls for the same account share one run. */
export function syncHistory(address: string, opts?: { allReceipts?: boolean }): Promise<HistoryFeedStatus[]> {
  clearStopped(getNetwork(), address)
  return call('syncHistory', opts ? [address, opts] : [address], true)
}

export async function stopHistorySync(address: string): Promise<void> {
  markStopped(getNetwork(), address)
  if (state === 'ready' || !inElectron) await call('stopHistorySync', [address])
}

export const historyAnomalies = (address: string, days: number, params?: Partial<AnomalyParams>): Promise<AnomalyResult> =>
  call('historyAnomalies', [address, days, params], true)

export const historyQuery = (address: string, q: HistoryQuery): Promise<HistoryQueryResult> => call('historyQuery', [address, q], true)

export const historySummary = (address: string, days: number): Promise<HistorySummary | undefined> => call('historySummary', [address, days])

export const clearHistory = (address: string): Promise<void> => {
  markStopped(getNetwork(), address)
  return call('clearHistory', [address])
}

export const balanceHistoryCached = (address: string, days: number): Promise<BalanceHistory> => call('balanceHistoryCached', [address, days])

export const windowTotals = (address: string, days: number): Promise<Totals> => call('windowTotals', [address, days])

export const pastRecipients = (address: string): Promise<{ addresses: string[]; known: boolean }> => call('pastRecipients', [address])

export const recentOutgoing = (address: string, sinceMs: number): Promise<{ items: HistoryItem[]; known: boolean }> =>
  call('recentOutgoing', [address, sinceMs])

export const recentIncoming = (address: string, sinceMs: number): Promise<{ items: HistoryItem[]; known: boolean }> =>
  call('recentIncoming', [address, sinceMs])

export const topCounterparties = (address: string, limit: number): Promise<{ addresses: string[]; known: boolean }> =>
  call('topCounterparties', [address, limit])

export const counterparties = (address: string, q: { days: number; by: CounterpartySort; limit: number }): Promise<CounterpartyResult> =>
  call('counterparties', [address, q])

/** Every cached item of an account. Large: prefer the aggregations below, which run in the engine process. */
export const historyAll = (address: string): Promise<{ items: HistoryItem[]; complete: boolean }> => call('historyAll', [address])

/** CSV of the range + filters; streamed from the engine in pieces. */
export const historyExport = (address: string, q: { days: number; filters: HistoryQuery['filters']; anomaly?: HistoryQuery['anomaly'] }): Promise<string> =>
  call('historyExport', [address, q], true, true)

export const liveContext = (
  address: string
): Promise<{ pastRecipients: string[]; medians: Record<string, { median: number; count: number }>; known: boolean }> => call('liveContext', [address])

export const approvalHistory = (address: string): Promise<{ items: HistoryItem[]; known: boolean }> => call('approvalHistory', [address])

/** Portfolio: per-day token balances of one account (computed in the engine process, see historyEngine.ts). */
export const tokenBalances = (...args: Parameters<typeof Engine.tokenBalances>): ReturnType<typeof Engine.tokenBalances> => call('tokenBalances', args)

/** Accounting export, step 1 (prices needed). */
export const accountingNeeds = (...args: Parameters<typeof Engine.accountingNeeds>): ReturnType<typeof Engine.accountingNeeds> =>
  call('accountingNeeds', args)

/** Accounting export, step 2 (rows, summary, CSV). */
export const accountingBuild = (address: string, prices: PriceMap, range: { from: number; to: number }, csvAt?: string): ReturnType<typeof Engine.accountingBuild> =>
  call('accountingBuild', [address, prices, range, csvAt])

/** Rows and bytes of each loaded index, least recently used first (diagnostics panel; no addresses). */
export const historyIndexInfo = (): Promise<{ rows: number; bytes: number }[]> => call('historyIndexInfo', [])

/** Memory of the loaded history indexes (bench / diagnostics). */
export async function historyIndexStats(): Promise<{ accounts: number; bytes: number }> {
  const info = await historyIndexInfo()
  return { accounts: info.length, bytes: info.reduce((s, x) => s + x.bytes, 0) }
}

export interface EngineDiagnostics {
  state: EngineState
  restarts: number
  lag?: LagStats
  memory?: { heapUsed: number; heapTotal: number; rss: number; arrayBuffers: number }
  index: { rows: number; bytes: number }[]
  uptimeSec?: number
}

/** Clear the engine process's lag samples ("reset counters"). */
export async function engineResetDiagnostics(): Promise<void> {
  if (state === 'ready' && peer) await peer.call('resetDiagnostics', []).catch(() => undefined)
}

/** The engine process's lag, memory and indexes for the diagnostics panel; never waits long for a busy engine. */
export async function engineDiagnostics(timeoutMs = 1500): Promise<EngineDiagnostics> {
  const base = { state, restarts, index: [] }
  if (state !== 'ready' || !peer) return base
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), timeoutMs)))
  try {
    const d = await Promise.race([peer.call<Omit<EngineDiagnostics, 'state' | 'restarts'>>('diagnostics', []), timeout])
    return d ? { ...d, state, restarts } : base
  } catch {
    return base
  } finally {
    clearTimeout(timer)
  }
}
