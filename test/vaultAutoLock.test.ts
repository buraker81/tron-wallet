import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as vault from '../src/main/vault'

const dir = mkdtempSync(join(tmpdir(), 'vault-autolock-'))
const path = join(dir, 'vault.json')
const PW = 'correct horse battery'

vault.initVault(() => path, () => {})
afterAll(() => rmSync(dir, { recursive: true, force: true }))
beforeEach(() => {
  vault.lock()
  vault._resetFailures()
  rmSync(path, { force: true })
})

// scrypt N=2^17 per create / unlock: slow on a loaded machine
describe('vault auto-lock setting', { timeout: 60_000 }, () => {
  it('defaults to 90 min, is stored encrypted and survives a lock / unlock', async () => {
    await vault.create(PW)
    expect(vault.status().autoLockMinutes).toBe(90)
    expect(vault.setAutoLock(15).autoLockMinutes).toBe(15)
    vault.lock()
    // locked: the stored value can't be read, the default shows
    expect(vault.status().autoLockMinutes).toBe(90)
    await vault.unlock(PW)
    expect(vault.status().autoLockMinutes).toBe(15)
  })

  it('rejects values outside the choices and needs an unlocked vault', async () => {
    await vault.create(PW)
    expect(() => vault.setAutoLock(7)).toThrow(/must be one of/)
    expect(() => vault.setAutoLock(100000)).toThrow(/must be one of/)
    vault.lock()
    expect(() => vault.setAutoLock(30)).toThrow(/locked/)
  })
})
