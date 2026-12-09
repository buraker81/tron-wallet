/**
 * Time of the last backup export (ADR 0029). Plain `backup-meta.json` next to vault.json: `{ lastExportAt }`.
 * No secret in it, no Electron import, so it is unit-testable. Restores do not count; a missing or unreadable file
 * means "never".
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writePrivate } from './files'

export const backupMetaPath = (vaultFile: string): string => join(dirname(vaultFile), 'backup-meta.json')

export function recordBackupExport(vaultFile: string, at: number = Date.now()): void {
  writePrivate(backupMetaPath(vaultFile), JSON.stringify({ lastExportAt: at }))
}

export function lastBackupExport(vaultFile: string): number | null {
  const p = backupMetaPath(vaultFile)
  if (!existsSync(p)) return null
  try {
    const t = JSON.parse(readFileSync(p, 'utf8'))?.lastExportAt
    return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : null
  } catch {
    return null
  }
}
