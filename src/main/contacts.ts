/**
 * Address book: contacts.json next to keys.json (override with CONTACTS_FILE), git-ignored.
 * { "contacts": [ { id, label, address, network: 'shasta' | 'nile' | 'mainnet' | 'any', note, tags } ] }
 * `tags` is optional on disk (files from before ADR 0032 load as no tags).
 */
import { existsSync, readFileSync } from 'node:fs'
import { writePrivate } from './files'
import { dirname, join } from 'node:path'
import { TronWeb } from 'tronweb'
import { keysPath } from './key'
import { getNetwork } from './client'
import * as vault from './vault'
import type { Contact, ContactInput, ContactState, NetworkId } from '../shared/types'
import { normalizeTags, tagProblem, MAX_NOTE } from '../shared/contactsIo'

export const contactsPath = (): string => process.env.CONTACTS_FILE || join(dirname(keysPath()), 'contacts.json')

const NETWORK_VALUES = ['shasta', 'nile', 'mainnet', 'any']

let saved: Contact[] | null = null

function load(): Contact[] {
  if (saved) return saved
  let list: Contact[] = []
  if (existsSync(contactsPath())) {
    try {
      list = JSON.parse(readFileSync(contactsPath(), 'utf8')).contacts ?? []
    } catch (e: any) {
      throw new Error(`contacts.json is not valid JSON: ${e.message}`)
    }
  }
  saved = list
    .filter((c) => c && c.id && c.address && c.label)
    .map((c) => ({
      id: String(c.id),
      label: String(c.label),
      address: String(c.address),
      network: NETWORK_VALUES.includes(c.network) ? c.network : 'any',
      note: String(c.note ?? ''),
      tags: normalizeTags(c.tags).slice(0, 8)
    }))
  return saved
}

function state(): ContactState {
  return { contacts: load(), path: contactsPath() }
}

function persist(): ContactState {
  writePrivate(contactsPath(), JSON.stringify({ contacts: saved }, null, 2))
  return state()
}

export const listContacts = (): ContactState => state()

/** Contacts shown on a network: its own plus the ones valid everywhere. */
export const contactsFor = (network: NetworkId = getNetwork()): Contact[] =>
  load().filter((c) => c.network === 'any' || c.network === network)

const newId = () => `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/** Add (no id) or update (id) a contact. Validates the address, label and duplicates on the same network. */
/** start the new-contact cool-down now (W32): recorded in the encrypted vault, a no-op while it is locked */
function noteSeen(address: string, network: string): void {
  try {
    vault.contactSeen(network === 'any' ? getNetwork() : network, address)
  } catch {
    // vault file unwritable: the age is taken at the first payment instead
  }
}

export function saveContact(input: ContactInput): ContactState {
  const label = String(input.label ?? '').trim()
  if (!label) throw new Error('A contact needs a label')
  if (label.length > 40) throw new Error('Label is too long (max 40 characters)')
  const raw = String(input.address ?? '').trim()
  if (!TronWeb.isAddress(raw)) throw new Error(`Not a valid TRON address: ${raw || '(empty)'}`)
  const address = raw.startsWith('T') ? raw : TronWeb.address.fromHex(raw)
  const network = NETWORK_VALUES.includes(input.network) ? input.network : 'any'
  const list = load()
  const clash = list.find(
    (c) => c.id !== input.id && c.address === address && (c.network === network || c.network === 'any' || network === 'any')
  )
  if (clash) throw new Error(`${address} is already saved as "${clash.label}"`)
  const note = String(input.note ?? '').trim()
  if (note.length > MAX_NOTE) throw new Error(`Note is too long (max ${MAX_NOTE} characters)`)
  const tags = normalizeTags(input.tags)
  const tagErr = tagProblem(tags)
  if (tagErr) throw new Error(tagErr)
  const contact: Contact = { id: input.id ?? newId(), label, address, network, note, tags }
  const at = list.findIndex((c) => c.id === contact.id)
  if (at >= 0) list[at] = contact
  else list.push(contact)
  noteSeen(address, network)
  return persist()
}

export function deleteContact(id: string): ContactState {
  const list = load()
  const at = list.findIndex((c) => c.id === id)
  if (at < 0) throw new Error('Contact not found')
  list.splice(at, 1)
  return persist()
}

export const exportContacts = (): Contact[] => load().map((c) => ({ ...c }))

/** Backup (ADR 0023): validated import. Skips contacts whose address is already saved on an overlapping network. */
export function importContacts(incoming: Contact[], apply: boolean): { total: number; existing: number } {
  const list = load()
  let existing = 0
  const add: Contact[] = []
  for (const c of incoming) {
    const label = String(c?.label ?? '').trim().slice(0, 40)
    const raw = String(c?.address ?? '').trim()
    if (!label || !TronWeb.isAddress(raw)) throw new Error('Backup contains an invalid contact')
    const address = raw.startsWith('T') ? raw : TronWeb.address.fromHex(raw)
    const network = NETWORK_VALUES.includes(c.network) ? c.network : 'any'
    const clash = [...list, ...add].some((x) => x.address === address && (x.network === network || x.network === 'any' || network === 'any'))
    if (clash) existing++
    else add.push({ id: newId(), label, address, network, note: String(c.note ?? '').trim(), tags: normalizeTags(c.tags).slice(0, 8) })
  }
  if (apply && add.length) {
    list.push(...add)
    for (const c of add) noteSeen(c.address, c.network)
    persist()
  }
  return { total: incoming.length, existing }
}

/** Normalized T... form of a valid address (base58 or 41-hex), else undefined. */
export function normalizeAddress(raw: string): string | undefined {
  const a = String(raw ?? '').trim()
  if (!TronWeb.isAddress(a)) return undefined
  return a.startsWith('T') ? a : TronWeb.address.fromHex(a)
}

export interface ImportItem {
  /** set = update this saved contact (name / note / tags only; its network is kept) */
  id?: string
  label: string
  address: string
  network: Contact['network']
  note: string
  tags: string[]
}

/**
 * ADR 0032: apply rows the user ticked. Re-validates everything (the renderer is not trusted) and writes once.
 * Updates keep the saved contact's network; new rows must not clash with a saved address on an overlapping network.
 */
export function applyContactItems(items: ImportItem[]): { added: number; updated: number; skipped: number } {
  const list = load()
  let added = 0
  let updated = 0
  let skipped = 0
  for (const it of items) {
    const address = normalizeAddress(it.address)
    const label = String(it.label ?? '').trim()
    const tags = normalizeTags(it.tags)
    const note = String(it.note ?? '').trim()
    if (!address || !label || label.length > 40 || note.length > MAX_NOTE || tagProblem(tags)) {
      skipped++
      continue
    }
    const network = NETWORK_VALUES.includes(it.network) ? it.network : 'any'
    if (it.id) {
      const at = list.findIndex((c) => c.id === it.id && c.address === address)
      if (at < 0) {
        skipped++
        continue
      }
      list[at] = { ...list[at], label, note, tags }
      updated++
      continue
    }
    if (list.some((c) => c.address === address && (c.network === network || c.network === 'any' || network === 'any'))) {
      skipped++
      continue
    }
    list.push({ id: newId(), label, address, network, note, tags })
    noteSeen(address, network)
    added++
  }
  if (added || updated) persist()
  return { added, updated, skipped }
}
