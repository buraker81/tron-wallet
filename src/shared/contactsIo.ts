/**
 * Contacts import / export (ADR 0032), pure: CSV + JSON parse and serialize, row validation, diff against the existing
 * address book, lookalike detection. File access and the final apply live in main/contactsIo.ts.
 */
import { csvCell } from './csvGuard'
import { DEFAULT_ANOMALY_PARAMS, isLookalike } from './anomaly'

export type ContactNetwork = 'shasta' | 'nile' | 'mainnet' | 'any'
const NETWORKS: string[] = ['shasta', 'nile', 'mainnet', 'any']

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024
export const MAX_IMPORT_ROWS = 5000
export const MAX_NAME = 40
export const MAX_NOTE = 200
export const MAX_TAGS = 8
export const MAX_TAG_LEN = 24

/** A contact as read from a file, before validation. */
export interface RawContact {
  address: string
  name: string
  note: string
  tags: string[]
  network?: string
}

export interface ExistingContact {
  id: string
  label: string
  address: string
  network: ContactNetwork
  note: string
  tags?: string[]
}

export type ImportStatus = 'new' | 'changed' | 'identical' | 'invalid' | 'lookalike'

export interface ImportRow {
  /** position in the file (0-based, data rows), the handle the UI ticks */
  index: number
  status: ImportStatus
  address: string
  name: string
  note: string
  tags: string[]
  network: ContactNetwork
  /** why the row is invalid */
  error?: string
  /** `changed` / `identical`: the saved contact this row matches */
  existing?: { id: string; label: string; note: string; tags: string[]; network: ContactNetwork }
  /** `lookalike`: the known address this one resembles */
  lookalikeOf?: { address: string; label: string }
}

export interface ImportPreview {
  /** file name only (the path stays in main) */
  name: string
  rows: ImportRow[]
}

export interface ImportResult {
  added: number
  updated: number
  skipped: number
}

export const normalizeTags = (tags: unknown): string[] => {
  const list = Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(/[;,]/) : []
  const out: string[] = []
  for (const t of list) {
    const s = String(t).trim().toLowerCase()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/** Why a tag list is not acceptable (undefined = fine). */
export function tagProblem(tags: string[]): string | undefined {
  if (tags.length > MAX_TAGS) return `too many tags (max ${MAX_TAGS})`
  const bad = tags.find((t) => t.length > MAX_TAG_LEN || /[,;]/.test(t))
  return bad ? `tag "${bad.slice(0, 30)}" is too long or has a separator` : undefined
}

// ---------- CSV ----------

/** RFC 4180 parser: quoted fields, doubled quotes, newlines inside quotes, BOM, CRLF / LF. Blank lines are skipped. */
export function parseCsv(text: string): string[][] {
  const s = text.replace(/^﻿/, '')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let any = false
  const endCell = () => {
    row.push(cell)
    cell = ''
  }
  const endRow = () => {
    endCell()
    if (any || row.some((c) => c !== '')) rows.push(row)
    row = []
    any = false
  }
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cell += '"'
          i++
        } else quoted = false
      } else cell += ch
      continue
    }
    if (ch === '"' && cell === '') {
      quoted = true
      any = true
    } else if (ch === ',') {
      endCell()
      any = true
    } else if (ch === '\r') {
      if (s[i + 1] === '\n') i++
      endRow()
    } else if (ch === '\n') endRow()
    else cell += ch
  }
  if (quoted) throw new Error('CSV has an unterminated quoted field')
  if (cell !== '' || row.length || any) endRow()
  return rows
}

/** Undo the spreadsheet formula guard of `csvCell` (a leading ' before = + - @). */
const unguard = (s: string): string => (/^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s)

const HEADER_ALIASES: Record<string, keyof RawContact> = {
  address: 'address',
  name: 'name',
  label: 'name',
  note: 'note',
  notes: 'note',
  tags: 'tags',
  tag: 'tags',
  network: 'network'
}

export function parseContactsCsv(text: string): RawContact[] {
  const rows = parseCsv(text)
  if (!rows.length) throw new Error('The CSV file is empty')
  const header = rows[0].map((h) => h.trim().toLowerCase())
  const col: Partial<Record<keyof RawContact, number>> = {}
  header.forEach((h, i) => {
    const key = HEADER_ALIASES[h]
    if (key && col[key] === undefined) col[key] = i
  })
  if (col.address === undefined || col.name === undefined) throw new Error('CSV header must contain address and name (address,name,note,tags)')
  const cell = (r: string[], k: keyof RawContact): string => (col[k] === undefined ? '' : unguard((r[col[k]!] ?? '').trim()))
  return rows.slice(1).map((r) => ({
    address: cell(r, 'address'),
    name: cell(r, 'name'),
    note: cell(r, 'note'),
    tags: normalizeTags(cell(r, 'tags')),
    network: cell(r, 'network') || undefined
  }))
}

// ---------- JSON ----------

