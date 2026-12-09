import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backupMetaPath, lastBackupExport, recordBackupExport } from '../src/main/backupMeta'

const dir = mkdtempSync(join(tmpdir(), 'backupmeta-'))
const vaultFile = join(dir, 'vault.json')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('backup metadata', () => {
  it('no file means never', () => {
    expect(lastBackupExport(vaultFile)).toBeNull()
  })

  it('records the export time next to the vault, with no secret in it', () => {
    recordBackupExport(vaultFile, 1_700_000_000_000)
    expect(backupMetaPath(vaultFile)).toBe(join(dir, 'backup-meta.json'))
    expect(lastBackupExport(vaultFile)).toBe(1_700_000_000_000)
    expect(JSON.parse(readFileSync(backupMetaPath(vaultFile), 'utf8'))).toEqual({ lastExportAt: 1_700_000_000_000 })
  })

  it('a later export replaces the time', () => {
    recordBackupExport(vaultFile, 1_800_000_000_000)
    expect(lastBackupExport(vaultFile)).toBe(1_800_000_000_000)
  })

  it('damaged or odd content reads as never', () => {
    for (const text of ['{', '[]', '{"lastExportAt":"x"}', '{"lastExportAt":-5}']) {
      writeFileSync(backupMetaPath(vaultFile), text)
      expect(lastBackupExport(vaultFile)).toBeNull()
    }
  })
})
