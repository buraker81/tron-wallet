/**
 * Reminders (W19, ADR 0019): gathers the facts for `shared/reminders.ts` with a few cheap reads per address (cached
 * 10 min), tells the notifier about items not notified before (ids persisted in the cache database). Never signs.
 */
import type { DatabaseSync } from 'node:sqlite'
import { SUN, getNetwork, toBase58, tw } from './client'
import { cachePath, openCacheDb } from './cacheFile'
import { inboxList } from './inbox'
import { recurringDue } from './recurring'
import { isOffline } from './offlineGuard'
import { computeReminders, sortReminders, unnotified, type AccountFacts, type InboxFacts, type Reminder } from '../shared/reminders'

const FACTS_TTL_MS = 10 * 60_000
const SEEN_KEEP_MS = 60 * 86_400_000

let db: DatabaseSync | undefined
function open(): DatabaseSync {
  if (db) return db
  db = openCacheDb(cachePath())
  db.exec('CREATE TABLE IF NOT EXISTS reminders_seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL) WITHOUT ROWID;')
  db.prepare('DELETE FROM reminders_seen WHERE at < ?').run(Date.now() - SEEN_KEEP_MS)
  return db
}

const seenIds = (): Set<string> => new Set(open().prepare('SELECT id FROM reminders_seen').all().map((r: any) => String(r.id)))
function markSeen(ids: string[]): void {
  const st = open().prepare('INSERT OR REPLACE INTO reminders_seen (id, at) VALUES (?, ?)')
  for (const id of ids) st.run(id, Date.now())
}

/**
 * Raises the desktop notification for the given items; returns true when one was shown (then they count as notified).
 * Wired by index.ts to alerts.ts (quiet mode, focus rules), so this module stays free of electron.
 */
export type ReminderNotifier = (items: Reminder[]) => boolean
let notifier: ReminderNotifier = () => false
export function setReminderNotifier(fn: ReminderNotifier): void {
  notifier = fn
}

/** The few reads one address needs: account, rewards only when voting, delegations only when delegating. */
async function factsOf(address: string): Promise<AccountFacts> {
  const t = tw()
  const account: any = await t.trx.getAccount(address)
  const facts: AccountFacts = { address, unfreezing: [], claimable: 0, lastClaim: 0, delegationsOut: [] }
  if (!account || !Object.keys(account).length) return facts
  facts.unfreezing = (account.unfrozenV2 ?? []).map((u: any) => ({
    amount: Number(u.unfreeze_amount ?? 0) / SUN,
    expireAt: Number(u.unfreeze_expire_time ?? 0)
  }))
  facts.lastClaim = Number(account.latest_withdraw_time ?? 0) // absent = never claimed
  const jobs: Promise<void>[] = []
  if ((account.votes ?? []).length) {
    jobs.push(
      t.trx
        .getReward(address)
        .then((r: any) => void (facts.claimable = Number(r ?? 0) / SUN))
        .catch(() => {})
    )
  }
  const delegatedOut =
    Number(account.delegated_frozenV2_balance_for_bandwidth ?? 0) +
    Number(account.account_resource?.delegated_frozenV2_balance_for_energy ?? 0)
  if (delegatedOut > 0) {
    jobs.push(
      (async () => {
        const index: any = await t.trx.getDelegatedResourceAccountIndexV2(address)
        for (const to of index?.toAccounts ?? []) {
          const res: any = await t.trx.getDelegatedResourceV2(address, to)
          for (const r of res?.delegatedResource ?? []) {
            const other = toBase58(r.to)
            if (r.frozen_balance_for_energy) {
              facts.delegationsOut.push({ address: other, resource: 'ENERGY', amount: r.frozen_balance_for_energy / SUN, lockedUntil: r.expire_time_for_energy ?? 0 })
            }
            if (r.frozen_balance_for_bandwidth) {
              facts.delegationsOut.push({ address: other, resource: 'BANDWIDTH', amount: r.frozen_balance_for_bandwidth / SUN, lockedUntil: r.expire_time_for_bandwidth ?? 0 })
            }
          }
        }
      })().catch(() => {})
    )
  }
  await Promise.all(jobs)
  return facts
}

const factsCache = new Map<string, { at: number; facts: AccountFacts[] }>()

async function accountFacts(network: string, addresses: string[], force: boolean): Promise<AccountFacts[]> {
  const key = `${network}|${[...addresses].sort().join(',')}`
  const hit = factsCache.get(key)
  if (!force && hit && Date.now() - hit.at < FACTS_TTL_MS) return hit.facts
  if (factsCache.size > 20) factsCache.clear()
  const facts: AccountFacts[] = []
  // one address at a time: the provider queue paces the calls, a failing address adds nothing this round
  for (const a of addresses) {
    try {
      facts.push(await factsOf(a))
    } catch {
      /* skip */
    }
  }
  factsCache.set(key, { at: Date.now(), facts })
  return facts
}

async function inboxFacts(): Promise<InboxFacts[]> {
  try {
    return (await inboxList(false)).map((i) => ({ txid: i.txid, owner: i.owner, label: i.label, expiration: i.expiration, state: i.state }))
  } catch {
    return []
  }
}

/**
 * IPC: due and coming-up items for the given addresses (current network). Notifies once per item id. `force` skips
 * the 10 minute facts cache (refresh button). Offline mode: inbox items only, no node access.
 */
export async function remindersFor(addresses: string[], force = false): Promise<Reminder[]> {
  const network = getNetwork()
  const accounts = isOffline() ? [] : await accountFacts(network, [...new Set(addresses)], !!force)
  const items = computeReminders({ network, now: Date.now(), accounts, inbox: await inboxFacts() })
  const fresh = unnotified(items, seenIds())
  if (fresh.length && notifier(fresh)) markSeen(fresh.map((r) => r.id))
  // recurring payments (ADR 0031): local data, in-app only, so they join after the notification step
  let recurring: Reminder[] = []
  try {
    recurring = recurringDue([...new Set(addresses)])
  } catch {
    // an unreadable recurring.json must not hide the other reminders
  }
  return recurring.length ? sortReminders([...items, ...recurring]) : items
}
