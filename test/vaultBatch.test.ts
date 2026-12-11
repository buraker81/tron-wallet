/** ADR 0049: many HD addresses in one vault call. */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TronWeb } from 'tronweb'
import { rmTemp } from './tmp'
import * as vault from '../src/main/vault'

const dir = mkdtempSync(join(tmpdir(), 'vault-batch-'))
const path = join(dir, 'vault.json')
const PW = 'correct horse battery'
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

vault.initVault(() => path, () => {})
afterAll(() => rmTemp(dir))
beforeEach(async () => {
  vault.lock()
  rmSync(path, { force: true })
  await vault.create(PW)
})

describe('deriveBatch', { timeout: 60_000 }, () => {
  it('derives the same addresses as TronWeb.fromMnemonic, with labels, group and one save', async () => {
    const [m] = vault.importMnemonic('seed', PHRASE, 'pass')
    const keys = await vault.deriveBatch(m.id, 25, 'drop', 'airdrop', 1)
    expect(keys).toHaveLength(25)
    expect(keys.map((k) => k.label).slice(0, 3)).toEqual(['drop 01', 'drop 02', 'drop 03'])
    expect(keys[24].label).toBe('drop 25')
    expect(keys.every((k) => k.group === 'airdrop' && k.source === 'hd' && !('privateKey' in k))).toBe(true)
    for (const i of [0, 1, 13, 24]) {
      const ref: any = TronWeb.fromMnemonic(PHRASE, `m/44'/195'/0'/0/${i}`, 'pass')
      expect(keys[i].address).toBe(ref.address)
      expect(keys[i].hd).toEqual({ mnemonicId: m.id, index: i, path: `m/44'/195'/0'/0/${i}` })
      expect(vault.getVaultKey(keys[i].id)?.privateKey?.toLowerCase()).toBe(ref.privateKey.replace(/^0x/, '').toLowerCase())
    }
    expect(vault.listMnemonics()[0].nextIndex).toBe(25)
    // persisted
    vault.lock()
    await vault.unlock(PW)
    expect(vault.listVaultKeys().filter((k) => k.group === 'airdrop')).toHaveLength(25)
  })

  it('continues the numbering and skips addresses already in the vault (index still used)', async () => {
    const [m] = vault.importMnemonic('seed', PHRASE)
    const ref2: any = TronWeb.fromMnemonic(PHRASE, `m/44'/195'/0'/0/2`)
    vault.importPrivateKey('already here', ref2.privateKey.replace(/^0x/, ''))
    const keys = await vault.deriveBatch(m.id, 4, 'drop', '', 8)
    expect(keys.map((k) => k.label)).toEqual(['drop 08', 'drop 09', 'drop 10', 'drop 11'])
    expect(keys.map((k) => k.hd?.index)).toEqual([0, 1, 3, 4])
    expect(keys.every((k) => k.group === undefined)).toBe(true)
    expect(vault.listMnemonics()[0].nextIndex).toBe(5)
  })

  it('rejects bad counts, empty prefix, unknown seed, a locked vault and a second batch at the same time', async () => {
    const [m] = vault.importMnemonic('seed', PHRASE)
    await expect(vault.deriveBatch(m.id, 0, 'x', '')).rejects.toThrow(/between 1 and 200/)
    await expect(vault.deriveBatch(m.id, 201, 'x', '')).rejects.toThrow(/between 1 and 200/)
    await expect(vault.deriveBatch(m.id, 1, '  ', '')).rejects.toThrow(/prefix is empty/)
    await expect(vault.deriveBatch('nope', 1, 'x', '')).rejects.toThrow(/Mnemonic not found/)
    const first = vault.deriveBatch(m.id, 40, 'x', '')
    await expect(vault.deriveBatch(m.id, 1, 'y', '')).rejects.toThrow(/Another batch/)
    await first
    vault.lock()
    await expect(vault.deriveBatch(m.id, 1, 'x', '')).rejects.toThrow()
  })

  it('a lock in the middle of a batch saves nothing', async () => {
    const [m] = vault.importMnemonic('seed', PHRASE)
    const run = vault.deriveBatch(m.id, 100, 'x', 'g')
    setImmediate(() => vault.lock())
    await expect(run).rejects.toThrow()
    await vault.unlock(PW)
    expect(vault.listVaultKeys()).toHaveLength(0)
    expect(vault.listMnemonics()[0].nextIndex).toBe(0)
  })

  it('renameKeys renames many keys at once', async () => {
    const [m] = vault.importMnemonic('seed', PHRASE)
    const keys = await vault.deriveBatch(m.id, 3, 'drop', 'g')
    vault.renameKeys(keys.map((k, i) => ({ id: k.id, label: ` new ${i} ` })))
    expect(vault.listVaultKeys().map((k) => k.label)).toEqual(['new 0', 'new 1', 'new 2'])
    expect(() => vault.renameKeys([{ id: 9999, label: 'x' }])).toThrow(/not found/)
  })
})
