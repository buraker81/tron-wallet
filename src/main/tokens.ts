/**
 * Token list per network: the built-in USDT plus user-added TRC20 contracts and TRC10 tokens.
 * Stored in tokens.json next to keys.json (override with TOKENS_FILE); only user-added tokens are saved, the
 * built-in USDT always comes from networks.ts (so SHASTA_USDT / NILE_USDT overrides apply).
 * Metadata (symbol, name, decimals) is read on chain once, when the token is added.
 */
import { existsSync, readFileSync } from 'node:fs'
import { writePrivate } from './files'
import { dirname, join } from 'node:path'
import { TronWeb } from 'tronweb'
import { keysPath } from './key'
import { NETWORKS } from './networks'
import { getNetwork, toBase58, tw } from './client'
import type { NetworkId, TokenConfig, TokenState } from '../shared/types'

export const tokensPath = (): string => process.env.TOKENS_FILE || join(dirname(keysPath()), 'tokens.json')

const tokenId = (network: NetworkId, type: TokenConfig['type'], address: string) => `${network}:${type}:${address}`

const builtins = (): TokenConfig[] =>
  (Object.keys(NETWORKS) as NetworkId[]).map((n) => ({
    id: tokenId(n, 'trc20', NETWORKS[n].usdt),
    network: n,
    type: 'trc20',
    address: NETWORKS[n].usdt,
    symbol: 'USDT',
    name: 'Tether USD',
    decimals: 6,
    builtin: true
  }))

let saved: TokenConfig[] | null = null

function load(): TokenConfig[] {
  if (saved) return saved
  let list: TokenConfig[] = []
  if (existsSync(tokensPath())) {
    try {
      list = JSON.parse(readFileSync(tokensPath(), 'utf8')).tokens ?? []
    } catch (e: any) {
      throw new Error(`tokens.json is not valid JSON: ${e.message}`)
    }
  }
  saved = list.filter((t) => t && t.id && t.network && t.address && !t.builtin)
  return saved
}

function persist(): TokenState {
  writePrivate(tokensPath(), JSON.stringify({ tokens: saved }, null, 2))
  return listTokens()
}

/** All tokens (built-in first), every network. */
export function listTokens(): TokenState {
  const user = load()
  const all = builtins().filter((b) => !user.some((u) => u.id === b.id))
  return { tokens: [...all, ...user], path: tokensPath() }
}

/** Tokens of one network (default: the current one), built-in USDT first. */
export const tokensFor = (network: NetworkId = getNetwork()): TokenConfig[] =>
  listTokens().tokens.filter((t) => t.network === network)

export function getToken(id: string): TokenConfig {
  const t = listTokens().tokens.find((x) => x.id === id)
  if (!t) throw new Error(`Unknown token: ${id}`)
  if (t.network !== getNetwork()) throw new Error(`Token ${t.symbol} is on ${t.network}, not ${getNetwork()}`)
  return t
}

/** Listed TRC20 token by contract (base58 or 41-hex) on a network. */
export function findTrc20(network: NetworkId, contract: string): TokenConfig | undefined {
  if (!contract) return undefined
  let b58: string
  try {
    b58 = toBase58(contract)
  } catch {
    return undefined
  }
  return tokensFor(network).find((t) => t.type === 'trc20' && t.address === b58)
}

export const findTrc10 = (network: NetworkId, id: string): TokenConfig | undefined =>
  tokensFor(network).find((t) => t.type === 'trc10' && t.address === id)

// ---------- on-chain metadata ----------

/** ABI string return value; old tokens return bytes32 instead. */
export function decodeString(hex: string): string {
  if (!hex) return ''
  if (hex.length >= 128 && BigInt('0x' + hex.slice(0, 64)) === 32n) {
    const len = Number(BigInt('0x' + hex.slice(64, 128)))
    return Buffer.from(hex.slice(128, 128 + len * 2), 'hex').toString('utf8')
  }
  return Buffer.from(hex.slice(0, 64), 'hex').toString('utf8').replace(/\0+$/, '')
}

async function constantCall(t: TronWeb, contract: string, fn: string): Promise<string | undefined> {
  const res: any = await t.transactionBuilder.triggerConstantContract(contract, fn, {}, [], contract)
  if (res?.result?.result === false || !res?.constant_result?.[0]) return undefined
  return res.constant_result[0]
}

