/**
 * Columnar history index (ADR 0042, W45). One account's processed history as typed arrays plus string tables instead
 * of `HistoryItem` objects: ~70 bytes per row instead of ~1 KB, and every aggregate the history / insights tabs need
 * is one tight loop over the arrays. Full items are only materialised for the rows that leave the main process
 * (read back from the `items` table by the main process; `mergeOverlay` / `patchReceipt` rebuild them exactly).
 *
 * Rows are the *source* items: the `all` feed (keyed by txid) and the token feeds (`trc20` / `usdt`, keyed by row
 * uid), in insertion order, which is the order the old in-memory maps had. The merged view (`buildMergedSteps`) is
 * what `mergeFeeds` returned: a permutation sorted newest first plus "overlay" links (our own TRC20 send: the
 * contract-call row gets the token details). Results are identical to the object-based helpers in historyData.ts /
 * anomaly.ts (tested in test/historyColumns.test.ts).
 *
 * Pure: no Node / Electron imports.
 */
import type { Counterparty, CounterpartyFlow, CounterpartySort, HistoryItem } from './types'
import { ZERO_FEES, type FeeSplit } from './txtypes'
import { OTHER_TOKENS, DAY, emptyIncoming, incomingAsset, incomingBreakdown, type FeeBucket, type Filters, type IncomingParts, type Totals, type TokenFlow, type SeriesPoint } from './historyData'
import type { AnomalyInput } from './anomaly'
import type { Steps } from './chunked'

// ---------- string tables ----------

export class StringTable {
  readonly list: string[] = []
  private readonly ids = new Map<string, number>()
  /** id of `s`, added when new */
  id(s: string): number {
    let i = this.ids.get(s)
    if (i === undefined) {
      i = this.list.length
      this.list.push(s)
      this.ids.set(s, i)
    }
    return i
  }
  /** id of `s` or -1 (never adds) */
  find(s: string): number {
    return this.ids.get(s) ?? -1
  }
  get size(): number {
    return this.list.length
  }
  /** rough heap bytes (strings + map entries) */
  bytes(): number {
    let b = 0
    for (const s of this.list) b += 24 + s.length
    return b + this.list.length * 40
  }
}

/** kinds and results are small closed sets: one table for every account */
const KINDS = new StringTable()
const RESULTS = new StringTable()
const SUCCESS = RESULTS.id('SUCCESS')
const CONTRACT_CALL = KINDS.id('contract-call')
const TRC20 = KINDS.id('trc20')
const kindId = (k: string): number => {
  const i = KINDS.id(k)
  if (i > 255) throw new Error('too many history kinds')
  return i
}
const resultId = (r: string): number => {
  const i = RESULTS.id(r)
  if (i > 255) throw new Error('too many tx results')
  return i
}

export const DIRS: HistoryItem['direction'][] = ['in', 'out', 'self', 'other']
const DIR_ID: Record<string, number> = { in: 0, out: 1, self: 2, other: 3 }
const D_IN = 0
const D_OUT = 1

export const FEE_KEYS = Object.keys(ZERO_FEES) as (keyof FeeSplit)[]
const NF = FEE_KEYS.length

type Column = Float64Array | Int32Array | Uint32Array | Uint8Array | Int8Array | Uint16Array

/** a copy of `a` with `cap` elements (new elements filled with `fill`) */
function resized<T extends Column>(a: T, cap: number, fill = 0): T {
  const b = new (a.constructor as any)(cap) as T
  if (fill) b.fill(fill)
  b.set((a.length > cap ? a.subarray(0, cap) : a) as any)
  return b
}

// ---------- hashing / txids ----------

/** FNV-1a 32 of a string (row uids of the token feeds) */
export function hash32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

const HEX = '0123456789abcdef'
const BYTE_HEX: string[] = Array.from({ length: 256 }, (_, i) => HEX[i >> 4] + HEX[i & 15])
const hexVal = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : -1)

/** Every txid once: 32 bytes each for lower-case hex txids (the usual case), a string otherwise. */
class TxidStore {
  n = 0
  bytes = new Uint8Array(32 * 1024)
  other = new Map<number, string>()
  /** open addressing: slot -> txid id + 1 (0 = empty) */
  table = new Int32Array(2048)
  /** per txid: the `all` feed row, the first token row (chain through HistoryColumns.tokNext) */
  allRow = new Int32Array(1024).fill(-1)
  tokHead = new Int32Array(1024).fill(-1)
  private scratch = new Uint8Array(32)

  /** parse a 64-char lower-case hex txid into scratch; false when it isn't one */
  private parse(s: string): boolean {
    if (s.length !== 64) return false
    const b = this.scratch
    for (let i = 0; i < 32; i++) {
      const hi = hexVal(s.charCodeAt(2 * i))
      const lo = hexVal(s.charCodeAt(2 * i + 1))
      if (hi < 0 || lo < 0) return false
      b[i] = (hi << 4) | lo
    }
    return true
  }

  private slotOf(s: string, isHex: boolean): { slot: number; id: number } {
    const mask = this.table.length - 1
    const b = this.scratch
    let h = isHex ? ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0 : hash32(s)
    for (let slot = h & mask; ; slot = (slot + 1) & mask) {
      const v = this.table[slot]
      if (v === 0) return { slot, id: -1 }
      const id = v - 1
      if (isHex) {
        if (!this.other.has(id)) {
          const o = id * 32
          let eq = true
          for (let i = 0; i < 32; i++) {
            if (this.bytes[o + i] !== b[i]) {
              eq = false
              break
            }
          }
          if (eq) return { slot, id }
        }
      } else if (this.other.get(id) === s) return { slot, id }
      h++
    }
  }

  find(s: string): number {
    return this.slotOf(s, this.parse(s)).id
  }

  id(s: string): number {
    const isHex = this.parse(s)
    const hit = this.slotOf(s, isHex)
    if (hit.id >= 0) return hit.id
    const id = this.n++
    if (id >= this.allRow.length) this.growIds()
    if (isHex) this.bytes.set(this.scratch, id * 32)
    else this.other.set(id, s)
    this.table[hit.slot] = id + 1
    if (this.n * 2 > this.table.length) this.rehash()
    return id
  }

  str(id: number): string {
    const o = this.other.get(id)
    if (o !== undefined) return o
    let s = ''
    const off = id * 32
    for (let i = 0; i < 32; i++) s += BYTE_HEX[this.bytes[off + i]]
    return s
  }

  private growIds(cap = this.allRow.length * 2): void {
    this.bytes = resized(this.bytes, cap * 32)
    this.allRow = resized(this.allRow, cap, -1)
    this.tokHead = resized(this.tokHead, cap, -1)
  }

  /** drop unused capacity (after a bulk load) */
  compact(slack: number): void {
    if (this.allRow.length > this.n + slack) this.growIds(this.n + slack)
  }

