import { existsSync, readFileSync } from 'node:fs'
import { writePrivate } from './files'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { keysPath } from './key'
import { NETWORKS, genesisCheck } from './networks'
import type { BackupNode, NetworkCheck, NetworkId, NodeConfig, NodeState, NodeTestResult } from '../shared/types'
import { checkedFetch, throttled, type Policy } from './ratelimit'
import { insecureHttp, redactSecrets } from '../shared/redact'

const DEFAULT_HEADER = 'TRON-PRO-API-KEY'

/** nodes.json sits next to keys.json. Override with NODES_FILE. It holds API keys: keep it out of git. */
export const nodesPath = (): string => process.env.NODES_FILE || join(dirname(keysPath()), 'nodes.json')

const builtins = (): NodeConfig[] =>
  (Object.keys(NETWORKS) as NetworkId[]).map((n) => ({
    id: `trongrid-${n}`,
    name: `TronGrid ${NETWORKS[n].label}`,
    network: n,
    fullHost: NETWORKS[n].fullHost,
    apiKey: '',
    builtin: true
  }))

const defaultSelected = (): Record<NetworkId, string> =>
  Object.fromEntries((Object.keys(NETWORKS) as NetworkId[]).map((n) => [n, `trongrid-${n}`])) as Record<
    NetworkId,
    string
  >

let state: Pick<NodeState, 'nodes' | 'selected'> | null = null

function load(): Pick<NodeState, 'nodes' | 'selected'> {
  if (state) return state
  let saved: Partial<Pick<NodeState, 'nodes' | 'selected'>> = {}
  if (existsSync(nodesPath())) {
    try {
      saved = JSON.parse(readFileSync(nodesPath(), 'utf8'))
    } catch (e: any) {
      throw new Error(`nodes.json is not valid JSON: ${e.message}`)
    }
  }
  const nodes = [...(saved.nodes ?? [])]
  // make sure every built-in exists (new networks added later get seeded too)
  for (const b of builtins()) if (!nodes.some((n) => n.id === b.id)) nodes.push(b)
  const selected = { ...defaultSelected(), ...(saved.selected ?? {}) }
  for (const net of Object.keys(selected) as NetworkId[]) {
    if (!nodes.some((n) => n.id === selected[net] && n.network === net)) selected[net] = `trongrid-${net}`
  }
  state = { nodes, selected }
  return state
}

function persist(): NodeState {
  writePrivate(nodesPath(), JSON.stringify(state, null, 2))
  return listNodes()
}

export const listNodes = (): NodeState => ({ ...load(), path: nodesPath(), envKey: !!process.env.TRONGRID_API_KEY })

export function activeNode(network: NetworkId): NodeConfig {
  const s = load()
  return s.nodes.find((n) => n.id === s.selected[network])!
}

/** Saved key, or for built-in TronGrid nodes the TRONGRID_API_KEY env var. */
const effectiveKey = (node: NodeConfig): string => node.apiKey || (node.builtin ? process.env.TRONGRID_API_KEY ?? '' : '')

/** True when requests to this node carry an API key (saved or the TRONGRID_API_KEY env var). */
export const hasApiKey = (node: NodeConfig): boolean => !!effectiveKey(node)

/** Every configured API key (saved ones and the env key), used to redact error text before it reaches the UI. */
export const secrets = (): (string | undefined)[] => [...load().nodes.map((n) => n.apiKey), process.env.TRONGRID_API_KEY ?? '']

export function nodeHeaders(node: NodeConfig): Record<string, string> {
  const key = effectiveKey(node)
  return key && (node.apiKeyIn ?? 'header') === 'header' ? { [node.apiKeyHeader || DEFAULT_HEADER]: key } : {}
}

