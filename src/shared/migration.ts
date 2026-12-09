/**
 * Key migration plans (pure, no network). See docs/decisions/0002-key-migration.md.
 *
 * - sweep: ordered steps that move everything from one address to another.
 * - rotate: the new owner / active permissions that keep the address but change its keys.
 *
 * Callers fetch balances / delegations / rewards / permissions, ask for a plan, estimate each step
 * with `estimateTx`, then ask again with the fees so the final TRX amount accounts for them.
 */
import { DEFAULT_OPS } from './operations'
import { pickSigners } from './signers'
import type {
  AccountPermissions,
  Balances,
  DelegationInfo,
  Permission,
  PermissionKey,
  PublicKey,
  Resource,
  RewardInfo,
  TxAction
} from './types'

export type StepKind = 'claim' | 'withdraw' | 'undelegate' | 'token' | 'unstake' | 'trx'

export interface MigrationStep {
  /** stable across re-plans, used to keep status and fees */
  id: string
  kind: StepKind
  label: string
  action: TxAction
  args: unknown[]
  /** TRX, 0 until estimated */
  estFeeTrx: number
  /** why the step cannot run now */
  blocked?: string
  /** off by default (unstake) */
  optional?: boolean
  /** disabled steps are not run by "run all" and cost nothing in the plan */
  enabled: boolean
}

export interface SweepInput {
  from: string
  to: string
  toActivated: boolean
  balances: Balances
  delegations: DelegationInfo
  rewards: RewardInfo
  /** on-chain permissions of `from` (undefined = unknown, assume own key) */
  permissions?: AccountPermissions
  /** keys this app can sign with, and the id of the source key */
  held: PublicKey[]
  fromId: number
  /** token id → decimals, for exact amount strings */
  tokenDecimals: Record<string, number>
  now: number
  /** TRX to leave on the source address */
  reserveTrx: number
  includeUnstake: boolean
  /** step id → estimated fee in TRX */
  fees: Record<string, number>
}

export interface SweepPlan {
  steps: MigrationStep[]
  notes: string[]
  warnings: string[]
  /** TRX the last step sends (0 when blocked) */
  trxAmount: number
  /** sum of the fees of enabled, runnable steps */
  totalFeeTrx: number
}

export const floor6 = (x: number) => Math.floor(Math.round(x * 1e7) / 10) / 1e6

/** Decimal string of a float token balance, at most `decimals` fractional digits, cut to 15 significant digits. */
export function amountString(n: number, decimals: number): string {
  const s = n.toFixed(Math.min(Math.max(decimals, 0), 20))
  if (s.includes('e')) return String(BigInt(Math.floor(n)))
  let sig = 0
  let started = false
  let out = ''
  for (const ch of s) {
    if (ch === '.') {
      out += ch
      continue
    }
    if (!started && ch !== '0') started = true
    if (started) sig++
    out += started && sig > 15 ? '0' : ch
  }
  return out.includes('.') ? out.replace(/0+$/, '').replace(/\.$/, '') : out
}

const when = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
const shortAddr = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a)
const RES: Resource[] = ['ENERGY', 'BANDWIDTH']