  private rehash(): void {
    const table = new Int32Array(this.table.length * 2)
    const mask = table.length - 1
    for (let id = 0; id < this.n; id++) {
      const o = this.other.get(id)
      const off = id * 32
      let slot =
        (o !== undefined
          ? hash32(o)
          : ((this.bytes[off] << 24) | (this.bytes[off + 1] << 16) | (this.bytes[off + 2] << 8) | this.bytes[off + 3]) >>> 0) & mask
      while (table[slot] !== 0) slot = (slot + 1) & mask
      table[slot] = id + 1
    }
    this.table = table
  }

  memBytes(): number {
    let b = this.bytes.byteLength + this.table.byteLength + this.allRow.byteLength + this.tokHead.byteLength
    for (const s of this.other.values()) b += 60 + s.length
    return b
  }
}

// ---------- columns ----------

/** row flags */
export const F_PAID = 1
export const F_CREATED = 2
export const F_USDT = 4
export const F_RECEIPT = 8
export const F_APPROVAL = 16
/** amount === `${value} ${unit}` */
const F_AMT_DEFAULT = 32
/** amount is another string (in `amounts`) */
const F_AMT_OTHER = 64
const F_NOTE = 128
/** row from a token feed (trc20 / usdt) */
export const F_TOKEN = 256
/** the token feed whose item is current: usdt (else trc20) */
export const F_USDT_FEED = 512
/** createdAccount / isUsdt present on the item (false vs absent, so materialised items are identical) */
const F_CREATED_DEF = 1024
const F_USDT_DEF = 2048
/** token row uid seen in the trc20 / usdt feed (per-feed row counts) */
const F_IN_TRC20 = 4096
const F_IN_USDT = 8192

export type FeedName = 'all' | 'trc20' | 'usdt'

/** what a receipt says about an incoming tx (receipts table, sun) */
export interface ReceiptRow {
  fee: number
  net_fee: number
  energy_fee: number
  energy: number
  bandwidth: number
}

const SUN = 1_000_000
const NONE = -1

export class HistoryColumns {
  n = 0
  /** bumped on every change; derived results are valid for one version */
  version = 0
  /** bumped when rows are added / replaced (the merged view depends on rows, not on receipts) */
  rowsVersion = 0
  /** distinct uids per feed (what the raw `rows` table holds for the feed, as far as it was loaded) */
  readonly feedRows: Record<FeedName, number> = { all: 0, trc20: 0, usdt: 0 }
  time = new Float64Array(1024)
  /** NaN = undefined */
  value = new Float64Array(1024)
  /** index into `fees` (feeTrx + split, 8 numbers), -1 = all zero */
  feeRef = new Int32Array(1024)
  energy = new Uint32Array(1024)
  bandwidth = new Uint32Array(1024)
  kind = new Uint8Array(1024)
  dir = new Uint8Array(1024)
  sign = new Int8Array(1024)
  result = new Uint8Array(1024)
  flags = new Uint16Array(1024)
  /** string table ids, -1 = undefined */
  type = new Int32Array(1024)
  cp = new Int32Array(1024)
  token = new Int32Array(1024)
  unit = new Int32Array(1024)
  method = new Int32Array(1024)
  tx = new Int32Array(1024)
  /** token rows: hash32 of the row uid; next token row of the same txid */
  uidH = new Uint32Array(1024)
  tokNext = new Int32Array(1024)
  fees = new Float64Array(8 * 256)
  feeN = 0
  /** energy / bandwidth that don't fit a Uint32 (never seen, kept exact anyway) */
  big = new Map<number, { energy: number; bandwidth: number }>()
  notes = new Map<number, string>()
  amounts = new Map<number, string>()
  approvals = new Map<number, NonNullable<HistoryItem['approval']>>()
  readonly strings = new StringTable()
  readonly txids = new TxidStore()

  /** drop unused capacity after a bulk load (an eighth is kept for the rows sync adds later) */
  compact(): void {
    const slack = Math.max(256, this.n >> 3)
    if (this.time.length > this.n + slack) this.grow(this.n + slack)
    if (this.fees.length > (this.feeN + slack) * 8) this.fees = resized(this.fees, (this.feeN + slack) * 8)
    this.txids.compact(slack)
  }

  private grow(cap = this.time.length * 2): void {
    const g = <T extends Column>(a: T): T => resized(a, cap)
    this.time = g(this.time)
    this.value = g(this.value)
    this.feeRef = g(this.feeRef)
    this.energy = g(this.energy)
    this.bandwidth = g(this.bandwidth)
    this.kind = g(this.kind)
    this.dir = g(this.dir)
    this.sign = g(this.sign)
    this.result = g(this.result)
    this.flags = g(this.flags)
    this.type = g(this.type)
    this.cp = g(this.cp)
    this.token = g(this.token)
    this.unit = g(this.unit)
    this.method = g(this.method)
    this.tx = g(this.tx)
    this.uidH = g(this.uidH)
    this.tokNext = g(this.tokNext)
  }

  private sid(s: string | undefined): number {
    return s === undefined || s === null ? NONE : this.strings.id(s)
  }

  str(id: number): string | undefined {
    return id < 0 ? undefined : this.strings.list[id]
  }

  txid(row: number): string {
    return this.txids.str(this.tx[row])
  }

  /** the row of a token-feed uid, or -1 */
  findToken(txid: string, uid: string): number {
    const tid = this.txids.find(txid)
    if (tid < 0) return -1
    const h = hash32(uid)
    for (let r = this.txids.tokHead[tid]; r >= 0; r = this.tokNext[r]) if (this.uidH[r] === h) return r
    return -1
  }

  /** Insert an item (or replace the item of the same uid in place, like Map.set). Returns its row. */
  set(feed: FeedName, uid: string, x: HistoryItem): number {
    const t = this.txids
    let r: number
    let tid: number
    if (feed === 'all') {
      tid = t.id(uid)
      r = t.allRow[tid]
      if (r < 0) {
        r = this.newRow()
        t.allRow[tid] = r
        this.feedRows.all++
      }
    } else {
      tid = t.id(x.txid)
      const h = hash32(uid)
      r = -1
      for (let q = t.tokHead[tid]; q >= 0; q = this.tokNext[q]) {
        if (this.uidH[q] === h) {
          r = q
          break
        }
      }
      if (r < 0) {
        r = this.newRow()
        this.uidH[r] = h
        this.tokNext[r] = t.tokHead[tid]
        t.tokHead[tid] = r
      }
    }
    this.tx[r] = tid
    // which token feeds hold this uid (kept across replacements; a new row starts with flags 0)
    const seen = this.flags[r] & (F_IN_TRC20 | F_IN_USDT)
    const bit = feed === 'trc20' ? F_IN_TRC20 : feed === 'usdt' ? F_IN_USDT : 0
    if (bit && !(seen & bit)) this.feedRows[feed]++
    this.write(r, x, feed)
    this.flags[r] |= seen | bit
    this.version++
    this.rowsVersion++
    return r
  }

