/**
 * Auto sweeper (ADR 0052): what to do next for one member of an armed group. Pure: the engine in main reads the facts
 * (balances, resources, the payer's stake, estimates) and executes the steps; everything that decides lives here.
 *
 * Gas modes:
 * - both: a member whose own energy / bandwidth cover its token transfers is swept with them;
 * - `trx`: otherwise the payer sends a TRX top-up (ADR 0049), within the daily caps;
 * - `zero-trx`: nothing is burned and nothing reaches the member unless lending is on. Without lending the member is
 *   swept only once its own energy / bandwidth cover the transfers (no activation, no delegation, no TRX); with
 *   lending the payer activates it if needed and lends the shortfall (ADR 0050). The TRX goes only when bandwidth
 *   covers it. After the wait timeout `alert` (stuck, still checked) or `topup` (the trx path, if chosen).
 */
import {
  ACTIVATE_FEE_TRX,
  ACTIVATION_TRX,
  BANDWIDTH,
  ENERGY,
  FREE_BANDWIDTH,
  LEND_MARGIN,
  PAYER_TX_TRX,
  TRX,
  balanceString,
  floor6,
  stakeFor,
  topUpFor,
  type SweepStep,
  type SweepStepKind
} from './fleet'
import type { NetworkId } from './types'

export type AutoGas = 'trx' | 'zero-trx'
export type OnTimeout = 'alert' | 'topup'

export interface AutoCaps {
  /** TRX the payer may send as top-ups per UTC day */
  topupTrx: number
  /** members the payer may activate per UTC day */
  activations: number
  /** most TRX of stake in one delegation */
  lendTrx: number
}

export interface AutoProfile {
  network: NetworkId
  group: string
  destination: string
  /** 'trx' and / or token ids */
  assets: string[]
  /** per asset: below this nothing is swept (decimal string; missing = anything above 0) */
  min: Record<string, string>
  settleSec: number
  gas: AutoGas
  payerId: number
  /** zero-trx: lend the payer's staked energy / bandwidth for the shortfall */
  lend: boolean
  waitTimeoutMin: number
  onTimeout: OnTimeout
  caps: AutoCaps
  scanMin: number
}

export const DEFAULT_CAPS: AutoCaps = { topupTrx: 200, activations: 20, lendTrx: 20_000 }

export function defaultProfile(network: NetworkId, group: string, destination: string, payerId: number, tokenIds: string[]): AutoProfile {
  return {
    network,
    group,
    destination,
    assets: [TRX, ...tokenIds],
    min: { [TRX]: '1', ...Object.fromEntries(tokenIds.map((id) => [id, '1'])) },
    settleSec: 120,
    gas: 'trx',
    payerId,
    lend: true,
    waitTimeoutMin: 60,
    onTimeout: 'alert',
    caps: { ...DEFAULT_CAPS },
    scanMin: 5
  }
}

export const profileId = (p: Pick<AutoProfile, 'network' | 'group'>): string => `${p.network}:${p.group}`

const B58 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
const DEC = /^\d+(\.\d+)?$/
const num = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi

/** Shape checks of a profile (main adds: destination own / contact, payer signable and outside the group, tokens listed). */
export function profileError(p: AutoProfile): string | undefined {
  if (!p || typeof p !== 'object') return 'Invalid profile'
  if (!['shasta', 'nile', 'mainnet'].includes(p.network)) return 'Unknown network'
  if (typeof p.group !== 'string' || !p.group.trim()) return 'Pick a group'
  if (typeof p.destination !== 'string' || !B58.test(p.destination)) return 'Destination is not a valid address'
  if (!Array.isArray(p.assets) || !p.assets.length) return 'Pick at least one asset'
  if (p.assets.some((a) => typeof a !== 'string' || !a)) return 'Invalid asset'
  for (const [a, v] of Object.entries(p.min ?? {})) if (typeof v !== 'string' || !DEC.test(v)) return `Minimum of ${a} is not a number`
  if (!num(p.settleSec, 0, 3600)) return 'Settle time must be 0-3600 seconds'
  if (p.gas !== 'trx' && p.gas !== 'zero-trx') return 'Unknown gas mode'
  if (!Number.isInteger(p.payerId) || p.payerId < 0) return 'Pick a gas payer'
  if (typeof p.lend !== 'boolean') return 'Invalid lend flag'
  if (!num(p.waitTimeoutMin, 1, 7 * 24 * 60)) return 'Wait timeout must be 1 minute to 7 days'
  if (p.onTimeout !== 'alert' && p.onTimeout !== 'topup') return 'Unknown timeout action'
  if (!num(p.caps?.topupTrx, 0, 1e7) || !num(p.caps?.activations, 0, 10_000) || !num(p.caps?.lendTrx, 0, 1e9)) return 'Invalid caps'
  if (!num(p.scanMin, 1, 1440)) return 'Scan interval must be 1-1440 minutes'
  return undefined
}

