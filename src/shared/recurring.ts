/**
 * Recurring payments (W33, ADR 0031): templates, schedules, open periods, paid matching. Pure: no I/O, no clock reads
 * (callers pass `now`). Dates are local calendar dates "YYYY-MM-DD" and all schedule math is calendar arithmetic
 * (never "+ 24 h"), so DST changes and leap years can't move an occurrence. Nothing here signs or sends anything.
 */
import type { NetworkId } from './types'
import type { Reminder } from './reminders'

export type Schedule =
  | { type: 'weekly'; weekday: number }
  | { type: 'monthly'; day: number }
  | { type: 'every'; days: number; anchor: string }

export interface Settled {
  kind: 'paid' | 'skipped'
  at: number
  txid?: string
  /** marked by hand (paid elsewhere) */
  manual?: boolean
}

export interface RecurringTemplate {
  id: string
  label: string
  network: NetworkId
  /** payer address (a signable key) */
  from: string
  to: string
  /** 'trx', a TRC20 contract (T...) or a TRC10 id (digits) */
  token: string
  /** decimal string */
  amount: string
  memo: string
  schedule: Schedule
  /** first date an occurrence may fall on, local "YYYY-MM-DD" */
  startDate: string
  createdAt: number
  /** by due date */
  settled: Record<string, Settled>
}

export type RecurringInput = Omit<RecurringTemplate, 'id' | 'createdAt' | 'settled'> & { id?: string }

export const SOON_DAYS = 3
export const MAX_OPEN = 3
export const LOOKBACK_DAYS = 400
export const MAX_MEMO_BYTES = 128

// ---- calendar arithmetic on "YYYY-MM-DD" ----

const pad = (n: number) => String(n).padStart(2, '0')
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/

export const daysInMonth = (y: number, m: number): number => new Date(Date.UTC(y, m, 0)).getUTCDate()

export function parseYmd(s: string): { y: number; m: number; d: number } | undefined {
  const m = DATE.exec(s)
  if (!m) return undefined
  const y = +m[1], mo = +m[2], d = +m[3]
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo)) return undefined
  return { y, m: mo, d }
}

const dayNum = (s: string): number => {
  const p = parseYmd(s)!
  return Math.round(Date.UTC(p.y, p.m - 1, p.d) / 86_400_000)
}
const fromDayNum = (n: number): string => {
  const d = new Date(n * 86_400_000)
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}
export const addDays = (s: string, n: number): string => fromDayNum(dayNum(s) + n)
export const diffDays = (a: string, b: string): number => dayNum(b) - dayNum(a)
export const weekdayOf = (s: string): number => new Date(dayNum(s) * 86_400_000).getUTCDay()

