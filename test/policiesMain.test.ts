import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TronWeb } from 'tronweb'

const dir = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule('node:fs')
  const { tmpdir } = process.getBuiltinModule('node:os')
  const { join } = process.getBuiltinModule('node:path')
  const d = mkdtempSync(join(tmpdir(), 'policies-main-'))
  process.env.KEYS_FILE = join(d, 'keys.json')
  process.env.VAULT_FILE = join(d, 'vault.json')
  process.env.CONTACTS_FILE = join(d, 'contacts.json')
  process.env.TOKENS_FILE = join(d, 'tokens.json')
  process.env.CACHE_FILE = join(d, 'cache.sqlite')
  return d as string
})

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => dir }, BrowserWindow: { getFocusedWindow: () => null }, dialog: {} }))

import * as vault from '../src/main/vault'
import * as policies from '../src/main/policies'
import { _resetSpendMemory } from '../src/main/sentTxs'
import { getNetwork } from '../src/main/client'

const PW = 'correct horse battery'
const PK = '01'.repeat(32)
const ME = TronWeb.address.fromPrivateKey(PK) as string
const OTHER = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const hex = (a: string) => TronWeb.address.toHex(a)
const trxTx = (amount: number, to = OTHER) => ({
  txID: 'ab'.repeat(32),
  raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: hex(ME), to_address: hex(to), amount } } }] }
})
const empty = () => ({ perTxMax: {}, dailyMax: {}, confirmAbove: {}, allowlistOnly: false, newRecipientHours: 0, coolDownHours: 24 })

vault.initVault(() => process.env.VAULT_FILE!, () => {})
beforeAll(() => {
  writeFileSync(process.env.KEYS_FILE!, JSON.stringify([{ id: 1, address: ME, privateKey: PK }]))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('spending policies in main', { timeout: 60_000 }, () => {
  it('no vault, no policy: everything passes', () => {
    expect(policies.checkTx(trxTx(1e12))).toEqual({ active: false, block: [], confirm: [] })
  })

  it('a saved policy blocks a tx, counts broadcasts and survives lock / unlock', async () => {
    await vault.create(PW)
    await expect(policies.policySave(ME, { ...empty(), dailyMax: { TRX: '100' } }, 'wrong password')).rejects.toThrow(/Wrong password/)
    vault._resetFailures() // the wrong password above starts a delay
    const s = await policies.policySave(ME, { ...empty(), dailyMax: { TRX: '100' } }, PW)
    expect(s.state.current.dailyMax.TRX).toBe('100')
    expect(s.state.pending).toBeUndefined()

    expect(policies.checkTx(trxTx(90_000_000)).block).toEqual([])
    policies.recordTxSpend(trxTx(90_000_000))
    const v = policies.checkTx(trxTx(20_000_000))
    expect(v.active).toBe(true)
    expect(v.block.map((r) => r.rule)).toEqual(['daily'])
    await expect(policies.enforceTx(trxTx(20_000_000))).rejects.toThrow(/Spending policy blocks/)
    expect(policies.policyStatus(ME).spent24h).toEqual([{ unit: 'TRX', symbol: 'TRX', decimals: 6, raw: '90000000' }])

    vault.lock()
    await vault.unlock(PW)
    expect(policies.checkTx(trxTx(20_000_000)).block).toHaveLength(1)
  })

  it('loosening is scheduled, the old limit stays, cancel needs no password', async () => {
    const s = await policies.policySave(ME, { ...empty(), dailyMax: { TRX: '1000' } }, PW)
    expect(s.state.current.dailyMax.TRX).toBe('100')
    expect(s.state.pending?.next.dailyMax.TRX).toBe('1000')
    expect(policies.checkTx(trxTx(20_000_000)).block).toHaveLength(1)
    const c = policies.policyCancelPending(ME)
    expect(c.state.pending).toBeUndefined()
    expect(c.state.current.dailyMax.TRX).toBe('100')
  })

  it('a locked vault with an active policy refuses to sign; other accounts are not affected', () => {
    expect(existsSync(join(dir, 'policies-hint.json'))).toBe(true)
    vault.lock()
    expect(() => policies.checkTx(trxTx(1))).toThrow(/unlock the vault/)
    const stranger = { ...trxTx(1), raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: hex(OTHER), to_address: hex(ME), amount: 1 } } }] } }
    expect(policies.checkTx(stranger).active).toBe(false)
  })

  it('only signable accounts can have a policy, and the network is part of the key', async () => {
    await vault.unlock(PW)
    await expect(policies.policySave(OTHER, empty(), PW)).rejects.toThrow(/can sign/)
    expect(policies.policyStatus(ME).network).toBe(getNetwork())
    _resetSpendMemory()
  })
})

describe('new-contact age comes from the encrypted vault', { timeout: 60_000 }, () => {
  it('records the first sighting once, per network, and survives a lock / unlock', async () => {
    if (!vault.status().unlocked) await vault.unlock(PW)
    const a = 'TNPeeaaFB7K9cmo4uQpcU32zGK8G1NYqeL'
    const t1 = vault.contactSeen('shasta', a, 1_000_000)!
    expect(vault.contactSeen('shasta', a, 9_000_000)).toBe(t1)
    expect(vault.contactSeen('nile', a, 5_000_000)).toBe(5_000_000)
    vault.lock()
    expect(vault.contactSeen('shasta', a)).toBeUndefined()
    await vault.unlock(PW)
    expect(vault.contactSeen('shasta', a)).toBe(t1)
  })
})
