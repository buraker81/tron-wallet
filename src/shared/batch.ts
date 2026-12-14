/**
 * Batch payouts: CSV parsing and validation (pure, no I/O). Format `address,amount[,token][,note]`, see
 * docs/decisions/0005-batch-and-review.md. Amounts stay decimal strings until converted with toRawUnits.
 */
import { fromRawUnits, toRawUnits } from './units'
import { looksLikeAddress } from './sendSafety'
import { csvCell } from './csvGuard'

export const MAX_ROWS = 500
export const MAX_TEXT_BYTES = 256 * 1024
export const MAX_NOTE_BYTES = 128

/** the part of a TokenConfig the parser needs */
export interface BatchToken {
  id: string
  type: 'trc20' | 'trc10'
  /** TRC20 contract or TRC10 id */
  address: string
  symbol: string
  decimals: number
}

/** 'trx' for the native coin, otherwise a token id from the list */
export const TRX = 'trx'
export const TRX_DECIMALS = 6

export interface BatchRow {
  /** 1-based line number in the input */
  line: number
  address: string
  amount: string
  /** raw units, 0n when the amount is invalid */
  raw: bigint
  /** 'trx' or a token id ('' when the token is unknown) */
  asset: string
  symbol: string
  decimals: number
  note: string
  errors: string[]
  /** line number of an identical earlier row */
  dupOf?: number
  /** how many rows pay this address (incl. this one) */
  addressCount: number
}

export interface BatchParse {
  rows: BatchRow[]
  /** problems with the input as a whole (too many rows, too big) */
  errors: string[]
}

const plainDecimal = /^(\d+(\.\d*)?|\.\d+)$/

/** split text into records of cells (RFC 4180 quotes); delimiter detected from the first data line */
export function splitCsv(text: string): { line: number; cells: string[] }[] {
  const src = text.replace(/^﻿/, '')
  const firstData = src.split(/\r?\n/).find((l) => l.trim() && !l.trim().startsWith('#')) ?? ''
  const delim = [',', ';', '\t'].find((d) => firstData.includes(d)) ?? ','
  const out: { line: number; cells: string[] }[] = []
  let cells: string[] = []
  let cell = ''
  let quoted = false
  let line = 1
  let start = 1
  const endRecord = () => {
    cells.push(cell)
    cell = ''
    const first = cells[0]?.trim() ?? ''
    const blank = cells.length === 1 && first === ''
    if (!blank && !first.startsWith('#')) out.push({ line: start, cells: cells.map((c) => c.trim()) })
    cells = []
  }
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else {
        if (ch === '\n') line++
        cell += ch
      }
    } else if (ch === '"' && cell === '') quoted = true
    else if (ch === delim) {
      cells.push(cell)
      cell = ''
    } else if (ch === '\r') continue
    else if (ch === '\n') {
      endRecord()
      line++
      start = line
    } else cell += ch
  }
  if (cell !== '' || cells.length) endRecord()
  return out
}

/** resolve the token column: '' / trx = TRX; symbol, contract, TRC10 id or token id otherwise */
export function resolveAsset(cell: string, tokens: BatchToken[]): { asset: string; symbol: string; decimals: number } | string {
  const c = cell.trim()
  if (!c || c.toLowerCase() === 'trx') return { asset: TRX, symbol: 'TRX', decimals: TRX_DECIMALS }
  const hit = (t: BatchToken) => ({ asset: t.id, symbol: t.symbol, decimals: t.decimals })
  const exact = tokens.filter((t) => t.id === c || t.address === c)
  if (exact.length === 1) return hit(exact[0])
  const bySymbol = tokens.filter((t) => t.symbol.toLowerCase() === c.toLowerCase())
  if (bySymbol.length === 1) return hit(bySymbol[0])
  if (bySymbol.length > 1) return `token "${c}" is ambiguous: use its contract address or id`
  return `unknown token "${c}": add it in the tokens dialog first`
}

