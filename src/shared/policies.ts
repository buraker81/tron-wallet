/**
 * Spending policies (W32, ADR 0030): pure rules, evaluation and the change / cool-down logic.
 * No I/O: main supplies the intent (read from the built tx), the recipients' trust data and the spend log.
 */
import { fromRawUnits, toRawUnits } from './units'

/** `TRX`, `trc20:<contract>` or `trc10:<id>`: the asset itself, units are never summed or converted. */
export type UnitKey = string

export interface Policy {
  /** one tx may not move more than this (decimal string in display units) */
  perTxMax: Record<UnitKey, string>
  /** rolling 24 h total of broadcast txs plus this one */
  dailyMax: Record<UnitKey, string>
  /** above this the typed phrase is needed */
  confirmAbove: Record<UnitKey, string>
  /** recipients must be own signable keys or contacts */
  allowlistOnly: boolean
  /** a contact younger than this cannot receive value (0 = off) */
  newRecipientHours: number
  /** how long a loosening waits before it applies */
  coolDownHours: number
}

export interface PolicyState {
  current: Policy
  pending?: { next: Policy; requestedAt: number; effectiveAt: number }
}

export const DEFAULT_COOLDOWN_HOURS = 24
export const COOLDOWN_CHOICES = [1, 6, 12, 24, 48, 72, 168] as const
export const MAX_RECIPIENT_HOURS = 24 * 30
export const DAY_MS = 86_400_000
export const CONFIRM_PHRASE = 'confirm'

export const emptyPolicy = (): Policy => ({
  perTxMax: {},
  dailyMax: {},
  confirmAbove: {},
  allowlistOnly: false,
  newRecipientHours: 0,
  coolDownHours: DEFAULT_COOLDOWN_HOURS
})

export function isActive(p: Policy): boolean {
  return (
    Object.keys(p.perTxMax).length > 0 ||
    Object.keys(p.dailyMax).length > 0 ||
    Object.keys(p.confirmAbove).length > 0 ||
    p.allowlistOnly ||
    p.newRecipientHours > 0
  )
}

// ---------- decimals ----------

const SCALE = 30
const DEC = /^\d+(\.\d+)?$/

/** compare two non-negative decimal strings exactly */
export function cmpDecimal(a: string, b: string): number {
  const x = toRawUnits(a, SCALE)
  const y = toRawUnits(b, SCALE)
  return x < y ? -1 : x > y ? 1 : 0
}

const normDecimal = (s: string): string => {
  const [i, f = ''] = s.trim().split('.')
  const frac = f.replace(/0+$/, '')
  return `${i.replace(/^0+(?=\d)/, '')}${frac ? '.' + frac : ''}`
}

function cleanMap(raw: unknown): Record<UnitKey, string> {
  const out: Record<UnitKey, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [unit, v] of Object.entries(raw as Record<string, unknown>)) {
    const s = String(v ?? '').trim()
    if (!s) continue
    if (!/^(TRX|trc20:T[1-9A-HJ-NP-Za-km-z]{33}|trc10:\d+)$/.test(unit)) throw new Error(`Unknown unit: ${unit}`)
    if (!DEC.test(s) || s.length > 40) throw new Error(`Invalid limit for ${unit}: ${s}`)
    if (/^0*(\.0*)?$/.test(s)) throw new Error(`Limit for ${unit} must be above 0 (leave it empty for no limit)`)
    out[unit] = normDecimal(s)
  }
  return out
}

/** Validate and normalize a policy from the renderer. Throws a readable error. */
export function sanitizePolicy(raw: unknown): Policy {
  const r = (raw ?? {}) as Partial<Policy>
  const hours = Number(r.newRecipientHours ?? 0)
  if (!Number.isInteger(hours) || hours < 0 || hours > MAX_RECIPIENT_HOURS) {
    throw new Error(`New-recipient cool-down must be 0..${MAX_RECIPIENT_HOURS} hours`)
  }
  const cd = Number(r.coolDownHours ?? DEFAULT_COOLDOWN_HOURS)
  if (!(COOLDOWN_CHOICES as readonly number[]).includes(cd)) throw new Error(`Loosening delay must be one of ${COOLDOWN_CHOICES.join(', ')} hours`)
  return {
    perTxMax: cleanMap(r.perTxMax),
    dailyMax: cleanMap(r.dailyMax),
    confirmAbove: cleanMap(r.confirmAbove),
    allowlistOnly: r.allowlistOnly === true,
    newRecipientHours: hours,
    coolDownHours: cd
  }
}

