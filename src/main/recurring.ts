/**
 * Recurring payments (W33, ADR 0031): templates in recurring.json next to contacts.json (override RECURRING_FILE),
 * paid detection against txs this app sent (history cache + sentTxs). Never signs or broadcasts anything: "prepare"
 * happens in the renderer through the normal send forms.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { TronWeb } from 'tronweb'
import { writePrivate } from './files'
import { keysPath, signableKeys } from './key'
import { getNetwork } from './client'
import { recentOutgoing } from './historyCache'
import { wasSent } from './sentTxs'
import { tokensFor } from './tokens'
import { validAmount } from '../shared/units'
import {
  LOOKBACK_DAYS,
  matchPayments,
  parseYmd,
  recurringReminders,
  validateInput,
  type RecurringInput,
  type RecurringTemplate,
  type SentCandidate,
  type Settled
} from '../shared/recurring'
import type { Reminder } from '../shared/reminders'
import type { NetworkId, RecurringState } from '../shared/types'

export const recurringPath = (): string => process.env.RECURRING_FILE || join(dirname(keysPath()), 'recurring.json')

const NETWORKS: NetworkId[] = ['shasta', 'nile', 'mainnet']
let saved: RecurringTemplate[] | null = null

function clean(t: any): RecurringTemplate | undefined {
  if (!t || typeof t !== 'object' || !t.id || !NETWORKS.includes(t.network)) return undefined
  const input: RecurringInput = {
    label: String(t.label ?? ''),
    network: t.network,
    from: String(t.from ?? ''),
    to: String(t.to ?? ''),
    token: String(t.token ?? 'trx'),
    amount: String(t.amount ?? ''),
    memo: String(t.memo ?? ''),
    schedule: t.schedule,
    startDate: String(t.startDate ?? '')
  }
  if (validateInput(input)) return undefined
  const settled: Record<string, Settled> = {}
  for (const [d, s] of Object.entries<any>(t.settled ?? {})) {
    if (parseYmd(d) && (s?.kind === 'paid' || s?.kind === 'skipped')) {
      settled[d] = { kind: s.kind, at: Number(s.at) || 0, ...(s.txid ? { txid: String(s.txid) } : {}), ...(s.manual ? { manual: true } : {}) }
    }
  }
  return { ...input, id: String(t.id), createdAt: Number(t.createdAt) || 0, settled }
}

function load(): RecurringTemplate[] {
  if (saved) return saved
  let list: unknown[] = []
  if (existsSync(recurringPath())) {
    try {
      list = JSON.parse(readFileSync(recurringPath(), 'utf8')).templates ?? []
    } catch (e: any) {
      throw new Error(`recurring.json is not valid JSON: ${e.message}`)
    }
  }
  saved = list.map(clean).filter((t): t is RecurringTemplate => !!t)
  return saved
}

const state = (): RecurringState => ({ templates: load().map((t) => ({ ...t })), path: recurringPath() })

function persist(): RecurringState {
  writePrivate(recurringPath(), JSON.stringify({ templates: saved }, null, 2))
  return state()
}

/** Backup (ADR 0023 W41): every template, as stored. */
export const exportRecurring = (): RecurringTemplate[] => load().map((t) => ({ ...t, settled: { ...t.settled } }))

