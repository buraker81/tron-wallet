/**
 * Permission wizard (pure): templates, validation with lock-out checks, and a diff against the chain.
 * Limits come from the TRON docs (ADR 0009): 5 keys per permission, 1-8 active permissions, names up to 32 chars.
 */
import { DEFAULT_OPS, PRESETS, decodeOperations, encodeOperations, OPERATIONS } from './operations'
import { pickSigners } from './signers'
import type { AccountPermissions, Permission, PermissionKey, PublicKey } from './types'

export const MAX_KEYS = 5
export const MAX_ACTIVES = 8
export const MAX_NAME = 32

export type TemplateId = 'multisig' | 'hotcold' | 'team' | 'custom'

export const TEMPLATES: { id: TemplateId; name: string; help: string }[] = [
  { id: 'multisig', name: '2-of-3 multisig', help: 'three keys, any two sign; owner and active use the same keys' },
  { id: 'hotcold', name: 'hot / cold', help: 'owner = cold multisig; one hot key may only do transfers' },
  { id: 'team', name: 'team treasury', help: 'N-of-M active permission; owner needs one more signature' },
  { id: 'custom', name: 'custom', help: 'edit the current permissions by hand' }
]

export interface TemplateInput {
  /** addresses chosen for the template: multisig 3, hotcold cold keys, team members */
  keys: string[]
  /** hotcold: the single hot key */
  hot?: string
  /** hotcold: owner threshold; team: required signatures of the active permission */
  threshold?: number
}

export interface Proposal {
  owner: Permission
  actives: Permission[]
}

const keyList = (addrs: string[]): PermissionKey[] => addrs.map((address) => ({ address: address.trim(), weight: 1 }))
const clamp = (n: number | undefined, lo: number, hi: number, d: number) =>
  Math.min(hi, Math.max(lo, Math.floor(Number.isFinite(n as number) ? (n as number) : d)))

export const TRANSFER_OPS = encodeOperations(PRESETS.find((p) => p.name.startsWith('Transfers only'))!.ids)

export function buildTemplate(id: TemplateId, input: TemplateInput, current?: AccountPermissions): Proposal {
  const keys = keyList(input.keys.filter((k) => k.trim()))
  const owner = (threshold: number, ks: PermissionKey[]): Permission => ({
    type: 0,
    permission_name: 'owner',
    threshold,
    keys: ks
  })
  const active = (name: string, threshold: number, ks: PermissionKey[], operations = DEFAULT_OPS): Permission => ({
    type: 2,
    permission_name: name,
    threshold,
    operations,
    keys: ks
  })
  if (id === 'multisig') return { owner: owner(2, keys), actives: [active('active0', 2, keys)] }
  if (id === 'hotcold') {
    const thr = clamp(input.threshold, 1, Math.max(1, keys.length), 1)
    const hot = keyList(input.hot?.trim() ? [input.hot] : [])
    return { owner: owner(thr, keys), actives: [active('hot', 1, hot, TRANSFER_OPS)] }
  }
  if (id === 'team') {
    const n = clamp(input.threshold, 1, Math.max(1, keys.length), 2)
    return { owner: owner(Math.min(keys.length, n + 1), keys), actives: [active('active0', n, keys)] }
  }
  return {
    owner: current?.owner ?? owner(1, keys),
    actives: current?.actives.length ? current.actives : [active('active0', 1, keys)]
  }
}

// ---------- validation ----------

export interface ProposalContext {
  /** the account being changed */
  address: string
  /** keys held by this app (watch-only ones are ignored) */
  held: PublicKey[]
  trx: number
  feeTrx: number
  current?: AccountPermissions
}

export interface ProposalCheck {
  errors: string[]
  warnings: string[]
  /** owner can't be signed with keys of this app: sending needs an explicit confirm */
  needsOwnerConfirm: boolean
}

const validAddress = (a: string) => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a)
const totalWeight = (p: Permission) => p.keys.reduce((s, k) => s + (Number(k.weight) || 0), 0)

function checkPermission(p: Permission, label: string, errors: string[]) {
  const addrs = p.keys.map((k) => k.address.trim())
  if (!p.permission_name.trim()) errors.push(`${label}: name is empty`)
  if (p.permission_name.length > MAX_NAME) errors.push(`${label}: name is longer than ${MAX_NAME} characters`)
  if (!p.keys.length) errors.push(`${label}: add at least one key`)
  if (p.keys.length > MAX_KEYS) errors.push(`${label}: at most ${MAX_KEYS} keys`)
  if (addrs.some((a) => !validAddress(a))) errors.push(`${label}: a key is not a valid address`)
  if (new Set(addrs).size !== addrs.length) errors.push(`${label}: an address is listed twice`)
  if (p.keys.some((k) => !(Number(k.weight) > 0))) errors.push(`${label}: every weight must be above 0`)
  if (!(Number(p.threshold) >= 1)) errors.push(`${label}: threshold must be at least 1`)
  else if (Number(p.threshold) > totalWeight(p)) errors.push(`${label}: threshold ${p.threshold} is above the total weight ${totalWeight(p)}`)
}