export function planSweep(input: SweepInput): SweepPlan {
  const { balances: b, delegations: d, rewards: r, now, fees } = input
  const steps: MigrationStep[] = []
  const notes: string[] = []
  const warnings: string[] = []
  const add = (s: Omit<MigrationStep, 'estFeeTrx' | 'enabled'> & { enabled?: boolean }) =>
    steps.push({ enabled: true, ...s, estFeeTrx: fees[s.id] ?? 0 })

  if (input.to === input.from) warnings.push('Destination is the source address.')
  if (!input.toActivated) {
    warnings.push('Destination is not activated yet: the first TRX / TRC10 transfer to it costs an activation fee (included in the estimate).')
  }

  // who signs the owner permission
  const ownerPerm: Permission = input.permissions?.owner ?? {
    type: 0,
    permission_name: 'owner',
    threshold: 1,
    keys: [{ address: input.from, weight: 1 }]
  }
  const pick = pickSigners(ownerPerm.keys, ownerPerm.threshold, input.held, input.fromId)
  const noSigner = pick.ids.length === 0
  if (noSigner) warnings.push(`No key in this app can sign for the owner permission of ${shortAddr(input.from)}: every step is blocked.`)
  else if (!pick.enough) {
    warnings.push(
      `The owner permission needs weight ${pick.threshold} but this app holds ${pick.weight}: steps will stay partially signed (sign-tx tab) until the other signers sign.`
    )
  } else if (ownerPerm.keys.length > 1 || pick.ids[0] !== input.fromId) {
    notes.push(`Owner permission is not the account key alone: steps are signed by ${pick.ids.length} key(s) chosen automatically.`)
  }
  const blockAll = noSigner ? 'no key in this app can sign for the owner permission' : undefined

  // 1. claim rewards
  let claim = 0
  if (r.claimable > 0) {
    const early = r.nextClaim > now
    add({
      id: 'claim',
      kind: 'claim',
      label: `claim ${r.claimable} trx voting rewards`,
      action: 'claimRewards',
      args: [],
      blocked: blockAll ?? (early ? `next claim allowed ${when(r.nextClaim)}` : undefined)
    })
    if (!early && !blockAll) claim = r.claimable
    if (early) notes.push(`Rewards (${r.claimable} trx) can be claimed from ${when(r.nextClaim)}; plan again then.`)
  }

  // 2. withdraw expired unstakes
  const expired = b.unfreezing.filter((u) => u.expireAt <= now).reduce((s, u) => s + u.amount, 0)
  const waiting = b.unfreezing.filter((u) => u.expireAt > now)
  if (expired > 0) {
    add({ id: 'withdraw', kind: 'withdraw', label: `withdraw ${expired} trx of expired unstakes`, action: 'withdrawUnfrozen', args: [], blocked: blockAll })
  }
  for (const u of waiting) notes.push(`${u.amount} trx is still unstaking until ${when(u.expireAt)}: withdraw it then and sweep again.`)

  // 3. undelegate (unlocked only)
  const lockedOut: Record<Resource, number> = { ENERGY: 0, BANDWIDTH: 0 }
  for (const o of d.out) {
    const locked = o.lockedUntil > now
    if (locked) lockedOut[o.resource] += o.amount
    add({
      id: `undelegate:${o.address}:${o.resource}`,
      kind: 'undelegate',
      label: `reclaim ${o.amount} trx of ${o.resource.toLowerCase()} from ${shortAddr(o.address)}`,
      action: 'undelegate',
      args: [o.address, o.amount, o.resource],
      blocked: blockAll ?? (locked ? `locked until ${when(o.lockedUntil)}` : undefined)
    })
  }

  // 4. tokens
  for (const t of b.tokens) {
    if (t.balance === null) {
      notes.push(`${t.symbol}: balance could not be read, skipped.`)
      continue
    }
    if (!(t.balance > 0)) continue
    const amount = amountString(t.balance, input.tokenDecimals[t.id] ?? 6)
    add({
      id: `token:${t.id}`,
      kind: 'token',
      label: `send ${amount} ${t.symbol}`,
      action: 'sendToken',
      args: [t.id, input.to, amount],
      blocked: blockAll
    })
  }
  if (!input.toActivated && b.tokens.some((t) => t.type === 'trc10' && (t.balance ?? 0) > 0)) {
    notes.push('A TRC10 transfer activates the destination, so the TRX step may reserve ~1.1 trx too much: build the plan again after the tokens are sent.')
  }

  // 5. unstake (optional, before the TRX sweep so its fee is reserved)
  for (const res of RES) {
    const staked = b.frozen.filter((f) => f.type === res).reduce((s, f) => s + f.amount, 0)
    const amount = floor6(staked - lockedOut[res])
    if (amount <= 0) continue
    add({
      id: `unstake:${res}`,
      kind: 'unstake',
      label: `unstake ${amount} trx (${res.toLowerCase()}), withdraw after 14 days`,
      action: 'unstake',
      args: [amount, res],
      blocked: blockAll,
      optional: true,
      enabled: input.includeUnstake
    })
  }
  if (lockedOut.ENERGY + lockedOut.BANDWIDTH > 0) notes.push('Locked delegations keep that much staked TRX on the source until the lock ends.')
  if (b.votes.length) {
    notes.push(`Votes (${b.votes.reduce((s, v) => s + v.count, 0)}) cannot move: vote again from the new address. Unstaking removes votes on the source.`)
  }

  // 6. TRX last: balance + what the steps bring in − fees − reserve
  const before = steps.filter((s) => s.enabled && !s.blocked)
  const otherFees = before.reduce((s, x) => s + x.estFeeTrx, 0)
  const withdrawn = before.some((s) => s.id === 'withdraw') ? expired : 0
  const amount = floor6(b.trx + claim + withdrawn - otherFees - (fees.trx ?? 0) - Math.max(0, input.reserveTrx))
  const send = Math.max(amount, 0)
  add({
    id: 'trx',
    kind: 'trx',
    label: `send ${send} trx`,
    action: 'sendTrx',
    args: [input.to, send],
    blocked: blockAll ?? (send > 0 ? undefined : 'nothing left after fees and reserve')
  })
  const runnable = steps.filter((s) => s.enabled && !s.blocked)
  return { steps, notes, warnings, trxAmount: send, totalFeeTrx: runnable.reduce((s, x) => s + x.estFeeTrx, 0) }
}