  private newRow(): number {
    if (this.n === this.time.length) this.grow()
    const r = this.n++
    this.feeRef[r] = NONE
    this.tokNext[r] = NONE
    return r
  }

  private write(r: number, x: HistoryItem, feed: FeedName): void {
    this.time[r] = x.time
    this.value[r] = x.value === undefined || x.value === null ? NaN : x.value
    this.setFees(r, x.feeTrx, x.fees)
    this.setRes(r, x.energy, x.bandwidth)
    this.kind[r] = kindId(x.kind)
    this.dir[r] = DIR_ID[x.direction] ?? 3
    this.sign[r] = x.sign
    this.result[r] = resultId(x.result)
    let f = 0
    if (x.paidByMe) f |= F_PAID
    if (x.createdAccount) f |= F_CREATED
    if (x.createdAccount !== undefined && x.createdAccount !== null) f |= F_CREATED_DEF
    if (x.isUsdt) f |= F_USDT
    if (x.isUsdt !== undefined && x.isUsdt !== null) f |= F_USDT_DEF
    if (x.receipt) f |= F_RECEIPT
    if (feed !== 'all') f |= F_TOKEN
    if (feed === 'usdt') f |= F_USDT_FEED
    this.amounts.delete(r)
    if (x.amount !== undefined && x.amount !== null) {
      if (x.value !== undefined && x.value !== null && x.amount === `${x.value} ${x.unit}`) f |= F_AMT_DEFAULT
      else {
        f |= F_AMT_OTHER
        this.amounts.set(r, x.amount)
      }
    }
    if (x.note !== undefined && x.note !== null) {
      f |= F_NOTE
      this.notes.set(r, x.note)
    } else this.notes.delete(r)
    if (x.approval) {
      f |= F_APPROVAL
      this.approvals.set(r, x.approval)
    } else this.approvals.delete(r)
    this.flags[r] = f
    this.type[r] = this.sid(x.type)
    this.cp[r] = this.sid(x.counterparty)
    this.token[r] = this.sid(x.tokenContract)
    this.unit[r] = this.sid(x.unit)
    this.method[r] = this.sid(x.method)
  }

  private setFees(r: number, feeTrx: number, fees: FeeSplit | undefined): void {
    let zero = !feeTrx
    if (zero && fees) for (const k of FEE_KEYS) if (fees[k]) zero = false
    if (zero) {
      this.feeRef[r] = NONE
      return
    }
    let ref = this.feeRef[r]
    if (ref < 0) {
      ref = this.feeN++
      if (ref * 8 + 8 > this.fees.length) this.fees = resized(this.fees, this.fees.length * 2)
      this.feeRef[r] = ref
    }
    const o = ref * 8
    this.fees[o] = feeTrx
    for (let k = 0; k < NF; k++) this.fees[o + 1 + k] = fees ? (fees[FEE_KEYS[k]] ?? 0) : 0
  }

  private setRes(r: number, energy: number, bandwidth: number): void {
    if (energy >>> 0 === energy && bandwidth >>> 0 === bandwidth) {
      this.energy[r] = energy
      this.bandwidth[r] = bandwidth
      this.big.delete(r)
    } else {
      this.energy[r] = 0
      this.bandwidth[r] = 0
      this.big.set(r, { energy, bandwidth })
    }
  }

  feeTrx(r: number): number {
    const ref = this.feeRef[r]
    return ref < 0 ? 0 : this.fees[ref * 8]
  }
  /** fee split part k (FEE_KEYS order) */
  fee(r: number, k: number): number {
    const ref = this.feeRef[r]
    return ref < 0 ? 0 : this.fees[ref * 8 + 1 + k]
  }
  energyOf(r: number): number {
    return this.big.get(r)?.energy ?? this.energy[r]
  }
  bandwidthOf(r: number): number {
    return this.big.get(r)?.bandwidth ?? this.bandwidth[r]
  }
  amountOf(r: number): string | undefined {
    const f = this.flags[r]
    if (f & F_AMT_DEFAULT) return `${this.value[r]} ${this.str(this.unit[r])}`
    if (f & F_AMT_OTHER) return this.amounts.get(r)
    return undefined
  }
  kindOf(r: number): string {
    return KINDS.list[this.kind[r]]
  }
  resultOf(r: number): string {
    return RESULTS.list[this.result[r]]
  }

  /** An incoming token transfer started by someone else (its fees are only known from the receipt). */
  isIncoming(r: number): boolean {
    return !(this.flags[r] & F_PAID) && this.dir[r] === D_IN && this.kind[r] === TRC20
  }

  /** Apply a receipt to a row (same numbers as the old applyReceipt on the item). */
  patchReceipt(r: number, rec: ReceiptRow): void {
    const fee = Number(rec.fee) / SUN
    const bandwidth = Number(rec.net_fee) / SUN
    const energy = Number(rec.energy_fee) / SUN
    const fees: FeeSplit = { ...ZERO_FEES, bandwidth, energy, other: Math.max(0, Math.round((fee - bandwidth - energy) * 1e6) / 1e6) }
    this.setFees(r, fee, fees)
    this.setRes(r, Number(rec.energy), Number(rec.bandwidth))
    this.flags[r] |= F_RECEIPT
    this.version++
  }

  /** token rows of a txid */
  *tokenRows(tid: number): Generator<number> {
    for (let r = this.txids.tokHead[tid]; r >= 0; r = this.tokNext[r]) yield r
  }

  memBytes(): number {
    const arrays = [this.time, this.value, this.feeRef, this.energy, this.bandwidth, this.kind, this.dir, this.sign, this.result, this.flags,
      this.type, this.cp, this.token, this.unit, this.method, this.tx, this.uidH, this.tokNext, this.fees]
    let b = 0
    for (const a of arrays) b += a.byteLength
    b += (this.notes.size + this.amounts.size + this.approvals.size + this.big.size) * 80
    return b + this.strings.bytes() + this.txids.memBytes()
  }
}

