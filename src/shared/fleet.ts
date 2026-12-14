/**
 * Address groups (ADR 0049): pure planning for "create many addresses, spread random amounts over them, sweep them
 * back". No I/O: callers pass balances, fee estimates and a random source.
 */
import { toRawUnits } from './units'
import { csvCell } from './csvGuard'
import type { PublicKey } from './types'

export const MAX_GROUP_CREATE = 200
export const MAX_PLAN_ROWS = 500
export const TRX = 'trx'
/** sweep gas top-up: estimate × margin + extra, rounded up to 0.1 TRX */
export const TOPUP_MARGIN = 1.15
export const TOPUP_EXTRA_TRX = 0.5
/** TRX the sender pays to activate an address with its first TRX transfer (1 TRX + 0.1 TRX bandwidth) */
export const ACTIVATION_TRX = 1.1

/** a random source in [0, 1) */
export type Rng = () => number

// ---------- labels ----------

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** First free number for `<prefix> NN` labels: one more than the highest number already used with that prefix. */
export function nextLabelNumber(labels: (string | undefined)[], prefix: string): number {
  const re = new RegExp(`^${escapeRe(prefix.trim())} (\\d{1,6})$`)
  let max = 0
  for (const l of labels) {
    const m = l ? re.exec(l.trim()) : null
    if (m) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

/** `<prefix> 01` … `<prefix> NN`, zero-padded to at least 2 digits. */
export function numberedLabels(prefix: string, count: number, start = 1): string[] {
  const width = Math.max(2, String(start + count - 1).length)
  return Array.from({ length: count }, (_, i) => `${prefix.trim()} ${String(start + i).padStart(width, '0')}`)
}

// ---------- randomness ----------

/** Deterministic generator for tests (mulberry32). */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Cryptographic random source (Web Crypto, available in the renderer and in Node). */
export function cryptoRng(): Rng {
  const buf = new Uint32Array(64)
  let i = buf.length
  return () => {
    if (i >= buf.length) {
      globalThis.crypto.getRandomValues(buf)
      i = 0
    }
    return buf[i++] / 4294967296
  }
}

/** Fisher-Yates shuffle into a new array. */
export function shuffle<T>(items: readonly T[], rng: Rng): T[] {
  const a = [...items]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** Exact decimal string of raw units ("12.50" style trailing zeros removed). */
export function rawToString(raw: bigint, decimals: number): string {
  const neg = raw < 0n
  const s = (neg ? -raw : raw).toString().padStart(decimals + 1, '0')
  const int = decimals ? s.slice(0, -decimals) : s
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, '') : ''
  return (neg ? '-' : '') + int + (frac ? `.${frac}` : '')
}

export interface AssetRange {
  /** decimal strings */
  min: string
  max: string
  /** decimal places of the random amounts (0 = whole numbers) */
  places: number
}

/** Validate a range against the asset's decimals; returns an error message or undefined. */
export function rangeError(r: AssetRange, decimals: number, name: string): string | undefined {
  if (!Number.isInteger(r.places) || r.places < 0 || r.places > decimals) return `${name}: decimal places must be 0-${decimals}`
  let lo: bigint
  let hi: bigint
  try {
    lo = toRawUnits(r.min, r.places)
    hi = toRawUnits(r.max, r.places)
  } catch {
    return `${name}: min and max must be plain amounts with at most ${r.places} decimal place${r.places === 1 ? '' : 's'}`
  }
  if (lo <= 0n) return `${name}: min must be above 0`
  if (hi < lo) return `${name}: max is below min`
  return undefined
}

/** Uniform random amount in [min, max] with `places` decimals, as a decimal string. The range must be valid. */
export function randomAmount(rng: Rng, r: AssetRange): string {
  const lo = toRawUnits(r.min, r.places)
  const hi = toRawUnits(r.max, r.places)
  const span = hi - lo + 1n
  // span fits a double exactly up to 2^53; above that the low digits are not uniform, which is irrelevant here
  let pick = BigInt(Math.floor(rng() * Number(span)))
  if (pick >= span) pick = span - 1n
  return rawToString(lo + pick, r.places)
}

// ---------- distribution ----------

export interface Split {
  /** addresses that get only the token */
  tokenOnly: number
  /** addresses that get only TRX */
  trxOnly: number
  /** addresses that get both */
  both: number
}

/** Default split for n addresses: 20% both, the rest halved between token only and TRX only. */
export function defaultSplit(n: number): Split {
  const both = Math.round(n * 0.2)
  const tokenOnly = Math.ceil((n - both) / 2)
  return { tokenOnly, trxOnly: n - both - tokenOnly, both }
}

export interface FleetMember {
  id: number
  address: string
  label?: string
  canSign: boolean
  /** null = unknown (balance not loaded) */
  activated: boolean | null
  trx: number | null
  /** balance of the distributed token, null = unknown */
  token: number | null
}

export interface FleetToken {
  id: string
  symbol: string
  decimals: number
}

export interface DistributionInput {
  members: FleetMember[]
  split: Split
  trx: AssetRange
  /** undefined: TRX only (token split counts must be 0) */
  token?: FleetToken & AssetRange
  /** leave out members that already hold TRX or the token (re-running never pays anyone twice) */
  skipFunded: boolean
  /** the funding address (never a recipient) */
  funder: string
  rng: Rng
}

export interface DistributionRow {
  /** `<asset>:<address>`, stable within a plan */
  id: string
  memberId: number
  address: string
  label?: string
  /** 'trx' or a token id */
  asset: string
  symbol: string
  decimals: number
  amount: string
  activated: boolean | null
}

export interface DistributionPlan {
  rows: DistributionRow[]
  errors: string[]
  warnings: string[]
  /** decimal strings */
  totals: { trx: string; token: string }
  counts: { members: number; pool: number; funded: number; tokenOnly: number; trxOnly: number; both: number; none: number }
  /** token-only recipients: no TRX to move their token later without a top-up */
  tokenOnlyAddresses: string[]
}

const isFunded = (m: FleetMember) => (m.trx ?? 0) > 0 || (m.token ?? 0) > 0

export function planDistribution(input: DistributionInput): DistributionPlan {
  const { split, token } = input
  const errors: string[] = []
  const warnings: string[] = []
  const members = input.members.filter((m) => m.address !== input.funder)
  if (members.length < input.members.length) warnings.push('The funding address is in the group: it is left out.')
  const funded = input.skipFunded ? members.filter(isFunded) : []
  const pool = members.filter((m) => !funded.includes(m))
  const empty: DistributionPlan = {
    rows: [],
    errors,
    warnings,
    totals: { trx: '0', token: '0' },
    counts: { members: members.length, pool: pool.length, funded: funded.length, tokenOnly: 0, trxOnly: 0, both: 0, none: pool.length },
    tokenOnlyAddresses: []
  }

  const counts = [split.tokenOnly, split.trxOnly, split.both]
  if (counts.some((c) => !Number.isInteger(c) || c < 0)) errors.push('Split counts must be whole numbers, 0 or more')
  const wantsToken = split.tokenOnly + split.both > 0
  const wantsTrx = split.trxOnly + split.both > 0
  if (!wantsToken && !wantsTrx) errors.push('Nothing to send: every split count is 0')
  if (wantsToken && !token) errors.push('Pick a token for the token split')
  if (wantsTrx) {
    const e = rangeError(input.trx, 6, 'TRX')
    if (e) errors.push(e)
  }
  if (wantsToken && token) {
    const e = rangeError(token, token.decimals, token.symbol)
    if (e) errors.push(e)
  }
  const needed = split.tokenOnly + split.trxOnly + split.both
  if (needed > pool.length) {
    errors.push(
      `The split needs ${needed} addresses but ${pool.length} ${pool.length === 1 ? 'is' : 'are'} available` +
        (funded.length ? ` (${funded.length} already funded, left out)` : '')
    )
  }
  if (errors.length) return empty

  const order = shuffle(pool, input.rng)
  const both = order.slice(0, split.both)
  const tokenOnly = order.slice(split.both, split.both + split.tokenOnly)
  const trxOnly = order.slice(split.both + split.tokenOnly, needed)
  const row = (m: FleetMember, asset: string, symbol: string, decimals: number, amount: string): DistributionRow => ({
    id: `${asset}:${m.address}`,
    memberId: m.id,
    address: m.address,
    label: m.label,
    asset,
    symbol,
    decimals,
    amount,
    activated: m.activated
  })
  // TRX first: it activates the address; token transfers do not
  const trxRows = [...both, ...trxOnly].map((m) => row(m, TRX, 'TRX', 6, randomAmount(input.rng, input.trx)))
  const tokenRows = token ? [...both, ...tokenOnly].map((m) => row(m, token.id, token.symbol, token.decimals, randomAmount(input.rng, token))) : []
  // keep the shuffled order out of the table: rows follow the members' order within each asset
  const pos = new Map(members.map((m, i) => [m.address, i]))
  const byMember = (a: DistributionRow, b: DistributionRow) => pos.get(a.address)! - pos.get(b.address)!
  const rows = [...trxRows.sort(byMember), ...tokenRows.sort(byMember)]
  if (rows.length > MAX_PLAN_ROWS) return { ...empty, errors: [`At most ${MAX_PLAN_ROWS} transfers per run (this plan has ${rows.length})`] }

  const sum = (rs: DistributionRow[], decimals: number) => rawToString(rs.reduce((s, r) => s + toRawUnits(r.amount, decimals), 0n), decimals)
  if (tokenOnly.length) warnings.push(`${tokenOnly.length} address${tokenOnly.length === 1 ? ' gets' : 'es get'} only ${token?.symbol}: moving it later needs TRX for fees (the sweep tops them up).`)
  if (input.members.some((m) => !m.canSign && m.address !== input.funder)) warnings.push('Watch-only members can receive, but this app cannot sweep them later.')
  return {
    rows,
    errors,
    warnings,
    totals: { trx: sum(trxRows, 6), token: token ? sum(tokenRows, token.decimals) : '0' },
    counts: {
      members: members.length,
      pool: pool.length,
      funded: funded.length,
      tokenOnly: tokenOnly.length,
      trxOnly: trxOnly.length,
      both: both.length,
      none: pool.length - needed
    },
    tokenOnlyAddresses: tokenOnly.map((m) => m.address)
  }
}

// ---------- sweep ----------

export interface SweepToken {
  id: string
  symbol: string
  decimals: number
  /** null = unknown */
  balance: number | null
}

export interface SweepMember {
  id: number
  address: string
  label?: string
  canSign: boolean
  activated: boolean | null
  trx: number | null
  tokens: SweepToken[]
  /** free + staked bandwidth left today (null = unknown; an account activated by the sweep starts with 600) */
  bandwidthLeft?: number | null
}

/** ADR 0050: what lending needs to know, read from the chain / an estimate. */
export interface LendFacts {
  /** energy per 1 TRX of delegated stake (TotalEnergyLimit / TotalEnergyWeight) */
  energyPerTrx: number
  /** bandwidth per 1 TRX of delegated stake (TotalNetLimit / TotalNetWeight) */
  netPerTrx: number
  /** energy one token transfer of a member uses (estimate) */
  tokenEnergy: number
  /** bytes of one token transfer */
  tokenBytes: number
  /** stake the payer can delegate now, TRX (getCanDelegatedMaxSize) */
  maxEnergyTrx: number
  maxBandwidthTrx: number
}

export type GasMode = 'topup' | 'lend'

export interface GroupSweepInput {
  members: SweepMember[]
  /** destination */
  to: string
  /** what to move: 'trx' and / or token ids */
  assets: string[]
  /** estimated TRX burned by one token transfer of a member (energy + bandwidth) */
  tokenFeeTrx: number
  /** estimated TRX burned by the final TRX transfer (0 when free bandwidth covers it) */
  trxFeeTrx: number
  /** signable key that pays gas top-ups / lends its resources */
  payer?: { id: number; address: string; trx: number | null }
  /** 'topup' (default): send TRX for fees; 'lend': activate + delegate energy, reclaim after (ADR 0050) */
  gas?: GasMode
  lend?: LendFacts
}

export type SweepStepKind = 'topup' | 'activate' | 'lend' | 'token' | 'trx' | 'reclaim'

/** resource assets of lend / reclaim steps */
export const ENERGY = 'energy'
export const BANDWIDTH = 'bandwidth'

export interface SweepStep {
  /** `<kind>:<asset>:<member address>` */
  id: string
  kind: SweepStepKind
  memberId: number
  /** key that signs this step (the payer for top-up / activate / lend / reclaim, the member otherwise) */
  signerId: number
  from: string
  to: string
  /** 'trx', a token id, or ENERGY / BANDWIDTH for lend and reclaim ('trx' for activate) */
  asset: string
  symbol: string
  decimals: number
  /** planned amount (decimal string): TRX, token units, or TRX of stake for lend / reclaim; '1' (fee) for activate */
  amount: string
}

export interface MemberSweep {
  memberId: number
  address: string
  label?: string
  steps: SweepStep[]
  skip?: string
  /** TRX sent by the payer before the member's own transfers */
  topUp: number
  /** top-up that stays on the member (TRX not swept) */
  leftover: number
  /** gas for this member is lent (ADR 0050) */
  lent?: boolean
}

export interface GroupSweepPlan {
  members: MemberSweep[]
  steps: SweepStep[]
  errors: string[]
  warnings: string[]
  /** expected arrivals at the destination, by asset */
  totals: { asset: string; symbol: string; amount: number }[]
  topUps: { count: number; trx: number; activations: number }
  /** ADR 0050: members whose gas is lent; largest single energy delegation (TRX of stake); payer txs; fallbacks */
  lend: { count: number; maxEnergyTrx: number; bandwidth: number; activations: number; payerTxs: number; fallback: number }
  /** expected TRX burned by the members' own transfers */
  memberFeesTrx: number
  /** expected TRX the payer burns: activations, plus its own txs' bandwidth when its free / staked bandwidth runs out */
  payerCostTrx: number
}

const ceil1 = (x: number) => Math.ceil(Math.round(x * 1e6) / 1e5) / 10
export const floor6 = (x: number) => Math.floor(Math.round(x * 1e7) / 10) / 1e6

/** energy lent above the estimate (the estimate is for one exact call; balances change) */
export const LEND_MARGIN = 1.1
/** createAccount fee paid by the payer when it activates a member (its bandwidth on top) */
export const ACTIVATE_FEE_TRX = 1
/** bandwidth burn of one payer tx when its free / staked bandwidth is used up (~300 bytes at 1000 sun) */
export const PAYER_TX_TRX = 0.3
/** free bandwidth of an account per day */
export const FREE_BANDWIDTH = 600

/** TRX of stake to delegate for `amount` resource units at `perTrx` units per TRX (whole TRX, at least 1). */
export function stakeFor(amount: number, perTrx: number, margin = LEND_MARGIN): number {
  if (!(perTrx > 0) || !(amount > 0)) return 0
  return Math.max(1, Math.ceil((amount * margin) / perTrx))
}

/** Exact-enough decimal string of a float token balance with at most `decimals` places, rounded down. */
export function balanceString(n: number, decimals: number): string {
  const d = Math.min(decimals, 15)
  const f = 10 ** d
  return rawToString(BigInt(Math.floor(Math.round(n * f * 10) / 10)), d)
}

/** Gas top-up a member needs to send `tokenSteps` token transfers holding `trx`. */
export function topUpFor(trx: number, tokenSteps: number, tokenFeeTrx: number): number {
  if (tokenSteps <= 0) return 0
  const need = tokenSteps * tokenFeeTrx * TOPUP_MARGIN + TOPUP_EXTRA_TRX
  return trx >= need ? 0 : ceil1(need - trx)
}

/** TRX the last step sends: what is there now minus its own fee (0 when nothing is left). */
export const sweepTrxAmount = (trxNow: number, feeTrx: number): number => Math.max(0, floor6(trxNow - feeTrx))

export function planGroupSweep(input: GroupSweepInput): GroupSweepPlan {
  const errors: string[] = []
  const warnings: string[] = []
  const wantTrx = input.assets.includes(TRX)
  const tokenIds = input.assets.filter((a) => a !== TRX)
  const lendMode = input.gas === 'lend'
  const L = input.lend
  if (!input.assets.length) errors.push('Pick at least one asset to sweep')
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(input.to)) errors.push('Destination is not a valid address')
  const totals = new Map<string, { asset: string; symbol: string; amount: number }>()
  const add = (asset: string, symbol: string, amount: number) => {
    const t = totals.get(asset) ?? { asset, symbol, amount: 0 }
    t.amount += amount
    totals.set(asset, t)
  }
  const members: MemberSweep[] = []
  let memberFees = 0
  let activations = 0
  // lending budget (ADR 0050): stake the payer can still delegate; what a member uses comes back as payer usage
  let energyBudget = L?.maxEnergyTrx ?? 0
  let bandwidthBudget = L?.maxBandwidthTrx ?? 0
  const lend = { count: 0, maxEnergyTrx: 0, bandwidth: 0, activations: 0, payerTxs: 0, fallback: 0 }
  for (const m of input.members) {
    const base = { memberId: m.id, address: m.address, label: m.label, steps: [] as SweepStep[], topUp: 0, leftover: 0 }
    if (m.address === input.to) { members.push({ ...base, skip: 'the destination itself' }); continue }
    if (!m.canSign) { members.push({ ...base, skip: 'watch-only: no key here' }); continue }
    if (m.trx === null) { members.push({ ...base, skip: 'balance not loaded' }); continue }
    const toks = m.tokens.filter((t) => tokenIds.includes(t.id) && (t.balance ?? 0) > 0)
    const trxHeld = m.trx
    if (!toks.length && !(wantTrx && trxHeld > input.trxFeeTrx)) {
      members.push({ ...base, skip: wantTrx && trxHeld > 0 ? 'only dust left' : 'nothing to sweep' })
      continue
    }
    const step = (kind: SweepStepKind, asset: string, symbol: string, amount: string, from: string, to: string, signerId: number, decimals = 6): SweepStep =>
      ({ id: `${kind}:${asset}:${m.address}`, kind, memberId: m.id, signerId, from, to, asset, symbol, decimals, amount })
    const tokenSteps = () => toks.map((t) => {
      add(t.id, t.symbol, t.balance!)
      return step('token', t.id, t.symbol, balanceString(t.balance!, t.decimals), m.address, input.to, m.id, t.decimals)
    })

    // ---- lend (ADR 0050): activate if needed, delegate energy (+ bandwidth), transfers, reclaim ----
    if (lendMode && toks.length && input.payer && L && L.energyPerTrx > 0 && L.tokenEnergy > 0) {
      const energy = toks.length * L.tokenEnergy
      const eStake = stakeFor(energy, L.energyPerTrx)
      const bytes = toks.length * L.tokenBytes
      const freeBw = m.activated === false ? FREE_BANDWIDTH : (m.bandwidthLeft ?? FREE_BANDWIDTH)
      const bStake = bytes > freeBw ? stakeFor(bytes, L.netPerTrx) : 0
      const fits = eStake <= energyBudget && (bStake === 0 || (L.netPerTrx > 0 && bStake <= bandwidthBudget))
      if (fits) {
        energyBudget -= energy / L.energyPerTrx
        if (bStake) bandwidthBudget -= bytes / L.netPerTrx
        const p = input.payer
        const steps: SweepStep[] = []
        if (m.activated === false) {
          steps.push(step('activate', TRX, 'TRX', String(ACTIVATE_FEE_TRX), p.address, m.address, p.id))
          lend.activations++
        }
        steps.push(step('lend', ENERGY, 'TRX of energy', String(eStake), p.address, m.address, p.id))
        if (bStake) steps.push(step('lend', BANDWIDTH, 'TRX of bandwidth', String(bStake), p.address, m.address, p.id))
        steps.push(...tokenSteps())
        if (wantTrx) {
          const amount = sweepTrxAmount(trxHeld, input.trxFeeTrx)
          if (amount > 0) {
            steps.push(step('trx', TRX, 'TRX', String(amount), m.address, input.to, m.id))
            add(TRX, 'TRX', amount)
            memberFees += input.trxFeeTrx
          }
        }
        if (bStake) steps.push(step('reclaim', BANDWIDTH, 'TRX of bandwidth', String(bStake), p.address, m.address, p.id))
        steps.push(step('reclaim', ENERGY, 'TRX of energy', String(eStake), p.address, m.address, p.id))
        lend.count++
        lend.maxEnergyTrx = Math.max(lend.maxEnergyTrx, eStake)
        if (bStake) lend.bandwidth++
        lend.payerTxs += steps.filter((s) => s.signerId === p.id).length
        members.push({ ...base, steps, lent: true })
        continue
      }
      lend.fallback++
    }

    // ---- top-up (ADR 0049) ----
    const topUp = topUpFor(trxHeld, toks.length, input.tokenFeeTrx)
    const steps: SweepStep[] = []
    if (topUp > 0) {
      if (!input.payer) { members.push({ ...base, skip: 'needs a TRX top-up for fees: pick a gas payer' }); continue }
      if (m.activated === false) activations++
      steps.push(step('topup', TRX, 'TRX', String(topUp), input.payer.address, m.address, input.payer.id))
    }
    steps.push(...tokenSteps())
    memberFees += toks.length * input.tokenFeeTrx
    const remaining = trxHeld + topUp - toks.length * input.tokenFeeTrx
    let leftover = 0
    if (wantTrx) {
      const amount = sweepTrxAmount(remaining, input.trxFeeTrx)
      if (amount > 0) {
        steps.push(step('trx', TRX, 'TRX', String(amount), m.address, input.to, m.id))
        add(TRX, 'TRX', amount)
        memberFees += input.trxFeeTrx
      }
    } else if (topUp > 0) leftover = floor6(Math.max(0, remaining))
    members.push({ ...base, steps, topUp, leftover })
  }
  const steps = members.flatMap((m) => m.steps)
  const topUps = members.filter((m) => m.topUp > 0)
  const topUpTrx = topUps.reduce((s, m) => s + m.topUp, 0)
  const payerCost = lend.activations * ACTIVATE_FEE_TRX + lend.payerTxs * PAYER_TX_TRX
  if (input.payer && (topUps.length || lend.count)) {
    if (input.members.some((m) => m.address === input.payer!.address)) errors.push('The gas payer is in the group: pick a payer outside it')
    // each top-up is a payer tx too: past its free bandwidth it burns its size (~0.27 TRX); activations include it
    const cost = topUpTrx + activations * ACTIVATION_TRX + (topUps.length - activations) * PAYER_TX_TRX + payerCost
    if (input.payer.trx !== null && input.payer.trx < cost) {
      errors.push(`The gas payer holds ${floor6(input.payer.trx)} TRX but ${lend.count ? 'the activations and its own fees' : 'the top-ups'}${topUps.length && lend.count ? ' and top-ups' : ''} need about ${floor6(cost)} TRX`)
    }
  }
  if (lendMode && L && !(L.energyPerTrx > 0 && L.maxEnergyTrx >= 1) && members.some((m) => m.topUp > 0)) {
    warnings.push('The gas payer has no staked energy it can lend: stake TRX for energy, or the members get TRX top-ups.')
  } else if (lend.fallback) {
    warnings.push(`The payer's delegatable energy covers ${lend.count} of ${lend.count + lend.fallback} members today; the other ${lend.fallback} get TRX top-ups.`)
  }
  if (!wantTrx && topUps.length) warnings.push('TRX is not swept: what is left of the top-ups stays on the members.')
  if (!steps.length && !errors.length) errors.push('Nothing to sweep in this group')
  return {
    members,
    steps,
    errors,
    warnings,
    totals: [...totals.values()].map((t) => ({ ...t, amount: t.asset === TRX ? floor6(t.amount) : t.amount })),
    topUps: { count: topUps.length, trx: floor6(topUpTrx), activations },
    lend,
    memberFeesTrx: floor6(memberFees),
    payerCostTrx: floor6(payerCost)
  }
}

// ---------- approvals and results ----------

export interface ApprovalItem {
  from: string
  to: string
  /** 'trx' or a token id */
  asset: string
  /** maximum, decimal string */
  amount: string
}

export const distributionApproval = (funder: string, rows: DistributionRow[]): ApprovalItem[] =>
  rows.map((r) => ({ from: funder, to: r.address, asset: r.asset, amount: r.amount }))

/**
 * Sweep approval: top-ups and token transfers at their planned amounts, the TRX step at the most it can be (what the
 * member holds plus its top-up), since the exact amount is only known at run time.
 */
export function sweepApproval(plan: GroupSweepPlan, input: Pick<GroupSweepInput, 'members'>): ApprovalItem[] {
  const trxOf = new Map(input.members.map((m) => [m.address, m.trx ?? 0]))
  return plan.steps.map((s) => {
    if (s.kind === 'activate') return { from: s.from, to: s.to, asset: 'activate', amount: s.amount }
    if (s.kind === 'lend') return { from: s.from, to: s.to, asset: `delegate:${s.asset}`, amount: s.amount }
    if (s.kind === 'reclaim') return { from: s.from, to: s.to, asset: `reclaim:${s.asset}`, amount: s.amount }
    if (s.kind !== 'trx') return { from: s.from, to: s.to, asset: s.asset, amount: s.amount }
    const top = plan.members.find((m) => m.address === s.from)?.topUp ?? 0
    return { from: s.from, to: s.to, asset: TRX, amount: String(floor6((trxOf.get(s.from) ?? 0) + top)) }
  })
}

export type RunState = 'waiting' | 'sending' | 'sent' | 'failed' | 'skipped'
export interface RunResult {
  state: RunState
  txid?: string
  message?: string
  /** amount actually sent when it differs from the plan (TRX sweep) */
  amount?: string
}

export function resultsCsv(rows: { id: string; from: string; to: string; symbol: string; amount: string; label?: string }[], results: Record<string, RunResult>): string {
  const head = 'from,to,label,amount,asset,status,txid,message'
  const lines = rows.map((r) => {
    const x = results[r.id] ?? { state: 'waiting' }
    return [r.from, r.to, r.label ?? '', x.amount ?? r.amount, r.symbol, x.state, x.txid ?? '', x.message ?? ''].map(csvCell).join(',')
  })
  return [head, ...lines].join('\n') + '\n'
}

// ---- members CSV (column picker) ----

export interface CsvColumn {
  id: string
  label: string
  /** shown when the column is ticked by default */
  default?: boolean
}

/** Tokens the CSV can have a column for: listed tokens of the network. */
export interface CsvToken {
  id: string
  symbol: string
  builtin?: boolean
}

/** The balance facts a CSV row needs (a subset of `Balances`, so tests need no full object). */
export interface CsvBalance {
  activated: boolean
  trx: number
  tokens: { id: string; balance: number | null }[]
  energy?: { used: number; limit: number }
  bandwidth?: { used: number; limit: number }
}

export interface CsvMember {
  key: Pick<PublicKey, 'id' | 'address' | 'label' | 'source' | 'canSign' | 'hd' | 'ledger' | 'group'>
  balance?: CsvBalance
  /** name of the HD seed, when known (the vault is open) */
  seedName?: string
}

const SOURCE_NAMES: Record<string, string> = { hd: 'hd', random: 'random', imported: 'imported', watch: 'watch-only', ledger: 'ledger', file: 'keys.json' }

/** Every column the members CSV offers. Private keys and seed phrases are never a column. */
export function memberCsvColumns(tokens: CsvToken[]): CsvColumn[] {
  return [
    { id: 'name', label: 'name', default: true },
    { id: 'address', label: 'address', default: true },
    { id: 'group', label: 'group' },
    { id: 'id', label: 'id' },
    { id: 'type', label: 'type' },
    { id: 'seed', label: 'seed' },
    { id: 'index', label: 'index' },
    { id: 'path', label: 'path' },
    { id: 'activated', label: 'activated' },
    { id: 'trx', label: 'trx', default: true },
    ...tokens.map((t) => ({ id: `token:${t.id}`, label: t.symbol, default: !!t.builtin })),
    { id: 'energy', label: 'energy left' },
    { id: 'bandwidth', label: 'bandwidth left' }
  ]
}

function csvValue(m: CsvMember, col: string): unknown {
  const { key: k, balance: b } = m
  switch (col) {
    case 'name': return k.label ?? ''
    case 'address': return k.address
    case 'group': return k.group ?? ''
    case 'id': return k.id
    case 'type': return SOURCE_NAMES[k.source] ?? k.source
    case 'seed': return k.hd ? (m.seedName ?? k.hd.mnemonicId) : ''
    case 'index': return k.hd?.index ?? k.ledger?.index ?? ''
    case 'path': return k.hd?.path ?? k.ledger?.path ?? ''
    case 'activated': return b ? (b.activated ? 'yes' : 'no') : ''
    case 'trx': return b ? b.trx : ''
    case 'energy': return b?.energy ? Math.max(0, b.energy.limit - b.energy.used) : ''
    case 'bandwidth': return b?.bandwidth ? Math.max(0, b.bandwidth.limit - b.bandwidth.used) : ''
  }
  if (col.startsWith('token:')) {
    if (!b) return ''
    const t = b.tokens.find((x) => x.id === col.slice(6))
    return t ? (t.balance ?? '') : 0
  }
  throw new Error(`Unknown column ${col}`)
}

/**
 * Members as CSV with the picked columns, in the order of `memberCsvColumns` (not click order).
 * A balance not loaded yet is an empty cell, not 0. Text goes through the formula guard.
 */
export function membersCsv(rows: CsvMember[], picked: string[], tokens: CsvToken[]): string {
  const cols = memberCsvColumns(tokens).filter((c) => picked.includes(c.id))
  if (!cols.length) throw new Error('Pick at least one column')
  const lines = [cols.map((c) => csvCell(c.label)).join(',')]
  for (const m of rows) lines.push(cols.map((c) => csvCell(csvValue(m, c.id))).join(','))
  return lines.join('\n') + '\n'
}

/** A file name part from a group name: letters, digits, dot, dash, underscore. */
export const fileSafe = (s: string): string => s.trim().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'group'