// ---------- rotate ----------

export interface RotateInput {
  /** the account being rotated */
  address: string
  current?: AccountPermissions
  newKeys: PermissionKey[]
  threshold: number
  held: PublicKey[]
  /** TRX available and the estimated update fee (100 trx on the usual chain parameters) */
  trx: number
  feeTrx: number
}

export interface RotatePlan {
  owner: Permission
  actives: Permission[]
  warnings: string[]
  /** set when the plan must not be sent */
  blocked?: string
  /** the new owner can't be signed with keys this app holds: sending needs an explicit "i hold those keys" tick */
  needsConfirm?: boolean
}

const validAddress = (a: string) => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)

export function planRotate(input: RotateInput): RotatePlan {
  const keys = input.newKeys.map((k) => ({ address: k.address.trim(), weight: Number(k.weight) }))
  const warnings: string[] = []
  const total = keys.reduce((s, k) => s + (k.weight || 0), 0)
  const owner: Permission = { type: 0, permission_name: 'owner', threshold: input.threshold, keys }
  const activeSrc = input.current?.actives.length ? input.current.actives : [undefined]
  const actives: Permission[] = activeSrc.map((a, i) => ({
    type: 2,
    permission_name: a?.permission_name ?? `active${i}`,
    threshold: input.threshold,
    operations: a?.operations ?? DEFAULT_OPS,
    keys
  }))

  let blocked: string | undefined
  if (!keys.length) blocked = 'add at least one new key'
  else if (keys.some((k) => !validAddress(k.address))) blocked = 'a new key is not a valid address'
  else if (new Set(keys.map((k) => k.address)).size !== keys.length) blocked = 'a new key is listed twice'
  else if (keys.some((k) => !(k.weight > 0))) blocked = 'every key needs a weight above 0'
  else if (!(input.threshold > 0) || input.threshold > total) blocked = `threshold must be between 1 and the total weight (${total})`
  else if (input.trx < input.feeTrx) blocked = `not enough trx for the permission update fee (${input.feeTrx} trx)`

  if (!blocked) {
    const stays = keys.some((k) => k.address === input.address)
    if (stays) warnings.push('The old key is still among the new keys.')
    if (!stays && input.current?.witness?.keys.some((k) => k.address === input.address)) {
      warnings.push('The old key is still in the witness permission and keeps that power.')
    }
    const watched = keys.filter((k) => input.held.some((h) => h.address === k.address && !h.canSign))
    if (watched.length) {
      warnings.push(
        `${watched.map((k) => k.address).join(', ')} ${watched.length > 1 ? 'are' : 'is'} only watch-only in this app: watching an address is not holding its key.`
      )
    }
    if (!pickSigners(keys, input.threshold, input.held, -1).enough) {
      warnings.push('No key in this app can sign for the new owner permission: afterwards only an external signer controls the account. Make sure you hold those keys.')
    }
  }
  const needsConfirm = !blocked && !pickSigners(keys, input.threshold, input.held, -1).enough
  return { owner, actives, warnings, blocked, needsConfirm }
}