/** The item of a row, rebuilt from the columns (identical to the item that was set, receipt applied). */
export function itemOf(c: HistoryColumns, r: number): HistoryItem {
  const f = c.flags[r]
  const fees = { ...ZERO_FEES }
  const ref = c.feeRef[r]
  if (ref >= 0) for (let k = 0; k < NF; k++) fees[FEE_KEYS[k]] = c.fees[ref * 8 + 1 + k]
  const x: HistoryItem = {
    txid: c.txid(r),
    time: c.time[r],
    type: c.str(c.type[r]) as string,
    kind: KINDS.list[c.kind[r]],
    direction: DIRS[c.dir[r]],
    sign: c.sign[r] as HistoryItem['sign'],
    result: RESULTS.list[c.result[r]],
    paidByMe: !!(f & F_PAID),
    feeTrx: ref >= 0 ? c.fees[ref * 8] : 0,
    fees,
    energy: c.energyOf(r),
    bandwidth: c.bandwidthOf(r)
  }
  if (c.cp[r] >= 0) x.counterparty = c.str(c.cp[r])
  const amount = c.amountOf(r)
  if (amount !== undefined) x.amount = amount
  if (!Number.isNaN(c.value[r])) x.value = c.value[r]
  if (c.unit[r] >= 0) x.unit = c.str(c.unit[r])
  if (c.token[r] >= 0) x.tokenContract = c.str(c.token[r])
  if (f & F_USDT_DEF) x.isUsdt = !!(f & F_USDT)
  if (f & F_CREATED_DEF) x.createdAccount = !!(f & F_CREATED)
  if (f & F_NOTE) x.note = c.notes.get(r)
  if (c.method[r] >= 0) x.method = c.str(c.method[r])
  if (f & F_APPROVAL) x.approval = { ...c.approvals.get(r)! }
  if (f & F_RECEIPT) x.receipt = true
  return x
}

/** The merged item at a base row of the merged view (mergeFeeds' object). */
export function mergedItem(c: HistoryColumns, v: MergedView, b: number): HistoryItem {
  const o = v.overlay[b]
  const x = itemOf(c, b)
  return o >= 0 ? mergeOverlay(x, itemOf(c, o)) : x
}

/** The merged item of a contract-call row and the TRC20 transfer of the same tx (exactly what mergeFeeds made). */
export function mergeOverlay(row: HistoryItem, t: HistoryItem): HistoryItem {
  return {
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
  }
}

// ---------- merged view ----------

export interface MergedView {
  version: number
  /** base rows, newest first (stable: ties keep the all-feed-then-extras insertion order) */
  order: Int32Array
  /** per row: the token row merged into this contract-call row, -1 none */
  overlay: Int32Array
  /** rows when built */
  n: number
}

/** `mergeFeeds` over the columns: same rows, same order. Sliced. */
export function* buildMergedSteps(c: HistoryColumns, slice = 16384): Steps<MergedView> {
  const n = c.n
  const version = c.version
  const overlay = new Int32Array(n).fill(-1)
  const seq = new Int32Array(n)
  let m = 0
  const flags = c.flags
  for (let r = 0; r < n; r++) {
    if (!(flags[r] & F_TOKEN)) seq[m++] = r
    if (r % slice === slice - 1) yield
  }
  const allRow = c.txids.allRow
  for (let r = 0; r < n; r++) {
    if (flags[r] & F_TOKEN) {
      const b = allRow[c.tx[r]]
      if (b < 0) seq[m++] = r
      else if (c.kind[b] === CONTRACT_CALL && overlay[b] < 0) overlay[b] = r
    }
    if (r % slice === slice - 1) yield
  }
  const order = yield* sortByTimeDescSteps(seq.subarray(0, m), c.time, slice)
  return { version, order, overlay, n }
}

/** Stable bottom-up merge sort of row ids by time, newest first. Sliced. Returns a new array. */
export function* sortByTimeDescSteps(ids: Int32Array, time: Float64Array, slice = 16384): Steps<Int32Array> {
  const n = ids.length
  let a = Int32Array.from(ids)
  let b = new Int32Array(n)
  // runs of 32 by insertion sort (stable)
  const RUN = 32
  let work = 0
  for (let lo = 0; lo < n; lo += RUN) {
    const hi = Math.min(n, lo + RUN)
    for (let i = lo + 1; i < hi; i++) {
      const v = a[i]
      const tv = time[v]
      let j = i - 1
      while (j >= lo && time[a[j]] < tv) {
        a[j + 1] = a[j]
        j--
      }
      a[j + 1] = v
    }
    work += RUN * 4
    if (work >= slice) {
      work = 0
      yield
    }
  }
  for (let width = RUN; width < n; width *= 2) {
    for (let lo = 0; lo < n; lo += 2 * width) {
      const mid = Math.min(n, lo + width)
      const hi = Math.min(n, lo + 2 * width)
      let i = lo
      let j = mid
      let k = lo
      while (i < mid && j < hi) {
        // ties take the left run first: stable
        b[k++] = time[a[j]] > time[a[i]] ? a[j++] : a[i++]
      }
      while (i < mid) b[k++] = a[i++]
      while (j < hi) b[k++] = a[j++]
      work += hi - lo
      if (work >= slice) {
        work = 0
        yield
      }
    }
    const t = a
    a = b
    b = t
  }
  return a
}

