/**
 * Account history from the TronGrid v1 API (/v1/accounts/{address}/transactions[/trc20]), main-process side: the
 * requests (through the node's rate-limit queue) and receipts. Row processing lives in historyRows.ts, shared with
 * the history engine process (ADR 0047); this module wires it to the main process's network, tokens and node.
 * Plain java-tron nodes don't serve the v1 endpoints, so a non-TronGrid active node falls back to the built-in
 * TronGrid host of the same network.
 */
import { TronWeb } from 'tronweb'
import { activeNode, builtinNode, nodeHeaders, nodePolicy, nodeQueueKey, nodeUrl } from './nodes'
import { checkedFetch, throttled } from './ratelimit'
import { SUN, getNetwork, tw } from './client'
import { NETWORKS } from './networks'
import { tokensFor } from './tokens'
import { parsePage, setRowsEnv, type Feed } from './historyRows'
import type { BalanceHistory, BalancePoint, NodeConfig, TxReceipt } from '../shared/types'

export {
  feeParams,
  splitFees,
  processRows,
  processContext,
  rowUid,
  rowTime,
  setFeeStore,
  parsePage,
  type Feed,
  type FeeParams,
  type FeeStore
} from './historyRows'

// row processing in this process uses the main process's network, token list and node
setRowsEnv({ network: getNetwork, tokens: tokensFor, chainParameters: () => tw().trx.getChainParameters() })

const PAGE = 200

function source(): { node: NodeConfig; fallback: boolean } {
  const node = activeNode(getNetwork())
  const isGrid = /(^|\.)trongrid\.io$/i.test(new URL(node.fullHost.replace('{key}', 'k')).hostname)
  // non-TronGrid nodes have no v1 API: use the built-in TronGrid node (with its saved key, if any)
  return isGrid ? { node, fallback: false } : { node: builtinNode(getNetwork()), fallback: true }
}

/**
 * One raw page of a TronGrid v1 feed as response text (parsed by the caller: the history engine process parses its
 * pages itself, so the main process only moves the text). Newest first, confirmed txs only.
 * - all: /transactions (internal txs skipped by `parsePage`)
 * - trc20: /transactions/trc20 (every token)
 * - usdt: /transactions/trc20 filtered to the network's USDT contract
 * `min` / `max` are block timestamps (ms, inclusive); `fingerprint` continues the same query. The request goes
 * through the node's rate-limit queue (one queue per host, ADR 0019); the API key stays in this process.
 */
export async function fetchPageText(
  address: string,
  feed: Feed,
  q: { fingerprint?: string; min?: number; max?: number } = {}
): Promise<{ text: string; source: string; fallback: boolean; parallel: number }> {
  if (!TronWeb.isAddress(address)) throw new Error('Invalid address')
  const { node, fallback } = source()
  const url = new URL(`${nodeUrl(node)}/v1/accounts/${address}/transactions${feed === 'all' ? '' : '/trc20'}`)
  url.searchParams.set('limit', String(PAGE))
  // latest, not only solidified: a tx shows up ~3 s after its block instead of ~1 min. Forward sync re-reads the
  // last 2 min (OVERLAP_MS in historyEngine.ts), so a row first read before solidification is read again.
  if (q.fingerprint) url.searchParams.set('fingerprint', q.fingerprint)
  if (feed === 'usdt') url.searchParams.set('contract_address', NETWORKS[getNetwork()].usdt)
  if (q.min !== undefined) url.searchParams.set('min_timestamp', String(Math.floor(q.min)))
  if (q.max !== undefined) url.searchParams.set('max_timestamp', String(Math.floor(q.max)))
  const text = await throttled(nodeQueueKey(node), nodePolicy(node), async () => {
    const res = await checkedFetch(url, { headers: nodeHeaders(node), signal: AbortSignal.timeout(20000) })
    if (!res.ok) throw new Error(`History request failed: HTTP ${res.status}${await errorDetail(res)}`)
    return res.text()
  })
  return { text, source: new URL(node.fullHost.replace('{key}', 'k')).host, fallback, parallel: nodePolicy(node).concurrency }
}

/** TronGrid's own error text (`{"error": "..."}`), shortened, for the sync error line */
async function errorDetail(res: Response): Promise<string> {
  try {
    const body: any = JSON.parse(await res.text())
    const msg = String(body?.error ?? body?.Error ?? '').trim()
    return msg ? ` (${msg.slice(0, 160)})` : ''
  } catch {
    return ''
  }
}

/** One parsed raw page of a TronGrid v1 feed (see fetchPageText). */
export async function fetchRaw(
  address: string,
  feed: Feed,
  q: { fingerprint?: string; min?: number; max?: number } = {}
): Promise<{ rows: any[]; next?: string; source: string; fallback: boolean }> {
  const page = await fetchPageText(address, feed, q)
  const { rows, fingerprint } = parsePage(feed, page.text)
  return { rows, next: fingerprint, source: page.source, fallback: page.fallback }
}

/**
 * Daily TRX balance from the Tronscan account analysis API (type 0). The response's `usdt_amount` is the USD value
 * of the TRX, not a USDT balance, so only `trx_amount` is used.
 */
export async function balanceHistory(address: string, days: number): Promise<BalanceHistory> {
  if (!TronWeb.isAddress(address)) throw new Error('Invalid address')
  const host = NETWORKS[getNetwork()].tronscanApi
  const end = Date.now()
  const url = new URL(`${host}/api/account/analysis`)
  url.searchParams.set('address', address)
  url.searchParams.set('type', '0')
  url.searchParams.set('start_timestamp', String(end - Math.max(1, days) * 86_400_000))
  url.searchParams.set('end_timestamp', String(end))
  const res = await throttled(`tronscan:${new URL(host).host}`, { concurrency: 2, minIntervalMs: 200 }, () =>
    checkedFetch(url, { signal: AbortSignal.timeout(20000) })
  )
  if (!res.ok) throw new Error(`Tronscan balance history failed: HTTP ${res.status}`)
  const body: any = await res.json()
  const points: BalancePoint[] = (body?.data ?? [])
    .map((x: any) => ({ day: String(x.day), trx: Number(x.trx_amount ?? 0) }))
    .filter((x: BalancePoint) => /^\d{4}-\d{2}-\d{2}$/.test(x.day))
    .sort((a: BalancePoint, b: BalancePoint) => a.day.localeCompare(b.day))
  return { points, source: new URL(host).host }
}

/** Receipt of a mined tx (fee, energy, bandwidth). found=false while it is not in a block yet. */
export async function txReceipt(txid: string): Promise<TxReceipt> {
  // the full node knows the tx once it is in a block (~3 s); the solidity node only after ~19 blocks (~1 min),
  // which is longer than callers wait. Ask the full node first, the solidity node for anything it doesn't return.
  const t = tw()
  let info: any = await t.trx.getUnconfirmedTransactionInfo(txid)
  let solid = false
  if (!info?.id) {
    info = await t.trx.getTransactionInfo(txid)
    solid = true
  }
  if (!info || !info.id) return { found: false }
  return {
    found: true,
    solid,
    result: info.receipt?.result ?? (info.result === 'FAILED' ? 'FAILED' : 'SUCCESS'),
    feeTrx: Number(info.fee ?? 0) / SUN,
    energy: Number(info.receipt?.energy_usage_total ?? 0),
    bandwidth: Number(info.receipt?.net_usage ?? 0),
    block: info.blockNumber
  }
}
