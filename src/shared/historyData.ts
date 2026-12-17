// Pure helpers for the history tab: merging feeds, ranges, totals and chart series. No React, easy to test.
import type { HistoryItem, HistoryKind } from './types'
import { ZERO_FEES, type FeeSplit } from './txtypes'
import { runSync, sortStable, type Steps } from './chunked'

export const DAY = 86_400_000

export type RangeId = '30d' | '90d' | '1y' | 'all'
export const RANGES: { id: RangeId; label: string; days: number }[] = [
  { id: '30d', label: '30d', days: 30 },
  { id: '90d', label: '90d', days: 90 },
  { id: '1y', label: '1y', days: 365 },
  // Tronscan returns up to ~1000 days of daily balances
  { id: 'all', label: 'all', days: 1000 }
]

/** UTC calendar day, the same convention Tronscan uses for its daily points. */
export const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/**
 * Merge the TronGrid "all" feed and the TRC20 feed into one list (newest first).
 * Our own TRC20 sends appear in both: the contract-call row keeps its fees and gets the token details.
 * Incoming TRC20 transfers only exist in the TRC20 feed and are added as-is.
 */
export function mergeFeeds(all: HistoryItem[], trc20: HistoryItem[]): HistoryItem[] {
  return runSync(mergeFeedsSteps(all, trc20))
}

/** `mergeFeeds` in slices (see chunked.ts): same result, yields every `slice` items and between sort runs. */
export function* mergeFeedsSteps(all: readonly HistoryItem[], trc20: readonly HistoryItem[], slice = 8192): Steps<HistoryItem[]> {
  const byId = new Map<string, HistoryItem>()
  for (let i = 0; i < all.length; i++) {
    byId.set(all[i].txid, all[i])
    if (i % slice === slice - 1) yield
  }
  const extra: HistoryItem[] = []
  for (let i = 0; i < trc20.length; i++) {
    const t = trc20[i]
    const row = byId.get(t.txid)
    if (row && row.kind === 'contract-call') {
      byId.set(t.txid, {
        ...row,
        kind: 'trc20',
        type: t.type,
        amount: t.amount,
        value: t.value,
        unit: t.unit,
        sign: t.sign,
        direction: t.direction,
        counterparty: t.counterparty,
        tokenContract: t.tokenContract,
        isUsdt: t.isUsdt
      })
    } else if (!row) {
      extra.push(t)
    }
    if (i % slice === slice - 1) yield
  }
  return yield* sortStable([...byId.values(), ...extra], (a, b) => b.time - a.time, slice, slice)
}

export interface Filters {
  /** tx type keys; empty = all */
  kinds: HistoryKind[]
  direction: 'all' | 'in' | 'out'
  result: 'all' | 'success' | 'failed'
  search: string
  /**
   * token transfers only: a listed token's contract / TRC10 id, OTHER_TOKENS (tokens not in the list), or
   * '' / undefined = no token filter
   */
  token?: string
}

/** Token filter value for transfers of tokens that are not listed (airdrops, scam copies…). */
export const OTHER_TOKENS = 'other'

export const EMPTY_FILTERS: Filters = { kinds: [], direction: 'all', result: 'all', search: '', token: '' }

export function inRange(items: HistoryItem[], days: number, now = Date.now()): HistoryItem[] {
  const from = now - days * DAY
  return items.filter((x) => x.time >= from)
}

/** `inRange` for a list sorted newest first (merged history): binary search, no scan. */
export function inRangeSorted(items: HistoryItem[], days: number, now = Date.now()): HistoryItem[] {
  const from = now - days * DAY
  let lo = 0
  let hi = items.length // first index with time < from
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (items[mid].time >= from) lo = mid + 1
    else hi = mid
  }
  return lo === items.length ? items : items.slice(0, lo)
}

/**
 * labels: extra searchable text per address (your key ids / labels)
 * listed: contracts / TRC10 ids of the network's listed tokens (for the OTHER_TOKENS filter)
 */
export function applyFilters(
  items: HistoryItem[],
  f: Filters,
  labels: Map<string, string>,
  listed: ReadonlySet<string> = new Set()
): HistoryItem[] {
  const q = f.search.trim().toLowerCase()
  const kinds = new Set(f.kinds)
  return items.filter((x) => {
    if (kinds.size && !kinds.has(x.kind)) return false
    if (f.token) {
      if (!x.tokenContract) return false
      if (f.token === OTHER_TOKENS ? listed.has(x.tokenContract) : x.tokenContract !== f.token) return false
    }
    if (f.direction === 'in' && x.direction !== 'in') return false
    if (f.direction === 'out' && x.direction !== 'out') return false
    if (f.result === 'success' && x.result !== 'SUCCESS') return false
    if (f.result === 'failed' && x.result === 'SUCCESS') return false
    if (!q) return true
    const hay = [x.txid, x.counterparty, x.note, x.type, x.amount, x.counterparty && labels.get(x.counterparty)]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return hay.includes(q)
  })
}