/** Base URL for requests: fullHost with the key placed in the URL when apiKeyIn is 'url'. */
export function nodeUrl(node: NodeConfig): string {
  const base = node.fullHost.replace(/\/+$/, '')
  const key = effectiveKey(node)
  if (node.apiKeyIn !== 'url') return base
  if (base.includes('{key}')) return base.replace('{key}', encodeURIComponent(key))
  return key ? `${base}/${encodeURIComponent(key)}` : base
}

/**
 * Request pacing for a node. Public TronGrid mainnet without a key allows ~3 req/s and suspends for 5 s when
 * exceeded, so requests go one at a time with spacing. TronGrid with a key allows ~15 req/s per account (a 429
 * pauses the whole host for seconds, user actions included): up to 16 in flight, started ~15 per second. Everything
 * else gets a generous parallel queue.
 */
export function nodePolicy(node: NodeConfig): Policy {
  const host = new URL(node.fullHost.replace('{key}', 'k')).hostname
  const keyless = !effectiveKey(node)
  if (keyless && host === 'api.trongrid.io') return { concurrency: 1, minIntervalMs: 400 }
  if (/(^|\.)trongrid\.io$/.test(host)) return keyless ? { concurrency: 3, minIntervalMs: 100 } : { concurrency: 16, minIntervalMs: 66 }
  return { concurrency: 8, minIntervalMs: 0 }
}

/** Queue key: one queue per host + key (different keys have separate quotas). */
export const nodeQueueKey = (node: NodeConfig): string =>
  `${new URL(node.fullHost.replace('{key}', 'k')).host}${effectiveKey(node) ? '#keyed' : ''}`

export function builtinNode(network: NetworkId): NodeConfig {
  return load().nodes.find((n) => n.id === `trongrid-${network}`)!
}

function validate(node: NodeConfig): void {
  if (!node.name?.trim()) throw new Error('Node name is required')
  if (!NETWORKS[node.network]) throw new Error(`Unknown network: ${node.network}`)
  try {
    const u = new URL(node.fullHost.replace('{key}', 'k'))
    if (!/^https?:$/.test(u.protocol)) throw new Error()
  } catch {
    throw new Error('Full host must be a valid http(s) URL')
  }
  if (node.fullHost.includes('{key}') && node.apiKeyIn !== 'url') {
    throw new Error('Full host contains {key}: set "API key in" to URL')
  }
  if (node.apiKeyIn === 'url' && !node.apiKey) throw new Error('API key in URL needs a key')
}

/**
 * Saves a node after a genesis check: a node whose block 0 belongs to another known network is rejected.
 * Unreachable nodes and unknown chains are saved with a warning.
 */
export async function saveNode(input: NodeConfig): Promise<NodeState> {
  const s = load()
  const node: NodeConfig = {
    ...input,
    name: input.name.trim(),
    fullHost: input.fullHost.trim().replace(/\/+$/, ''),
    apiKey: input.apiKey?.trim() || '',
    apiKeyIn: input.apiKeyIn === 'url' ? 'url' : 'header',
    apiKeyHeader: input.apiKeyHeader?.trim() || undefined
  }
  validate(node)
  const prevNode = s.nodes.find((n) => n.id === node.id)
  // built-ins keep their URL and network; only the key may change, so only custom nodes are checked
  let warning: string | undefined
  if (insecureHttp(node.fullHost)) {
    warning = 'This node uses plain http: on a non-local host. Requests and the API key travel unencrypted.'
  }
  if (!prevNode?.builtin) {
    const check = await genesisOf(node)
    if (check.status === 'mismatch') throw new Error(mismatchMessage(node.network, check))
    if (check.status === 'unknown') {
      const w = `Saved, but the network could not be verified: ${check.error ?? 'unknown genesis block'}`
      warning = warning ? `${w}. ${warning}` : w
    }
  }
  const i = s.nodes.findIndex((n) => n.id === node.id)
  if (i >= 0) {
    const prev = s.nodes[i]
    // built-ins keep their identity; only name / api key are editable
    s.nodes[i] = prev.builtin
      ? { ...prev, name: node.name, apiKey: node.apiKey, apiKeyIn: node.apiKeyIn, apiKeyHeader: node.apiKeyHeader }
      : { ...node, builtin: false }
    if (!prev.builtin && prev.network !== node.network && s.selected[prev.network] === prev.id) {
      s.selected[prev.network] = `trongrid-${prev.network}`
    }
  } else {
    s.nodes.push({ ...node, id: randomUUID(), builtin: false })
  }
  return { ...persist(), warning }
}