/** Count of merged rows with time >= from (the order is newest first). */
export function rangeCount(v: MergedView, time: Float64Array, from: number): number {
  let lo = 0
  let hi = v.order.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (time[v.order[mid]] >= from) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Merged rows oldest first, as the stable ascending sort of the merged list leaves them (anomaly rules). */
export function ascendingOrder(v: MergedView, time: Float64Array): Int32Array {
  const o = v.order
  const n = o.length
  const out = new Int32Array(n)
  let k = 0
  let end = n
  while (end > 0) {
    // the group of equal times ending at `end`, kept in its own order
    let start = end - 1
    const t = time[o[start]]
    while (start > 0 && time[o[start - 1]] === t) start--
    for (let i = start; i < end; i++) out[k++] = o[i]
    end = start
  }
  return out
}

// ---------- query scan ----------

export interface ScanInput {
  from: number
  filters: Filters
  /** address -> label text */
  labels: Map<string, string>
  /** contracts / TRC10 ids of listed tokens (OTHER_TOKENS filter) */
  listed: ReadonlySet<string>
  /** the chart days (dayList) as UTC day numbers, oldest first */
  dayNums: number[]
  days: string[]
}

export interface ScanResult {
  /** rows in range (before filters) */
  rangeTotal: number
  /** merged positions (into view.order) of the filtered rows, in order */
  filtered: Int32Array
  total: number
  counts: [string, number][]
  totals: Totals
  buckets: FeeBucket[]
}

export const filtersActive = (f: Filters): boolean =>
  f.kinds.length > 0 || !!f.token || f.direction !== 'all' || f.result !== 'all' || f.search.trim() !== ''

/** A filter predicate over merged rows (base row b, overlay o; transfer fields come from o when set). */
export function makeFilter(c: HistoryColumns, f: Filters, labels: Map<string, string>, listed: ReadonlySet<string>): ((b: number, o: number) => boolean) | undefined {
  if (!filtersActive(f)) return undefined
  const q = f.search.trim().toLowerCase()
  const kinds = new Set<number>()
  let kindNone = false
  for (const k of f.kinds) {
    const i = KINDS.find(k)
    if (i >= 0) kinds.add(i)
    else kindNone = true
  }
  const kindFilter = f.kinds.length > 0
  if (kindFilter && !kinds.size && kindNone) return () => false
  // per token id: passes the token filter? (0 unknown, 1 yes, 2 no)
  const tokOk = new Uint8Array(c.strings.size + 1)
  const tokenPass = (id: number): boolean => {
    if (id < 0) return false
    let v = id < tokOk.length ? tokOk[id] : 0
    if (!v) {
      const s = c.strings.list[id]
      v = (f.token === OTHER_TOKENS ? listed.has(s) : s !== f.token) ? 2 : 1
      if (id < tokOk.length) tokOk[id] = v
    }
    return v === 1
  }
  const search = q ? makeSearch(c, q, labels) : undefined
  const wantDir = f.direction === 'in' ? D_IN : f.direction === 'out' ? D_OUT : -1
  return (b, o) => {
    const s = o >= 0 ? o : b
    if (kindFilter && !kinds.has(o >= 0 ? TRC20 : c.kind[b])) return false
    if (f.token && !tokenPass(c.token[s])) return false
    if (wantDir >= 0 && c.dir[s] !== wantDir) return false
    if (f.result === 'success' && c.result[b] !== SUCCESS) return false
    if (f.result === 'failed' && c.result[b] === SUCCESS) return false
    return search ? search(b, o) : true
  }
}

/**
 * The search of applyFilters: [txid, counterparty, note, type, amount, label].filter(Boolean).join(' ') contains q.
 * A query without a space can't match across two fields, so each field is checked on its own (string-table entries
 * once per query); with a space the joined text is built per row as before.
 */
function makeSearch(c: HistoryColumns, q: string, labels: Map<string, string>): (b: number, o: number) => boolean {
  const lower = (s: string | undefined) => (s ? s.toLowerCase() : '')
  if (q.includes(' ')) {
    return (b, o) => {
      const s = o >= 0 ? o : b
      const cp = c.str(c.cp[s])
      const hay = [c.txid(b), cp, c.notes.get(b), c.str(c.type[s]), c.amountOf(s), cp && labels.get(cp)].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(q)
    }
  }
  const memo = new Int8Array(c.strings.size) // 0 unknown, 1 match, 2 no
  const strMatch = (id: number): boolean => {
    if (id < 0) return false
    let v = id < memo.length ? memo[id] : 0
    if (!v) {
      v = lower(c.strings.list[id]).includes(q) ? 1 : 2
      if (id < memo.length) memo[id] = v
    }
    return v === 1
  }
  const labelMemo = new Int8Array(c.strings.size)
  const labelMatch = (id: number): boolean => {
    if (id < 0) return false
    let v = id < labelMemo.length ? labelMemo[id] : 0
    if (!v) {
      v = lower(labels.get(c.strings.list[id])).includes(q) ? 1 : 2
      if (id < labelMemo.length) labelMemo[id] = v
    }
    return v === 1
  }
  const hexQuery = /^[0-9a-f]+$/.test(q)
  const txMemo = new Map<number, boolean>()
  return (b, o) => {
    const s = o >= 0 ? o : b
    const tid = c.tx[b]
    const other = c.txids.other.get(tid)
    if (other !== undefined) {
      let m = txMemo.get(tid)
      if (m === undefined) txMemo.set(tid, (m = other.toLowerCase().includes(q)))
      if (m) return true
    } else if (hexQuery && c.txids.str(tid).includes(q)) return true
    if (strMatch(c.cp[s]) || strMatch(c.type[s]) || labelMatch(c.cp[s])) return true
    const f = c.flags[b]
    if (f & F_NOTE && lower(c.notes.get(b)).includes(q)) return true
    const fs = c.flags[s]
    if (fs & F_AMT_DEFAULT) {
      // `${value} ${unit}`: q has no space, so it is inside one of the two parts
      if (String(c.value[s]).toLowerCase().includes(q)) return true
      if (c.unit[s] < 0 ? 'undefined'.includes(q) : strMatch(c.unit[s])) return true
    } else if (fs & F_AMT_OTHER && lower(c.amounts.get(s)).includes(q)) return true
    return false
  }
}

const emptyTotals = (): Totals => ({
  txs: 0,
  paid: 0,
  fee: 0,
  fees: { ...ZERO_FEES },
  feeTxs: Object.fromEntries(Object.keys(ZERO_FEES).map((k) => [k, 0])) as Record<keyof FeeSplit, number>,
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
})

/**
 * Totals accumulator over merged rows (same numbers and order of additions as totalsBuilder). `add` returns the
 * sender fee when the row counts as an incoming tx with a known fee (once per txid), else -1 (for the fee buckets).
 */
export function totalsAcc(c: HistoryColumns): {
  add(b: number, o: number): number
  result(): Totals
  /** the unfinished totals (incoming lists empty, `tokens` = flows so far) and the incoming parts (day summaries) */
  partial(): { totals: Totals; parts: IncomingParts }
} {
  const t = emptyTotals()
  const flows = new Map<string, TokenFlow>()
  const seenIn = new Uint8Array(c.txids.n)
  const transferType = c.strings.find('Transfer')
  const fees = t.fees as unknown as Record<string, number>
  const feeTxs = t.feeTxs as unknown as Record<string, number>
  const inc = t.incoming
  const incFees = inc.fees as unknown as Record<string, number>
  const breakdown = incomingBreakdown()
  return {
    add(b, o) {
      const s = o >= 0 ? o : b
      let inFee = -1
      t.txs++
      const fb = c.flags[b]
      const ref = c.feeRef[b]
      const tid = c.tx[b]
      if (!(fb & F_PAID) && c.dir[s] === D_IN && !seenIn[tid]) {
        seenIn[tid] = 1
        if ((o >= 0 || c.kind[b] === TRC20) && !(fb & F_RECEIPT)) inc.unknown++
        else {
          inc.txs++
          const fee = ref >= 0 ? c.fees[ref * 8] : 0
          if (ref >= 0) {
            const off = ref * 8
            inc.fee += c.fees[off]
            for (let k = 0; k < NF; k++) incFees[FEE_KEYS[k]] += c.fees[off + 1 + k]
          }
          const energy = c.energyOf(b)
          const bandwidth = c.bandwidthOf(b)
          inc.energy += energy
          inc.bandwidth += bandwidth
          if (fb & F_CREATED) inc.activations++
          const tok = c.token[s]
          const asset = incomingAsset(tok >= 0 ? c.strings.list[tok] : undefined, c.str(c.type[s]) ?? '')
          const v = c.value[s]
          breakdown.add({
            txid: c.txid(b),
            time: c.time[b],
            sender: c.str(c.cp[s]) ?? '',
            asset,
            unit: asset === 'trx' ? 'trx' : c.str(c.unit[s]) ?? '',
            amount: c.result[b] === SUCCESS && c.sign[s] > 0 && v ? v : 0,
            fee,
            energy,
            bandwidth
          })
          inFee = fee
        }
      }
      if (c.result[b] !== SUCCESS) t.failed++
      if (fb & F_PAID) {
        t.paid++
        if (ref >= 0) {
          const off = ref * 8
          t.fee += c.fees[off]
          for (let k = 0; k < NF; k++) {
            const v = c.fees[off + 1 + k]
            fees[FEE_KEYS[k]] += v
            if (v > 0) feeTxs[FEE_KEYS[k]]++
          }
        }
        if (fb & F_CREATED) t.accountsCreated++
        t.energy += c.energyOf(b)
        t.bandwidth += c.bandwidthOf(b)
      }
      const value = c.value[s]
      if (c.result[b] !== SUCCESS || !value) return inFee
      const sign = c.sign[s]
      if (c.type[s] === transferType && transferType >= 0) {
        if (sign > 0) t.trxIn += value
        if (sign < 0) t.trxOut += value
      }
      if (c.flags[s] & F_USDT) {
        if (sign > 0) t.usdtIn += value
        if (sign < 0) t.usdtOut += value
      }
      const tok = c.token[s]
      if (tok >= 0 && sign) {
        const contract = c.strings.list[tok]
        let fl = flows.get(contract)
        if (!fl) flows.set(contract, (fl = { contract, unit: c.str(c.unit[s]) ?? '', in: 0, out: 0 }))
        if (sign > 0) fl.in += value
        else fl.out += value
      }
      return inFee
    },
    result() {
      t.tokens = [...flows.values()]
      breakdown.finish(inc)
      return t
    },
    partial() {
      t.tokens = [...flows.values()]
      return { totals: t, parts: breakdown.parts() }
    }
  }
}

/** Empty fee buckets for the chart days (per day up to 120 days, else per week) and a day number -> bucket index. */
function bucketsFor(days: string[], dayNums: number[]): { buckets: FeeBucket[]; index: Map<number, number> } {
  const weekly = days.length > 120
  const size = weekly ? 7 : 1
  const buckets: FeeBucket[] = []
  const index = new Map<number, number>()
  for (let i = 0; i < days.length; i += size) {
    buckets.push({ key: days[i], start: days[i], fee: 0, fees: { ...ZERO_FEES }, txs: 0, inFee: 0, inTxs: 0 })
    for (let j = i; j < Math.min(i + size, days.length); j++) index.set(dayNums[j], buckets.length - 1)
  }
  return { buckets, index }
}

/**
 * Everything historyQuery needs for a range + filters in one pass over the merged view: range count, kind counts
 * (range), filtered positions, totals and fee buckets (filtered). Sliced.
 */
export function* scanQuerySteps(c: HistoryColumns, v: MergedView, inp: ScanInput, slice = 16384): Steps<ScanResult> {
  const order = v.order
  const overlay = v.overlay
  const time = c.time
  const ranged = rangeCount(v, time, inp.from)
  const filter = makeFilter(c, inp.filters, inp.labels, inp.listed)
  const filtered = new Int32Array(ranged)
  let total = 0
  const kindN = new Map<number, number>()
  const tot = totalsAcc(c)
  const { buckets, index } = bucketsFor(inp.days, inp.dayNums)
  for (let i = 0; i < ranged; i++) {
    const b = order[i]
    const o = overlay[b]
    const k = o >= 0 ? TRC20 : c.kind[b]
    kindN.set(k, (kindN.get(k) ?? 0) + 1)
    if (!filter || filter(b, o)) {
      filtered[total++] = i
      const inFee = tot.add(b, o)
      if (inFee >= 0) {
        const bi = index.get(Math.floor(time[b] / DAY))
        if (bi !== undefined) {
          buckets[bi].inFee += inFee
          buckets[bi].inTxs++
        }
      }
      if (c.flags[b] & F_PAID) {
        const bi = index.get(Math.floor(time[b] / DAY))
        if (bi !== undefined) {
          const bk = buckets[bi]
          const ref = c.feeRef[b]
          if (ref >= 0) {
            const off = ref * 8
            bk.fee += c.fees[off]
            const bf = bk.fees as unknown as Record<string, number>
            for (let q = 0; q < NF; q++) bf[FEE_KEYS[q]] += c.fees[off + 1 + q]
          }
          bk.txs++
        }
      }
    }
    if (i % slice === slice - 1) yield
  }
  const counts: [string, number][] = [...kindN].map(([k, n]) => [KINDS.list[k], n])
  return { rangeTotal: ranged, filtered: filtered.subarray(0, total), total, counts, totals: tot.result(), buckets }
}

/** Totals of the merged rows newer than `from` (no filters). Sliced. */
export function* rangeTotalsSteps(c: HistoryColumns, v: MergedView, from: number, slice = 16384): Steps<Totals> {
  const n = rangeCount(v, c.time, from)
  const tot = totalsAcc(c)
  for (let i = 0; i < n; i++) {
    const b = v.order[i]
    tot.add(b, v.overlay[b])
    if (i % slice === slice - 1) yield
  }
  return tot.result()
}

// ---------- day summaries (ADR 0053) ----------

/**
 * What a stored day summary was computed from: merged rows of the day, overlays, rows with a receipt, and the sum of
 * their times in seconds. Rows or receipts added to a day change it, so a summary that no longer matches is computed
 * again (also catches rows the sync stored while the account wasn't loaded).
 */
export interface DayFingerprint {
  n: number
  ov: number
  rc: number
  ts: number
}

/** The unfiltered totals of one UTC day of the merged view, in a form days can be added together with. */
export interface DaySum extends DayFingerprint {
  /** UTC day number (time / DAY) */
  day: number
  kinds: [string, number][]
  /** incoming sender / asset lists empty (they are in `parts`), `tokens` = flows in first-seen order */
  totals: Totals
  parts: IncomingParts
  bucket: { fee: number; fees: FeeSplit; txs: number; inFee: number; inTxs: number }
}

/** positions [lo, hi) into `view.order` of one UTC day */
export interface DaySpan {
  day: number
  lo: number
  hi: number
}

/** The days of the merged view, newest first (the order is sorted by time, so each day is one run). */
export function daySpans(c: HistoryColumns, v: MergedView): DaySpan[] {
  const out: DaySpan[] = []
  const o = v.order
  let lo = 0
  while (lo < o.length) {
    const day = Math.floor(c.time[o[lo]] / DAY)
    const start = day * DAY
    let hi = lo + 1
    while (hi < o.length && c.time[o[hi]] >= start) hi++
    out.push({ day, lo, hi })
    lo = hi
  }
  return out
}

export function dayFingerprint(c: HistoryColumns, v: MergedView, lo: number, hi: number): DayFingerprint {
  let ov = 0
  let rc = 0
  let ts = 0
  for (let i = lo; i < hi; i++) {
    const b = v.order[i]
    const o = v.overlay[b]
    if (o >= 0) {
      ov++
      if (c.flags[o] & F_RECEIPT) rc++
    }
    if (c.flags[b] & F_RECEIPT) rc++
    ts += Math.floor(c.time[b] / 1000)
  }
  return { n: hi - lo, ov, rc, ts }
}

export const sameFingerprint = (a: DayFingerprint, b: DayFingerprint): boolean =>
  a.n === b.n && a.ov === b.ov && a.rc === b.rc && a.ts === b.ts

/** The summary of merged positions [lo, hi) (one day, or the part of the oldest day inside a range). Sliced. */
export function* daySumSteps(c: HistoryColumns, v: MergedView, day: number, lo: number, hi: number, slice = 16384): Steps<DaySum> {
  // taken first: a receipt patched while this yields then makes the stored summary mismatch (computed again)
  const fp = dayFingerprint(c, v, lo, hi)
  const tot = totalsAcc(c)
  const kindN = new Map<number, number>()
  const bucket = { fee: 0, fees: { ...ZERO_FEES }, txs: 0, inFee: 0, inTxs: 0 }
  const bf = bucket.fees as unknown as Record<string, number>
  for (let i = lo; i < hi; i++) {
    const b = v.order[i]
    const o = v.overlay[b]
    const k = o >= 0 ? TRC20 : c.kind[b]
    kindN.set(k, (kindN.get(k) ?? 0) + 1)
    const inFee = tot.add(b, o)
    if (inFee >= 0) {
      bucket.inFee += inFee
      bucket.inTxs++
    }
    if (c.flags[b] & F_PAID) {
      const ref = c.feeRef[b]
      if (ref >= 0) {
        const off = ref * 8
        bucket.fee += c.fees[off]
        for (let q = 0; q < NF; q++) bf[FEE_KEYS[q]] += c.fees[off + 1 + q]
      }
      bucket.txs++
    }
    if ((i - lo) % slice === slice - 1) yield
  }
  const { totals, parts } = tot.partial()
  return { day, ...fp, kinds: [...kindN].map(([k, n]) => [KINDS.list[k], n]), totals, parts, bucket }
}

const SUM_KEYS = ['txs', 'paid', 'fee', 'accountsCreated', 'energy', 'bandwidth', 'trxIn', 'trxOut', 'usdtIn', 'usdtOut', 'failed'] as const
const INC_KEYS = ['txs', 'fee', 'energy', 'bandwidth', 'activations', 'unknown'] as const

/**
 * Range results from day summaries, newest day first (the oldest one may be a partial day): what `scanQuerySteps`
 * gives without filters (range count, kind counts, totals, fee buckets), up to float rounding of the sums.
 */
export function combineDays(sums: DaySum[], days: string[], dayNums: number[]): Pick<ScanResult, 'rangeTotal' | 'counts' | 'totals' | 'buckets'> {
  const t = emptyTotals()
  const flows = new Map<string, TokenFlow>()
  const breakdown = incomingBreakdown()
  const kindN = new Map<string, number>()
  const { buckets, index } = bucketsFor(days, dayNums)
  const fees = t.fees as unknown as Record<string, number>
  const feeTxs = t.feeTxs as unknown as Record<string, number>
  const inc = t.incoming
  const incFees = inc.fees as unknown as Record<string, number>
  let rangeTotal = 0
  for (const s of sums) {
    rangeTotal += s.n
    for (const [k, n] of s.kinds) kindN.set(k, (kindN.get(k) ?? 0) + n)
    const st = s.totals
    for (const k of SUM_KEYS) t[k] += st[k]
    for (const k of FEE_KEYS) {
      fees[k] += st.fees[k]
      feeTxs[k] += st.feeTxs[k]
      incFees[k] += st.incoming.fees[k]
    }
    for (const k of INC_KEYS) inc[k] += st.incoming[k]
    for (const f of st.tokens) {
      const fl = flows.get(f.contract)
      if (!fl) flows.set(f.contract, { ...f })
      else {
        fl.in += f.in
        fl.out += f.out
      }
    }
    breakdown.addParts(s.parts)
    const bi = index.get(s.day)
    if (bi !== undefined) {
      const bk = buckets[bi]
      const bkf = bk.fees as unknown as Record<string, number>
      bk.fee += s.bucket.fee
      for (const k of FEE_KEYS) bkf[k] += s.bucket.fees[k]
      bk.txs += s.bucket.txs
      bk.inFee += s.bucket.inFee
      bk.inTxs += s.bucket.inTxs
    }
  }
  t.tokens = [...flows.values()]
  breakdown.finish(inc)
  return { rangeTotal, counts: [...kindN], totals: t, buckets }
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6

/**
 * tokenSeries over the source rows of one group (TRC10: the `all` feed rows, else the token feed rows) in insertion
 * order, plus the count of rows of that token. Same numbers as tokenSeries / the old count.
 */
export function* tokenSeriesSteps(
  c: HistoryColumns,
  contract: string,
  trc10: boolean,
  current: number,
  days: string[],
  dayNums: number[],
  slice = 32768
): Steps<{ points: SeriesPoint[]; count: number }> {
  const id = c.strings.find(contract)
  const perDay = new Map<number, number>()
  let count = 0
  if (id >= 0) {
    const want = trc10 ? 0 : F_TOKEN
    for (let r = 0; r < c.n; r++) {
      if ((c.flags[r] & F_TOKEN) === want && c.token[r] === id) {
        count++
        const value = c.value[r]
        const sign = c.sign[r]
        if (c.result[r] === SUCCESS && value && sign) {
          const d = Math.floor(c.time[r] / DAY)
          perDay.set(d, (perDay.get(d) ?? 0) + sign * value)
        }
      }
      if (r % slice === slice - 1) yield
    }
  }
  const out: SeriesPoint[] = []
  let bal = current
  for (let i = days.length - 1; i >= 0; i--) {
    out.push({ day: days[i], value: Math.max(0, round6(bal)) })
    bal -= perDay.get(dayNums[i]) ?? 0
  }
  return { points: out.reverse(), count }
}

/** Source rows of both groups in the old map order: every `all` feed row, then every token row (insertion order). */
export function* sourceRows(c: HistoryColumns): Generator<number> {
  const n = c.n
  for (let r = 0; r < n; r++) if (!(c.flags[r] & F_TOKEN)) yield r
  for (let r = 0; r < n; r++) if (c.flags[r] & F_TOKEN) yield r
}

/** A reusable anomaly-rule view of merged rows (`at` fills and returns the same object). */
export function anomalyView(c: HistoryColumns, v: MergedView, rows: Int32Array): (i: number) => AnomalyInput {
  let b = 0
  const x = {
    get txid(): string {
      return c.txid(b)
    },
    time: 0,
    counterparty: undefined as string | undefined,
    paidByMe: false,
    sign: 0 as HistoryItem['sign'],
    value: undefined as number | undefined,
    result: '',
    kind: '',
    isUsdt: undefined as boolean | undefined,
    unit: undefined as string | undefined,
    tokenContract: undefined as string | undefined,
    feeTrx: 0,
    approval: undefined as HistoryItem['approval']
  }
  return (i) => {
    b = rows[i]
    const o = v.overlay[b]
    const s = o >= 0 ? o : b
    const fb = c.flags[b]
    x.time = c.time[b]
    x.counterparty = c.str(c.cp[s])
    x.paidByMe = !!(fb & F_PAID)
    x.sign = c.sign[s] as HistoryItem['sign']
    const val = c.value[s]
    x.value = Number.isNaN(val) ? undefined : val
    x.result = RESULTS.list[c.result[b]]
    x.kind = o >= 0 ? 'trc20' : KINDS.list[c.kind[b]]
    x.isUsdt = !!(c.flags[s] & F_USDT)
    x.unit = c.str(c.unit[s])
    x.tokenContract = c.str(c.token[s])
    x.feeTrx = c.feeTrx(b)
    x.approval = fb & F_APPROVAL ? c.approvals.get(b) : undefined
    return x
  }
}

/** UTC day numbers of a dayList (same days as the strings). */
export const dayNumbers = (days: string[]): number[] => days.map((d) => Math.floor(Date.parse(`${d}T00:00:00Z`) / DAY))

// ---------- counterparties (W47, ADR 0044) ----------

/**
 * Per counterparty over the merged rows newer than `from`: tx counts, volume per token (TRX, USDT, others), fees paid
 * by this account on those txs, first / last seen; the top `limit` by `by`. Same row model as `totalsAcc` (the merged
 * row gives fee and `paid`, the overlaid token row gives counterparty / direction / token). Rows without a counterparty,
 * with the account itself, or that are neither `in` nor `out` are skipped. Volume counts successful txs only. Sliced.
 */
export function* counterpartiesSteps(
  c: HistoryColumns,
  v: MergedView,
  q: { from: number; self: string; by: CounterpartySort; limit: number },
  slice = 16384
): Steps<{ rows: Counterparty[]; distinct: number }> {
  const n = rangeCount(v, c.time, q.from)
  const size = c.strings.size
  const self = c.strings.find(q.self)
  const transferType = c.strings.find('Transfer')
  const count = new Int32Array(size)
  const countIn = new Int32Array(size)
  const trxIn = new Float64Array(size)
  const trxOut = new Float64Array(size)
  const usdtIn = new Float64Array(size)
  const usdtOut = new Float64Array(size)
  const fee = new Float64Array(size)
  const first = new Float64Array(size)
  const last = new Float64Array(size)
  const touched = new Int32Array(Math.min(n, size))
  let distinct = 0
  /** other tokens (sparse): cp -> token string id -> [unit id, in, out] */
  const others = new Map<number, Map<number, [number, number, number]>>()
  const order = v.order
  const overlay = v.overlay
  const cpCol = c.cp
  const dirCol = c.dir
  const timeCol = c.time
  const flagsCol = c.flags
  const feeRefCol = c.feeRef
  const valueCol = c.value
  const signCol = c.sign
  const resultCol = c.result
  const typeCol = c.type
  const tokenCol = c.token
  const unitCol = c.unit
  const feesCol = c.fees
  for (let i = 0; i < n; i++) {
    const b = order[i]
    const o = overlay[b]
    const s = o >= 0 ? o : b
    const cp = cpCol[s]
    const d = dirCol[s]
    if (cp >= 0 && cp !== self && (d === D_IN || d === D_OUT)) {
      if (count[cp] === 0) {
        touched[distinct++] = cp
        last[cp] = timeCol[b]
      }
      count[cp]++
      if (d === D_IN) countIn[cp]++
      first[cp] = timeCol[b]
      if (flagsCol[b] & F_PAID) {
        const ref = feeRefCol[b]
        if (ref >= 0) fee[cp] += feesCol[ref * 8]
      }
      const value = valueCol[s]
      const sign = signCol[s]
      if (resultCol[b] === SUCCESS && value && sign) {
        if (typeCol[s] === transferType && transferType >= 0) {
          if (sign > 0) trxIn[cp] += value
          else trxOut[cp] += value
        } else if (flagsCol[s] & F_USDT) {
          if (sign > 0) usdtIn[cp] += value
          else usdtOut[cp] += value
        } else if (tokenCol[s] >= 0) {
          let m = others.get(cp)
          if (!m) others.set(cp, (m = new Map()))
          let e = m.get(tokenCol[s])
          if (!e) m.set(tokenCol[s], (e = [unitCol[s], 0, 0]))
          if (sign > 0) e[1] += value
          else e[2] += value
        }
      }
    }
    if (i % slice === slice - 1) yield
  }
  const key = (cp: number): number => (q.by === 'count' ? count[cp] : q.by === 'trx' ? trxIn[cp] + trxOut[cp] : usdtIn[cp] + usdtOut[cp])
  // is a ranked before b: key, then tx count, then most recent
  const before = (a: number, b: number): boolean => {
    const ka = key(a)
    const kb = key(b)
    if (ka !== kb) return ka > kb
    if (count[a] !== count[b]) return count[a] > count[b]
    return last[a] > last[b]
  }
  const top: number[] = []
  for (let i = 0; i < distinct; i++) {
    const cp = touched[i]
    if (top.length === q.limit && !before(cp, top[top.length - 1])) continue
    let at = top.length
    while (at > 0 && before(cp, top[at - 1])) at--
    top.splice(at, 0, cp)
    if (top.length > q.limit) top.pop()
    if (i % slice === slice - 1) yield
  }
  const rows = top.map((cp): Counterparty => {
    const flows: CounterpartyFlow[] = []
    if (trxIn[cp] || trxOut[cp]) flows.push({ token: 'trx', unit: 'trx', in: trxIn[cp], out: trxOut[cp] })
    if (usdtIn[cp] || usdtOut[cp]) flows.push({ token: 'usdt', unit: 'usdt', in: usdtIn[cp], out: usdtOut[cp] })
    const rest = [...(others.get(cp) ?? [])]
      .map(([tok, [unit, i, o]]): CounterpartyFlow => ({ token: c.strings.list[tok], unit: c.str(unit) ?? '', in: i, out: o }))
      .sort((a, b) => b.in + b.out - (a.in + a.out))
    return {
      address: c.str(cp)!,
      count: count[cp],
      countIn: countIn[cp],
      countOut: count[cp] - countIn[cp],
      flows: [...flows, ...rest],
      feeTrx: fee[cp],
      first: first[cp],
      last: last[cp]
    }
  })
  return { rows, distinct }
}