export function kindCounts(items: HistoryItem[], into = new Map<HistoryKind, number>()): Map<HistoryKind, number> {
  const m = into
  for (const x of items) m.set(x.kind, (m.get(x.kind) ?? 0) + 1)
  return m
}

export interface Totals {
  txs: number
  paid: number
  fee: number
  fees: FeeSplit
  /** txs that burned TRX for each cause */
  feeTxs: Record<keyof FeeSplit, number>
  accountsCreated: number
  energy: number
  bandwidth: number
  trxIn: number
  trxOut: number
  usdtIn: number
  usdtOut: number
  /** in / out per token (contract or TRC10 id), successful transfers only */
  tokens: TokenFlow[]
  failed: number
  /** fees burned by the senders of incoming txs (they paid, not this address) */
  incoming: IncomingFees
}

export interface IncomingFees {
  /** incoming txs with known fees (counted once per txid) */
  txs: number
  fee: number
  fees: FeeSplit
  energy: number
  bandwidth: number
  /** senders that created this account (activation paid by them) */
  activations: number
  /** incoming token transfers whose receipt isn't loaded yet (fees unknown) */
  unknown: number
  /** deposits whose sender burned nothing (it used staked or free resources) */
  zeroFee: number
  /** the deposit with the largest sender fee */
  max?: { txid: string; fee: number; time: number }
  /** senders by fee burned, largest first (top INCOMING_TOP_SENDERS) */
  bySender: SenderFees[]
  /** the senders past the top list, together */
  otherSenders: { senders: number; txs: number; fee: number }
  /** per asset received: 'trx' (TRX transfers), a token contract / TRC10 id, or 'other' (other incoming txs) */
  byAsset: AssetFees[]
}

export interface SenderFees {
  address: string
  txs: number
  fee: number
  energy: number
  bandwidth: number
}

export interface AssetFees {
  asset: string
  unit: string
  txs: number
  fee: number
  /** amount received (successful transfers) */
  amount: number
}

export const INCOMING_TOP_SENDERS = 15

/** one deposit with a known sender fee, as both history implementations see it */
export interface IncomingRow {
  txid: string
  time: number
  sender: string
  asset: string
  unit: string
  amount: number
  fee: number
  energy: number
  bandwidth: number
}

export const emptyIncoming = (): IncomingFees => ({
  txs: 0, fee: 0, fees: { ...ZERO_FEES }, energy: 0, bandwidth: 0, activations: 0, unknown: 0,
  zeroFee: 0, bySender: [], otherSenders: { senders: 0, txs: 0, fee: 0 }, byAsset: []
})

/**
 * Per sender / per asset / largest deposit, shared by `totalsBuilder` (items) and `totalsAcc` (columns) so both give
 * the same numbers: rows come in the same order and are added the same way. Totals and the fee split stay with the
 * callers (they already add them).
 */
/**
 * The unfinished state of an `incomingBreakdown` (every sender, not just the top list): what a day summary keeps
 * (ADR 0053), so days can be added together and finished once.
 */
export interface IncomingParts {
  senders: SenderFees[]
  assets: AssetFees[]
  zeroFee: number
  max?: IncomingFees['max']
}

export function incomingBreakdown(): {
  add(r: IncomingRow): void
  /** add a day's parts; days come newest first, like rows (the largest deposit keeps the first one on ties) */
  addParts(p: IncomingParts): void
  parts(): IncomingParts
  finish(inc: IncomingFees): void
} {
  const senders = new Map<string, SenderFees>()
  const assets = new Map<string, AssetFees>()
  let zeroFee = 0
  let max: IncomingFees['max']
  return {
    addParts(p) {
      zeroFee += p.zeroFee
      if (p.max && (!max || p.max.fee > max.fee)) max = { ...p.max }
      for (const x of p.senders) {
        const s = senders.get(x.address)
        if (!s) senders.set(x.address, { ...x })
        else {
          s.txs += x.txs
          s.fee += x.fee
          s.energy += x.energy
          s.bandwidth += x.bandwidth
        }
      }
      for (const x of p.assets) {
        const a = assets.get(x.asset)
        if (!a) assets.set(x.asset, { ...x })
        else {
          a.txs += x.txs
          a.fee += x.fee
          a.amount += x.amount
        }
      }
    },
    parts: () => ({ senders: [...senders.values()], assets: [...assets.values()], zeroFee, max }),
    add(r) {
      if (!(r.fee > 0)) zeroFee++
      if (r.fee > 0 && (!max || r.fee > max.fee)) max = { txid: r.txid, fee: r.fee, time: r.time }
      let s = senders.get(r.sender)
      if (!s) senders.set(r.sender, (s = { address: r.sender, txs: 0, fee: 0, energy: 0, bandwidth: 0 }))
      s.txs++
      s.fee += r.fee
      s.energy += r.energy
      s.bandwidth += r.bandwidth
      let a = assets.get(r.asset)
      if (!a) assets.set(r.asset, (a = { asset: r.asset, unit: r.unit, txs: 0, fee: 0, amount: 0 }))
      a.txs++
      a.fee += r.fee
      a.amount += r.amount
    },
    finish(inc) {
      const bySize = <T extends { fee: number; txs: number }>(key: (x: T) => string) => (x: T, y: T) =>
        y.fee - x.fee || y.txs - x.txs || (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0)
      const all = [...senders.values()].sort(bySize((x) => x.address))
      inc.bySender = all.slice(0, INCOMING_TOP_SENDERS)
      const rest = all.slice(INCOMING_TOP_SENDERS)
      inc.otherSenders = { senders: rest.length, txs: rest.reduce((n, x) => n + x.txs, 0), fee: rest.reduce((n, x) => n + x.fee, 0) }
      inc.byAsset = [...assets.values()].sort(bySize((x) => x.asset))
      inc.zeroFee = zeroFee
      inc.max = max
    }
  }
}

