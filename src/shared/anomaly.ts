/**
 * Anomaly detection over an account's history (pure, no network). Each rule looks for a pattern that is either a
 * known attack (address poisoning, fake tokens, unlimited approvals, sweeper bots) or simply unusual for this
 * account (large outflow, burst of sends, odd hour, high fee). Thresholds live in AnomalyParams so the UI can tune
 * them; defaults are conservative so a normal account shows few flags.
 */
import type { HistoryItem } from './types'
import { runSync, sortStable, type Steps } from './chunked'

export type Severity = 'high' | 'medium' | 'low'

export type AnomalyRule =
  | 'poisoning'
  | 'zero-value'
  | 'fake-token'
  | 'dust'
  | 'large-out'
  | 'sweep'
  | 'burst'
  | 'odd-hour'
  | 'high-fee'
  | 'failed-fee'
  | 'permission'
  | 'approve'
  | 'blacklisted-sender'

export interface Anomaly {
  txid: string
  time: number
  rule: AnomalyRule
  severity: Severity
  message: string
  counterparty?: string
}

export interface AnomalyParams {
  /** address poisoning: lookalike when this many leading … */
  poisonPrefix: number
  /** … and this many trailing characters match a trusted address (the leading "T" is not counted) */
  poisonSuffix: number
  /** incoming TRX below this from an address we never sent to = dust */
  dustTrx: number
  /** incoming token amount below this = dust */
  dustToken: number
  /** outgoing amount above `largeFactor` × median of earlier sends of the same unit … */
  largeFactor: number
  /** … and above this absolute amount (TRX or token units) */
  largeMin: number
  /** this many outgoing txs … */
  burstCount: number
  /** … within this many minutes */
  burstMinutes: number
  /** funds leaving within this many seconds of arriving … */
  sweepSeconds: number
  /** … at least this share of the amount that arrived */
  sweepRatio: number
  /** fee paid at or above this (TRX) and 3× the median fee of the same tx type */
  highFeeTrx: number
  /** outgoing tx in an hour (UTC) that holds less than this share of the account's sends */
  oddHourShare: number
  /** odd-hour / large-out need at least this many earlier sends to know what is normal */
  minHistory: number
}

export const DEFAULT_ANOMALY_PARAMS: AnomalyParams = {
  poisonPrefix: 3,
  poisonSuffix: 4,
  dustTrx: 1,
  dustToken: 0.1,
  largeFactor: 5,
  largeMin: 100,
  burstCount: 8,
  burstMinutes: 10,
  sweepSeconds: 120,
  sweepRatio: 0.9,
  highFeeTrx: 20,
  oddHourShare: 0.02,
  minHistory: 20
}

export const ANOMALY_RULES: { rule: AnomalyRule; label: string; hint: string }[] = [
  { rule: 'poisoning', label: 'address poisoning', hint: 'counterparty looks like an address you trust (same start and end)' },
  { rule: 'zero-value', label: 'zero-value transfer', hint: 'a third party moved 0 tokens "from" or "to" you, to plant a lookalike in your history' },
  { rule: 'fake-token', label: 'fake token', hint: 'token uses the symbol of a listed token but another contract' },
  { rule: 'dust', label: 'dust', hint: 'tiny amount from an address you never sent to (often poisoning setup)' },
  { rule: 'large-out', label: 'large outflow', hint: 'much larger than your usual sends of the same asset' },
  { rule: 'sweep', label: 'sweeper pattern', hint: 'funds left right after they arrived: typical of a bot holding the key' },
  { rule: 'burst', label: 'burst of sends', hint: 'many outgoing txs in a short time' },
  { rule: 'odd-hour', label: 'odd hour', hint: 'sent at an hour (UTC) this account almost never uses' },
  { rule: 'high-fee', label: 'high fee', hint: 'fee far above the usual for this tx type' },
  { rule: 'failed-fee', label: 'failed, fee burned', hint: 'tx failed but still burned TRX (often out of energy)' },
  { rule: 'permission', label: 'permission change', hint: 'owner / active permissions were changed' },
  { rule: 'approve', label: 'token approval', hint: 'a contract was allowed to spend your tokens' },
  { rule: 'blacklisted-sender', label: 'blacklisted sender', hint: 'incoming USDT from an address on the Tether blacklist (funds may be frozen)' }
]

