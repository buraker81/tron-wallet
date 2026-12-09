import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { rmTemp } from './tmp'
import { createCipheriv, randomBytes, scryptSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as vault from '../src/main/vault'

const dir = mkdtempSync(join(tmpdir(), 'vault-v2-'))
const path = join(dir, 'vault.json')
const PW = 'correct horse battery'
const ADDR = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'

vault.initVault(() => path, () => {})
afterAll(() => rmTemp(dir))
beforeEach(() => {
  vault.lock()
  vault._resetFailures()
  rmSync(path, { force: true })
})

/** A vault file exactly as the old code wrote it: version 1, no AAD. */
function writeV1(): void {
  const salt = randomBytes(16)
  const kdf = { name: 'scrypt', N: 2 ** 17, r: 8, p: 1, salt: salt.toString('hex') }
  const key = scryptSync(PW, salt, 32, { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 })
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const data = { mnemonics: [], keys: [{ id: 1, label: 'old', address: ADDR, source: 'watch', createdAt: 1 }] }
  const ct = Buffer.concat([c.update(JSON.stringify(data), 'utf8'), c.final()])
  writeFileSync(
    path,
    JSON.stringify({ version: 1, kdf, cipher: 'aes-256-gcm', iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), data: ct.toString('base64') })
  )
}

describe('vault format v2', () => {
  it('creates v2 with mode 0600 and unlocks again', async () => {
    await vault.create(PW)
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(2)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600) // no unix modes on Windows
    vault.lock()
    await vault.unlock(PW)
    expect(vault.isUnlocked()).toBe(true)
  })

  it('v1 file still unlocks and is upgraded to v2 on the next save', async () => {
    writeV1()
    await vault.unlock(PW)
    expect(vault.listVaultKeys().map((k) => k.label)).toEqual(['old'])
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(1)
    vault.renameKey(1, 'renamed')
    expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(2)
    vault.lock()
    await vault.unlock(PW)
    expect(vault.listVaultKeys()[0].label).toBe('renamed')
  })

  it('a v2 file whose header was altered does not open', async () => {
    await vault.create(PW)
    vault.lock()
    const f = JSON.parse(readFileSync(path, 'utf8'))
    f.version = 1 // downgrade: the AAD no longer matches
    writeFileSync(path, JSON.stringify(f))
    await expect(vault.unlock(PW)).rejects.toThrow('Wrong password')
  })
})

describe('failed password delay', () => {
  it('delay grows and is capped', () => {
    expect([0, 1, 2, 3, 10].map(vault.failDelayMs)).toEqual([0, 500, 1000, 2000, 30000])
  })

  it('blocks attempts right after a failure and resets on success', async () => {
    await vault.create(PW)
    vault.lock()
    await expect(vault.unlock('wrong password 1')).rejects.toThrow('Wrong password')
    await expect(vault.unlock(PW)).rejects.toThrow(/Too many failed attempts/)
    vault._resetFailures()
    await vault.unlock(PW)
    expect(vault.isUnlocked()).toBe(true)
  })
})