/** the asset key of an incoming row: token contract / TRC10 id, 'trx' for TRX transfers, else 'other' */
export const incomingAsset = (tokenContract: string | undefined, type: string): string =>
  tokenContract ?? (type === 'Transfer' ? 'trx' : 'other')

export interface TokenFlow {
  contract: string
  unit: string
  in: number
  out: number
}

/** Fees and resources count only txs this address sent (it paid for them). Flows count TRX transfers and real USDT. */
export function totals(items: HistoryItem[]): Totals {
  const b = totalsBuilder()
  b.add(items)
  return b.result()
}

/** `totals` in pieces: `add` slices of the list one after another, then take `result()` (same numbers). */
export function totalsBuilder(): { add(items: HistoryItem[]): void; result(): Totals } {
  const zeroCounts = Object.fromEntries(Object.keys(ZERO_FEES).map((k) => [k, 0])) as Record<keyof FeeSplit, number>
  const t: Totals = {
    txs: 0,
    paid: 0,
    fee: 0,
    fees: { ...ZERO_FEES },
    feeTxs: zeroCounts,
    accountsCreated: 0,
    energy: 0,
    bandwidth: 0,
    trxIn: 0,
    trxOut: 0,
    usdtIn: 0,
    usdtOut: 0,
    tokens: [],
    failed: 0,
    incoming: emptyIncoming()
  }
  const flows = new Map<string, TokenFlow>()
  const seenIn = new Set<string>()
  const breakdown = incomingBreakdown()
  const add = (items: HistoryItem[]): void => {
    t.txs += items.length
    for (const x of items) {
      if (!x.paidByMe && x.direction === 'in' && !seenIn.has(x.txid)) {
        seenIn.add(x.txid)
        const inc = t.incoming
        if (x.kind === 'trc20' && !x.receipt) inc.unknown++
        else {
          inc.txs++
          inc.fee += x.feeTrx
          for (const k of Object.keys(x.fees) as (keyof FeeSplit)[]) inc.fees[k] += x.fees[k]
          inc.energy += x.energy
          inc.bandwidth += x.bandwidth
          if (x.createdAccount) inc.activations++
          const asset = incomingAsset(x.tokenContract, x.type)
          breakdown.add({
            txid: x.txid,
            time: x.time,
            sender: x.counterparty ?? '',
            asset,
            unit: asset === 'trx' ? 'trx' : x.unit ?? '',
            amount: x.result === 'SUCCESS' && x.sign > 0 && x.value ? x.value : 0,
            fee: x.feeTrx,
            energy: x.energy,
            bandwidth: x.bandwidth
          })
        }
      }
      if (x.result !== 'SUCCESS') t.failed++
      if (x.paidByMe) {
        t.paid++
        t.fee += x.feeTrx
        for (const k of Object.keys(x.fees) as (keyof FeeSplit)[]) {
          t.fees[k] += x.fees[k]
          if (x.fees[k] > 0) t.feeTxs[k]++
        }
        if (x.createdAccount) t.accountsCreated++
        t.energy += x.energy
        t.bandwidth += x.bandwidth
      }
      if (x.result !== 'SUCCESS' || !x.value) continue
      if (x.type === 'Transfer') {
        if (x.sign > 0) t.trxIn += x.value
        if (x.sign < 0) t.trxOut += x.value
      }
      if (x.isUsdt) {
        if (x.sign > 0) t.usdtIn += x.value
        if (x.sign < 0) t.usdtOut += x.value
      }
      if (x.tokenContract && x.sign) {
        let fl = flows.get(x.tokenContract)
        if (!fl) flows.set(x.tokenContract, (fl = { contract: x.tokenContract, unit: x.unit ?? '', in: 0, out: 0 }))
        if (x.sign > 0) fl.in += x.value
        else fl.out += x.value
      }
    }
  }
  return {
    add,
    result: () => {
      t.tokens = [...flows.values()]
      breakdown.finish(t.incoming)
      return t
    }
  }
}