export function parseBatch(text: string, tokens: BatchToken[]): BatchParse {
  const errors: string[] = []
  if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) {
    return { rows: [], errors: [`input is larger than ${MAX_TEXT_BYTES / 1024} KB`] }
  }
  let records = splitCsv(text)
  if (records[0]?.cells[0]?.toLowerCase() === 'address') records = records.slice(1)
  if (records.length > MAX_ROWS) {
    errors.push(`${records.length} rows: the limit is ${MAX_ROWS}, split the file`)
    records = records.slice(0, MAX_ROWS)
  }
  const rows: BatchRow[] = records.map(({ line, cells }) => {
    const [address = '', amount = '', token = '', note = ''] = cells
    const errs: string[] = []
    if (cells.length > 4) errs.push('more than 4 columns (put commas inside a note in quotes)')
    if (!looksLikeAddress(address)) errs.push('not a TRON address (T + 33 base58 characters)')
    const res = resolveAsset(token, tokens)
    const asset = typeof res === 'string' ? { asset: '', symbol: token, decimals: 0 } : res
    if (typeof res === 'string') errs.push(res)
    let raw = 0n
    if (!plainDecimal.test(amount)) errs.push(amount ? `amount "${amount}" is not a plain decimal number` : 'amount is missing')
    else if (typeof res !== 'string') {
      try {
        raw = toRawUnits(amount, res.decimals)
        if (raw <= 0n) errs.push('amount must be above zero')
      } catch (e: any) {
        errs.push(String(e.message).replace(/^Invalid amount: .*/, `invalid amount "${amount}"`))
      }
    }
    if (new TextEncoder().encode(note).length > MAX_NOTE_BYTES) errs.push(`note is longer than ${MAX_NOTE_BYTES} bytes`)
    return { line, address, amount, raw, ...asset, note, errors: errs, addressCount: 1 }
  })
  // dedupe and per-address counts
  const seen = new Map<string, number>()
  const count = new Map<string, number>()
  for (const r of rows) count.set(r.address, (count.get(r.address) ?? 0) + 1)
  for (const r of rows) {
    r.addressCount = count.get(r.address) ?? 1
    if (r.errors.length) continue
    const key = [r.address, r.asset, r.raw, r.note].join('|')
    const prev = seen.get(key)
    if (prev !== undefined) r.dupOf = prev
    else seen.set(key, r.line)
  }
  return { rows, errors }
}

export interface AssetTotal {
  symbol: string
  decimals: number
  raw: bigint
  count: number
}

/** totals per asset in raw units, over the given rows */
export function totalsByAsset(rows: BatchRow[]): Map<string, AssetTotal> {
  const out = new Map<string, AssetTotal>()
  for (const r of rows) {
    const t = out.get(r.asset) ?? { symbol: r.symbol, decimals: r.decimals, raw: 0n, count: 0 }
    t.raw += r.raw
    t.count++
    out.set(r.asset, t)
  }
  return out
}

/** display number of a raw total (precision beyond ~15 digits is lost, fine for a comparison with a balance) */
export const totalNumber = (t: { raw: bigint; decimals: number }) => fromRawUnits(t.raw, t.decimals)

export interface FeeShape {
  /** `${asset}|a` (recipient active) or `${asset}|n` (new recipient: first payment activates it) */
  key: string
  asset: string
  activated: boolean
  count: number
  /** index (into the given rows) of a row to estimate with */
  sample: number
}

/**
 * Group rows into fee shapes so a batch needs one estimate per shape instead of one per row. A recipient that is
 * not activated pays the activation fee on its first row only; later rows to it count as activated.
 * `activated[address]`: false = not activated, true / null / missing = treat as activated.
 */
/** the shape key of every row, in row order (a new address is new only for its first row) */
export function rowShapeKeys(rows: BatchRow[], activated: Record<string, boolean | null | undefined>): string[] {
  const activatedNow = new Set<string>()
  return rows.map((r) => {
    const isNew = activated[r.address] === false && !activatedNow.has(r.address)
    activatedNow.add(r.address)
    return `${r.asset}|${isNew ? 'n' : 'a'}`
  })
}

export function feeShapes(rows: BatchRow[], activated: Record<string, boolean | null | undefined>): FeeShape[] {
  const shapes = new Map<string, FeeShape>()
  const keys = rowShapeKeys(rows, activated)
  rows.forEach((r, i) => {
    const key = keys[i]
    const isNew = key.endsWith('|n')
    const s = shapes.get(key)
    if (s) s.count++
    else shapes.set(key, { key, asset: r.asset, activated: !isNew, count: 1, sample: i })
  })
  return [...shapes.values()]
}

/** total estimated TRX: sum of (per shape estimate * rows in the shape) */
export function sumShapeFees(shapes: FeeShape[], trxByKey: Record<string, number | undefined>): number {
  return shapes.reduce((sum, s) => sum + (trxByKey[s.key] ?? 0) * s.count, 0)
}

export type RowState = 'waiting' | 'sending' | 'sent' | 'pending' | 'failed' | 'skipped'

export interface RowResult {
  state: RowState
  txid?: string
  message?: string
}


/** result file: one line per input row with its status and txid */
export function toResultCsv(rows: BatchRow[], results: Record<number, RowResult | undefined>): string {
  const head = 'line,address,amount,token,note,status,txid,message'
  const body = rows.map((r) => {
    const res = results[r.line]
    return [r.line, r.address, r.amount, r.symbol, r.note, res?.state ?? 'skipped', res?.txid ?? '', res?.message ?? '']
      .map((v) => csvCell(String(v)))
      .join(',')
  })
  return [head, ...body].join('\n') + '\n'
}
