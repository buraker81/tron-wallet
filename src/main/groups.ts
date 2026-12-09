import { normalizeGroup } from '../shared/accountList'
import { keysPath, listKeys } from './key'
import { groupsPath, readGroupFile, writeGroupFile } from './groupsFile'
import * as vault from './vault'

/**
 * Groups (ADR 0046) are labels only. Signable vault keys keep theirs in the encrypted vault, watch-only and keys.json
 * keys in groups.json (keyed by address).
 */

const inVault = (k: { source: string; canSign: boolean }): boolean => k.source !== 'file' && k.canSign

export function setKeyGroup(id: number, group: string): void {
  const g = normalizeGroup(group)
  const k = listKeys().find((x) => x.id === id)
  if (!k) throw new Error(`Key with id ${id} not found`)
  if (inVault(k)) {
    vault.setKeyGroups([{ id, group: g }])
    return
  }
  const path = groupsPath(keysPath())
  const data = { ...readGroupFile(path) }
  if (g) data[k.address] = g
  else delete data[k.address]
  writeGroupFile(path, data)
}

/** The vault holds half of every group: refuse to change groups while it exists but is locked. */
function requireComplete(): void {
  const st = vault.status()
  if (st.exists && !st.unlocked) throw new Error('Unlock the vault first: some group members are stored inside it')
}

/** Rename a group, or merge it into an existing one (same operation: every member moves). */
export function renameGroup(from: string, to: string): void {
  const a = normalizeGroup(from)
  const b = normalizeGroup(to)
  if (!a) throw new Error('No group selected')
  if (!b) throw new Error('Group name is empty (use delete to ungroup)')
  moveGroup(a, b)
}

/** Ungroup every key of a group. Keys are never removed. */
export function deleteGroup(name: string): void {
  const a = normalizeGroup(name)
  if (!a) throw new Error('No group selected')
  moveGroup(a, '')
}

function moveGroup(a: string, b: string): void {
  requireComplete()
  const keys = listKeys().filter((k) => k.group === a)
  const vaultChanges = keys.filter(inVault).map((k) => ({ id: k.id, group: b }))
  const rest = keys.filter((k) => !inVault(k))
  if (vaultChanges.length) vault.setKeyGroups(vaultChanges)
  if (rest.length) {
    const path = groupsPath(keysPath())
    const data = { ...readGroupFile(path) }
    for (const k of rest) {
      if (b) data[k.address] = b
      else delete data[k.address]
    }
    writeGroupFile(path, data)
  }
}

/** Backup section (ADR 0046 + 0023): every key's group by address. */
export function exportGroups(): { address: string; group: string }[] {
  requireComplete()
  return listKeys()
    .filter((k) => k.group)
    .map((k) => ({ address: k.address, group: k.group! }))
}

/**
 * Restore groups: a key (present after the wallet part of the restore) that has no group yet gets the backup's.
 * Keys that already have a group keep it; addresses with no key here are skipped. Invalid entries reject everything.
 */
export function importGroups(incoming: unknown[], apply: boolean): { total: number; existing: number } {
  const clean: { address: string; group: string }[] = []
  for (const raw of incoming) {
    const r = raw as { address?: unknown; group?: unknown }
    const g = typeof r?.group === 'string' ? normalizeGroup(r.group) : ''
    if (typeof r?.address !== 'string' || !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(r.address) || !g) throw new Error('Backup contains an invalid account group')
    clean.push({ address: r.address, group: g })
  }
  if (apply) requireComplete()
  const keys = listKeys()
  let existing = 0
  const vaultChanges: { id: number; group: string }[] = []
  const fileChanges: { address: string; group: string }[] = []
  for (const c of clean) {
    const ks = keys.filter((k) => k.address === c.address)
    // dry run: a key the wallet part will restore isn't listed yet; count it as new
    if (ks.some((k) => k.group) || (apply && !ks.length)) {
      existing++
      continue
    }
    for (const k of ks) {
      if (inVault(k)) vaultChanges.push({ id: k.id, group: c.group })
      else fileChanges.push({ address: k.address, group: c.group })
    }
  }
  if (apply) {
    if (vaultChanges.length) vault.setKeyGroups(vaultChanges)
    if (fileChanges.length) {
      const path = groupsPath(keysPath())
      const data = { ...readGroupFile(path) }
      for (const c of fileChanges) data[c.address] = c.group
      writeGroupFile(path, data)
    }
  }
  return { total: clean.length, existing }
}
