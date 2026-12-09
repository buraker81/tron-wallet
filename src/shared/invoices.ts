/**
 * Invoices (W39, ADR 0037): saved payment requests plus detection of the matching incoming payment. Pure: no I/O,
 * no clock reads (callers pass `now`). Nothing here signs or sends anything. Ambiguous matches are listed as
 * candidates and never settle an invoice by themselves.
 */
import { buildPayUri } from './payUri'
import { csvCell } from './csvGuard'
import { toRawUnits } from './units'
import type { NetworkId } from './types'

export const MAX_MEMO_BYTES = 128

export interface Invoice {
  id: string
  label: string
  network: NetworkId
  /** receiving address */
  address: string
  /** 'trx', a TRC20 contract (T...) or a TRC10 id (digits) */
  token: string
  decimals: number
  symbol: string
  /** decimal string, > 0 */
  amount: string
  /** reference, optional */
  memo: string
  createdAt: number
  /** ms; 0 = no expiry */
  expiresAt: number
  /** txids attached by hand */
  attached: string[]
  /** marked paid by hand (paid elsewhere) */
  manual?: { at: number }
}

export type InvoiceInput = Pick<Invoice, 'label' | 'network' | 'address' | 'token' | 'amount' | 'memo'> & {
  /** minutes from now, 0 = no expiry */
  expireMinutes: number
}

/** One incoming transfer, normalised from a history row or a live hit. */
export interface Payment {
  txid: string
  time: number
  network: NetworkId
  address: string
  token: string
  /** decimal string */
  amount: string
  /** on-chain note when known (live hits don't carry it) */
  memo?: string
  ok: boolean
}

export type InvoiceState = 'open' | 'paid' | 'underpaid' | 'overpaid' | 'expired'

export interface Candidate {
  payment: Payment
  /** ambiguous: exact amount but several payments / invoices fit; amount: other amount; memo: reference missing */
  reason: 'ambiguous' | 'amount' | 'memo'
}

export interface Evaluation {
  state: InvoiceState
  matched: Payment[]
  candidates: Candidate[]
  /** matched + attached total, decimal string */
  paid: string
}

export interface InvoiceView extends Invoice {
  eval: Evaluation
}

// ---- amounts ----

/** raw units of a decimal string, or undefined when it is not representable */
const rawOf = (amount: string, decimals: number): bigint | undefined => {
  try {
    return toRawUnits(amount, decimals)
  } catch {
    return undefined
  }
}

export function formatRaw(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, '0')
  if (!decimals) return s
  const frac = s.slice(-decimals).replace(/0+$/, '')
  return frac ? `${s.slice(0, -decimals)}.${frac}` : s.slice(0, -decimals)
}

