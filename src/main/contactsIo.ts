/** Contacts import / export dialogs (main only). A renderer-supplied path is never read or written (ADR 0032, 0023). */
import { BrowserWindow, dialog } from 'electron'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { writePrivate } from './files'
import { listKeys } from './key'
import { applyContactItems, listContacts, normalizeAddress, type ImportItem } from './contacts'
import {
  MAX_IMPORT_BYTES,
  contactsToCsv,
  contactsToJson,
  diffContacts,
  parseContactsFile,
  selectable,
  type ImportPreview,
  type ImportResult,
  type ImportRow
} from '../shared/contactsIo'
import type { ContactState } from '../shared/types'

let picked: string | undefined // chosen by the open dialog, valid for this session only

const parent = () => BrowserWindow.getFocusedWindow() ?? undefined

export async function contactsExport(format: 'csv' | 'json'): Promise<{ path: string; count: number } | undefined> {
  if (format !== 'csv' && format !== 'json') throw new Error('Unknown export format')
  const { contacts } = listContacts()
  if (!contacts.length) throw new Error('There are no contacts to export')
  const opts = { defaultPath: `tron-wallet-contacts-${new Date().toISOString().slice(0, 10)}.${format}`, filters: [{ name: format.toUpperCase(), extensions: [format] }] }
  const win = parent()
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (r.canceled || !r.filePath) return undefined
  writePrivate(r.filePath, format === 'csv' ? contactsToCsv(contacts) : contactsToJson(contacts))
  return { path: r.filePath, count: contacts.length }
}

/** Read the picked file and diff it against the current address book (own keys count for the lookalike check). */
function previewPicked(): { name: string; rows: ImportRow[] } {
  if (!picked) throw new Error('Choose a contacts file first')
  const text = readFileSync(picked, 'utf8')
  let known: { address: string; label: string }[] = []
  try {
    known = listKeys().map((k) => ({ address: k.address, label: `#${k.id}${k.label ? ' ' + k.label : ''}` }))
  } catch {
    // keys unreadable: contacts alone still protect
  }
  const rows = diffContacts(parseContactsFile(text), listContacts().contacts, { normalizeAddress, known })
  return { name: basename(picked), rows }
}

export async function contactsImportPick(): Promise<ImportPreview | undefined> {
  const opts = { properties: ['openFile' as const], filters: [{ name: 'Contacts (CSV, JSON)', extensions: ['csv', 'json', 'txt'] }] }
  const win = parent()
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (r.canceled || !r.filePaths[0]) return undefined
  if (statSync(r.filePaths[0]).size > MAX_IMPORT_BYTES) throw new Error('File is too large for a contacts import')
  picked = r.filePaths[0]
  try {
    return previewPicked()
  } catch (e) {
    picked = undefined
    throw e
  }
}

/** Only the ticked rows, only what is still new / changed / lookalike when the file is read again. Never deletes. */
export function contactsImportApply(indexes: number[]): { state: ContactState; result: ImportResult } {
  const { rows } = previewPicked()
  const want = new Set((Array.isArray(indexes) ? indexes : []).filter((i) => Number.isInteger(i)))
  const items: ImportItem[] = []
  let skipped = 0
  for (const row of rows) {
    if (!want.has(row.index)) continue
    if (!selectable(row)) {
      skipped++
      continue
    }
    items.push({ id: row.status === 'changed' ? row.existing?.id : undefined, label: row.name, address: row.address, network: row.network, note: row.note, tags: row.tags })
  }
  const r = applyContactItems(items)
  picked = undefined
  const gone = [...want].filter((i) => !rows.some((x) => x.index === i)).length
  return { state: listContacts(), result: { added: r.added, updated: r.updated, skipped: r.skipped + skipped + gone } }
}