export function validateProposal(p: Proposal, ctx: ProposalContext): ProposalCheck {
  const errors: string[] = []
  const warnings: string[] = []
  checkPermission(p.owner, 'owner', errors)
  if (p.actives.length < 1) errors.push('add at least one active permission')
  if (p.actives.length > MAX_ACTIVES) errors.push(`at most ${MAX_ACTIVES} active permissions`)
  const names = p.actives.map((a) => a.permission_name.trim())
  if (new Set(names).size !== names.length) errors.push('active permission names must be unique')
  p.actives.forEach((a, i) => checkPermission(a, `active "${a.permission_name || i}"`, errors))
  if (ctx.trx < ctx.feeTrx) errors.push(`not enough trx for the permission update fee (${ctx.feeTrx} trx)`)

  for (const a of p.actives) {
    const ops = decodeOperations(a.operations ?? '') ?? []
    if (ops.includes(46)) {
      warnings.push(`active "${a.permission_name}" can update permissions (AccountPermissionUpdate)`)
      if (Number(a.threshold) < Number(p.owner.threshold)) {
        warnings.push(`active "${a.permission_name}" has a lower threshold than owner and can rewrite permissions`)
      }
    }
    if (!ops.length) warnings.push(`active "${a.permission_name}" allows no operations`)
  }

  const held = ctx.held.filter((k) => k.canSign)
  const reachable = pickSigners(p.owner.keys, Number(p.owner.threshold), held, -1).enough
  const needsOwnerConfirm = !errors.length && !reachable
  if (needsOwnerConfirm) {
    warnings.push('the owner threshold cannot be reached with keys in this app: afterwards only signers outside this wallet control the account')
  }
  const oldOwner = ctx.current?.owner
  if (oldOwner && !p.owner.keys.some((k) => k.address === ctx.address) && oldOwner.keys.some((k) => k.address === ctx.address)) {
    warnings.push("the account's own key is removed from the owner permission")
  }
  if (ctx.current?.witness) warnings.push('the witness permission is not changed')
  return { errors, warnings, needsOwnerConfirm }
}

// ---------- diff ----------

export interface DiffLine {
  kind: 'added' | 'removed' | 'changed' | 'same'
  text: string
}

const opNames = (hex: string | undefined) =>
  new Map((decodeOperations(hex ?? '') ?? []).map((id) => [id, OPERATIONS.find((o) => o.id === id)?.name ?? `#${id}`]))

function diffOne(label: string, a: Permission | undefined, b: Permission | undefined): DiffLine[] {
  if (!a && !b) return []
  if (!a) return [{ kind: 'added', text: `${label}: new, threshold ${b!.threshold}, ${b!.keys.length} key(s)` }]
  if (!b) return [{ kind: 'removed', text: `${label}: removed` }]
  const out: DiffLine[] = []
  if (Number(a.threshold) !== Number(b.threshold)) out.push({ kind: 'changed', text: `${label}: threshold ${a.threshold} -> ${b.threshold}` })
  const am = new Map(a.keys.map((k) => [k.address, Number(k.weight)]))
  const bm = new Map(b.keys.map((k) => [k.address, Number(k.weight)]))
  for (const [addr, w] of bm) {
    if (!am.has(addr)) out.push({ kind: 'added', text: `${label}: + ${addr} (weight ${w})` })
    else if (am.get(addr) !== w) out.push({ kind: 'changed', text: `${label}: ${addr} weight ${am.get(addr)} -> ${w}` })
  }
  for (const [addr, w] of am) if (!bm.has(addr)) out.push({ kind: 'removed', text: `${label}: - ${addr} (weight ${w})` })
  if (a.type === 2 || b.type === 2) {
    const ao = opNames(a.operations)
    const bo = opNames(b.operations)
    const added = [...bo].filter(([id]) => !ao.has(id)).map(([, n]) => n)
    const removed = [...ao].filter(([id]) => !bo.has(id)).map(([, n]) => n)
    if (added.length) out.push({ kind: 'added', text: `${label}: operations + ${added.join(', ')}` })
    if (removed.length) out.push({ kind: 'removed', text: `${label}: operations - ${removed.join(', ')}` })
  }
  return out.length ? out : [{ kind: 'same', text: `${label}: unchanged` }]
}

/** Current vs proposed; active permissions are matched by name. */
export function diffPermissions(current: AccountPermissions | null | undefined, next: Proposal): DiffLine[] {
  const out = diffOne('owner', current?.owner ?? undefined, next.owner)
  const cur = new Map((current?.actives ?? []).map((a) => [a.permission_name, a]))
  const nxt = new Map(next.actives.map((a) => [a.permission_name, a]))
  for (const [name, a] of nxt) out.push(...diffOne(`active "${name}"`, cur.get(name), a))
  for (const [name, a] of cur) if (!nxt.has(name)) out.push(...diffOne(`active "${name}"`, a, undefined))
  return out
}