// ---------- tightening / loosening ----------

/** per unit the lower limit; a limit beats no limit */
function stricterMap(a: Record<UnitKey, string>, b: Record<UnitKey, string>): Record<UnitKey, string> {
  const out: Record<UnitKey, string> = {}
  for (const unit of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[unit]
    const y = b[unit]
    out[unit] = x === undefined ? y : y === undefined ? x : cmpDecimal(x, y) <= 0 ? x : y
  }
  return out
}

/** The stricter of two policies, field by field. */
export function stricter(a: Policy, b: Policy): Policy {
  return {
    perTxMax: stricterMap(a.perTxMax, b.perTxMax),
    dailyMax: stricterMap(a.dailyMax, b.dailyMax),
    confirmAbove: stricterMap(a.confirmAbove, b.confirmAbove),
    allowlistOnly: a.allowlistOnly || b.allowlistOnly,
    newRecipientHours: Math.max(a.newRecipientHours, b.newRecipientHours),
    coolDownHours: Math.max(a.coolDownHours, b.coolDownHours)
  }
}

const mapEq = (a: Record<string, string>, b: Record<string, string>) => {
  const ka = Object.keys(a)
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] !== undefined && cmpDecimal(a[k], b[k]) === 0)
}

export function samePolicy(a: Policy, b: Policy): boolean {
  return (
    mapEq(a.perTxMax, b.perTxMax) &&
    mapEq(a.dailyMax, b.dailyMax) &&
    mapEq(a.confirmAbove, b.confirmAbove) &&
    a.allowlistOnly === b.allowlistOnly &&
    a.newRecipientHours === b.newRecipientHours &&
    a.coolDownHours === b.coolDownHours
  )
}

/** true when `desired` is looser than `current` in any field */
export const isLoosening = (current: Policy, desired: Policy): boolean => !samePolicy(stricter(current, desired), desired)

/** Apply a pending change that is due. Returns the same object when nothing changed. */
export function settle(state: PolicyState, now: number): PolicyState {
  if (!state.pending || state.pending.effectiveAt > now) return state
  return { current: state.pending.next }
}

/**
 * The user asked for `desired`. The stricter parts apply at once; whatever is looser waits `coolDownHours` of the
 * current policy. A pending change is replaced by the new request.
 */
export function requestChange(state: PolicyState, desired: Policy, now: number): PolicyState {
  const base = settle(state, now)
  const current = stricter(base.current, desired)
  if (samePolicy(current, desired)) return { current }
  return {
    current,
    pending: { next: desired, requestedAt: now, effectiveAt: now + base.current.coolDownHours * 3_600_000 }
  }
}

// ---------- evaluation ----------

export type MoveKind = 'trx' | 'trc20' | 'trc10' | 'nft' | 'approve' | 'call'

/** One thing a tx moves or authorizes. `raw` is null when no amount applies (nft, approve, plain call). */
export interface Move {
  kind: MoveKind
  unit: UnitKey
  symbol: string
  decimals: number
  raw: bigint | null
  /** recipient / spender / called contract */
  to?: string
}

export interface Intent {
  moves: Move[]
}

export interface SpendRecord {
  unit: UnitKey
  /** raw units as decimal string */
  raw: string
  at: number
}

export interface Trust {
  /** own signable keys (watch-only is not trust) */
  own: string[]
  /** contacts valid on the network; addedAt is unknown when the age cannot be told */
  contacts: { address: string; addedAt?: number }[]
}

export interface EvalContext extends Trust {
  now: number
  spent: SpendRecord[]
}

export interface PolicyReason {
  rule: 'allowlist' | 'cooldown' | 'per-tx' | 'daily' | 'confirm'
  message: string
}

export interface PolicyVerdict {
  block: PolicyReason[]
  confirm: PolicyReason[]
}