/** a display number (history rows / live hits) as the decimal string of the token */
export function numberToAmount(value: number, decimals: number): string {
  let s = String(value)
  const frac = s.includes('.') ? s.split('.')[1].length : 0
  if (/e/i.test(s) || frac > decimals) s = value.toFixed(Math.min(decimals, 20))
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

// ---- validation ----

const bytes = (s: string) => new TextEncoder().encode(s).length
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/

export function validateInvoice(i: InvoiceInput, decimals: number): string | undefined {
  if (!i.label.trim()) return 'Give the invoice a label'
  if (i.label.length > 200) return 'The label is too long'
  let raw: bigint
  try {
    raw = toRawUnits(i.amount, decimals)
  } catch (e) {
    return (e as Error).message
  }
  if (raw <= 0n) return 'The amount must be greater than zero'
  if (CONTROL.test(i.memo)) return 'The reference contains control characters'
  if (bytes(i.memo) > MAX_MEMO_BYTES) return `The reference is longer than ${MAX_MEMO_BYTES} bytes`
  if (!Number.isFinite(i.expireMinutes) || i.expireMinutes < 0 || i.expireMinutes > 525_600) return 'The expiry must be between 0 and 525600 minutes'
  return undefined
}

/** the `tron:` URI for an invoice (throws on invalid fields, so a bad request never reaches a QR code) */
export const invoiceUri = (i: Pick<Invoice, 'address' | 'amount' | 'token' | 'memo' | 'network'>): string =>
  buildPayUri({ address: i.address, amount: i.amount, token: i.token, memo: i.memo || undefined, network: i.network })

// ---- matching ----

const inWindow = (i: Invoice, t: number) => t >= i.createdAt && (!i.expiresAt || t <= i.expiresAt)
const sameTarget = (i: Invoice, p: Payment) => p.ok && p.network === i.network && p.address === i.address && p.token === i.token
const keyOf = (p: Payment) => `${p.txid}:${p.token}`

/** payments that are the same transfer (history row + live hit) once */
export function dedupePayments(list: Payment[]): Payment[] {
  const seen = new Map<string, Payment>()
  for (const p of list) {
    const k = keyOf(p)
    const prev = seen.get(k)
    // the history row knows the memo, the live hit does not: keep the richer one
    if (!prev || (prev.memo === undefined && p.memo !== undefined)) seen.set(k, p)
  }
  return [...seen.values()]
}

/**
 * Evaluate every invoice against the payments. Cross-invoice ambiguity needs the whole list: two open invoices
 * without a reference for the same address, token and amount cannot tell which one a payment belongs to.
 */
export function evaluateAll(invoices: Invoice[], payments: Payment[], now: number): Record<string, Evaluation> {
  const all = dedupePayments(payments)
  const claimed = new Map<string, string>() // txid:token -> invoice id that attached it
  for (const inv of invoices) for (const txid of inv.attached) for (const p of all) if (p.txid === txid && sameTarget(inv, p)) claimed.set(keyOf(p), inv.id)

  const settledByHand = (j: Invoice) => !!j.manual || j.attached.length > 0
  const out: Record<string, Evaluation> = {}
  for (const inv of invoices) {
    const want = rawOf(inv.amount, inv.decimals)
    const matched: Payment[] = []
    const candidates: Candidate[] = []
    const exact: Payment[] = []
    for (const p of all) {
      if (!sameTarget(inv, p)) continue
      const owner = claimed.get(keyOf(p))
      if (owner === inv.id) {
        matched.push(p)
        continue
      }
      if (owner || !inWindow(inv, p.time)) continue
      const raw = rawOf(p.amount, inv.decimals)
      if (raw === undefined || raw <= 0n) continue
      if (inv.memo) {
        if (p.memo === inv.memo) matched.push(p)
        else if (p.memo === undefined || p.memo === '') candidates.push({ payment: p, reason: raw === want ? 'memo' : 'amount' })
        // another reference: that payment belongs to something else
      } else if (raw === want) exact.push(p)
      else candidates.push({ payment: p, reason: 'amount' })
    }
    if (exact.length) {
      const rivals = (p: Payment) =>
        invoices.some(
          (j) =>
            j.id !== inv.id && !j.memo && !settledByHand(j) && j.network === inv.network && j.address === inv.address && j.token === inv.token &&
            j.amount === inv.amount && inWindow(j, p.time)
        )
      // an invoice already settled by hand or by an attached payment never takes a further payment by itself
      if (exact.length === 1 && !matched.length && !inv.manual && !rivals(exact[0])) matched.push(exact[0])
      else for (const p of exact) candidates.push({ payment: p, reason: 'ambiguous' })
    }
    matched.sort((a, b) => a.time - b.time)
    candidates.sort((a, b) => a.payment.time - b.payment.time)
    let total = 0n
    for (const p of matched) total += rawOf(p.amount, inv.decimals) ?? 0n
    let state: InvoiceState
    if (inv.manual) state = 'paid'
    else if (want === undefined || total === 0n) state = inv.expiresAt && now > inv.expiresAt ? 'expired' : 'open'
    else state = total === want ? 'paid' : total < want ? 'underpaid' : 'overpaid'
    out[inv.id] = { state, matched, candidates, paid: formatRaw(total, inv.decimals) }
  }
  // a payment that settles one invoice is not a "possible payment" of the others
  const taken = new Set<string>()
  for (const e of Object.values(out)) for (const p of e.matched) taken.add(keyOf(p))
  for (const e of Object.values(out)) e.candidates = e.candidates.filter((c) => !taken.has(keyOf(c.payment)))
  return out
}

/** ids whose state, paid total or candidate count changed between two evaluations (live alert / refresh notices) */
export function changedStates(before: Record<string, Evaluation>, after: Record<string, Evaluation>): string[] {
  return Object.keys(after).filter((id) => {
    const b = before[id], a = after[id]
    return !b || b.state !== a.state || b.paid !== a.paid || b.candidates.length !== a.candidates.length
  })
}

export function describeEval(e: Evaluation, inv: Pick<Invoice, 'amount' | 'symbol'>): string {
  switch (e.state) {
    case 'paid':
      return `paid ${e.paid} ${inv.symbol}`
    case 'underpaid':
      return `underpaid: ${e.paid} of ${inv.amount} ${inv.symbol}`
    case 'overpaid':
      return `overpaid: ${e.paid} of ${inv.amount} ${inv.symbol}`
    default:
      return e.candidates.length ? `${e.candidates.length} possible payment${e.candidates.length > 1 ? 's' : ''}, needs your decision` : e.state
  }
}

// ---- CSV ----

export const INVOICE_CSV_HEADER = ['id', 'label', 'network', 'address', 'token', 'symbol', 'amount', 'memo', 'state', 'created', 'expires', 'paid', 'txids']

export function invoicesCsv(list: InvoiceView[]): string {
  const iso = (ms: number) => (ms ? new Date(ms).toISOString() : '')
  const rows = list.map((v) => [
    v.id, v.label, v.network, v.address, v.token, v.symbol, v.amount, v.memo, v.manual ? 'paid (by hand)' : v.eval.state,
    iso(v.createdAt), iso(v.expiresAt), v.eval.paid, v.eval.matched.map((p) => p.txid).join(' ')
  ])
  return [INVOICE_CSV_HEADER, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n'
}