export const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 }

export interface AnomalyContext {
  /** addresses this wallet can sign for (watch-only entries excluded: anyone's address can be watched) */
  own: string[]
  /** listed tokens: contract / TRC10 id + symbol (fake-token check) */
  listed: { contract: string; symbol: string }[]
  /** senders known to be on the USDT blacklist (checked on chain by the main process, W18) */
  blacklisted?: string[]
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

/** Two different addresses that share the first / last characters (the leading "T" of every address is skipped). */
export function isLookalike(a: string, b: string, prefix: number, suffix: number): boolean {
  if (a === b || a.length !== b.length || a.length < prefix + suffix + 1) return false
  return a.slice(1, 1 + prefix) === b.slice(1, 1 + prefix) && a.slice(-suffix) === b.slice(-suffix)
}

const fmt = (n: number) =>
  Math.abs(n) >= 1000
    ? Math.round(n).toLocaleString('en-US')
    : n !== 0 && Math.abs(n) < 1e-6
      ? n.toExponential(2)
      : String(Math.round(n * 1e6) / 1e6)

/** Run every rule over the items (any order). Returns flags newest first. */
export function detectAnomalies(
  items: HistoryItem[],
  ctx: AnomalyContext,
  p: AnomalyParams = DEFAULT_ANOMALY_PARAMS
): Anomaly[] {
  return runSync(detectAnomaliesSteps(items, ctx, p))
}

/** Rows handled between two yields of `detectAnomaliesSteps` */
const SLICE = 4096

/** `detectAnomalies` in slices (see chunked.ts): same result, yields every SLICE items so the caller can pause. */
export function* detectAnomaliesSteps(
  items: readonly HistoryItem[],
  ctx: AnomalyContext,
  p: AnomalyParams = DEFAULT_ANOMALY_PARAMS
): Steps<Anomaly[]> {
  const asc = yield* sortStable(items, (a, b) => a.time - b.time, SLICE, SLICE)
  return yield* detectAnomaliesAscSteps(asc.length, (i) => asc[i], ctx, p)
}

/** The fields of a history item the anomaly rules read. */
export type AnomalyInput = Pick<
  HistoryItem,
  'txid' | 'time' | 'counterparty' | 'paidByMe' | 'sign' | 'value' | 'result' | 'kind' | 'isUsdt' | 'unit' | 'tokenContract' | 'feeTrx' | 'approval'
>

/**
 * The rules over `n` items given oldest first (ties in the order a stable ascending sort leaves them) through `at(i)`.
 * `at` may return the same object every call (a view over columns, W45): an item is never kept after its turn.
 */
export function* detectAnomaliesAscSteps(
  n: number,
  at: (i: number) => AnomalyInput,
  ctx: AnomalyContext,
  p: AnomalyParams = DEFAULT_ANOMALY_PARAMS
): Steps<Anomaly[]> {
  const out: Anomaly[] = []
  const add = (x: AnomalyInput, rule: AnomalyRule, severity: Severity, message: string) =>
    out.push({ txid: x.txid, time: x.time, rule, severity, message, counterparty: x.counterparty })
  const own = new Set(ctx.own)
  const blacklisted = new Set(ctx.blacklisted ?? [])

  // trusted = own addresses + every address we sent value to (successfully), with the time of the first send.
  // A lookalike is flagged when it isn't trusted, or became "trusted" only after the address it imitates (we paid
  // the fake one after paying the real one: the poisoning worked).
  const firstSent = new Map<string, number>()
  for (const a of own) firstSent.set(a, -Infinity)
  for (let i = 0; i < n; i++) {
    const x = at(i)
    if (x.paidByMe && x.sign < 0 && x.value && x.result === 'SUCCESS' && x.counterparty && !firstSent.has(x.counterparty)) {
      firstSent.set(x.counterparty, x.time)
    }
    if (i % SLICE === SLICE - 1) yield
  }
  const trusted = new Set(firstSent.keys())
  // trusted addresses indexed by (length, first characters, last characters): a lookalike can only be in its own
  // bucket, so a check costs a bucket scan instead of a scan of every trusted address (insertion order is kept,
  // the first match wins as before)
  const bucketKey = (a: string): string => `${a.length}|${a.slice(1, 1 + p.poisonPrefix)}|${a.slice(-p.poisonSuffix)}`
  const buckets = new Map<string, string[]>()
  for (const t of trusted) {
    const k = bucketKey(t)
    const list = buckets.get(k)
    if (list) list.push(t)
    else buckets.set(k, [t])
  }
  const lookalikeOf = new Map<string, string | null>()
  const lookalike = (addr: string): string | undefined => {
    if (!lookalikeOf.has(addr)) {
      const mine = firstSent.get(addr) ?? Infinity
      const real = buckets
        .get(bucketKey(addr))
        ?.find((t) => t !== addr && (firstSent.get(t) ?? Infinity) < mine && isLookalike(addr, t, p.poisonPrefix, p.poisonSuffix))
      lookalikeOf.set(addr, real ?? null)
    }
    return lookalikeOf.get(addr) ?? undefined
  }

  const listedBySymbol = new Map<string, string>()
  for (const t of ctx.listed) listedBySymbol.set(t.symbol.toLowerCase(), t.contract)

  const sentBefore = new Set<string>()
  const outValues = new Map<string, number[]>() // unit → earlier send amounts
  const feesByKind = new Map<string, number[]>()
  const hours = new Array(24).fill(0)
  let sends = 0
  const recentSends: number[] = []
  let lastBurstFlag = -Infinity
  // recent arrivals per unit for the sweep rule
  const arrivals: { time: number; unit: string; value: number }[] = []

  for (let i = 0; i < n; i++) {
    if ((i + 1) % SLICE === 0) yield
    const x = at(i)
    const cp = x.counterparty
    const ok = x.result === 'SUCCESS'

    if (cp && !own.has(cp)) {
      const like = lookalike(cp)
      if (like) {
        const paid = x.paidByMe && x.sign < 0
        add(
          x,
          'poisoning',
          'high',
          `${paid ? 'you sent to ' : ''}${cp}, a lookalike of ${like} (same first ${p.poisonPrefix} / last ${p.poisonSuffix} characters)`
        )
      }
    }

    if (cp && blacklisted.has(cp) && x.sign > 0 && x.isUsdt) {
      add(x, 'blacklisted-sender', 'high', `${x.value !== undefined ? fmt(x.value) + ' ' : ''}${x.unit ?? 'usdt'} received from ${cp}, which is blacklisted by Tether: funds from it may be frozen`)
    }

    if (x.kind === 'trc20' && x.value === 0 && !x.paidByMe) {
      add(x, 'zero-value', 'high', `0-amount ${x.unit ?? 'token'} transfer started by someone else`)
    }

    if (x.tokenContract && x.unit) {
      const real = listedBySymbol.get(x.unit)
      if (real && real !== x.tokenContract && !x.isUsdt) add(x, 'fake-token', 'high', `"${x.unit}" from contract ${x.tokenContract}, not the listed ${real}`)
    }

    if (ok && x.sign > 0 && x.value && cp && !((firstSent.get(cp) ?? Infinity) < x.time)) {
      const limit = x.unit === 'trx' ? p.dustTrx : p.dustToken
      if (x.value < limit) add(x, 'dust', 'low', `${fmt(x.value)} ${x.unit} from an address you never sent to`)
    }

    if (x.paidByMe && x.result !== 'SUCCESS' && x.feeTrx > 0) {
      add(x, 'failed-fee', 'low', `${x.result.toLowerCase().replace(/_/g, ' ')}: ${fmt(x.feeTrx)} trx burned for nothing`)
    }

    if (x.kind === 'permission') {
      add(x, 'permission', x.paidByMe ? 'high' : 'medium', 'account permissions changed: check the owner / active keys are yours')
    }

    if (x.approval) {
      const spender = x.approval.spender
      const known = trusted.has(spender)
      add(
        x,
        'approve',
        x.approval.unlimited ? 'high' : known ? 'low' : 'medium',
        `${x.approval.unlimited ? 'unlimited' : 'limited'} approval for ${spender} on ${x.tokenContract ?? 'a token'}`
      )
    }

    if (x.paidByMe) {
      // fee outliers per tx type (needs a few earlier txs of the type)
      const prev = feesByKind.get(x.kind) ?? []
      if (prev.length >= 5 && x.feeTrx >= p.highFeeTrx && x.feeTrx > 3 * median(prev)) {
        add(x, 'high-fee', 'low', `${fmt(x.feeTrx)} trx fee, usual for ${x.kind} is ~${fmt(median(prev))} trx`)
      }
      prev.push(x.feeTrx)
      feesByKind.set(x.kind, prev)

      // burst: burstCount sends within the window (flag once per burst)
      recentSends.push(x.time)
      while (recentSends.length && x.time - recentSends[0] > p.burstMinutes * 60_000) recentSends.shift()
      if (recentSends.length >= p.burstCount && recentSends[0] > lastBurstFlag) {
        add(x, 'burst', 'medium', `${recentSends.length} outgoing txs within ${p.burstMinutes} min`)
        lastBurstFlag = x.time
      }
    }

    if (x.paidByMe && x.sign < 0 && x.value && ok) {
      const unit = x.unit ?? ''
      const prev = outValues.get(unit) ?? []
      const fresh = !!cp && !sentBefore.has(cp)
      if (prev.length >= Math.min(5, p.minHistory)) {
        const m = median(prev)
        if (x.value >= p.largeMin && x.value > p.largeFactor * m) {
          add(x, 'large-out', fresh ? 'high' : 'medium', `${fmt(x.value)} ${unit} sent, ${Math.round(x.value / Math.max(m, 1e-9))}× your median${fresh ? ', to a new address' : ''}`)
        }
      }
      if (sends >= p.minHistory) {
        const h = new Date(x.time).getUTCHours()
        if (hours[h] / sends < p.oddHourShare) add(x, 'odd-hour', 'low', `sent at ${String(h).padStart(2, '0')}:00 UTC, an hour this account rarely uses`)
      }
      // sweep: most of a recent arrival of the same unit leaves quickly to an untrusted address
      const sent = x.value
      const hit = arrivals.find(
        (a) => a.unit === unit && x.time - a.time <= p.sweepSeconds * 1000 && sent >= p.sweepRatio * a.value
      )
      if (hit && cp && !own.has(cp)) {
        add(x, 'sweep', 'high', `${fmt(sent)} ${unit} left ${Math.round((x.time - hit.time) / 1000)} s after ${fmt(hit.value)} ${unit} arrived`)
      }
      prev.push(x.value)
      outValues.set(unit, prev)
      hours[new Date(x.time).getUTCHours()]++
      sends++
      if (cp) sentBefore.add(cp)
    }

    if (ok && x.sign > 0 && x.value) {
      arrivals.push({ time: x.time, unit: x.unit ?? '', value: x.value })
      while (arrivals.length && x.time - arrivals[0].time > p.sweepSeconds * 1000) arrivals.shift()
    }
  }

  return out.sort((a, b) => b.time - a.time || SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
}

/** Count of flags per severity (for badges). */
export function severityCounts(list: Anomaly[]): Record<Severity, number> {
  const c: Record<Severity, number> = { high: 0, medium: 0, low: 0 }
  for (const a of list) c[a.severity]++
  return c
}

/** What the renderer gets for a range: capped items, counts and total over the whole range. */
export interface AnomalyResult {
  /** the newest `cap` anomalies of each severity, newest first (the UI filters by severity and shows at most 300) */
  items: Anomaly[]
  counts: Record<Severity, number>
  total: number
}

/** rows per severity the Insights table can show */
export const ANOMALY_CAP = 300

/** Newest `cap` per severity (so any severity filter still has `cap` rows), merged newest first; counts cover all. */
export function capAnomalies(list: Anomaly[], cap = ANOMALY_CAP): AnomalyResult {
  const bySev: Record<Severity, Anomaly[]> = { high: [], medium: [], low: [] }
  for (const a of list) bySev[a.severity].push(a)
  const newest = (a: Anomaly, b: Anomaly) => b.time - a.time
  const items = (['high', 'medium', 'low'] as const).flatMap((s) => bySev[s].sort(newest).slice(0, cap)).sort(newest)
  return { items, counts: severityCounts(list), total: list.length }
}