/** Backup: validated import. An invalid item rejects the whole section; existing ids are skipped, never overwritten. */
export function importRecurring(incoming: unknown[], apply: boolean): { total: number; existing: number } {
  const list = load()
  const ids = new Set(list.map((t) => t.id))
  const add: RecurringTemplate[] = []
  let existing = 0
  for (const raw of incoming) {
    const t = clean(raw)
    if (!t) throw new Error('Backup contains an invalid recurring template')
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

const newId = () => `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

const normAddress = (raw: string): string => {
  const a = String(raw ?? '').trim()
  if (!TronWeb.isAddress(a)) throw new Error(`Not a valid TRON address: ${a || '(empty)'}`)
  return a.startsWith('T') ? a : TronWeb.address.fromHex(a)
}

/** Add (no id) or update (id) a template. The payer must be a key this app can sign with. */
export function recurringSave(input: RecurringInput): RecurringState {
  const norm: RecurringInput = {
    ...input,
    label: String(input.label ?? '').trim(),
    from: normAddress(input.from),
    to: normAddress(input.to),
    token: String(input.token ?? 'trx').trim(),
    amount: String(input.amount ?? '').trim(),
    memo: String(input.memo ?? '')
  }
  if (!NETWORKS.includes(norm.network)) throw new Error('Unknown network')
  const err = validateInput(norm)
  if (err) throw new Error(err)
  if (!signableKeys().some((k) => k.address === norm.from)) throw new Error('The payer is not a key this wallet can sign with (watch-only accounts cannot pay)')
  let decimals = 6
  if (norm.token.toLowerCase() !== 'trx') {
    const tk = tokensFor(norm.network).find((t) => t.address === norm.token)
    if (!tk) throw new Error(`Token ${norm.token} is not listed on ${norm.network}: add it in the tokens dialog first`)
    decimals = tk.decimals
  } else norm.token = 'trx'
  if (!validAmount(norm.amount, decimals)) throw new Error(`The amount is not valid for ${decimals} decimals`)

  const list = load()
  const prev = norm.id ? list.find((t) => t.id === norm.id) : undefined
  if (norm.id && !prev) throw new Error('Template not found')
  const t: RecurringTemplate = { ...norm, id: prev?.id ?? newId(), createdAt: prev?.createdAt ?? Date.now(), settled: prev?.settled ?? {} }
  // a changed recipient / token / amount is a different payment: old paid marks must not claim the new one
  if (prev && (prev.to !== t.to || prev.token !== t.token || prev.amount !== t.amount)) t.settled = Object.fromEntries(Object.entries(prev.settled).filter(([, s]) => s.kind === 'skipped' || s.manual))
  if (prev) list[list.indexOf(prev)] = t
  else list.push(t)
  return persist()
}

export function recurringDelete(id: string): RecurringState {
  const list = load()
  const at = list.findIndex((t) => t.id === id)
  if (at < 0) throw new Error('Template not found')
  list.splice(at, 1)
  return persist()
}

/** Mark a period paid by hand (paid elsewhere), skipped, or reopen it. */
export function recurringSettle(id: string, date: string, kind: 'paid' | 'skipped' | 'open'): RecurringState {
  const t = load().find((x) => x.id === id)
  if (!t) throw new Error('Template not found')
  if (!parseYmd(date)) throw new Error('Not a valid date')
  if (kind === 'open') delete t.settled[date]
  else t.settled[date] = { kind, at: Date.now(), ...(kind === 'paid' ? { manual: true } : {}) }
  return persist()
}

/** Settle open periods of the current network's templates that a tx of this app already paid (cache only). */
async function detectPaid(): Promise<boolean> {
  const network = getNetwork()
  const now = Date.now()
  let changed = false
  const byPayer = new Map<string, RecurringTemplate[]>()
  for (const t of load()) if (t.network === network) byPayer.set(t.from, [...(byPayer.get(t.from) ?? []), t])
  for (const [from, list] of byPayer) {
    let items
    try {
      const r = await recentOutgoing(from, now - (LOOKBACK_DAYS + 5) * 86_400_000)
      items = r.items
    } catch {
      continue
    }
    const sent: SentCandidate[] = items.flatMap((x) => {
      const token = x.tokenContract ?? (x.unit === 'trx' ? 'trx' : undefined)
      if (!token || x.value === undefined || !x.counterparty) return []
      return [{ txid: x.txid, time: x.time, counterparty: x.counterparty, token, value: x.value, ok: x.result === 'SUCCESS' && wasSent(x.txid) }]
    })
    for (const t of list) {
      for (const m of matchPayments(t, sent, now)) {
        t.settled[m.date] = { kind: 'paid', at: m.time, txid: m.txid }
        changed = true
      }
    }
  }
  return changed
}

/** IPC: all templates (every network) after paid detection for the current one. */
export async function recurringList(): Promise<RecurringState> {
  load()
  try {
    if (await detectPaid()) return persist()
  } catch {
    // a detection failure must not hide the templates
  }
  return state()
}

/** Reminder items for the due list (in-app only, never notified): templates of the current network paid from `addresses`. */
export function recurringDue(addresses: string[]): Reminder[] {
  const network = getNetwork()
  const mine = new Set(addresses)
  const symbols = new Map(tokensFor(network).map((t) => [t.address, t.symbol]))
  const list = load().filter((t) => mine.has(t.from))
  return recurringReminders(network, list, Date.now(), (tok) => (tok.toLowerCase() === 'trx' ? 'TRX' : (symbols.get(tok) ?? tok)))
}
