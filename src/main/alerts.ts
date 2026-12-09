/**
 * Live alerts (W6): run the incremental check (shared/liveAlerts.ts) on each live hit, tell the renderer
 * (`live-alert`) and raise desktop notifications. Settings come from the renderer (localStorage) and live in memory.
 * See docs/decisions/0006-alerts-and-portfolio.md.
 */
import { BrowserWindow, Notification } from 'electron'
import { contactsFor } from './contacts'
import { contractRead } from './contract'
import { getNetwork } from './client'
import { tokensFor } from './tokens'
import { liveContext } from './historyCache'
import { signableKeys, watchOnlyKeys } from './key'
import { wasSent } from './sentTxs'
import {
  DEFAULT_ALERT_SETTINGS,
  checkLiveActivity,
  freshAlerts,
  notifiable,
  notificationText,
  noteArrival,
  type LiveAlert,
  type LiveAlertContext,
  type LiveAlertSettings
} from '../shared/liveAlerts'
import { SEVERITY_ORDER } from '../shared/anomaly'
import type { LiveActivity } from '../shared/types'
import { reminderNotificationText, type Reminder } from '../shared/reminders'

const CONTEXT_TTL_MS = 60_000
const MAX_SEPARATE = 3

let settings: LiveAlertSettings = DEFAULT_ALERT_SETTINGS
const seen = new Set<string>()
const arrivals = new Map<string, LiveAlertContext['recentIn']>()
const accountCtx = new Map<string, { at: number; data: Awaited<ReturnType<typeof liveContext>> }>()
// keep notifications referenced until they are closed, otherwise they can be garbage collected before a click
const shown = new Set<Notification>()

export function configureAlerts(s: LiveAlertSettings): void {
  settings = { rules: { ...(s?.rules ?? {}) }, quiet: !!s?.quiet }
}

async function accountContext(network: string, address: string) {
  const key = `${network}:${address}`
  const hit = accountCtx.get(key)
  if (hit && Date.now() - hit.at < CONTEXT_TTL_MS) return hit.data
  let data: Awaited<ReturnType<typeof liveContext>> = { pastRecipients: [], medians: {}, known: false }
  try {
    data = await liveContext(address)
  } catch {
    // cache unreadable: rules that need history are skipped
  }
  accountCtx.set(key, { at: Date.now(), data })
  return data
}

function ownAddresses(): string[] {
  try {
    return signableKeys().map((k) => k.address)
  } catch {
    return []
  }
}

const focusedWindow = (): BrowserWindow | undefined => BrowserWindow.getAllWindows().find((w) => w.isFocused())

function openAlert(a: LiveAlert): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
  win.webContents.send('live-alert-open', { address: a.address, txid: a.txid })
}

function notify(alerts: LiveAlert[]): void {
  if (!alerts.length || !Notification.isSupported()) return
  const groups = alerts.length > MAX_SEPARATE ? [alerts] : alerts.map((a) => [a])
  for (const g of groups) {
    const n = new Notification({ ...notificationText(g), silent: false })
    shown.add(n)
    n.on('click', () => openAlert(g[0]))
    n.on('close', () => shown.delete(n))
    n.show()
  }
}

/** Evaluate the hits of one tick. Never throws: alerts must not break live mode. */
const symbols = new Map<string, string | null>()

/** symbol() of a token contract that isn't listed (cached per network + contract; null when unreadable). */
async function symbolOf(network: string, contract: string): Promise<string | undefined> {
  const key = `${network}:${contract}`
  if (!symbols.has(key)) {
    if (symbols.size > 2000) symbols.clear()
    try {
      if (getNetwork() !== network) return undefined // node of another network: try again next time
      const r = await contractRead({ contract, signature: 'symbol()', values: [], callValue: '0', feeLimit: '1' }, contract, 'string')
      const v = r.ok ? r.decoded?.[0]?.value : undefined
      symbols.set(key, v ? v : null)
    } catch {
      symbols.set(key, null)
    }
  }
  return symbols.get(key) ?? undefined
}

export async function evaluateHits(hits: LiveActivity[]): Promise<LiveAlert[]> {
  const found: LiveAlert[] = []
  try {
    const own = ownAddresses()
    let watched = new Set<string>()
    try {
      watched = new Set(watchOnlyKeys().map((k) => k.address))
    } catch {
      // keys unreadable: treat nothing as watch-only
    }
    for (const h of hits) {
      const data = await accountContext(h.network, h.address)
      const recentIn = arrivals.get(h.address) ?? []
      arrivals.set(h.address, recentIn)
      const contacts = contactsFor(h.network).map((c) => c.address)
      const listed = tokensFor(h.network).map((t) => ({ contract: t.address, symbol: t.symbol }))
      const unlisted = h.tokenContract && !listed.some((t) => t.contract === h.tokenContract)
      const tokenSymbol = unlisted ? await symbolOf(h.network, h.tokenContract!) : undefined
      found.push(
        ...checkLiveActivity(h, {
          own,
          watchOnly: watched.has(h.address),
          contacts,
          pastRecipients: data.pastRecipients,
          historyKnown: data.known,
          medians: data.medians,
          recentIn,
          sentByApp: wasSent,
          listed,
          tokenSymbol
        })
      )
      noteArrival(recentIn, h)
    }
  } catch {
    // contacts.json unreadable etc.: no alerts for this tick
  }
  const fresh = freshAlerts(found, settings, seen).sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
  if (!fresh.length) return fresh
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('live-alert', fresh)
  notify(notifiable(fresh, settings, !!focusedWindow()))
  return fresh
}

/**
 * W19 reminders: desktop notification for due items (ADR 0019). Quiet mode shows nothing; with the window focused the
 * list is already in view, so nothing is shown either. Returns true when a notification was raised (the caller then
 * marks the ids as notified).
 */
export function notifyReminders(items: Reminder[]): boolean {
  if (!items.length || settings.quiet || focusedWindow() || !Notification.isSupported()) return false
  const n = new Notification({ ...reminderNotificationText(items), silent: false })
  shown.add(n)
  n.on('click', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  n.on('close', () => shown.delete(n))
  n.show()
  return true
}
