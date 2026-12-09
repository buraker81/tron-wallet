/** Backup dialogs (main only). A renderer-supplied path is never read or written (ADR 0023, 0013). */
import { BrowserWindow, dialog } from 'electron'
import { readFileSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { writePrivate } from './files'
import { recordBackupExport } from './backupMeta'
import { status as vaultStatus } from './vault'
import { backupCounts, buildBackup, previewBackup, restoreBackup } from './backupCore'
import type { BackupPreview, BackupResult, BackupSelection, RestoreSelection } from '../shared/types'

const MAX_BYTES = 50 * 1024 * 1024
let picked: string | undefined // chosen by the open dialog, valid for this session only

const parent = () => BrowserWindow.getFocusedWindow() ?? undefined
const filters = [{ name: 'Wallet backup', extensions: ['json'] }]

export async function backupExport(sel: BackupSelection, vaultPassword: string, backupPassword: string) {
  const b = await buildBackup(sel, vaultPassword, backupPassword)
  const opts = { defaultPath: `tron-wallet-backup-${new Date().toISOString().slice(0, 10)}.json`, filters }
  const win = parent()
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (r.canceled || !r.filePath) return undefined
  writePrivate(r.filePath, b.text)
  try {
    recordBackupExport(vaultStatus().path) // the checkup reads this; a failure here must not hide a written backup
  } catch {
    /* metadata only */
  }
  return { path: r.filePath, seeds: b.seeds, keys: b.keys, contacts: b.contacts, sections: b.sections }
}

export async function backupPick(): Promise<{ name: string } | undefined> {
  const opts = { properties: ['openFile' as const], filters }
  const win = parent()
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (r.canceled || !r.filePaths[0]) return undefined
  if (statSync(r.filePaths[0]).size > MAX_BYTES) throw new Error('File is too large for a wallet backup')
  picked = r.filePaths[0]
  return { name: basename(picked) }
}

function pickedText(): string {
  if (!picked) throw new Error('Choose a backup file first')
  return readFileSync(picked, 'utf8')
}

export const backupPreview = (backupPassword: string): Promise<BackupPreview> => previewBackup(pickedText(), backupPassword)

export async function backupRestore(backupPassword: string, vaultPassword: string, sel?: RestoreSelection): Promise<BackupResult> {
  const r = await restoreBackup(pickedText(), backupPassword, vaultPassword, sel)
  picked = undefined
  return r
}

export { backupCounts }
