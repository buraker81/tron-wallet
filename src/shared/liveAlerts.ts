/**
 * Incremental anomaly check for one live hit (pure, no network). The full-history detector (anomaly.ts) is not
 * re-run per block: this looks at a single new tx against a small context (own addresses, contacts, past
 * recipients, median sends, recent arrivals) that the main process keeps up to date. Thresholds and the lookalike
 * test are the ones of anomaly.ts. See docs/decisions/0006-alerts-and-portfolio.md.
 */
import { ANOMALY_RULES, DEFAULT_ANOMALY_PARAMS, SEVERITY_ORDER, isLookalike } from './anomaly'
import type { AnomalyParams, Severity } from './anomaly'
import type { LiveActivity, NetworkId } from './types'

/** 'invoice' is raised by invoices.ts (W39), not by checkLiveActivity; it has no toggle in LIVE_ALERT_RULES */
export type LiveAlertRule = 'poisoning' | 'zero-value' | 'fake-token' | 'dust' | 'large-out' | 'sweep' | 'external-out' | 'invoice'

export const LIVE_ALERT_RULES: { rule: LiveAlertRule; label: string; hint: string }[] = [
  ...(['poisoning', 'zero-value', 'fake-token', 'dust', 'large-out', 'sweep'] as const).map((rule) => {
    const r = ANOMALY_RULES.find((x) => x.rule === rule)!
    return { rule, label: r.label, hint: r.hint }
  }),
  {
    rule: 'external-out',
    label: 'sent outside this app',
    hint: 'a tx started from your address that this app did not broadcast: another wallet, a bot, or a leaked key'
  }
]

export interface LiveAlert {
  /** dedupe key: txid + address + rule */
  key: string
  rule: LiveAlertRule
  severity: Severity
  message: string
  network: NetworkId
  txid: string
  address: string
  time: number
  counterparty?: string
}

export interface LiveAlertSettings {
  /** missing = on */
  rules: Partial<Record<LiveAlertRule, boolean>>
  /** evaluate and log, but no desktop notification */
  quiet: boolean
}

export const DEFAULT_ALERT_SETTINGS: LiveAlertSettings = { rules: {}, quiet: false }

export interface LiveAlertContext {
  /** addresses this wallet can sign for (watch-only entries are NOT trusted: anyone's address can be watched) */
  own: string[]
  /** the hit's address is watch-only here: its outgoing txs are expected not to come from this app */
  watchOnly?: boolean
  /** contacts of the current network */
  contacts: string[]
  /** addresses the watched address paid before (from the history cache) */
  pastRecipients: string[]
  /** false when the account's history was never synced: "new address" style rules are skipped */
  historyKnown: boolean
  /** earlier sends per unit: median and count */
  medians: Record<string, { median: number; count: number }>
  /** recent arrivals on the watched address (for the sweep rule), see `noteArrival` */
  recentIn: { time: number; unit: string; value: number }[]
  /** true when this process broadcast the tx */
  sentByApp: (txid: string) => boolean
  /** listed tokens of the network (fake-token rule) */
  listed?: { contract: string; symbol: string }[]
  /** on-chain symbol of the token contract of this activity, when it isn't listed */
  tokenSymbol?: string
}

const fmt = (n: number) =>
  Math.abs(n) >= 1000
    ? Math.round(n).toLocaleString('en-US')
    : n !== 0 && Math.abs(n) < 1e-6
      ? n.toExponential(2)
      : String(Math.round(n * 1e6) / 1e6)

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a)

export const isRuleOn = (s: LiveAlertSettings, rule: LiveAlertRule): boolean => s.rules[rule] !== false

/** Remember an arrival (incoming transfer with an amount) and drop the ones too old for the sweep rule. */
export function noteArrival(
  list: LiveAlertContext['recentIn'],
  a: LiveActivity,
  p: AnomalyParams = DEFAULT_ANOMALY_PARAMS
): void {
  if (a.direction === 'in' && a.amount && a.unit && (!a.result || a.result === 'SUCCESS') && a.owner !== a.address) {
    list.push({ time: a.time, unit: a.unit, value: a.amount })
  }
  while (list.length && a.time - list[0].time > p.sweepSeconds * 1000) list.shift()
}

