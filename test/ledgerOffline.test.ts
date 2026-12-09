import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Trx, TronWeb, utils } from 'tronweb'

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() }, dialog: {}, BrowserWindow: { getAllWindows: () => [] } }))

const dir = mkdtempSync(join(tmpdir(), 'ledger-offline-'))
process.env.KEYS_FILE = join(dir, 'keys.json')
process.env.NODES_FILE = join(dir, 'nodes.json')
process.env.TOKENS_FILE = join(dir, 'tokens.json')
const PK = '1'.repeat(64)
const PK_OTHER = '2'.repeat(64)
const ADDR = TronWeb.address.fromPrivateKey(PK) as string
const crypto = (utils as any).crypto

import * as vault from '../src/main/vault'
import { setLedgerFactory, type LedgerDevice } from '../src/main/ledger'
import { setOfflineFlag } from '../src/main/offlineGuard'
import { signTx } from '../src/main/multisig'
import { signMessage } from '../src/main/messages'

function unsignedTx() {
  const a = TronWeb.address.toHex(ADDR)
  const raw: any = {
    contract: [{ parameter: { value: { amount: 1000, owner_address: a, to_address: a }, type_url: 'type.googleapis.com/protocol.TransferContract' }, type: 'TransferContract' }],
    ref_block_bytes: 'f594',
    ref_block_hash: '704dda506d59dceb',
    expiration: Date.now() + 3_600_000,
    timestamp: Date.now()
  }
  const pb = (utils as any).transaction.txJsonToPb({ raw_data: raw })
  return {
    txID: (utils as any).transaction.txPbToTxID(pb).replace(/^0x/, ''),
    raw_data: raw,
    raw_data_hex: (utils as any).transaction.txPbToRawDataHex(pb).replace(/^0x/, '')
  }
}

function device(pk: string, calls: string[]): LedgerDevice {
  const sign = (txID: string) => crypto.signTransaction(pk, { txID, raw_data: {} }).signature[0] as string
  return {
    getAddress: async () => ({ address: TronWeb.address.fromPrivateKey(pk) as string, publicKey: '' }),
    getConfig: async () => ({ version: '0.5.2', allowData: true, allowContract: true, signByHash: true, truncateAddress: false }),
    signTransaction: async (_p, hex) => {
      calls.push('tx')
      return sign((await import('node:crypto')).createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex'))
    },
    signTransactionHash: async (_p, h) => (calls.push('hash'), sign(h)),
    signPersonalMessage: async (_p, hex) => (calls.push('msg'), Trx.signMessageV2(Buffer.from(hex, 'hex').toString('utf8'), pk).replace(/^0x/, '')),
    close: async () => {}
  }
}

let ledgerId: number
beforeAll(async () => {
  writeFileSync(process.env.KEYS_FILE!, '[]')
  vault.initVault(() => join(dir, 'vault.json'), () => {})
  await vault.create('correct horse battery')
  ledgerId = (vault.addLedger('ledger 0', ADDR, "44'/195'/0'/0/0", 0) as any).id
})
afterAll(() => {
  setOfflineFlag(false)
  setLedgerFactory()
  rmSync(dir, { recursive: true, force: true })
})

describe('ledger key offline (signLocal)', () => {
  it('signs on the device in offline mode and the signer recovers to the ledger address', async () => {
    setOfflineFlag(true)
    const calls: string[] = []
    setLedgerFactory(async () => device(PK, calls))
    const r = await signTx(JSON.stringify(unsignedTx()), [ledgerId])
    expect(calls).toEqual(['tx'])
    const out = JSON.parse(r.json)
    expect(out.signature).toHaveLength(1)
    expect(TronWeb.address.fromHex(crypto.ecRecover(out.txID, out.signature[0]))).toBe(ADDR)
    expect(r.summary.approved).toEqual([ADDR])
    // signing again skips the key that already signed
    const again = await signTx(r.json, [ledgerId])
    expect(JSON.parse(again.json).signature).toHaveLength(1)
    expect(calls).toEqual(['tx'])
  })

  it('refuses a device that holds another key', async () => {
    setOfflineFlag(true)
    setLedgerFactory(async () => device(PK_OTHER, []))
    await expect(signTx(JSON.stringify(unsignedTx()), [ledgerId])).rejects.toThrow(/wrong device, seed or passphrase/)
  })

  it('refuses a tampered tx before reaching the device', async () => {
    setOfflineFlag(true)
    const calls: string[] = []
    setLedgerFactory(async () => device(PK, calls))
    const tx = { ...unsignedTx(), txID: 'ab'.repeat(32) }
    await expect(signTx(JSON.stringify(tx), [ledgerId])).rejects.toThrow()
    expect(calls).toEqual([])
  })
})

describe('signMessage with a ledger key', () => {
  it('returns the same JSON shape as key signing, verified by TronWeb', async () => {
    const calls: string[] = []
    setLedgerFactory(async () => device(PK, calls))
    const r = await signMessage(ledgerId, 'hello ledger')
    expect(calls).toEqual(['msg'])
    expect(Object.keys(r).sort()).toEqual(['address', 'message', 'signature', 'standard'])
    expect(r).toEqual({ address: ADDR, message: 'hello ledger', signature: Trx.signMessageV2('hello ledger', PK), standard: 'TIP-191' })
  })
  it('rejects a mismatching device signature', async () => {
    setLedgerFactory(async () => device(PK_OTHER, []))
    await expect(signMessage(ledgerId, 'hello ledger')).rejects.toThrow(/does not verify/)
  })
})
