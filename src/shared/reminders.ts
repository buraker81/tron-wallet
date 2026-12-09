/**
 * Reminders (W19, ADR 0019): things that become actionable with time. Pure: facts in, due items out. The main process
 * gathers the facts (`main/reminders.ts`); nothing here signs or sends anything.
 */
import type { NetworkId } from './types'

export const MIN_REWARD_TRX = 1
export const CLAIM_INTERVAL_MS = 24 * 3600_000
export const UNLOCK_WINDOW_MS = 24 * 3600_000
export const INBOX_WINDOW_MS = 3600_000

export type ReminderKind = 'withdraw' | 'reward' | 'unlock' | 'inbox' | 'recurring'

/** where the action button leads (renderer tab ids) */
export type ReminderTarget =
  | { tab: 'stake' }
  | { tab: 'vote' }
  | { tab: 'delegate'; receiver: string; resource: 'ENERGY' | 'BANDWIDTH' }
  | { tab: 'sign-tx'; txid: string }
  | { tab: 'recurring'; templateId: string }

export interface Reminder {
  /** stable de-dupe key, see ADR 0019 section 1 */
  id: string
  kind: ReminderKind
  network: NetworkId
  /** the account the item belongs to (inbox: the tx owner) */
  address: string
  /** TRX (withdraw / reward / unlock); undefined for inbox items */
  amount?: number
  /** ms; 0 = no particular time (reward never claimed before) */
  dueAt: number
  /** due now (true) or coming up (false) */
  due: boolean
  message: string
  target: ReminderTarget
}

export interface AccountFacts {
  address: string
  /** unstaking entries (TRX, ms expiry) */
  unfreezing: { amount: number; expireAt: number }[]
  /** unclaimed voting rewards in TRX */
  claimable: number
  /** ms, 0 = never claimed */
  lastClaim: number
  /** delegated out, per resource; lockedUntil 0 = not locked */
  delegationsOut: { address: string; resource: 'ENERGY' | 'BANDWIDTH'; amount: number; lockedUntil: number }[]
}

export interface InboxFacts {
  txid: string
  owner: string
  label: string
  expiration: number
  state: 'pending' | 'ready' | 'expired'
}

const fmt = (n: number) => (Math.round(n * 1e6) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 6 })
const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a)

/** "30 s" / "12 min" / "3.5 h" for the coming-up items */
export function inText(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 90) return `${Math.max(s, 0)} s`
  if (s < 7200) return `${Math.round(s / 60)} min`
  return `${(s / 3600).toFixed(1).replace(/\.0$/, '')} h`
}

export function accountReminders(network: NetworkId, f: AccountFacts, now: number): Reminder[] {
  const out: Reminder[] = []
  const a = f.address

  const matured = f.unfreezing.filter((u) => u.expireAt > 0 && u.expireAt <= now && u.amount > 0)
  if (matured.length) {
    const amount = matured.reduce((s, u) => s + u.amount, 0)
    const dueAt = Math.max(...matured.map((u) => u.expireAt))
    out.push({
      id: `withdraw:${network}:${a}:${dueAt}`,
      kind: 'withdraw',
      network,
      address: a,
      amount,
      dueAt,
      due: true,
      message: `${fmt(amount)} trx finished unstaking and can be withdrawn`,
      target: { tab: 'stake' }
    })
  }

  if (f.claimable >= MIN_REWARD_TRX) {
    const dueAt = f.lastClaim > 0 ? f.lastClaim + CLAIM_INTERVAL_MS : 0
    if (dueAt <= now) {
      out.push({
        id: `reward:${network}:${a}:${f.lastClaim}`,
        kind: 'reward',
        network,
        address: a,
        amount: f.claimable,
        dueAt,
        due: true,
        message: `${fmt(f.claimable)} trx voting rewards can be claimed`,
        target: { tab: 'vote' }
      })
    }
  }

  for (const d of f.delegationsOut) {
    if (d.lockedUntil > now && d.lockedUntil - now <= UNLOCK_WINDOW_MS) {
      out.push({
        id: `unlock:${network}:${a}:${d.address}:${d.resource}:${d.lockedUntil}`,
        kind: 'unlock',
        network,
        address: a,
        amount: d.amount,
        dueAt: d.lockedUntil,
        due: false,
        message: `lock on ${fmt(d.amount)} trx of ${d.resource.toLowerCase()} delegated to ${short(d.address)} ends in ${inText(d.lockedUntil - now)}`,
        target: { tab: 'delegate', receiver: d.address, resource: d.resource }
      })
    }
  }
  return out
}

export function inboxReminders(network: NetworkId, items: InboxFacts[], now: number): Reminder[] {
  const out: Reminder[] = []
  for (const it of items) {
    if (it.state === 'expired' || it.expiration <= now || it.expiration - now > INBOX_WINDOW_MS) continue
    out.push({
      id: `inbox:${network}:${it.txid}`,
      kind: 'inbox',
      network,
      address: it.owner,
      dueAt: it.expiration,
      due: false,
      message: `inbox tx expires in ${inText(it.expiration - now)}${it.state === 'ready' ? ' (ready to broadcast)' : ' (still needs signatures)'}: ${it.label}`,
      target: { tab: 'sign-tx', txid: it.txid }
    })
  }
  return out
}

/** All reminders: due-now items first, then by time. */
export function computeReminders(input: {
  network: NetworkId
  now: number
  accounts: AccountFacts[]
  inbox: InboxFacts[]
}): Reminder[] {
  const all = [
    ...input.accounts.flatMap((a) => accountReminders(input.network, a, input.now)),
    ...inboxReminders(input.network, input.inbox, input.now)
  ]
  return sortReminders(all)
}

/** due-now items first, then by time */
export const sortReminders = (all: Reminder[]): Reminder[] =>
  [...all].sort((x, y) => Number(y.due) - Number(x.due) || x.dueAt - y.dueAt || x.id.localeCompare(y.id))

/** Items not notified yet (ids not in `seen`). */
export const unnotified = (items: Reminder[], seen: ReadonlySet<string>): Reminder[] => items.filter((r) => !seen.has(r.id))

/** Title + body of one desktop notification for one or several reminders. */
export function reminderNotificationText(items: Reminder[]): { title: string; body: string } {
  if (items.length === 1) return { title: `tron wallet: ${items[0].kind} reminder`, body: `${short(items[0].address)}: ${items[0].message}` }
  const kinds = [...new Set(items.map((i) => i.kind))].join(', ')
  return { title: `tron wallet: ${items.length} reminders`, body: `${kinds}. Open the insights tab to see them.` }
}