/** local calendar date of an instant */
export function localYmd(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** local midnight (ms) of a date */
export function dueStart(s: string): number {
  const p = parseYmd(s)!
  return new Date(p.y, p.m - 1, p.d).getTime()
}

// ---- schedule ----

export function occursOn(schedule: Schedule, date: string, startDate: string): boolean {
  if (date < startDate) return false
  switch (schedule.type) {
    case 'weekly':
      return weekdayOf(date) === schedule.weekday
    case 'monthly': {
      const p = parseYmd(date)!
      return p.d === Math.min(schedule.day, daysInMonth(p.y, p.m))
    }
    case 'every': {
      const diff = diffDays(schedule.anchor, date)
      return ((diff % schedule.days) + schedule.days) % schedule.days === 0
    }
  }
}

/** occurrences in [from, to] (inclusive), ascending */
export function occurrences(schedule: Schedule, startDate: string, from: string, to: string): string[] {
  const out: string[] = []
  const first = from < startDate ? startDate : from
  for (let d = first; d <= to; d = addDays(d, 1)) if (occursOn(schedule, d, startDate)) out.push(d)
  return out
}

/** first occurrence strictly after `date` */
export function nextOccurrence(schedule: Schedule, startDate: string, date: string): string {
  let d = addDays(date < startDate ? addDays(startDate, -1) : date, 1)
  for (let i = 0; i < 800; i++, d = addDays(d, 1)) if (occursOn(schedule, d, startDate)) return d
  return d // unreachable for valid schedules
}

export function describeSchedule(s: Schedule): string {
  switch (s.type) {
    case 'weekly':
      return `every ${['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][s.weekday]}`
    case 'monthly':
      return s.day >= 29 ? `monthly on day ${s.day} (month end if shorter)` : `monthly on day ${s.day}`
    case 'every':
      return s.days === 1 ? 'every day' : `every ${s.days} days`
  }
}

// ---- periods and state ----

export type PeriodState = 'soon' | 'due' | 'overdue'
export interface Period {
  date: string
  state: PeriodState
}
export type Status = PeriodState | 'none'

export interface Periods {
  /** unsettled periods, oldest first: at most MAX_OPEN past / today ones plus the ones due within SOON_DAYS */
  open: Period[]
  /** unsettled past periods older than the open ones (not nagged about) */
  missed: string[]
  status: Status
  /** oldest open period, else the next occurrence */
  nextDue: string
}

export function periodsOf(t: Pick<RecurringTemplate, 'schedule' | 'startDate' | 'settled'>, now: number): Periods {
  const today = localYmd(now)
  const from = addDays(today, -LOOKBACK_DAYS)
  const all = occurrences(t.schedule, t.startDate, from, addDays(today, SOON_DAYS)).filter((d) => !t.settled[d])
  const past = all.filter((d) => d <= today)
  const soon = all.filter((d) => d > today)
  const keep = past.slice(Math.max(0, past.length - MAX_OPEN))
  const open: Period[] = [...keep, ...soon].map((date) => ({ date, state: date > today ? 'soon' : date === today ? 'due' : 'overdue' }))
  return {
    open,
    missed: past.slice(0, past.length - keep.length),
    status: open[0]?.state ?? 'none',
    nextDue: open[0]?.date ?? nextOccurrence(t.schedule, t.startDate, today)
  }
}

/** newest settled-as-paid period */
export function lastPaid(t: Pick<RecurringTemplate, 'settled'>): { date: string; at: number; txid?: string; manual?: boolean } | undefined {
  let best: { date: string; at: number; txid?: string; manual?: boolean } | undefined
  for (const [date, s] of Object.entries(t.settled)) {
    if (s.kind === 'paid' && (!best || date > best.date)) best = { date, at: s.at, txid: s.txid, manual: s.manual }
  }
  return best
}

// ---- paid matching ----

/** an outgoing transfer of the payer (from the history cache) */
export interface SentCandidate {
  txid: string
  time: number
  counterparty: string
  /** 'trx', TRC20 contract or TRC10 id */
  token: string
  value: number
  /** successful and broadcast by this app */
  ok: boolean
}

export function amountEquals(amount: string, value: number): boolean {
  const a = Number(amount)
  return Number.isFinite(a) && Number.isFinite(value) && Math.abs(a - value) <= Math.max(1e-7, 1e-9 * Math.abs(a))
}

const norm = (t: string) => (t.toLowerCase() === 'trx' ? 'trx' : t)

/**
 * Settles open periods with sent txs of this app: recipient, token and amount equal, time within
 * [due - SOON_DAYS, next occurrence). Oldest period first; a txid settles one period only.
 */
export function matchPayments(t: RecurringTemplate, sent: SentCandidate[], now: number): { date: string; txid: string; time: number }[] {
  const used = new Set(Object.values(t.settled).map((s) => s.txid).filter(Boolean))
  const mine = sent
    .filter((s) => s.ok && s.counterparty === t.to && norm(s.token) === norm(t.token) && amountEquals(t.amount, s.value))
    .sort((a, b) => a.time - b.time)
  const out: { date: string; txid: string; time: number }[] = []
  for (const p of periodsOf(t, now).open) {
    const lo = dueStart(addDays(p.date, -SOON_DAYS))
    const hi = dueStart(nextOccurrence(t.schedule, t.startDate, p.date))
    const hit = mine.find((s) => !used.has(s.txid) && s.time >= lo && s.time < hi)
    if (hit) {
      used.add(hit.txid)
      out.push({ date: p.date, txid: hit.txid, time: hit.time })
    }
  }
  return out
}

// ---- validation ----

const ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const TRC10 = /^\d{1,20}$/
const AMOUNT = /^\d+(\.\d{1,18})?$/
const bytes = (s: string) => new TextEncoder().encode(s).length

/** shape checks only; the main process adds the checksum, signable payer and token decimals checks */
export function validateInput(i: RecurringInput): string | undefined {
  if (!i.label.trim()) return 'a label is required'
  if (i.label.trim().length > 60) return 'the label is longer than 60 characters'
  if (!ADDRESS.test(i.from)) return 'the payer is not a TRON address'
  if (!ADDRESS.test(i.to)) return 'the recipient is not a TRON address'
  if (i.to === i.from) return 'the recipient is the payer'
  if (!(i.token.toLowerCase() === 'trx' || ADDRESS.test(i.token) || TRC10.test(i.token))) return 'the token is not trx, a TRC20 contract or a TRC10 id'
  if (!AMOUNT.test(i.amount) || !(Number(i.amount) > 0)) return 'the amount must be a plain decimal above zero'
  if (bytes(i.memo) > MAX_MEMO_BYTES) return `the memo is longer than ${MAX_MEMO_BYTES} bytes`
  if (!parseYmd(i.startDate)) return 'the start date is not a valid date (YYYY-MM-DD)'
  const s = i.schedule
  if (!s || !['weekly', 'monthly', 'every'].includes(s.type)) return 'unknown schedule type'
  if (s.type === 'weekly' && !(Number.isInteger(s.weekday) && s.weekday >= 0 && s.weekday <= 6)) return 'the weekday must be 0-6'
  if (s.type === 'monthly' && !(Number.isInteger(s.day) && s.day >= 1 && s.day <= 31)) return 'the day of month must be 1-31'
  if (s.type === 'every') {
    if (!(Number.isInteger(s.days) && s.days >= 1 && s.days <= 365)) return 'the interval must be 1-365 days'
    if (!parseYmd(s.anchor)) return 'the interval anchor is not a valid date'
  }
  return undefined
}

// ---- reminders ----

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a)