/**
 * Backup (ADR 0023 W41): custom nodes, plus built-in nodes that have a saved key (only their key matters). The
 * `apiKey` field is absent unless `withKeys`; a custom node that needs its key in the URL is still listed.
 */
export function exportNodes(withKeys: boolean): BackupNode[] {
  const out: BackupNode[] = []
  for (const n of load().nodes) {
    if (n.builtin && !(withKeys && n.apiKey)) continue
    const b: BackupNode = { id: n.id, name: n.name, network: n.network, fullHost: n.fullHost }
    if (n.apiKeyIn) b.apiKeyIn = n.apiKeyIn
    if (n.apiKeyHeader) b.apiKeyHeader = n.apiKeyHeader
    if (n.builtin) b.builtin = true
    if (withKeys && n.apiKey) b.apiKey = n.apiKey
    out.push(b)
  }
  return out
}

/**
 * Backup: validated import. A custom node whose network + host exists is skipped; new ones get a fresh id and are
 * not genesis checked (restore is offline). A built-in node only receives a key when it has none and `withKeys`.
 * Without `withKeys` no key is read from the file. An invalid item rejects the whole section.
 */
export function importNodes(incoming: unknown[], apply: boolean, withKeys: boolean): { total: number; existing: number; secrets: number } {
  const s = load()
  const hosts = new Set(s.nodes.filter((n) => !n.builtin).map((n) => `${n.network}|${n.fullHost.replace(/\/+$/, '')}`))
  const add: NodeConfig[] = []
  const setKey: { id: string; apiKey: string }[] = []
  let existing = 0
  let secretCount = 0
  for (const raw of incoming as any[]) {
    const network = raw?.network as NetworkId
    if (!raw || typeof raw.name !== 'string' || !raw.name.trim() || !NETWORKS[network] || typeof raw.fullHost !== 'string')
      throw new Error('Backup contains an invalid node')
    let ok = false
    try {
      ok = /^https?:$/.test(new URL(raw.fullHost.replace('{key}', 'k')).protocol)
    } catch {
      /* invalid below */
    }
    const header = raw.apiKeyHeader
    if (!ok || (raw.apiKeyIn !== undefined && raw.apiKeyIn !== 'header' && raw.apiKeyIn !== 'url') || (header !== undefined && !(typeof header === 'string' && /^[A-Za-z0-9-]{1,100}$/.test(header))) || (raw.apiKey !== undefined && typeof raw.apiKey !== 'string'))
      throw new Error('Backup contains an invalid node')
    const key = withKeys && typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
    if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) secretCount++
    if (raw.builtin) {
      if (raw.id !== `trongrid-${network}`) throw new Error('Backup contains an invalid node')
      const mine = s.nodes.find((n) => n.id === raw.id)
      const offered = typeof raw.apiKey === 'string' ? raw.apiKey.trim() : ''
      if (!offered || mine?.apiKey) existing++ // nothing to add: keyless, or the built-in already has a key
      else if (key) setKey.push({ id: raw.id, apiKey: key }) // only read when the restore ticked node keys
      continue
    }
    const host = raw.fullHost.trim().replace(/\/+$/, '')
    if (hosts.has(`${network}|${host}`)) existing++
    else {
      hosts.add(`${network}|${host}`)
      add.push({
        id: randomUUID(), name: raw.name.trim().slice(0, 80), network, fullHost: host, apiKey: key, builtin: false,
        apiKeyIn: raw.apiKeyIn === 'url' ? 'url' : 'header', apiKeyHeader: header || undefined
      })
    }
  }
  if (apply && (add.length || setKey.length)) {
    s.nodes.push(...add)
    for (const k of setKey) s.nodes.find((n) => n.id === k.id)!.apiKey = k.apiKey
    persist()
  }
  return { total: incoming.length, existing, secrets: secretCount }
}

