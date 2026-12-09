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