function when(date: string, today: string): string {
  const n = diffDays(today, date)
  if (n === 0) return 'due today'
  if (n > 0) return `due in ${n} day${n === 1 ? '' : 's'}`
  return `${-n} day${n === -1 ? '' : 's'} overdue`
}

/** Reminder items for the templates of `network` (only the oldest open period per template). In-app only. */
export function recurringReminders(
  network: NetworkId,
  templates: RecurringTemplate[],
  now: number,
  symbolOf: (token: string) => string = (t) => (t.toLowerCase() === 'trx' ? 'TRX' : t)
): Reminder[] {
  const today = localYmd(now)
  const out: Reminder[] = []
  for (const t of templates) {
    if (t.network !== network) continue
    const p = periodsOf(t, now).open[0]
    if (!p) continue
    out.push({
      id: `recurring:${network}:${t.id}:${p.date}`,
      kind: 'recurring',
      network,
      address: t.from,
      dueAt: dueStart(p.date),
      due: p.state !== 'soon',
      message: `${t.label}: pay ${t.amount} ${symbolOf(t.token)} to ${short(t.to)}, ${when(p.date, today)}`,
      target: { tab: 'recurring', templateId: t.id }
    })
  }
  return out
}

// ---- prepare ----

const csvCell = (s: string) => (/[",;\n\r\t]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)

/** Batch tab text for the given templates (address,amount,token,note); one row per template. */
export function batchText(templates: RecurringTemplate[]): string {
  return templates.map((t) => [t.to, t.amount, t.token.toLowerCase() === 'trx' ? 'trx' : t.token, t.memo].map(csvCell).join(',')).join('\n')
}
