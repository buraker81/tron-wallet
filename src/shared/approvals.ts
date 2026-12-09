/** Token approvals center (pure part, ADR 0008): collect token/spender pairs, classify the open allowances. */
import type { ApprovalFlag, ApprovalRisk, ApprovalRow, HistoryItem } from './types'

/** an allowance at or above this counts as unlimited (wallets approve 2^256-1, some "almost max") */
export const UNLIMITED_AT = 2n ** 128n
/** an open allowance whose last approve is older than this is stale */
export const STALE_DAYS = 90

export interface ApprovalPair {
  token: string
  spender: string
  /** newest successful approve (0 / '' when the pair was only added by hand) */
  lastTime: number
  lastTxid: string
  lastAmount: string
  lastUnlimited: boolean
  count: number
}

export const pairKey = (token: string, spender: string) => `${token}:${spender}`

/**
 * Pairs from successful approve txs in the history (newest approve per pair wins), merged with hand-added pairs.
 * Result is newest first, hand-added pairs last.
 */
export function collectPairs(
  items: Pick<HistoryItem, 'txid' | 'time' | 'result' | 'tokenContract' | 'approval'>[],
  extra: { token: string; spender: string }[] = []
): ApprovalPair[] {
  const map = new Map<string, ApprovalPair>()
  for (const x of items) {
    if (!x.approval || !x.tokenContract || x.result !== 'SUCCESS') continue
    const k = pairKey(x.tokenContract, x.approval.spender)
    const cur = map.get(k)
    if (!cur) {
      map.set(k, {
        token: x.tokenContract,
        spender: x.approval.spender,
        lastTime: x.time,
        lastTxid: x.txid,
        lastAmount: x.approval.amount,
        lastUnlimited: x.approval.unlimited,
        count: 1
      })
    } else {
      cur.count++
      if (x.time > cur.lastTime) {
        cur.lastTime = x.time
        cur.lastTxid = x.txid
        cur.lastAmount = x.approval.amount
        cur.lastUnlimited = x.approval.unlimited
      }
    }
  }
  for (const e of extra) {
    const k = pairKey(e.token, e.spender)
    if (!map.has(k)) map.set(k, { token: e.token, spender: e.spender, lastTime: 0, lastTxid: '', lastAmount: '', lastUnlimited: false, count: 0 })
  }
  return [...map.values()].sort((a, b) => b.lastTime - a.lastTime)
}

export interface SpenderFacts {
  /** null = could not be read */
  isContract: boolean | null
  /** own key or contact label */
  label?: string
}

export interface ClassifyInput {
  /** current allowance, null when the read failed */
  allowance: bigint | null
  lastTime: number
  lastUnlimited: boolean
  spender: SpenderFacts
  tokenListed: boolean
  now: number
}

const RANK: Record<ApprovalRisk, number> = { ok: 0, low: 1, medium: 2, high: 3 }

export const isUnlimited = (a: bigint | null) => a !== null && a >= UNLIMITED_AT

/** Flags and the risk (highest flag) of one token/spender pair. A zero allowance is never risky. */
export function classifyApproval(i: ClassifyInput): { flags: ApprovalFlag[]; risk: ApprovalRisk } {
  if (i.allowance === 0n) return { flags: [], risk: 'ok' }
  const flags: ApprovalFlag[] = []
  const known = !!i.spender.label
  if (i.allowance === null ? i.lastUnlimited : isUnlimited(i.allowance)) flags.push('unlimited')
  if (i.spender.isContract === false) flags.push('not-contract')
  if (!known) flags.push('unknown-spender')
  if (i.lastTime > 0 && i.now - i.lastTime > STALE_DAYS * 86_400_000) flags.push('stale')
  if (!i.tokenListed) flags.push('unlisted-token')
  const level = (f: ApprovalFlag): ApprovalRisk =>
    f === 'unlimited' || f === 'not-contract' ? 'high' : f === 'unknown-spender' ? 'medium' : f === 'stale' ? (known ? 'low' : 'medium') : 'low'
  let risk: ApprovalRisk = 'ok'
  for (const f of flags) if (RANK[level(f)] > RANK[risk]) risk = level(f)
  // an unlimited approval to a known spender is worth a look, but not an alarm
  if (known && flags.length === 1 && flags[0] === 'unlimited') risk = 'medium'
  return { flags, risk }
}

/** rows to revoke in "revoke all risky": open allowances at the chosen level or above, highest risk first */
export function riskyRows(rows: ApprovalRow[], includeMedium: boolean): ApprovalRow[] {
  const min = includeMedium ? RANK.medium : RANK.high
  return rows
    .filter((r) => r.allowance !== '0' && RANK[r.risk] >= min)
    .sort((a, b) => RANK[b.risk] - RANK[a.risk] || b.lastTime - a.lastTime)
}

/** raw integer string → decimal string with `decimals` places (trailing zeros trimmed) */
export function formatAllowance(raw: string, decimals: number | null): string {
  if (!/^\d+$/.test(raw)) return raw
  if (!decimals) return BigInt(raw).toLocaleString('en-US')
  const s = raw.padStart(decimals + 1, '0')
  const int = BigInt(s.slice(0, -decimals)).toLocaleString('en-US')
  const frac = s.slice(-decimals).replace(/0+$/, '')
  return frac ? `${int}.${frac}` : int
}