/** Canonical text of what an approval covers: any change to it disarms (ADR 0052). */
export function profileKey(p: AutoProfile): string {
  return JSON.stringify([
    p.network, p.group, p.destination, [...p.assets].sort(), Object.entries(p.min).sort(([a], [b]) => (a < b ? -1 : 1)),
    p.gas, p.payerId, p.lend, p.onTimeout, p.caps.topupTrx, p.caps.activations, p.caps.lendTrx
  ])
}

// ---------- facts ----------

export interface AutoMemberFacts {
  id: number
  address: string
  label?: string
  canSign: boolean
  ledger?: boolean
  activated: boolean
  trx: number
  tokens: { id: string; symbol: string; decimals: number; balance: number }[]
  energyLeft: number
  bandwidthLeft: number
}

export interface AutoPayerFacts {
  id: number
  address: string
  trx: number
  energyPerTrx: number
  netPerTrx: number
  maxEnergyTrx: number
  maxBandwidthTrx: number
}

export interface AutoCosts {
  /** energy of one token transfer of a member to the destination */
  tokenEnergy: number
  /** bytes of one token transfer */
  tokenBytes: number
  /** TRX one token transfer burns without energy (energy + bandwidth) */
  tokenFeeTrx: number
  /** TRX the final TRX transfer burns (planning) */
  trxFeeTrx: number
  /** bytes of a TRX transfer (zero-trx: swept only when bandwidth covers it) */
  trxBytes: number
}

/** a TRX transfer is ~267 bytes */
export const TRX_BYTES = 270

export interface AutoUsage {
  /** UTC day, YYYY-MM-DD */
  day: string
  topupTrx: number
  activations: number
  /** swept per asset today, for display */
  swept: Record<string, number>
  /** TRX burned today: activations, top-ups' fees, payer txs (estimated) */
  feesTrx: number
}

export interface AutoMemo {
  /** first time something above the minimum was seen (ms) */
  firstSeen?: number
  /** start of the current wait for resources (ms) */
  waitingSince?: number
}

export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10)
export const nextUtcDay = (now: number): number => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1)
export const emptyUsage = (now: number): AutoUsage => ({ day: utcDay(now), topupTrx: 0, activations: 0, swept: {}, feesTrx: 0 })
/** Today's usage: yesterday's counters start over. */
export const usageToday = (u: AutoUsage | undefined, now: number): AutoUsage => (u && u.day === utcDay(now) ? u : emptyUsage(now))

// ---------- decision ----------

export type AutoGasUsed = 'own' | 'topup' | 'lend'

export type AutoDecision =
  | { kind: 'idle' }
  | { kind: 'skip'; reason: string }
  | { kind: 'settle'; until: number }
  /** activate only (zero-trx without lending): nothing can delegate to an account that does not exist */
  | { kind: 'activate'; steps: SweepStep[] }
  | { kind: 'wait'; reason: string; stuck?: boolean; until?: number }
  | { kind: 'sweep'; gas: AutoGasUsed; steps: SweepStep[]; topUp: number; activate: boolean; lendEnergy: number; lendBandwidth: number }

