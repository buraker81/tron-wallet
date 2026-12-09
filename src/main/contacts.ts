/**
 * Address book: contacts.json next to keys.json (override with CONTACTS_FILE), git-ignored.
 * { "contacts": [ { id, label, address, network: 'shasta' | 'nile' | 'mainnet' | 'any', note } ] }
 */
import { existsSync, readFileSync } from 'node:fs'
import { writePrivate } from './files'
import { dirname, join } from 'node:path'
import { TronWeb } from 'tronweb'
import { keysPath } from './key'
import { getNetwork } from './client'
import type { Contact, ContactInput, ContactState, NetworkId } from '../shared/types'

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
      note: String(c.note ?? '')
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
  const contact: Contact = { id: input.id ?? newId(), label, address, network, note: String(input.note ?? '').trim() }
  const at = list.findIndex((c) => c.id === contact.id)
  if (at >= 0) list[at] = contact
  else list.push(contact)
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
    else add.push({ id: newId(), label, address, network, note: String(c.note ?? '').trim() })
  }
  if (apply && add.length) {
    list.push(...add)
    persist()
  }
  return { total: incoming.length, existing }
}
