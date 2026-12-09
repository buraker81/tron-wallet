/**
 * Approvals tab backend (ADR 0008): token/spender pairs from the cached history (+ manual pairs), current allowance
 * read on chain with allowance(owner, spender), spender facts and the pure risk classification.
 * All requests go through the node's rate-limit queue (tw()). Results are cached for 60 s.
 */
import { TronWeb } from 'tronweb'
import { getNetwork, tw } from './client'
import { contractCheck } from './contract'
import { contactsFor } from './contacts'
import { listKeys } from './key'
import { approvalHistory } from './historyCache'
import { findTrc20 } from './tokens'
import { classifyApproval, collectPairs, isUnlimited, pairKey } from '../shared/approvals'
import type { ApprovalRow, ApprovalsResult } from '../shared/types'

const MAX_PAIRS = 40
const CONCURRENCY = 3
const TTL_MS = 60_000

const cache = new Map<string, { at: number; value: ApprovalsResult }>()

const call = (contract: string, signature: string, values: string[]) => ({ contract, signature, values, callValue: '0', feeLimit: '100' })

/** run `fn` over `list` with at most `n` in flight, keeping order */
async function pool<T, R>(list: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(n, list.length) }, async () => {
      while (next < list.length) {
        const i = next++
        out[i] = await fn(list[i])
      }
    })
  )
  return out
}

async function readAllowance(token: string, owner: string, spender: string): Promise<string | null> {
  try {
    const r = await contractCheck(call(token, 'allowance(address,address)', [owner, spender]), owner, 'uint256')
    const v = r.ok ? r.decoded?.[0]?.value : undefined
    return v !== undefined && /^\d+$/.test(v) ? v : null
  } catch {
    return null
  }
}

type TokenMeta = { symbol: string; decimals: number | null; listed: boolean }
/** symbol / decimals of a contract do not change: read once per session (only complete answers are kept) */
const metaCache = new Map<string, TokenMeta>()

async function tokenMeta(token: string, owner: string): Promise<TokenMeta> {
  const listed = findTrc20(getNetwork(), token)
  if (listed) return { symbol: listed.symbol, decimals: listed.decimals, listed: true }
  const key = `${getNetwork()}:${token}`
  const known = metaCache.get(key)
  if (known) return known
  const read = async (sig: string, out: string) => {
    try {
      const r = await contractCheck(call(token, sig, []), owner, out)
      return r.ok ? r.decoded?.[0]?.value : undefined
    } catch {
      return undefined
    }
  }
  const [symbol, decimals] = await Promise.all([read('symbol()', 'string'), read('decimals()', 'uint8')])
  const d = decimals !== undefined && /^\d+$/.test(decimals) ? Number(decimals) : null
  const meta = { symbol: symbol || token.slice(0, 6), decimals: d, listed: false }
  if (symbol && d !== null) metaCache.set(key, meta)
  return meta
}

async function isContract(address: string): Promise<boolean | null> {
  try {
    const c: any = await tw().trx.getContract(address)
    return !!c && !!(c.bytecode || c.contract_address)
  } catch {
    return null
  }
}

function validExtra(extra: { token: string; spender: string }[]) {
  return extra.filter((e) => TronWeb.isAddress(e.token) && TronWeb.isAddress(e.spender)).map((e) => ({ token: e.token, spender: e.spender }))
}

export async function approvals(address: string, extra: { token: string; spender: string }[] = [], fresh = false): Promise<ApprovalsResult> {
  if (!TronWeb.isAddress(address)) throw new Error('Invalid address')
  const manual = validExtra(extra)
  const key = `${getNetwork()}:${address}:${manual.map((e) => pairKey(e.token, e.spender)).sort().join(',')}`
  const hit = cache.get(key)
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.value

  const { items, known } = await approvalHistory(address).catch(() => ({ items: [], known: false }))
  const all = collectPairs(items, manual)
  const pairs = all.slice(0, MAX_PAIRS)

  const labels = new Map<string, string>()
  for (const c of contactsFor()) labels.set(c.address, c.label)
  try {
    for (const k of listKeys()) labels.set(k.address, `#${k.id}${k.label ? ` ${k.label}` : ''}`)
  } catch {
    // keys file unreadable: no own labels
  }

  const tokens = [...new Set(pairs.map((p) => p.token))]
  const spenders = [...new Set(pairs.map((p) => p.spender))]
  const [meta, contracts, allowances] = await Promise.all([
    pool(tokens, CONCURRENCY, (t) => tokenMeta(t, address)),
    pool(spenders, CONCURRENCY, (s) => isContract(s)),
    pool(pairs, CONCURRENCY, (p) => readAllowance(p.token, address, p.spender))
  ])
  const metaOf = new Map(tokens.map((t, i) => [t, meta[i]]))
  const contractOf = new Map(spenders.map((s, i) => [s, contracts[i]]))
  const now = Date.now()

  const rows: ApprovalRow[] = pairs.map((p, i) => {
    const m = metaOf.get(p.token)!
    const allowance = allowances[i]
    const label = labels.get(p.spender)
    const spenderIsContract = contractOf.get(p.spender) ?? null
    const { flags, risk } = classifyApproval({
      allowance: allowance === null ? null : BigInt(allowance),
      lastTime: p.lastTime,
      lastUnlimited: p.lastUnlimited,
      spender: { isContract: spenderIsContract, label },
      tokenListed: m.listed,
      now
    })
    return {
      token: p.token,
      symbol: m.symbol,
      decimals: m.decimals,
      spender: p.spender,
      label,
      spenderIsContract,
      allowance,
      unlimited: allowance === null ? p.lastUnlimited : isUnlimited(BigInt(allowance)),
      lastTime: p.lastTime,
      lastTxid: p.lastTxid,
      flags,
      risk
    }
  })
  const value: ApprovalsResult = { rows, skipped: all.length - pairs.length, historyKnown: known, readAt: now }
  cache.set(key, { at: now, value })
  return value
}