export interface DecideContext {
  now: number
  payer?: AutoPayerFacts
  costs: AutoCosts
  usage: AutoUsage
  memo: AutoMemo
}

const minOf = (p: AutoProfile, asset: string): number => {
  const v = Number(p.min[asset])
  return Number.isFinite(v) && v > 0 ? v : 0
}

export function decideMember(m: AutoMemberFacts, p: AutoProfile, ctx: DecideContext): AutoDecision {
  const { now, payer, costs } = ctx
  const usage = usageToday(ctx.usage, now)
  if (m.address === p.destination) return { kind: 'skip', reason: 'the destination itself' }
  if (payer && m.address === payer.address) return { kind: 'skip', reason: 'the gas payer' }
  if (!m.canSign) return { kind: 'skip', reason: 'watch-only: no key here' }
  if (m.ledger) return { kind: 'skip', reason: 'ledger key: needs the device' }

  const wantTrx = p.assets.includes(TRX)
  const toks = m.tokens.filter((t) => p.assets.includes(t.id) && t.balance > 0 && t.balance >= minOf(p, t.id))
  const trxMin = Math.max(minOf(p, TRX), costs.trxFeeTrx)
  const trxDue = wantTrx && m.activated && m.trx > 0 && m.trx - costs.trxFeeTrx >= trxMin
  if (!toks.length && !trxDue) return { kind: 'idle' }

  const firstSeen = ctx.memo.firstSeen ?? now
  if (now < firstSeen + p.settleSec * 1000) return { kind: 'settle', until: firstSeen + p.settleSec * 1000 }

  const step = (kind: SweepStepKind, asset: string, symbol: string, amount: string, from: string, to: string, signerId: number, decimals = 6): SweepStep =>
    ({ id: `${kind}:${asset}:${m.address}`, kind, memberId: m.id, signerId, from, to, asset, symbol, decimals, amount })
  const tokenSteps = () => toks.map((t) => step('token', t.id, t.symbol, balanceString(t.balance, t.decimals), m.address, p.destination, m.id, t.decimals))
  const trxStep = (planned: number): SweepStep[] =>
    wantTrx && planned > 0 ? [step('trx', TRX, 'TRX', String(floor6(planned)), m.address, p.destination, m.id)] : []
  const sweep = (gas: AutoGasUsed, steps: SweepStep[], extra: Partial<Extract<AutoDecision, { kind: 'sweep' }>> = {}): AutoDecision =>
    ({ kind: 'sweep', gas, steps, topUp: 0, activate: false, lendEnergy: 0, lendBandwidth: 0, ...extra })

  const zero = p.gas === 'zero-trx'
  const timedOut = zero && ctx.memo.waitingSince !== undefined && now - ctx.memo.waitingSince >= p.waitTimeoutMin * 60_000
  const waitRes = (why: string): AutoDecision => ({ kind: 'wait', reason: timedOut ? `${why}: timed out` : why, stuck: timedOut || undefined })
  /** zero-trx: the TRX goes only when bandwidth left after the token transfers covers it (nothing burned) */
  const zeroTrxStep = (bandwidthAfter: number): SweepStep[] => (bandwidthAfter >= costs.trxBytes ? trxStep(m.trx) : [])

  // TRX only: a TRX transfer fits the free bandwidth (trx mode: or burns a little of the TRX it sends)
  if (!toks.length) {
    if (!zero) return sweep('own', trxStep(m.trx - costs.trxFeeTrx))
    return m.bandwidthLeft >= costs.trxBytes ? sweep('own', trxStep(m.trx)) : waitRes('waiting for bandwidth (free bandwidth refills daily)')
  }

  const n = toks.length
  const energyNeed = n * costs.tokenEnergy * LEND_MARGIN
  const bytesNeed = n * costs.tokenBytes
  // zero-trx burns nothing: its own bandwidth must cover the bytes; trx mode may burn a little of the member's TRX
  const bwOk = m.bandwidthLeft >= bytesNeed || (!zero && m.trx >= (bytesNeed / 1000) * 1.2 + 0.1)
  if (m.activated && m.energyLeft >= energyNeed && bwOk) {
    return sweep('own', [...tokenSteps(), ...(zero ? zeroTrxStep(m.bandwidthLeft - bytesNeed) : trxStep(m.trx - costs.trxFeeTrx))])
  }

  const capWait = (what: string): AutoDecision => ({ kind: 'wait', reason: `daily ${what} cap reached`, until: nextUtcDay(now) })
  const viaTopUp = (): AutoDecision => {
    const trxHeld = m.activated ? m.trx : 0
    const need = topUpFor(trxHeld, n, costs.tokenFeeTrx)
    if (need === 0) return sweep('own', [...tokenSteps(), ...trxStep(trxHeld - n * costs.tokenFeeTrx - costs.trxFeeTrx)])
    if (!payer) return { kind: 'skip', reason: 'needs a TRX top-up: no gas payer' }
    if (usage.topupTrx + need > p.caps.topupTrx) return capWait('top-up')
    if (!m.activated && usage.activations + 1 > p.caps.activations) return capWait('activation')
    const cost = need + (m.activated ? PAYER_TX_TRX : ACTIVATION_TRX)
    if (payer.trx < cost) return { kind: 'wait', reason: `gas payer holds ${floor6(payer.trx)} TRX, needs ${floor6(cost)}` }
    const steps = [
      step('topup', TRX, 'TRX', String(need), payer.address, m.address, payer.id),
      ...tokenSteps(),
      ...trxStep(trxHeld + need - n * costs.tokenFeeTrx - costs.trxFeeTrx)
    ]
    return sweep('topup', steps, { topUp: need, activate: !m.activated })
  }

  if (p.gas === 'trx') return viaTopUp()

  // ---- zero-trx ----
  if (timedOut && p.onTimeout === 'topup') return viaTopUp()

  // without lending the payer does nothing at all: no activation, no delegation, no TRX. The member is swept once
  // it has its own energy and bandwidth (its own stake, an outside delegation, a TRX deposit that activated it).
  if (!p.lend) {
    if (!m.activated) return waitRes('not activated: waiting (zero trx sends nothing to it)')
    const missing = [m.energyLeft < energyNeed && 'energy', m.bandwidthLeft < bytesNeed && 'bandwidth'].filter(Boolean).join(' and ')
    return waitRes(`waiting for ${missing}`)
  }

  // lending (ADR 0050): an account that does not exist cannot receive a delegation, so the payer activates it
  const needsActivation = !m.activated
  if (needsActivation && usage.activations + 1 > p.caps.activations) return capWait('activation')
  if (payer && payer.energyPerTrx > 0) {
    const energyShort = Math.max(0, energyNeed - (m.activated ? m.energyLeft : 0))
    const eStake = energyShort > 0 ? stakeFor(energyShort, payer.energyPerTrx, 1) : 0
    const freeBw = m.activated ? m.bandwidthLeft : FREE_BANDWIDTH
    const bStake = bytesNeed > freeBw && payer.netPerTrx > 0 ? stakeFor(bytesNeed, payer.netPerTrx) : 0
    const bwCovered = bytesNeed <= freeBw || bStake > 0
    const fits = bwCovered && eStake <= Math.min(payer.maxEnergyTrx, p.caps.lendTrx) && bStake <= Math.min(payer.maxBandwidthTrx, p.caps.lendTrx)
    if (fits) {
      const payerTxs = (needsActivation ? 1 : 0) + (eStake ? 2 : 0) + (bStake ? 2 : 0)
      const cost = (needsActivation ? ACTIVATE_FEE_TRX : 0) + payerTxs * PAYER_TX_TRX
      if (payer.trx < cost) return { kind: 'wait', reason: `gas payer holds ${floor6(payer.trx)} TRX, needs ${floor6(cost)}` }
      const steps: SweepStep[] = []
      if (needsActivation) steps.push(step('activate', TRX, 'TRX', String(ACTIVATE_FEE_TRX), payer.address, m.address, payer.id))
      if (eStake) steps.push(step('lend', ENERGY, 'TRX of energy', String(eStake), payer.address, m.address, payer.id))
      if (bStake) steps.push(step('lend', BANDWIDTH, 'TRX of bandwidth', String(bStake), payer.address, m.address, payer.id))
      // lent bandwidth is used first: the member's own is left for the TRX transfer
      steps.push(...tokenSteps(), ...zeroTrxStep(bStake ? freeBw : freeBw - bytesNeed))
      if (bStake) steps.push(step('reclaim', BANDWIDTH, 'TRX of bandwidth', String(bStake), payer.address, m.address, payer.id))
      if (eStake) steps.push(step('reclaim', ENERGY, 'TRX of energy', String(eStake), payer.address, m.address, payer.id))
      return sweep(eStake || bStake ? 'lend' : 'own', steps, { activate: needsActivation, lendEnergy: eStake, lendBandwidth: bStake })
    }
  }
  if (needsActivation) {
    if (!payer) return { kind: 'skip', reason: 'not activated: no gas payer' }
    if (payer.trx < ACTIVATION_TRX) return { kind: 'wait', reason: `gas payer holds ${floor6(payer.trx)} TRX, needs ${ACTIVATION_TRX} to activate` }
    return { kind: 'activate', steps: [step('activate', TRX, 'TRX', String(ACTIVATE_FEE_TRX), payer.address, m.address, payer.id)] }
  }
  return waitRes(!payer || !(payer.energyPerTrx > 0) ? 'waiting for energy (payer stake unknown)' : 'waiting for energy (payer cannot lend enough now)')
}