export function deleteNode(id: string): NodeState {
  const s = load()
  const node = s.nodes.find((n) => n.id === id)
  if (!node) throw new Error('Node not found')
  if (node.builtin) throw new Error('Built-in nodes cannot be deleted')
  s.nodes = s.nodes.filter((n) => n.id !== id)
  if (s.selected[node.network] === id) s.selected[node.network] = `trongrid-${node.network}`
  return persist()
}

export function selectNode(network: NetworkId, id: string): NodeState {
  const s = load()
  if (!s.nodes.some((n) => n.id === id && n.network === network)) throw new Error('Node not found for this network')
  s.selected[network] = id
  return persist()
}

const label = (n: NetworkId): string => NETWORKS[n].label

export function mismatchMessage(network: NetworkId, check: NetworkCheck): string {
  const actual = check.actual ? label(check.actual) : 'another network'
  const hint = check.actual ? ` Add it under ${label(check.actual)}.` : ''
  return `This node is on ${actual}, not ${label(network)} (genesis block differs).${hint}`
}

function errorText(e: any): string {
  const cause = e?.cause?.code || e?.cause?.message
  const text = e?.name === 'TimeoutError' ? 'Timeout (8s)' : cause ? `${e.message} (${cause})` : e?.message
  return redactSecrets(String(text ?? ''), secrets())
}

/** POST to the node through its rate-limit queue (same headers / key placement / pacing as TronWeb). */
async function post(node: NodeConfig, path: string, body?: unknown): Promise<any> {
  return throttled(nodeQueueKey(node), nodePolicy(node), async () => {
    const res = await checkedFetch(`${nodeUrl(node)}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...nodeHeaders(node) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim())
    return res.json()
  })
}

/** Genesis block id per node URL. Block 0 never changes, so one request per URL and session. */
const genesisCache = new Map<string, string>()

/** Fetches block 0 (one request, cached) and compares it with the genesis of the node's network. */
async function genesisOf(node: NodeConfig): Promise<NetworkCheck> {
  const url = nodeUrl(node)
  let id = genesisCache.get(url)
  if (!id) {
    try {
      const body = await post(node, '/wallet/getblockbynum', { num: 0 })
      id = typeof body?.blockID === 'string' ? body.blockID : undefined
      if (!id) return { status: 'unknown', error: body?.Error || 'Unexpected response to getblockbynum' }
      genesisCache.set(url, id)
    } catch (e: any) {
      return { status: 'unknown', error: errorText(e) }
    }
  }
  return genesisCheck(node.network, id)
}

/** Genesis check of a saved node (the active node at startup / after switching). */
export async function checkNode(id: string): Promise<NetworkCheck> {
  const node = load().nodes.find((n) => n.id === id)
  if (!node) throw new Error('Node not found')
  return genesisOf(node)
}

/** Pings /wallet/getnowblock (latency + latest block height), then runs the genesis check. */
export async function testNode(node: NodeConfig): Promise<NodeTestResult> {
  const start = Date.now()
  let latencyMs = 0
  try {
    const body = await post(node, '/wallet/getnowblock').finally(() => (latencyMs = Date.now() - start))
    const block = body?.block_header?.raw_data?.number
    if (block === undefined) return { ok: false, latencyMs, error: body?.Error || 'Unexpected response' }
    const network = await genesisOf(node)
    return { ok: true, latencyMs, block, network }
  } catch (e: any) {
    return { ok: false, latencyMs: latencyMs || Date.now() - start, error: errorText(e) }
  }
}