/** Alerts for one live hit, most severe first. Does not look at settings (see `isRuleOn`). */
export function checkLiveActivity(
  a: LiveActivity,
  ctx: LiveAlertContext,
  p: AnomalyParams = DEFAULT_ANOMALY_PARAMS
): LiveAlert[] {
  const out: LiveAlert[] = []
  const add = (rule: LiveAlertRule, severity: Severity, message: string) =>
    out.push({
      key: `${a.txid}:${a.address}:${rule}`,
      rule,
      severity,
      message,
      network: a.network,
      txid: a.txid,
      address: a.address,
      time: a.time,
      counterparty: a.counterparty
    })

  const own = new Set(ctx.own)
  const contacts = new Set(ctx.contacts)
  const trusted = new Set([...own, ...contacts, ...ctx.pastRecipients])
  const cp = a.counterparty
  const ok = !a.result || a.result === 'SUCCESS'
  const startedHere = a.owner === a.address
  const hasAmount = a.amount !== undefined && a.unit !== undefined
  const unit = a.unit ?? ''

  if (cp && !trusted.has(cp)) {
    const like = [...trusted].find((t) => isLookalike(cp, t, p.poisonPrefix, p.poisonSuffix))
    if (like) {
      add('poisoning', 'high', `${cp} imitates ${like} (same first ${p.poisonPrefix} / last ${p.poisonSuffix} characters)`)
    }
  }

  if (a.zero && !startedHere) {
    add('zero-value', 'high', `0-amount token transfer${cp ? ` involving ${cp}` : ''} started by someone else`)
  }

  if (a.tokenContract && ctx.tokenSymbol && ctx.listed?.length) {
    const sym = ctx.tokenSymbol.trim().toLowerCase()
    const real = ctx.listed.find((t) => t.symbol.toLowerCase() === sym)
    if (real && real.contract !== a.tokenContract) {
      add('fake-token', 'high', `"${ctx.tokenSymbol}" from contract ${a.tokenContract}, not the listed ${real.contract}`)
    }
  }

  if (ok && a.direction === 'in' && !startedHere && hasAmount && a.amount! > 0 && cp && ctx.historyKnown && !trusted.has(cp)) {
    const limit = unit === 'trx' ? p.dustTrx : p.dustToken
    if (a.amount! < limit) add('dust', 'low', `${fmt(a.amount!)} ${unit} from ${cp}, an address you never sent to`)
  }

  if (ok && a.direction === 'out' && startedHere && hasAmount && a.amount! > 0) {
    const m = ctx.medians[unit]
    if (m && m.count >= Math.min(5, p.minHistory) && a.amount! >= p.largeMin && a.amount! > p.largeFactor * m.median) {
      const fresh = !!cp && !trusted.has(cp)
      add(
        'large-out',
        fresh ? 'high' : 'medium',
        `${fmt(a.amount!)} ${unit} sent, ${Math.round(a.amount! / Math.max(m.median, 1e-9))}x your median${fresh ? ', to a new address' : ''}`
      )
    }
    const arrival = ctx.recentIn.find(
      (r) => r.unit === unit && a.time - r.time >= 0 && a.time - r.time <= p.sweepSeconds * 1000 && a.amount! >= p.sweepRatio * r.value
    )
    if (arrival && cp && !own.has(cp) && !contacts.has(cp)) {
      add('sweep', 'high', `${fmt(a.amount!)} ${unit} left ${Math.round((a.time - arrival.time) / 1000)} s after ${fmt(arrival.value)} ${unit} arrived`)
    }
  }

  if (startedHere && a.direction === 'out' && !ctx.watchOnly && !ctx.sentByApp(a.txid)) {
    const what =
      a.type === 'AccountPermissionUpdate'
        ? 'account permissions changed'
        : hasAmount
          ? `${fmt(a.amount!)} ${unit} sent${cp ? ` to ${cp}` : ''}`
          : `${a.type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()}${cp ? ` involving ${cp}` : ''}`
    add('external-out', 'high', `${what}; this app did not send it (another wallet, a bot, or a leaked key)`)
  }

  return out.sort((x, y) => SEVERITY_ORDER[x.severity] - SEVERITY_ORDER[y.severity])
}

/** Title + body of a desktop notification for one or several alerts (most severe first). */
export function notificationText(alerts: LiveAlert[]): { title: string; body: string } {
  const top = alerts[0]
  if (alerts.length === 1) {
    return { title: `tron wallet: ${top.severity} alert, ${top.rule}`, body: `${short(top.address)}: ${top.message}` }
  }
  return {
    title: `tron wallet: ${alerts.length} alerts`,
    body: `${top.severity} ${top.rule} on ${short(top.address)}: ${top.message}`
  }
}

/**
 * Which alerts raise an OS notification: none in quiet mode; when the window is focused only high severity (the log
 * line is already in view).
 */
export function notifiable(alerts: LiveAlert[], s: LiveAlertSettings, focused: boolean): LiveAlert[] {
  if (s.quiet) return []
  return alerts.filter((a) => isRuleOn(s, a.rule) && (!focused || a.severity === 'high'))
}

/** Drop alerts of disabled rules and the ones already seen (adds the new keys to `seen`, bounded to `cap`). */
export function freshAlerts(alerts: LiveAlert[], s: LiveAlertSettings, seen: Set<string>, cap = 2000): LiveAlert[] {
  const out: LiveAlert[] = []
  for (const a of alerts) {
    if (!isRuleOn(s, a.rule) || seen.has(a.key)) continue
    seen.add(a.key)
    out.push(a)
  }
  while (seen.size > cap) seen.delete(seen.values().next().value as string)
  return out
}
