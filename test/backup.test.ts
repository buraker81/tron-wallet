import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { rmTemp } from './tmp'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TronWeb } from 'tronweb'

const dir = mkdtempSync(join(tmpdir(), 'backup-'))
process.env.CONTACTS_FILE = join(dir, 'contacts.json')
process.env.KEYS_FILE = join(dir, 'keys.json')

import * as vault from '../src/main/vault'
import * as contacts from '../src/main/contacts'
import { buildBackup, open, previewBackup, restoreBackup, seal } from '../src/main/backupCore'
import { writePrivate } from '../src/main/files'

const path = join(dir, 'vault.json')
const VPW = 'vault password 1'
const BPW = 'backup password long'
const PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PK = '0123456789abcdef'.repeat(4)
const WATCH = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'

vault.initVault(() => path, () => {})
afterAll(() => rmTemp(dir))

const clearContacts = () => contacts.listContacts().contacts.forEach((c) => contacts.deleteContact(c.id))

async function freshVault() {
  vault.lock()
  vault._resetFailures()
  rmSync(path, { force: true })
  await vault.create(VPW)
}

/** a vault with one seed (2 derived keys), an imported key, a watch-only entry and one contact */
async function populate() {
  await freshVault()
  vault.importMnemonic('main seed', PHRASE)
  const m = vault.listMnemonics()[0]
  vault.deriveNext(m.id, 2)
  vault.importPrivateKey('imp', PK)
  vault.addWatchOnly('watcher', WATCH)
  clearContacts()
  contacts.saveContact({ label: 'alice', address: WATCH, network: 'any', note: '' })
  return m
}

const selectAll = () => ({
  mnemonicIds: vault.listMnemonics().map((m) => m.id),
  keyIds: vault.listVaultKeys().filter((k) => !k.hd).map((k) => k.id),
  contacts: true
})

beforeEach(() => vault._resetFailures())