/** Usage after a sweep / activation went out (counted when sent, not when planned). */
export function addUsage(u: AutoUsage, d: AutoDecision, now: number): AutoUsage {
  const base = usageToday(u, now)
  if (d.kind !== 'sweep' && d.kind !== 'activate') return base
  const activate = d.kind === 'activate' || d.activate
  const topUp = d.kind === 'sweep' ? d.topUp : 0
  const payerTxs = d.steps.filter((s) => s.kind !== 'token' && s.kind !== 'trx').length
  return {
    ...base,
    topupTrx: floor6(base.topupTrx + topUp),
    activations: base.activations + (activate ? 1 : 0),
    feesTrx: floor6(base.feesTrx + (activate ? ACTIVATE_FEE_TRX : 0) + payerTxs * PAYER_TX_TRX)
  }
}

export function addSwept(u: AutoUsage, asset: string, amount: number, now: number): AutoUsage {
  const base = usageToday(u, now)
  return { ...base, swept: { ...base.swept, [asset]: (base.swept[asset] ?? 0) + amount } }
}

/** Backoff after a failed attempt: 1, 5, 15, then 60 minutes. */
export const backoffMs = (failures: number): number => [60_000, 300_000, 900_000, 3_600_000][Math.min(Math.max(failures, 1), 4) - 1]

// ---------- engine state shown in the UI ----------

export type AutoMemberState = 'idle' | 'skip' | 'settle' | 'wait' | 'stuck' | 'activating' | 'sweeping' | 'swept' | 'failed'

export interface AutoMemberRow {
  id: number
  address: string
  label?: string
  state: AutoMemberState
  reason?: string
  /** next time the engine looks at this member (ms) */
  nextCheck?: number
  /** last sweep / failure (ms) and what it did */
  lastAt?: number
  lastText?: string
}

export interface AutoLogEntry {
  at: number
  /** profile id */
  profile: string
  address?: string
  text: string
  level: 'info' | 'error'
  txid?: string
}

export type AutoStatus = 'off' | 'armed' | 'running' | 'paused'

export interface AutoProfileView {
  id: string
  profile: AutoProfile
  status: AutoStatus
  /** why paused / disarmed */
  reason?: string
  usage: AutoUsage
  lastScan?: number
  nextScan?: number
  members: AutoMemberRow[]
}

export interface AutoSweepState {
  profiles: AutoProfileView[]
  log: AutoLogEntry[]
}