const show = (raw: bigint, m: { decimals: number; symbol: string }) => `${fromRawUnits(raw, m.decimals)} ${m.symbol}`
function limitRaw(limit: string, decimals: number): bigint {
  const [i, f = ''] = limit.split('.')
  // a limit with more fractional digits than the token has is rounded down to what the token can represent
  return toRawUnits(decimals > 0 && f ? `${i}.${f.slice(0, decimals)}` : i, decimals)
}
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`

export function evaluate(policy: Policy, intent: Intent, ctx: EvalContext): PolicyVerdict {
  const block: PolicyReason[] = []
  const confirm: PolicyReason[] = []
  const seen = new Set<string>()
  const add = (list: PolicyReason[], r: PolicyReason) => {
    const k = r.rule + r.message
    if (!seen.has(k)) {
      seen.add(k)
      list.push(r)
    }
  }
  const own = new Set(ctx.own)
  const contacts = new Map(ctx.contacts.map((c) => [c.address, c]))

  // recipients (value moves and approvals; a plain contract call is only checked with the allowlist)
  for (const m of intent.moves) {
    if (!m.to || own.has(m.to)) continue
    const c = contacts.get(m.to)
    if (policy.allowlistOnly && !c) {
      add(block, { rule: 'allowlist', message: `${short(m.to)} is not a contact or an own key (allowlist only)` })
    }
    if (c && policy.newRecipientHours > 0 && m.kind !== 'call') {
      const waitMs = policy.newRecipientHours * 3_600_000
      const age = c.addedAt === undefined ? 0 : ctx.now - c.addedAt
      if (age < waitMs) {
        const left = Math.ceil((waitMs - age) / 3_600_000)
        add(block, { rule: 'cooldown', message: `contact ${short(m.to)} is new: waits ${left} more hour(s) (cool-down ${policy.newRecipientHours} h)` })
      }
    }
  }

  // amounts per unit
  const totals = new Map<UnitKey, { sum: bigint; m: Move }>()
  for (const m of intent.moves) {
    if (m.raw === null) continue
    const t = totals.get(m.unit)
    totals.set(m.unit, { sum: (t?.sum ?? 0n) + m.raw, m })
  }
  for (const [unit, { sum, m }] of totals) {
    const per = policy.perTxMax[unit]
    if (per !== undefined && sum > limitRaw(per, m.decimals)) {
      add(block, { rule: 'per-tx', message: `${show(sum, m)} is above the per-tx limit of ${per} ${m.symbol}` })
    }
    const day = policy.dailyMax[unit]
    if (day !== undefined) {
      const since = ctx.now - DAY_MS
      const before = ctx.spent.filter((s) => s.unit === unit && s.at > since).reduce((a, s) => a + BigInt(s.raw), 0n)
      if (before + sum > limitRaw(day, m.decimals)) {
        add(block, {
          rule: 'daily',
          message: `${show(sum, m)} plus ${show(before, m)} sent in the last 24 h is above the daily limit of ${day} ${m.symbol}`
        })
      }
    }
    const conf = policy.confirmAbove[unit]
    if (conf !== undefined && sum > limitRaw(conf, m.decimals)) {
      add(confirm, { rule: 'confirm', message: `${show(sum, m)} is above ${conf} ${m.symbol}: confirmation needed` })
    }
  }
  return { block, confirm }
}

/** Short lines describing a policy (settings page, pending changes). `name` maps a unit key to its symbol. */
export function describePolicy(p: Policy, name: (unit: UnitKey) => string): string[] {
  const out: string[] = []
  const list = (title: string, m: Record<UnitKey, string>) => {
    for (const [u, v] of Object.entries(m)) out.push(`${title} ${v} ${name(u)}`)
  }
  list('max per tx', p.perTxMax)
  list('max per 24 h', p.dailyMax)
  list('confirm above', p.confirmAbove)
  if (p.allowlistOnly) out.push('allowlist only (contacts and own keys)')
  if (p.newRecipientHours > 0) out.push(`new contacts wait ${p.newRecipientHours} h`)
  out.push(`loosening waits ${p.coolDownHours} h`)
  return out
}