// scrypt N=2^17 per backup and vault op: seconds each on a loaded machine, beyond vitest's 5 s default
describe('backup file', { timeout: 60_000 }, () => {
  it('round trips seeds, keys, watch-only and contacts into an empty vault', async () => {
    await populate()
    const b = await buildBackup(selectAll(), VPW, BPW)
    expect(b).toMatchObject({ seeds: 1, keys: 2, contacts: 1 })
    expect(b.text).not.toContain(PHRASE)
    expect(b.text).not.toContain(PK)
    const file = join(dir, 'b.json')
    writePrivate(file, b.text)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600) // no unix modes on Windows

    await freshVault()
    clearContacts()
    const pv = await previewBackup(b.text, BPW)
    expect(pv.seeds).toEqual([{ name: 'main seed', words: 12, hasPassphrase: false, hdKeys: 2, exists: false }])
    expect(pv.keys.map((k) => k.source).sort()).toEqual(['hd', 'hd', 'imported', 'watch'])
    expect(vault.listVaultKeys()).toHaveLength(0) // preview wrote nothing
    expect(JSON.stringify(pv)).not.toContain(PK)

    const r = await restoreBackup(b.text, BPW, VPW)
    expect(r.seeds).toBe(1)
    expect(r.keys).toBe(4)
    expect(r.contacts).toBe(1)
    expect(contacts.listContacts().contacts.map((c) => c.label)).toEqual(['alice'])
    const keys = vault.listVaultKeys()
    expect(keys.map((k) => k.address)).toContain(TronWeb.address.fromPrivateKey(PK))
    const m = vault.listMnemonics()[0]
    expect(m.derived).toBe(2)
    expect(m.nextIndex).toBe(2)
    const hd = keys.find((k) => k.hd?.index === 0)!
    expect(hd.address).toBe((TronWeb.fromMnemonic(PHRASE, "m/44'/195'/0'/0/0") as any).address)
    expect(await vault.revealPrivateKey(keys.find((k) => k.source === 'imported')!.id, VPW)).toBe(PK)
  })

  it('skips entries that already exist and never overwrites', async () => {
    await populate()
    const b = await buildBackup(selectAll(), VPW, BPW)
    const before = vault.listVaultKeys().length
    const pv = await previewBackup(b.text, BPW)
    expect(pv.seeds[0].exists).toBe(true)
    expect(pv.keys.every((k) => k.exists)).toBe(true)
    expect(pv.contacts).toEqual({ total: 1, existing: 1 })
    const r = await restoreBackup(b.text, BPW, VPW)
    expect(r).toEqual({ seeds: 0, keys: 0, contacts: 0, skipped: 1 + 4 + 1 })
    expect(vault.listVaultKeys()).toHaveLength(before)
    expect(vault.listMnemonics()).toHaveLength(1)
  })

  it('attaches HD keys to the existing seed and keeps the larger next index', async () => {
    const m = await populate()
    const b = await buildBackup({ mnemonicIds: [m.id], keyIds: [], contacts: false }, VPW, BPW)
    vault.deriveNext(m.id, 3) // vault is ahead of the backup
    vault.deleteKey(vault.listVaultKeys().find((k) => k.hd?.index === 1)!.id)
    const r = await restoreBackup(b.text, BPW, VPW)
    expect(r.keys).toBe(1) // index 1 came back, 0 existed
    expect(vault.listMnemonics()[0].nextIndex).toBe(5)
  })

  it('wrong backup password is rejected and triggers the backoff', async () => {
    await populate()
    const b = await buildBackup(selectAll(), VPW, BPW)
    await expect(open(b.text, 'not the password!!')).rejects.toThrow('Wrong password')
    await expect(open(b.text, BPW)).rejects.toThrow(/Too many failed attempts/)
  })

  it('wrong vault password blocks the export and the restore', async () => {
    await populate()
    await expect(buildBackup(selectAll(), 'wrong vault pw', BPW)).rejects.toThrow('Wrong password')
    vault._resetFailures()
    const b = await buildBackup(selectAll(), VPW, BPW)
    await expect(restoreBackup(b.text, BPW, 'wrong vault pw')).rejects.toThrow('Wrong password')
  })

  it('backup password rules: length, differs from the vault password, something selected', async () => {
    await populate()
    await expect(buildBackup(selectAll(), VPW, 'short')).rejects.toThrow(/at least 12/)
    await expect(buildBackup(selectAll(), VPW, VPW + '12345')).resolves.toBeTruthy()
    const same = 'same password 123'
    await vault.changePassword(VPW, same)
    await expect(buildBackup(selectAll(), same, same)).rejects.toThrow(/differs/)
    await expect(buildBackup({ mnemonicIds: [], keyIds: [], contacts: false }, same, BPW)).rejects.toThrow(/Nothing selected/)
    await vault.changePassword(same, VPW)
  })

  it('a tampered header or ciphertext does not open', async () => {
    await populate()
    const { text } = await buildBackup(selectAll(), VPW, BPW)
    const f = JSON.parse(text)
    const tries: Record<string, (x: any) => void> = {
      version: (x) => (x.version = 2),
      salt: (x) => (x.kdf.salt = '00'.repeat(16)),
      weakKdf: (x) => (x.kdf.N = 1024),
      format: (x) => (x.format = 'other'),
      data: (x) => (x.data = Buffer.from('x' + Buffer.from(x.data, 'base64').toString('latin1').slice(1), 'latin1').toString('base64')),
      tag: (x) => (x.tag = '0'.repeat(32)),
      iv: (x) => (x.iv = '0'.repeat(24))
    }
    for (const [name, mutate] of Object.entries(tries)) {
      const g = JSON.parse(JSON.stringify(f))
      mutate(g)
      vault._resetFailures()
      await expect(open(JSON.stringify(g), BPW), name).rejects.toThrow()
    }
    vault._resetFailures()
    await expect(open('not json', BPW)).rejects.toThrow('Not a wallet backup file')
    // the untouched file still opens
    expect((await open(text, BPW)).mnemonics).toHaveLength(1)
  })

  it('rejects a backup whose private key does not match its address, and imports nothing', async () => {
    await populate()
    const data = await open((await buildBackup(selectAll(), VPW, BPW)).text, BPW)
    await freshVault()
    const imp = data.keys.find((k) => k.source === 'imported')!
    imp.address = WATCH // no longer the key's address
    const text = await seal(data, BPW)
    await expect(restoreBackup(text, BPW, VPW)).rejects.toThrow(/does not match/)
    expect(vault.listVaultKeys()).toHaveLength(0)
    expect(vault.listMnemonics()).toHaveLength(0)
  })

  it('rejects an HD key that does not re-derive from its seed', async () => {
    await populate()
    const data = await open((await buildBackup(selectAll(), VPW, BPW)).text, BPW)
    await freshVault()
    data.keys.find((k) => k.source === 'hd')!.hd!.index = 7
    await expect(restoreBackup(await seal(data, BPW), BPW, VPW)).rejects.toThrow(/does not match its seed/)
    expect(vault.listVaultKeys()).toHaveLength(0)
  })
})