export function parseContactsJson(text: string): RawContact[] {
  let data: any
  try {
    data = JSON.parse(text.replace(/^﻿/, ''))
  } catch (e: any) {
    throw new Error(`Not valid JSON: ${e.message}`)
  }
  const list = Array.isArray(data) ? data : data?.contacts
  if (!Array.isArray(list)) throw new Error('JSON must be an array of contacts or { "contacts": [...] }')
  return list.map((c: any) => ({
    address: String(c?.address ?? '').trim(),
    name: String(c?.name ?? c?.label ?? '').trim(),
    note: String(c?.note ?? '').trim(),
    tags: normalizeTags(c?.tags),
    network: c?.network === undefined ? undefined : String(c.network)
  }))
}

/** CSV or JSON, detected from the first character. */
export function parseContactsFile(text: string): RawContact[] {
  if (text.length > MAX_IMPORT_BYTES) throw new Error('File is too large for a contacts import')
  const first = text.replace(/^﻿/, '').trimStart()[0]
  const rows = first === '{' || first === '[' ? parseContactsJson(text) : parseContactsCsv(text)
  if (rows.length > MAX_IMPORT_ROWS) throw new Error(`Too many rows (max ${MAX_IMPORT_ROWS})`)
  return rows
}

// ---------- serialize ----------

export function contactsToCsv(contacts: ExistingContact[]): string {
  const lines = [['address', 'name', 'note', 'tags'].join(',')]
  for (const c of contacts) lines.push([c.address, c.label, c.note, (c.tags ?? []).join(';')].map(csvCell).join(','))
  return lines.join('\r\n') + '\r\n'
}

export function contactsToJson(contacts: ExistingContact[]): string {
  return JSON.stringify(
    { version: 1, contacts: contacts.map((c) => ({ address: c.address, name: c.label, note: c.note, tags: c.tags ?? [], network: c.network })) },
    null,
    2
  )
}

// ---------- diff ----------

export interface DiffOptions {
  /** base58check validation; returns the T... form or undefined (main passes TronWeb) */
  normalizeAddress: (raw: string) => string | undefined
  /** other addresses worth protecting from lookalikes (own keys), besides the saved contacts */
  known?: { address: string; label: string }[]
  prefix?: number
  suffix?: number
}

const sameTags = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n')
const overlaps = (a: string, b: string) => a === b || a === 'any' || b === 'any'

/** Validate every row and classify it against the saved contacts (nothing is applied here). */
export function diffContacts(raw: RawContact[], existing: ExistingContact[], opts: DiffOptions): ImportRow[] {
  const prefix = opts.prefix ?? DEFAULT_ANOMALY_PARAMS.poisonPrefix
  const suffix = opts.suffix ?? DEFAULT_ANOMALY_PARAMS.poisonSuffix
  const refs = [...existing.map((c) => ({ address: c.address, label: c.label })), ...(opts.known ?? [])]
  const seen: { address: string; network: string }[] = []
  return raw.map((r, index): ImportRow => {
    const network = (r.network !== undefined && NETWORKS.includes(r.network) ? r.network : 'any') as ContactNetwork
    const base: ImportRow = { index, status: 'invalid', address: r.address, name: r.name, note: r.note, tags: r.tags, network }
    const fail = (error: string): ImportRow => ({ ...base, error })
    const address = opts.normalizeAddress(r.address)
    if (!address) return fail(`not a valid TRON address: ${r.address.slice(0, 50) || '(empty)'}`)
    base.address = address
    if (!r.name) return fail('name is empty')
    if (r.name.length > MAX_NAME) return fail(`name is longer than ${MAX_NAME} characters`)
    if (r.note.length > MAX_NOTE) return fail(`note is longer than ${MAX_NOTE} characters`)
    const tp = tagProblem(r.tags)
    if (tp) return fail(tp)
    if (r.network !== undefined && !NETWORKS.includes(r.network)) return fail(`unknown network: ${r.network.slice(0, 20)}`)
    if (seen.some((s) => s.address === address && overlaps(s.network, network))) return fail('duplicate address in this file')
    seen.push({ address, network })

    const match = existing.find((c) => c.address === address && overlaps(c.network, network))
    if (match) {
      const tags = match.tags ?? []
      const info = { id: match.id, label: match.label, note: match.note, tags, network: match.network }
      const same = match.label === r.name && match.note === r.note && sameTags(tags, r.tags)
      return { ...base, network: match.network, status: same ? 'identical' : 'changed', existing: info }
    }
    const like = refs.find((k) => isLookalike(address, k.address, prefix, suffix))
    if (like) return { ...base, status: 'lookalike', lookalikeOf: like }
    return { ...base, status: 'new' }
  })
}

/** Rows ticked by default: new and changed. Lookalikes are never pre-ticked. */
export const defaultTicked = (rows: ImportRow[]): number[] => rows.filter((r) => r.status === 'new' || r.status === 'changed').map((r) => r.index)

/** Rows the user may tick at all */
export const selectable = (r: ImportRow): boolean => r.status === 'new' || r.status === 'changed' || r.status === 'lookalike'

export const countByStatus = (rows: ImportRow[]): Record<ImportStatus, number> => {
  const out: Record<ImportStatus, number> = { new: 0, changed: 0, identical: 0, invalid: 0, lookalike: 0 }
  for (const r of rows) out[r.status]++
  return out
}
