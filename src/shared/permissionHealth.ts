/**
 * Permission health check (pure): findings about the permissions currently on chain. See ADR 0009.
 */
import { OPERATIONS, decodeOperations } from './operations'
import { pickSigners } from './signers'
import type { AccountPermissions, Permission, PublicKey } from './types'

export type HealthSeverity = 'high' | 'medium' | 'low' | 'info'

export interface HealthFinding {
  id: string
  severity: HealthSeverity
  title: string
  detail: string
}

export const HEALTH_RANK: Record<HealthSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 }

const total = (p: Permission) => p.keys.reduce((s, k) => s + Number(k.weight), 0)
const sameKeys = (a: Permission, b: Permission) =>
  a.keys.length === b.keys.length && a.keys.every((k) => b.keys.some((x) => x.address === k.address))
const ALL_OP_IDS = OPERATIONS.map((o) => o.id)

export function permissionHealth(perms: AccountPermissions | null | undefined, address: string, held: PublicKey[]): HealthFinding[] {
  const out: HealthFinding[] = []
  if (!perms) return out
  const signers = held.filter((k) => k.canSign)
  const owner = perms.owner
  const f = (id: string, severity: HealthSeverity, title: string, detail: string) => out.push({ id, severity, title, detail })

  if (!owner) {
    f('default-permissions', 'info', 'default permissions', 'no owner permission on chain: the account key alone controls everything')
  }
  const all: [string, string, Permission][] = [
    ...(owner ? ([['owner', 'owner', owner]] as [string, string, Permission][]) : []),
    ...perms.actives.map((a): [string, string, Permission] => [`active "${a.permission_name}"`, `active-${a.permission_name}`, a])
  ]
  for (const [label, slug, p] of all) {
    if (Number(p.threshold) > total(p)) {
      f(`threshold-unreachable-${slug}`, 'high', `${label}: threshold can never be reached`, `threshold ${p.threshold} is above the total weight ${total(p)}: nothing can sign with this permission`)
    } else if (p.keys.length > 1 && p.keys.some((k) => Number(k.weight) >= Number(p.threshold))) {
      f(
        `threshold-meaningless-${slug}`,
        label === 'owner' ? 'high' : 'medium',
        `${label}: one key is enough`,
        `${p.keys.length} keys but a single key already reaches threshold ${p.threshold}: the other keys add no protection`
      )
    }
  }

  for (const a of perms.actives) {
    const ops = decodeOperations(a.operations ?? '') ?? []
    if (!ops.length) f(`active-empty-${a.permission_name}`, 'low', `active "${a.permission_name}" allows nothing`, 'its operations mask is empty, so it cannot sign any transaction')
    if (ops.includes(46)) {
      const lower = owner ? Number(a.threshold) < Number(owner.threshold) : true
      f(
        `active-can-update-${a.permission_name}`,
        lower ? 'high' : 'medium',
        `active "${a.permission_name}" can change permissions`,
        lower
          ? 'it includes AccountPermissionUpdate and needs less weight than owner: it can take over the account'
          : 'it includes AccountPermissionUpdate: owner-level control is available through it'
      )
    }
  }

  if (owner) {
    const ownerSingle = owner.keys.length === 1 || owner.keys.some((k) => Number(k.weight) >= Number(owner.threshold))
    const wide = perms.actives.find((a) => {
      const ops = decodeOperations(a.operations ?? '') ?? []
      return ALL_OP_IDS.every((id) => ops.includes(id)) && sameKeys(a, owner)
    })
    if (ownerSingle && wide) {
      f('single-key-all', 'medium', 'one key holds owner and a full active permission', `owner and active "${wide.permission_name}" use the same keys with all operations: no separation of duties`)
    }
    if (Number(owner.threshold) <= total(owner) && !pickSigners(owner.keys, Number(owner.threshold), signers, -1).enough) {
      f('owner-external', 'medium', 'owner is not controlled from this app', 'the owner threshold cannot be reached with keys held here: changing permissions needs signers outside this wallet')
    }
  }
  for (const a of perms.actives) {
    const missing = a.keys.filter((k) => !signers.some((h) => h.address === k.address))
    if (missing.length) {
      f(`keys-external-${a.permission_name}`, 'low', `active "${a.permission_name}": ${missing.length} key(s) not in this app`, `${missing.map((k) => k.address).join(', ')} must sign elsewhere`)
    }
  }

  const w = perms.witness
  if (w) {
    if (w.keys.length !== 1) f('witness-oddity', 'medium', 'witness permission needs exactly 1 key', `it has ${w.keys.length}: block production signing can fail`)
    else if (w.keys[0].address !== address && !signers.some((k) => k.address === w.keys[0].address)) {
      f('witness-oddity', 'low', 'witness permission points to a key outside this app', w.keys[0].address)
    }
  }
  if (owner && !perms.actives.length) f('no-active', 'info', 'no active permission', 'only the owner permission can sign transactions')
  return out.sort((a, b) => HEALTH_RANK[a.severity] - HEALTH_RANK[b.severity])
}