export interface SeriesPoint {
  day: string
  value: number
}

/** Every UTC day from `days` ago to today, oldest first. */
export function dayList(days: number, now = Date.now()): string[] {
  const out: string[] = []
  for (let i = days - 1; i >= 0; i--) out.push(dayKey(now - i * DAY))
  return out
}

/**
 * Token balance at the end of each day, rebuilt backwards from the current balance:
 * balance(end of D) = current − Σ(signed transfers of that token after D).
 * `contract` is the TRC20 contract (or TRC10 id) as in HistoryItem.tokenContract.
 * Exact as long as every transfer in the window is loaded.
 */
export function tokenSeries(items: HistoryItem[], contract: string, current: number, days: string[]): SeriesPoint[] {
  return balanceSeries(items, (x) => x.tokenContract === contract, current, days)
}

/** USDT series: the network's real USDT only (isUsdt); same result as tokenSeries with the USDT contract. */
export function usdtSeries(items: HistoryItem[], current: number, days: string[]): SeriesPoint[] {
  return balanceSeries(items, (x) => !!x.isUsdt, current, days)
}

function balanceSeries(
  items: HistoryItem[],
  match: (x: HistoryItem) => boolean,
  current: number,
  days: string[]
): SeriesPoint[] {
  const perDay = new Map<string, number>()
  for (const x of items) {
    if (!match(x) || x.result !== 'SUCCESS' || !x.value || !x.sign) continue
    const d = dayKey(x.time)
    perDay.set(d, (perDay.get(d) ?? 0) + x.sign * x.value)
  }
  const out: SeriesPoint[] = []
  let bal = current
  // walk newest → oldest; transfers dated after the last listed day (none, since the list ends today) are ignored
  for (let i = days.length - 1; i >= 0; i--) {
    out.push({ day: days[i], value: Math.max(0, round6(bal)) })
    bal -= perDay.get(days[i]) ?? 0
  }
  return out.reverse()
}

export interface FeeBucket {
  key: string
  /** first day of the bucket */
  start: string
  fee: number
  fees: FeeSplit
  txs: number
  /** fees burned by the senders of incoming txs (once per txid, receipt known) */
  inFee: number
  inTxs: number
}

/** Fees this address paid and fees the senders of its incoming txs burned, per day (ranges up to 120 days) or per week. */
export function feeBuckets(items: HistoryItem[], days: string[]): FeeBucket[] {
  const weekly = days.length > 120
  const size = weekly ? 7 : 1
  const buckets: FeeBucket[] = []
  const index = new Map<string, FeeBucket>()
  for (let i = 0; i < days.length; i += size) {
    const b: FeeBucket = { key: days[i], start: days[i], fee: 0, fees: { ...ZERO_FEES }, txs: 0, inFee: 0, inTxs: 0 }
    buckets.push(b)
    for (let j = i; j < Math.min(i + size, days.length); j++) index.set(days[j], b)
  }
  const seenIn = new Set<string>()
  for (const x of items) {
    if (!x.paidByMe) {
      // same rule as the incoming totals: once per txid, token transfers only with a receipt
      if (x.direction !== 'in' || seenIn.has(x.txid)) continue
      seenIn.add(x.txid)
      if (x.kind === 'trc20' && !x.receipt) continue
      const b = index.get(dayKey(x.time))
      if (!b) continue
      b.inFee += x.feeTrx
      b.inTxs++
      continue
    }
    const b = index.get(dayKey(x.time))
    if (!b) continue
    b.fee += x.feeTrx
    for (const k of Object.keys(x.fees) as (keyof FeeSplit)[]) b.fees[k] += x.fees[k]
    b.txs++
  }
  return buckets
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

/**
 * A rebuilt series is exact only back to the oldest cached row of its feed: when the feed isn't complete and doesn't
 * reach the start of the range, keep only the days from that point on.
 */
export function cutSeries(
  points: SeriesPoint[],
  feed: { complete: boolean; oldest?: number },
  days: string[]
): { points: SeriesPoint[]; cutFrom?: string } {
  if (feed.complete || feed.oldest === undefined) return { points }
  const from = dayKey(feed.oldest)
  if (from <= days[0]) return { points }
  return { points: points.filter((p) => p.day >= from), cutFrom: from }
}
