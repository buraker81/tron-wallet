/** Account groups in the encrypted backup (ADR 0046 + 0023). Each "machine" is a fresh module graph with its own files. */
import { afterAll, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'backup-groups-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const VPW = 'vault password 1'
const BPW = 'backup password long'
const PK = '0123456789abcdef'.repeat(4)

let n = 0
async function machine(withKey = false) {
  const dir = join(root, `m${++n}`)
  mkdirSync(dir)
  for (const [k, f] of Object.entries({ KEYS_FILE: 'keys.json', CONTACTS_FILE: 'contacts.json', GROUPS_FILE: 'groups.json' })) process.env[k] = join(dir, f)
  vi.resetModules()
  const vault = await import('../src/main/vault')
  vault.initVault(() => join(dir, 'vault.json'), () => {})
  await vault.create(VPW)
  if (withKey) vault.importPrivateKey('imp', PK)
  return { vault, core: await import('../src/main/backupCore'), groups: await import('../src/main/groups'), key: await import('../src/main/key') }
}

describe('account groups in backups', { timeout: 120_000 }, () => {
  it('round trip: a restored key gets its group back; existing groups are kept', async () => {
    const a = await machine(true)
    const id = a.vault.listVaultKeys()[0].id
    a.groups.setKeyGroup(id, 'savings')
    const b = await a.core.buildBackup({ mnemonicIds: [], keyIds: [id], contacts: false, groups: true }, VPW, BPW)
    expect(b.sections).toEqual({ groups: 1 })

    const z = await machine()
    expect((await z.core.previewBackup(b.text, BPW)).sections?.groups).toEqual({ total: 1, existing: 0 })
    const r = await z.core.restoreBackup(b.text, BPW, VPW)
    expect(r.sections).toEqual({ groups: 1 })
    expect(z.key.listKeys().find((k) => k.label === 'imp')?.group).toBe('savings')

    // a machine where the key already has another group keeps it
    const y = await machine(true)
    y.groups.setKeyGroup(y.vault.listVaultKeys()[0].id, 'daily')
    const r2 = await y.core.restoreBackup(b.text, BPW, VPW)
    expect(r2.sections).toEqual({ groups: 0 })
    expect(y.key.listKeys().find((k) => k.label === 'imp')?.group).toBe('daily')
  })

  it('an invalid group entry rejects the restore', async () => {
    const a = await machine(true)
    expect(() => a.groups.importGroups([{ address: 'not-an-address', group: 'x' }], false)).toThrow(/invalid account group/)
    expect(() => a.groups.importGroups([{ address: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy', group: '' }], false)).toThrow(/invalid account group/)
  })
})
