/**
 * Invoices (W39, ADR 0037): saved payment requests in invoices.json next to contacts.json (override INVOICES_FILE),
 * matched against incoming rows of the history cache and live hits. Never signs, sends or reads the network on its
 * own; ambiguous payments are only listed, the user attaches them.
 */
import { BrowserWindow, dialog } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { TronWeb } from 'tronweb'
import { writePrivate } from './files'
import { keysPath, listKeys } from './key'
import { getNetwork } from './client'
import { recentIncoming } from './historyCache'
import { tokensFor } from './tokens'
import {
  changedStates,
  describeEval,
  evaluateAll,
  invoicesCsv,
  numberToAmount,
  validateInvoice,
  type Evaluation,
  type Invoice,
  type InvoiceInput,
  type InvoiceView,
  type Payment
} from '../shared/invoices'
import type { LiveAlert } from '../shared/liveAlerts'
import type { LiveActivity, NetworkId } from '../shared/types'

export const invoicesPath = (): string => process.env.INVOICES_FILE || join(dirname(keysPath()), 'invoices.json')

const NETWORKS: NetworkId[] = ['shasta', 'nile', 'mainnet']
const MAX_LIVE = 500
let saved: Invoice[] | null = null
let livePayments: Payment[] = []

function clean(t: any): Invoice | undefined {
  if (!t || typeof t !== 'object' || !t.id || !NETWORKS.includes(t.network)) return undefined
  if (!TronWeb.isAddress(String(t.address ?? ''))) return undefined
  const decimals = Number(t.decimals)
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 30) return undefined
  const input: InvoiceInput = {
    label: String(t.label ?? ''),
    network: t.network,
    address: String(t.address),
    token: String(t.token ?? 'trx'),
    amount: String(t.amount ?? ''),
    memo: String(t.memo ?? ''),
    expireMinutes: 0
  }
  if (validateInvoice(input, decimals)) return undefined
  return {
    id: String(t.id),
    label: input.label,
    network: input.network,
    address: input.address,
    token: input.token,
    decimals,
    symbol: String(t.symbol ?? 'TRX'),
    amount: input.amount,
    memo: input.memo,
    createdAt: Number(t.createdAt) || 0,
    expiresAt: Number(t.expiresAt) || 0,
    attached: Array.isArray(t.attached) ? t.attached.map(String).filter((x: string) => /^[0-9a-fA-F]{64}$/.test(x)) : [],
    ...(t.manual ? { manual: { at: Number(t.manual.at) || 0 } } : {})
  }
}

function load(): Invoice[] {
  if (saved) return saved
  let list: unknown[] = []
  if (existsSync(invoicesPath())) {
    try {
      list = JSON.parse(readFileSync(invoicesPath(), 'utf8')).invoices ?? []
    } catch (e: any) {
      throw new Error(`invoices.json is not valid JSON: ${e.message}`)
    }
  }
  saved = list.map(clean).filter((t): t is Invoice => !!t)
  return saved
}

function persist(): void {
  writePrivate(invoicesPath(), JSON.stringify({ invoices: saved }, null, 2))
}

/** Backup (ADR 0023 W41): every invoice, as stored. */
export const exportInvoices = (): Invoice[] => load().map((i) => ({ ...i, attached: [...i.attached] }))

/** Backup: validated import. An invalid item rejects the whole section; existing ids are skipped, never overwritten. */
export function importInvoices(incoming: unknown[], apply: boolean): { total: number; existing: number } {
  const list = load()
  const ids = new Set(list.map((i) => i.id))
  const add: Invoice[] = []
  let existing = 0
  for (const raw of incoming) {
    const t = clean(raw)
    if (!t) throw new Error('Backup contains an invalid invoice')
    if (ids.has(t.id)) existing++
    else {
      ids.add(t.id)
      add.push(t)
    }
  }
  if (apply && add.length) {
    list.push(...add)
    persist()
  }
  return { total: incoming.length, existing }
}

