/**
 * Entry of the history engine process (ADR 0047): an Electron utility process started by historyCache.ts. It owns
 * the history tables of the SQLite cache and runs every history computation (historyEngine.ts) so the main process
 * never blocks on them. It has no keys, no vault, no node settings: inputs are pushed by the main process (event
 * `inputs`), network requests are asked of the main process (calls `fetchPage`, `txInfo`, ...), results go back as
 * replies. Nothing here logs addresses, keys or request URLs.
 */
import * as engine from './historyEngine'
import { setRowsEnv } from './historyRows'
import { lagStats, resetDiagnostics, startSampler } from './diagnostics'
import { RpcPeer, type RpcHandler, type RpcMessage } from '../shared/rpc'
import { knownBlacklistedIn, type EngineInputs } from '../shared/historyInputs'
import type { NetworkId } from '../shared/types'

const port = process.parentPort
if (!port) throw new Error('historyWorker must run as an Electron utility process')

// ---------- inputs pushed by the main process ----------

let inputs: EngineInputs = { network: 'shasta', cachePath: '', tokens: {}, labels: { network: 'shasta', entries: [] }, own: [], blacklist: [] }
let labels = new Map<string, string>()
let own = new Set<string>()
let hits = new Map<string, number>()

function apply(p: Partial<EngineInputs>): void {
  inputs = { ...inputs, ...p }
  if (p.labels) labels = new Map(p.labels.entries)
  if (p.own) own = new Set(p.own)
  if (p.blacklist) hits = new Map(p.blacklist)
}

// ---------- calls from the main process ----------

type Fn = (...args: any[]) => unknown
const call = (fn: Fn): RpcHandler => (args) => fn(...args)

const handlers: Record<string, RpcHandler> = {
  syncHistory: call(engine.syncHistory),
  stopHistorySync: call(engine.stopHistorySync),
  historyAnomalies: call(engine.historyAnomalies),
  historyQuery: call(engine.historyQuery),
  historySummary: call(engine.historySummary),
  clearHistory: call(engine.clearHistory),
  balanceHistoryCached: call(engine.balanceHistoryCached),
  windowTotals: call(engine.windowTotals),
  pastRecipients: call(engine.pastRecipients),
  recentOutgoing: call(engine.recentOutgoing),
  recentIncoming: call(engine.recentIncoming),
  topCounterparties: call(engine.topCounterparties),
  counterparties: call(engine.counterparties),
  historyAll: call(engine.historyAll),
  tokenBalances: call(engine.tokenBalances),
  accountingNeeds: call(engine.accountingNeeds),
  accountingBuild: call(engine.accountingBuild),
  liveContext: call(engine.liveContext),
  approvalHistory: call(engine.approvalHistory),
  historyIndexInfo: call(engine.historyIndexInfo),
  // the CSV goes back in pieces (see historyExportStream); the reply itself carries nothing
  historyExport: async (args, ctx) => {
    await engine.historyExportStream(args[0] as string, args[1] as any, (piece) => ctx.chunk(piece))
    return undefined
  },
  resetDiagnostics: () => resetDiagnostics(),
  diagnostics: () => {
    const m = process.memoryUsage()
    return {
      lag: lagStats(),
      memory: { heapUsed: m.heapUsed, heapTotal: m.heapTotal, rss: m.rss, arrayBuffers: m.arrayBuffers },
      index: engine.historyIndexInfo(),
      uptimeSec: process.uptime()
    }
  }
}

const peer = new RpcPeer((m: RpcMessage) => port.postMessage(m), handlers, (name, payload) => {
  if (name === 'inputs') apply(payload as Partial<EngineInputs>)
})
port.on('message', (e: { data: RpcMessage }) => peer.receive(e.data))

// ---------- the engine's view of the main process ----------

setRowsEnv({
  network: () => inputs.network,
  tokens: (n: NetworkId) => inputs.tokens[n] ?? [],
  chainParameters: () => peer.call<any[]>('chainParameters')
})

engine.setHost({
  network: () => inputs.network,
  cachePath: () => inputs.cachePath,
  tokens: (n) => inputs.tokens[n] ?? [],
  labels: (n) => (inputs.labels.network === n ? labels : new Map()),
  own: () => own,
  knownBlacklisted: (network, contract, addresses) => knownBlacklistedIn(hits, network, contract, addresses),
  fetchPage: (network, address, feed, q) => peer.call('fetchPage', [network, address, feed, q]),
  txInfo: (network, txid) => peer.call('txInfo', [network, txid]),
  checkSenders: (network, contract, senders, caller) => peer.call('checkSenders', [network, contract, senders, caller]),
  balanceHistory: (network, address, days) => peer.call('balanceHistory', [network, address, days]),
  progress: (p) => peer.emit('progress', p),
  saved: (name) => peer.emit('saved', name)
})

process.on('unhandledRejection', (e: any) => {
  // background work (receipt / fee refresh) failing is not fatal. Only the error's name is logged: a message can carry
  // a request URL, and only the main process knows which parts of it are secrets.
  console.warn(`[history-engine] background task failed (${e?.name ?? 'Error'})`)
})

startSampler()
peer.emit('ready')
