// Accounting export (ADR 0038). Pure: history items + daily USD closes -> rows, FIFO cost basis, yearly summary, CSV.
import type { HistoryItem } from './types'
import { csvCell as cell } from './csvGuard'

export const TRX = 'trx'
/** daily close prices: asset key ("trx", TRC20 contract, TRC10 id) -> "YYYY-MM-DD" (UTC) -> USD */
export type PriceMap = Record<string, Record<string, number>>

export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
const EPS = 1e-9

export interface AccountingRow {
  time: number
  day: string
  txid: string
  type: string
  direction: HistoryItem['direction']
  counterparty: string
  /** asset key */
  token: string
  unit: string
  /** signed from this account's side; 0 for rows that only carry a fee */
  amount: number
  priceUsd?: number
  valueUsd?: number
  /** TRX burned by this account in the tx */
  feeTrx: number
  feeUsd?: number
  /** cost of the lots consumed by an outgoing transfer */
  basisUsd?: number
  gainUsd?: number
  /** why gain is empty: no-price | unknown-basis | unmatched */
  gainNote?: string
  result: string
  note: string
}

export interface YearSummary {
  token: string
  unit: string
  year: number
  received: number
  sent: number
  receivedUsd: number
  /** proceeds of the sends that have a known gain */
  proceedsUsd: number
  basisUsd: number
  gainUsd: number
  /** rows (transfers and fees) without a price */
  missingPrices: number
  /** sends whose gain is unknown (no price, unknown basis or unmatched amount) */
  unknownGains: number
  /** sent amount that no known lot covers */
  unmatched: number
  feeTrx: number
  feeUsd: number
}

export interface AccountingResult {
  rows: AccountingRow[]
  summary: YearSummary[]
  missingPrices: number
  unknownGains: number
  unmatchedAmount: boolean
}

interface Lot {
  qty: number
  /** USD per unit; undefined when the price of the acquisition day is unknown */
  cost?: number
}

/** Consume lots first in first out. `basis` is undefined when any consumed lot has an unknown cost. */
function consume(lots: Lot[], qty: number): { basis?: number; unmatched: number } {
  let left = qty
  let basis = 0
  let known = true
  while (left > EPS && lots.length) {
    const lot = lots[0]
    const take = Math.min(lot.qty, left)
    if (lot.cost === undefined) known = false
    else basis += take * lot.cost
    lot.qty -= take
    left -= take
    if (lot.qty <= EPS) lots.shift()
  }
  return { basis: known ? basis : undefined, unmatched: left > EPS ? left : 0 }
}

const priceOf = (prices: PriceMap, key: string, day: string): number | undefined => prices[key]?.[day]

/** Asset key of a history item that moves value, or undefined. */
export function assetKey(x: HistoryItem): string | undefined {
  if (x.sign === 0 || !x.value || x.value <= 0) return undefined
  return x.tokenContract ?? (x.unit === TRX ? TRX : undefined)
}

/** Days (UTC) that need a price, per asset key: every moved amount and TRX fee up to `to` (lots before the range matter). */
export function neededDays(items: HistoryItem[], to: number): Map<string, string[]> {
  const out = new Map<string, Set<string>>()
  const add = (key: string, t: number) => {
    let s = out.get(key)
    if (!s) out.set(key, (s = new Set()))
    s.add(dayOf(t))
  }
  for (const x of items) {
    if (x.time >= to) continue
    const key = x.result === 'SUCCESS' ? assetKey(x) : undefined
    if (key) add(key, x.time)
    if (x.paidByMe && x.feeTrx > 0) add(TRX, x.time)
  }
  return new Map([...out].map(([k, s]) => [k, [...s].sort()]))
}