const newId = () => `inv_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/** incoming payments of one account from the history cache, normalised */
async function historyPayments(network: NetworkId, address: string, since: number): Promise<Payment[]> {
  if (getNetwork() !== network) return []
  const decimalsOf = new Map(tokensFor(network).map((t) => [t.address, t.decimals]))
  try {
    const { items } = await recentIncoming(address, since)
    return items.flatMap((x): Payment[] => {
      const token = x.tokenContract ?? (x.unit === 'trx' ? 'trx' : undefined)
      if (!token || x.value === undefined) return []
      const decimals = token === 'trx' ? 6 : decimalsOf.get(token)
      if (decimals === undefined) return []
      return [{ txid: x.txid, time: x.time, network, address, token, amount: numberToAmount(x.value, decimals), ...(x.note ? { memo: x.note } : {}), ok: x.result === 'SUCCESS' }]
    })
  } catch {
    return []
  }
}

/** every payment known for the invoices of the current network (cache rows + recent live hits) */
async function paymentsFor(list: Invoice[]): Promise<Payment[]> {
  const network = getNetwork()
  const since = new Map<string, number>()
  for (const i of list) if (i.network === network) since.set(i.address, Math.min(since.get(i.address) ?? Infinity, i.createdAt))
  const out: Payment[] = livePayments.filter((p) => p.network === network)
  for (const [address, from] of since) out.push(...(await historyPayments(network, address, from)))
  return out
}

async function views(): Promise<InvoiceView[]> {
  const list = load()
  const payments = await paymentsFor(list)
  const ev = evaluateAll(list, payments, Date.now())
  return list.map((i) => ({ ...i, eval: ev[i.id] }))
}

/** IPC: all invoices (every network) with their evaluation (payments are only read for the current network). */
export async function invoiceList(): Promise<InvoiceView[]> {
  return views()
}

/** Create an invoice for one of this wallet's addresses (watch-only is fine: receiving is not trust). */
export async function invoiceSave(input: InvoiceInput): Promise<InvoiceView[]> {
  const address = String(input.address ?? '').trim()
  if (!TronWeb.isAddress(address)) throw new Error('Not a valid TRON address')
  const b58 = address.startsWith('T') ? address : TronWeb.address.fromHex(address)
  if (!listKeys().some((k) => k.address === b58)) throw new Error('The receiving address is not one of this wallet\'s accounts')
  if (!NETWORKS.includes(input.network)) throw new Error('Unknown network')
  const token = String(input.token ?? 'trx').trim()
  let decimals = 6
  let symbol = 'TRX'
  if (token.toLowerCase() !== 'trx') {
    const tk = tokensFor(input.network).find((t) => t.address === token)
    if (!tk) throw new Error(`Token ${token} is not listed on ${input.network}: add it in the tokens dialog first`)
    decimals = tk.decimals
    symbol = tk.symbol
  }
  const norm: InvoiceInput = { ...input, address: b58, token: token.toLowerCase() === 'trx' ? 'trx' : token, amount: String(input.amount ?? '').trim(), label: String(input.label ?? '').trim(), memo: String(input.memo ?? '') }
  const err = validateInvoice(norm, decimals)
  if (err) throw new Error(err)
  const now = Date.now()
  load().push({
    id: newId(),
    label: norm.label,
    network: norm.network,
    address: norm.address,
    token: norm.token,
    decimals,
    symbol,
    amount: norm.amount,
    memo: norm.memo,
    createdAt: now,
    expiresAt: norm.expireMinutes > 0 ? now + norm.expireMinutes * 60_000 : 0,
    attached: []
  })
  persist()
  return views()
}

function find(id: string): Invoice {
  const i = load().find((x) => x.id === id)
  if (!i) throw new Error('Invoice not found')
  return i
}

export async function invoiceDelete(id: string): Promise<InvoiceView[]> {
  const list = load()
  list.splice(list.indexOf(find(id)), 1)
  persist()
  return views()
}

/** Attach / detach a payment by hand (partial, other amount, ambiguous). The tx must be a known candidate or match. */
export async function invoiceAttach(id: string, txid: string, on: boolean): Promise<InvoiceView[]> {
  const inv = find(id)
  const t = txid.toLowerCase()
  if (on) {
    const v = (await views()).find((x) => x.id === id)!
    const known = [...v.eval.candidates.map((c) => c.payment.txid), ...v.eval.matched.map((p) => p.txid)]
    if (!known.includes(txid) && !known.includes(t)) throw new Error('That payment is not a candidate of this invoice')
    if (!inv.attached.includes(txid)) inv.attached.push(txid)
  } else inv.attached = inv.attached.filter((x) => x.toLowerCase() !== t)
  persist()
  return views()
}

export async function invoiceMarkPaid(id: string, on: boolean): Promise<InvoiceView[]> {
  const inv = find(id)
  if (on) inv.manual = { at: Date.now() }
  else delete inv.manual
  persist()
  return views()
}

/** CSV of the current network's invoices through a save dialog (a renderer-supplied path is never written). */
export async function invoiceExport(): Promise<{ path: string; count: number } | undefined> {
  const network = getNetwork()
  const list = (await views()).filter((v) => v.network === network)
  if (!list.length) throw new Error('There are no invoices to export on this network')
  const opts = { defaultPath: `tron-wallet-invoices-${network}-${new Date().toISOString().slice(0, 10)}.csv`, filters: [{ name: 'CSV', extensions: ['csv'] }] }
  const win = BrowserWindow.getFocusedWindow() ?? undefined
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (r.canceled || !r.filePath) return undefined
  writePrivate(r.filePath, invoicesCsv(list))
  return { path: r.filePath, count: list.length }
}

// ---- live hits ----

/** an incoming live hit as a payment (TRX and listed TRC20 only: the block scan has no memo and no TRC10 id) */
export function livePayment(h: LiveActivity): Payment | undefined {
  if (h.direction !== 'in' || h.amount === undefined || h.zero || !h.counterparty) return undefined
  const token = h.unit === 'trx' && !h.tokenContract ? 'trx' : h.tokenContract
  if (!token) return undefined
  const decimals = token === 'trx' ? 6 : tokensFor(h.network).find((t) => t.address === token)?.decimals
  if (decimals === undefined) return undefined
  return { txid: h.txid, time: h.time, network: h.network, address: h.address, token, amount: numberToAmount(h.amount, decimals), ok: h.result === undefined || h.result === 'SUCCESS' }
}

/**
 * Called for each batch of live hits. When an incoming payment changes an invoice (paid, underpaid, a candidate
 * needing a decision) an in-app alert is sent to the log. Never throws: it must not break live mode.
 */
export async function invoiceLive(hits: LiveActivity[]): Promise<void> {
  try {
    const list = load()
    const mine = hits.flatMap((h) => {
      const p = livePayment(h)
      return p && list.some((i) => i.network === p.network && i.address === p.address) ? [p] : []
    })
    if (!mine.length) return
    const before = evaluateAll(list, await paymentsFor(list), Date.now())
    livePayments = [...livePayments.filter((p) => !mine.some((m) => m.txid === p.txid && m.token === p.token)), ...mine].slice(-MAX_LIVE)
    const after = evaluateAll(list, await paymentsFor(list), Date.now())
    const alerts: LiveAlert[] = changedStates(before, after).flatMap((id): LiveAlert[] => {
      const inv = list.find((i) => i.id === id)
      const e: Evaluation = after[id]
      if (!inv || inv.manual || !mine.some((p) => p.network === inv.network && p.address === inv.address)) return []
      const txid = (e.matched.at(-1) ?? e.candidates.at(-1)?.payment ?? mine[0]).txid
      return [{
        key: `${txid}:${inv.address}:invoice:${inv.id}:${e.state}:${e.paid}:${e.candidates.length}`,
        rule: 'invoice',
        severity: 'low',
        message: `invoice "${inv.label}": ${describeEval(e, inv)}`,
        network: inv.network,
        txid,
        address: inv.address,
        time: Date.now()
      }]
    })
    if (alerts.length) for (const w of BrowserWindow.getAllWindows()) w.webContents.send('live-alert', alerts)
  } catch {
    // invoices.json unreadable etc.: no invoice alert for this tick
  }
}