async function readTrc20(network: NetworkId, address: string): Promise<TokenConfig> {
  if (!TronWeb.isAddress(address)) throw new Error(`Not a TRON address: ${address}`)
  const b58 = toBase58(address.startsWith('T') ? address : TronWeb.address.toHex(address))
  const t = tw()
  const contract: any = await t.trx.getContract(b58).catch(() => null)
  if (!contract || (!contract.bytecode && !contract.contract_address)) {
    throw new Error(`${b58} is not a contract on ${NETWORKS[network].label}`)
  }
  const dec = await constantCall(t, b58, 'decimals()').catch(() => undefined)
  if (!dec) throw new Error(`${b58} does not answer decimals(), not a TRC20 token`)
  const decimals = Number(BigInt('0x' + dec))
  if (!Number.isInteger(decimals) || decimals > 36) throw new Error(`${b58}: unusual decimals() value ${decimals}`)
  const [symbol, name] = await Promise.all([
    constantCall(t, b58, 'symbol()').then((h) => decodeString(h ?? '')).catch(() => ''),
    constantCall(t, b58, 'name()').then((h) => decodeString(h ?? '')).catch(() => '')
  ])
  return {
    id: tokenId(network, 'trc20', b58),
    network,
    type: 'trc20',
    address: b58,
    symbol: symbol.trim() || b58.slice(0, 6),
    name: name.trim() || symbol.trim() || b58,
    decimals
  }
}

async function readTrc10(network: NetworkId, id: string): Promise<TokenConfig> {
  const tok: any = await tw().trx.getTokenByID(id).catch(() => null)
  if (!tok || !tok.id) throw new Error(`No TRC10 token with id ${id} on ${NETWORKS[network].label}`)
  return {
    id: tokenId(network, 'trc10', String(tok.id)),
    network,
    type: 'trc10',
    address: String(tok.id),
    symbol: String(tok.abbr || tok.name || id),
    name: String(tok.name || tok.abbr || id),
    decimals: Number(tok.precision ?? 0)
  }
}

/** Add a token by TRC20 contract address or TRC10 id (digits). Reads metadata on the active node. */
export async function addToken(network: NetworkId, ref: string): Promise<TokenState> {
  if (network !== getNetwork()) throw new Error(`Switch to ${network} first: metadata is read from its node`)
  const r = ref.trim()
  const token = /^\d+$/.test(r) ? await readTrc10(network, r) : await readTrc20(network, r)
  if (listTokens().tokens.some((x) => x.id === token.id)) throw new Error(`${token.symbol} is already listed`)
  load().push(token)
  return persist()
}

/** Backup (ADR 0023 W41): the user-added tokens (never the built-in USDT). */
export const exportTokens = (): TokenConfig[] => load().map((t) => ({ ...t }))

/** Backup: validated import. An invalid item rejects the whole section; an existing id (or a built-in) is skipped. */
export function importTokens(incoming: unknown[], apply: boolean): { total: number; existing: number } {
  const have = new Set(listTokens().tokens.map((t) => t.id))
  const add: TokenConfig[] = []
  let existing = 0
  for (const raw of incoming as any[]) {
    const type = raw?.type
    const address = String(raw?.address ?? '')
    const decimals = Number(raw?.decimals)
    const okAddr = type === 'trc20' ? TronWeb.isAddress(address) && address.startsWith('T') : type === 'trc10' ? /^\d{1,20}$/.test(address) : false
    if (!raw || !NETWORKS[raw.network as NetworkId] || !okAddr || !Number.isInteger(decimals) || decimals < 0 || decimals > 30)
      throw new Error('Backup contains an invalid token')
    const t: TokenConfig = {
      id: tokenId(raw.network, type, address), network: raw.network, type, address,
      symbol: String(raw.symbol ?? '').slice(0, 30) || address, name: String(raw.name ?? '').slice(0, 80), decimals
    }
    if (have.has(t.id)) existing++
    else {
      have.add(t.id)
      add.push(t)
    }
  }
  if (apply && add.length) {
    load().push(...add)
    persist()
  }
  return { total: incoming.length, existing }
}

export function removeToken(id: string): TokenState {
  const list = load()
  if (!list.some((t) => t.id === id)) throw new Error('Built-in tokens cannot be removed')
  saved = list.filter((t) => t.id !== id)
  return persist()
}