/** Rows of [from, to) with FIFO cost basis computed over the whole history before `to`. */
export function buildAccounting(items: HistoryItem[], prices: PriceMap, range: { from: number; to: number }): AccountingResult {
  const sorted = items.filter((x) => x.time < range.to).sort((a, b) => a.time - b.time)
  const lots = new Map<string, Lot[]>()
  const lotsOf = (k: string): Lot[] => {
    let l = lots.get(k)
    if (!l) lots.set(k, (l = []))
    return l
  }
  const rows: AccountingRow[] = []
  const summaries = new Map<string, YearSummary>()
  const sum = (token: string, unit: string, t: number): YearSummary => {
    const year = new Date(t).getUTCFullYear()
    const id = `${token}|${year}`
    let s = summaries.get(id)
    if (!s) {
      s = { token, unit, year, received: 0, sent: 0, receivedUsd: 0, proceedsUsd: 0, basisUsd: 0, gainUsd: 0, missingPrices: 0, unknownGains: 0, unmatched: 0, feeTrx: 0, feeUsd: 0 }
      summaries.set(id, s)
    }
    return s
  }
  let missing = 0
  let unknown = 0
  let unmatchedAny = false

  for (const x of sorted) {
    const inRange = x.time >= range.from
    const day = dayOf(x.time)
    const key = x.result === 'SUCCESS' ? assetKey(x) : undefined
    const fee = x.paidByMe ? x.feeTrx : 0
    const row: AccountingRow = {
      time: x.time,
      day,
      txid: x.txid,
      type: x.type,
      direction: x.direction,
      counterparty: x.counterparty ?? '',
      token: key ?? TRX,
      unit: key ? (x.unit ?? '') : TRX,
      amount: 0,
      feeTrx: fee,
      result: x.result,
      note: x.note ?? ''
    }

    if (key) {
      const price = priceOf(prices, key, day)
      const qty = x.value as number
      row.amount = x.sign * qty
      row.priceUsd = price
      row.valueUsd = price === undefined ? undefined : qty * price
      const s = inRange ? sum(key, row.unit, x.time) : undefined
      if (price === undefined && s) {
        missing++
        s.missingPrices++
      }
      if (x.sign > 0) {
        lotsOf(key).push({ qty, cost: price })
        if (s) {
          s.received += qty
          s.receivedUsd += row.valueUsd ?? 0
        }
      } else {
        const c = consume(lotsOf(key), qty)
        if (c.unmatched > 0) {
          row.gainNote = 'unmatched'
          unmatchedAny = unmatchedAny || inRange
        } else if (c.basis === undefined) row.gainNote = 'unknown-basis'
        else if (price === undefined) row.gainNote = 'no-price'
        row.basisUsd = c.basis
        if (!row.gainNote) row.gainUsd = (row.valueUsd as number) - (c.basis as number)
        if (s) {
          s.sent += qty
          s.unmatched += c.unmatched
          if (row.gainUsd === undefined) {
            s.unknownGains++
            unknown++
          } else {
            s.proceedsUsd += row.valueUsd as number
            s.basisUsd += c.basis as number
            s.gainUsd += row.gainUsd
          }
        }
      }
    }

    if (fee > 0) {
      // the burned TRX leaves the lots (no gain: the fee is a cost, not a disposal)
      consume(lotsOf(TRX), fee)
      const p = priceOf(prices, TRX, day)
      row.feeUsd = p === undefined ? undefined : fee * p
      if (inRange) {
        const s = sum(TRX, TRX, x.time)
        s.feeTrx += fee
        if (p === undefined) {
          s.missingPrices++
          missing++
        } else s.feeUsd += fee * p
      }
    }
    if (inRange && (key || fee > 0)) rows.push(row)
  }
  const summary = [...summaries.values()].sort((a, b) => a.year - b.year || (a.token === TRX ? -1 : b.token === TRX ? 1 : a.unit.localeCompare(b.unit)))
  return { rows, summary, missingPrices: missing, unknownGains: unknown, unmatchedAmount: unmatchedAny }
}

// ---------- CSV ----------

export const ROW_HEADER = [
  'time_utc', 'day_utc', 'txid', 'type', 'direction', 'counterparty', 'asset', 'unit', 'amount', 'price_usd', 'value_usd',
  'fee_trx', 'fee_usd', 'cost_basis_usd', 'realized_gain_usd', 'gain_note', 'result', 'note'
]
export const SUMMARY_HEADER = [
  'year', 'asset', 'unit', 'received', 'received_usd', 'sent', 'proceeds_usd', 'cost_basis_usd', 'realized_gain_usd',
  'sends_with_unknown_gain', 'unmatched_amount', 'rows_without_price', 'fees_trx', 'fees_usd'
]

const line = (cells: unknown[]): string => cells.map(cell).join(',')
const n = (v: number | undefined): number | '' => (v === undefined ? '' : Math.round(v * 1e8) / 1e8)

export function rowsCsv(rows: AccountingRow[]): string {
  const lines = [ROW_HEADER.join(',')]
  for (const r of rows) {
    lines.push(
      line([
        new Date(r.time).toISOString(), r.day, r.txid, r.type, r.direction, r.counterparty, r.token, r.unit, n(r.amount), n(r.priceUsd),
        n(r.valueUsd), r.feeTrx || '', n(r.feeUsd), n(r.basisUsd), n(r.gainUsd), r.gainNote, r.result, r.note
      ])
    )
  }
  return lines.join('\n') + '\n'
}

export const SOURCE_NOTES = [
  'Daily USD close: the price at 00:00 UTC ending the day of the transaction (UTC days).',
  'TRX: Binance TRXUSDT daily close, USDT counted as 1 USD. TRC20: CoinGecko daily price (last 365 days only). TRC10: no price.',
  'An empty price is a missing price, never a guess. FIFO cost basis over the cached history; claimed staking rewards and unstaked TRX create no lots.',
  'Not tax advice. Check the rules of your jurisdiction with a professional.'
]

export function summaryCsv(summary: YearSummary[], generated: string): string {
  const lines = [SUMMARY_HEADER.join(',')]
  for (const s of summary) {
    lines.push(
      line([s.year, s.token, s.unit, n(s.received), n(s.receivedUsd), n(s.sent), n(s.proceedsUsd), n(s.basisUsd), n(s.gainUsd), s.unknownGains, n(s.unmatched), s.missingPrices, n(s.feeTrx), n(s.feeUsd)])
    )
  }
  lines.push('')
  lines.push(line(['notes', `generated ${generated}`]))
  for (const t of SOURCE_NOTES) lines.push(line(['notes', t]))
  return lines.join('\n') + '\n'
}
