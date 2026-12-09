import type { PermissionKey, PublicKey } from './types'

export interface SignerPick {
  /** key ids to sign with, in order */
  ids: number[]
  weight: number
  threshold: number
  enough: boolean
}

/**
 * Pick keys held in this app (keys.json / unlocked vault) that belong to a permission, until the threshold
 * is reached. The account's own key goes first when it is in the permission, then heavier keys first.
 * Duplicate addresses (same key in keys.json and the vault) are used once.
 */
export function pickSigners(
  permKeys: PermissionKey[],
  threshold: number,
  held: PublicKey[],
  ownId: number
): SignerPick {
  const weightOf = new Map(permKeys.map((k) => [k.address, Number(k.weight)]))
  const seen = new Set<string>()
  const candidates = held
    .filter((k) => k.canSign && weightOf.has(k.address))
    .filter((k) => (seen.has(k.address) ? false : (seen.add(k.address), true)))
    .sort((a, b) => Number(b.id === ownId) - Number(a.id === ownId) || weightOf.get(b.address)! - weightOf.get(a.address)!)
  const ids: number[] = []
  let weight = 0
  for (const k of candidates) {
    if (weight >= threshold) break
    ids.push(k.id)
    weight += weightOf.get(k.address)!
  }
  return { ids, weight, threshold, enough: weight >= threshold }
}

/**
 * Can this wallet sign for `account` at all? True when the account's own key is held, or when keys held here reach
 * the threshold of its owner or any active permission (moved owner, multisig). `perms` undefined = not loaded yet:
 * only the own key counts. Watch-only entries never count.
 */
export function walletCanSign(
  account: PublicKey,
  held: PublicKey[],
  perms?: { owner: { keys: PermissionKey[]; threshold: number } | null; actives: { keys: PermissionKey[]; threshold: number }[] }
): boolean {
  if (account.canSign) return true
  if (!perms) return false
  // genesis-style accounts without owner_permission: the default owner is the address itself
  const owner = perms.owner ?? { keys: [{ address: account.address, weight: 1 }], threshold: 1 }
  return [owner, ...perms.actives].some((p) => pickSigners(p.keys, Number(p.threshold), held, -1).enough)
}
