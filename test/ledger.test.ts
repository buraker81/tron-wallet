import { afterEach, describe, expect, it } from 'vitest'
import { Trx, TronWeb, utils } from 'tronweb'
import {
  deviceErrorMessage,
  ledgerPath,
  normalizeSignature,
  planSigning,
  shouldFallbackToHash,
  type LedgerConfig
} from '../src/shared/ledger'
import { setLedgerFactory, setPromptSink, signMessageOnDevice, signOnDevice, status, type LedgerDevice } from '../src/main/ledger'

const PK = '1'.repeat(64)
const PK_OTHER = '2'.repeat(64)
const ADDR = TronWeb.address.fromPrivateKey(PK) as string
const crypto = (utils as any).crypto

const CFG: LedgerConfig = { version: '0.5.2', allowData: true, allowContract: true, signByHash: true, truncateAddress: false }

function buildTx(opts: { type?: string; data?: string } = {}) {
  const a = TronWeb.address.toHex(ADDR)
  const type = opts.type ?? 'TransferContract'
  const raw: any = {
    contract: [{ parameter: { value: { amount: 1000, owner_address: a, to_address: a }, type_url: `type.googleapis.com/protocol.${type}` }, type }],
    ref_block_bytes: 'f594',
    ref_block_hash: '704dda506d59dceb',
    expiration: Date.now() + 60_000,
    timestamp: Date.now()
  }
  if (opts.data) raw.data = opts.data
  const pb = (utils as any).transaction.txJsonToPb({ raw_data: raw })
  const txID = (utils as any).transaction.txPbToTxID(pb).replace(/^0x/, '')
  const raw_data_hex = (utils as any).transaction.txPbToRawDataHex(pb).replace(/^0x/, '')
  return { txID, raw_data: raw, raw_data_hex }
}

/** Fake device: signs with a software key and records which APDU path was used. */
function fakeDevice(over: Partial<LedgerDevice> & { pk?: string; cfg?: LedgerConfig; v?: number; calls?: string[] } = {}) {
  const calls: string[] = over.calls ?? []
  const pk = over.pk ?? PK
  const sign = (txID: string) => {
    const sig = crypto.signTransaction(pk, { txID, raw_data: {} }).signature[0] as string
    return over.v === undefined ? sig : sig.slice(0, 128) + (parseInt(sig.slice(128), 16) - 27 + over.v).toString(16).padStart(2, '0')
  }
  const dev: LedgerDevice = {
    getAddress: async () => ({ address: TronWeb.address.fromPrivateKey(pk) as string, publicKey: '' }),
    getConfig: async () => over.cfg ?? CFG,
    signTransaction: async (_p, hex) => {
      calls.push('direct')
      const txID = (await import('node:crypto')).createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex')
      return sign(txID)
    },
    signTransactionHash: async (_p, h) => (calls.push('hash'), sign(h)),
    signPersonalMessage: async (_p, hex) => {
      calls.push('message')
      const sig = Trx.signMessageV2(Buffer.from(hex, 'hex').toString('utf8'), pk).replace(/^0x/, '')
      return over.v === undefined ? sig : sig.slice(0, 128) + (parseInt(sig.slice(128), 16) - 27 + over.v).toString(16).padStart(2, '0')
    },
    close: async () => {},
    ...over
  }
  return { dev, calls }
}

afterEach(() => {
  setLedgerFactory()
  setPromptSink(() => {})
})

describe('path and signature helpers', () => {
  it('builds the TRON path and rejects bad indexes', () => {
    expect(ledgerPath(0)).toBe("44'/195'/0'/0/0")
    expect(ledgerPath(7)).toBe("44'/195'/0'/0/7")
    expect(() => ledgerPath(-1)).toThrow()
    expect(() => ledgerPath(100)).toThrow()
    expect(() => ledgerPath(1.5)).toThrow()
  })

  it('normalises v to 27 / 28 (TronWeb convention) and rejects garbage', () => {
    const rs = 'ab'.repeat(64)
    expect(normalizeSignature(rs + '1b')).toBe(rs + '1b')
    expect(normalizeSignature(rs + '1C')).toBe(rs + '1c')
    expect(normalizeSignature(rs + '00')).toBe(rs + '1b')
    expect(normalizeSignature(rs + '01')).toBe(rs + '1c')
    expect(() => normalizeSignature(rs + '05')).toThrow()
    expect(() => normalizeSignature('abcd')).toThrow()
  })
})

describe('planSigning', () => {
  it('signs plain transfers directly', () => {
    expect(planSigning(buildTx(), { ...CFG, allowData: false, allowContract: false, signByHash: false })).toBe('direct')
  })
  it('needs allow-data for a memo, falls back to hash when enabled', () => {
    const tx = buildTx({ data: '6e6f7465' })
    expect(() => planSigning(tx, { ...CFG, allowData: false, signByHash: false })).toThrow(/allow data/)
    expect(planSigning(tx, { ...CFG, allowData: false, signByHash: true })).toBe('hash')
    expect(planSigning(tx, CFG)).toBe('direct')
  })
  it('needs allow-contract for contract calls', () => {
    const tx = buildTx({ type: 'TriggerSmartContract' })
    expect(() => planSigning(tx, { ...CFG, allowContract: false, signByHash: false })).toThrow(/allow contract/)
    expect(planSigning(tx, { ...CFG, allowContract: false })).toBe('hash')
  })
})

describe('device errors', () => {
  it('maps status words to plain messages', () => {
    expect(deviceErrorMessage({ statusCode: 0x6985 })).toMatch(/Rejected/)
    expect(deviceErrorMessage({ statusCode: 0x5515 })).toMatch(/locked/)
    expect(deviceErrorMessage({ statusCode: 0x6e00 })).toMatch(/not open/)
    expect(deviceErrorMessage({ statusCode: 0x6d00 })).toMatch(/not open/)
    expect(deviceErrorMessage({ statusCode: 0x6a80 })).toMatch(/could not read/)
    expect(deviceErrorMessage(new Error('No device found'))).toMatch(/No Ledger found/)
    expect(deviceErrorMessage(new Error('cannot write to hid device'))).toMatch(/Ledger Live/)
    expect(deviceErrorMessage({ statusCode: 0x1234, message: 'x' })).toMatch(/0x1234/)
  })
  it('detects when blind signing would help', () => {
    expect(shouldFallbackToHash({ statusCode: 0x6a80 })).toBe(true)
    expect(shouldFallbackToHash(new Error('Too many bytes to encode.'))).toBe(true)
    expect(shouldFallbackToHash({ statusCode: 0x6985 })).toBe(false)
  })
})

describe('signOnDevice with a fake device', () => {
  it('returns a signature that recovers to the address, via direct signing', async () => {
    const { dev, calls } = fakeDevice()
    setLedgerFactory(async () => dev)
    const tx = buildTx()
    const sig = await signOnDevice(tx, ADDR, ledgerPath(0))
    expect(sig).toHaveLength(130)
    expect(calls).toEqual(['direct'])
    expect(TronWeb.address.fromHex(crypto.ecRecover(tx.txID, sig))).toBe(ADDR)
  })

  it('accepts v = 0 / 1 from the device', async () => {
    const { dev } = fakeDevice({ v: 0 }) // raw recovery id (TronWeb signatures already carry 27 / 28)
    setLedgerFactory(async () => dev)
    const tx = buildTx()
    const sig = await signOnDevice(tx, ADDR, ledgerPath(0))
    expect(TronWeb.address.fromHex(crypto.ecRecover(tx.txID, sig))).toBe(ADDR)
  })

  it('uses hash signing when the app settings require it', async () => {
    const { dev, calls } = fakeDevice({ cfg: { ...CFG, allowData: false } })
    setLedgerFactory(async () => dev)
    await signOnDevice(buildTx({ data: '6e6f7465' }), ADDR, ledgerPath(0))
    expect(calls).toEqual(['hash'])
  })

  it('falls back to hash when the device cannot parse the tx (0x6a80)', async () => {
    const calls: string[] = []
    const { dev } = fakeDevice({
      calls,
      signTransaction: async () => {
        calls.push('direct')
        throw Object.assign(new Error('invalid data'), { statusCode: 0x6a80 })
      }
    })
    setLedgerFactory(async () => dev)
    await signOnDevice(buildTx(), ADDR, ledgerPath(0))
    expect(calls).toEqual(['direct', 'hash'])
  })

  it('names the setting when blind signing is needed but off', async () => {
    const { dev } = fakeDevice({
      cfg: { ...CFG, signByHash: false },
      signTransaction: async () => {
        throw Object.assign(new Error('x'), { statusCode: 0x6a80 })
      }
    })
    setLedgerFactory(async () => dev)
    await expect(signOnDevice(buildTx(), ADDR, ledgerPath(0))).rejects.toThrow(/sign by hash/)
  })

  it('rejects a signature from a different key (wrong device / seed)', async () => {
    const { dev } = fakeDevice({ pk: PK_OTHER })
    setLedgerFactory(async () => dev)
    await expect(signOnDevice(buildTx(), ADDR, ledgerPath(0))).rejects.toThrow(/wrong device, seed or passphrase/)
  })

  it('refuses when txID does not match raw_data_hex', async () => {
    const { dev, calls } = fakeDevice()
    setLedgerFactory(async () => dev)
    const tx = { ...buildTx(), txID: 'ab'.repeat(32) }
    await expect(signOnDevice(tx, ADDR, ledgerPath(0))).rejects.toThrow(/does not match/)
    expect(calls).toEqual([])
  })

  it('maps a user rejection and reports the prompt on and off', async () => {
    const prompts: boolean[] = []
    setPromptSink((p) => prompts.push(p.active))
    const { dev } = fakeDevice({
      signTransaction: async () => {
        throw Object.assign(new Error('denied'), { statusCode: 0x6985 })
      }
    })
    setLedgerFactory(async () => dev)
    await expect(signOnDevice(buildTx(), ADDR, ledgerPath(0))).rejects.toThrow(/Rejected on the device/)
    expect(prompts).toEqual([true, false])
  })

  it('reports an app that is not open and a missing device', async () => {
    setLedgerFactory(async () => {
      throw new Error('No device found')
    })
    expect(await status()).toEqual({ connected: false, error: expect.stringMatching(/No Ledger found/) })
    const { dev } = fakeDevice({
      getConfig: async () => {
        throw Object.assign(new Error('CLA not supported'), { statusCode: 0x6e00 })
      }
    })
    setLedgerFactory(async () => dev)
    expect(await status()).toEqual({ connected: false, error: expect.stringMatching(/not open/) })
  })

  it('status returns the app configuration', async () => {
    const { dev } = fakeDevice()
    setLedgerFactory(async () => dev)
    expect(await status()).toEqual({ connected: true, config: CFG })
  })
})

describe('signMessageOnDevice with a fake device', () => {
  const msg = 'login to example.com nonce 42 \u00e7\u011f'
  it('returns a TIP-191 signature that verifyMessageV2 maps to the address', async () => {
    const { dev, calls } = fakeDevice()
    setLedgerFactory(async () => dev)
    const sig = await signMessageOnDevice(msg, ADDR, ledgerPath(0))
    expect(calls).toEqual(['message'])
    expect(sig).toMatch(/^0x[0-9a-f]{130}$/)
    expect(Trx.verifyMessageV2(msg, sig)).toBe(ADDR)
    expect(sig).toBe(Trx.signMessageV2(msg, PK)) // identical to signing with the key
  })
  it('accepts v = 0 / 1 from the device', async () => {
    const raw = (await import('tronweb')).Trx.signMessageV2(msg, PK).replace(/^0x/, '')
    const v01 = raw.slice(0, 128) + (parseInt(raw.slice(128), 16) - 27).toString(16).padStart(2, '0') // 00 / 01
    const { dev } = fakeDevice({ signPersonalMessage: async () => v01 })
    setLedgerFactory(async () => dev)
    expect(await signMessageOnDevice(msg, ADDR, ledgerPath(0))).toBe(Trx.signMessageV2(msg, PK))
  })
  it('rejects a signature from another key and a signature over another text', async () => {
    setLedgerFactory(async () => fakeDevice({ pk: PK_OTHER }).dev)
    await expect(signMessageOnDevice(msg, ADDR, ledgerPath(0))).rejects.toThrow(/does not verify/)
    const { dev } = fakeDevice({ signPersonalMessage: async () => Trx.signMessageV2('another text', PK).replace(/^0x/, '') })
    setLedgerFactory(async () => dev)
    await expect(signMessageOnDevice(msg, ADDR, ledgerPath(0))).rejects.toThrow(/does not verify/)
  })
  it('maps a rejection and reports the prompt on and off', async () => {
    const prompts: boolean[] = []
    setPromptSink((p) => prompts.push(p.active))
    const { dev } = fakeDevice({
      signPersonalMessage: async () => {
        throw Object.assign(new Error('denied'), { statusCode: 0x6985 })
      }
    })
    setLedgerFactory(async () => dev)
    await expect(signMessageOnDevice(msg, ADDR, ledgerPath(0))).rejects.toThrow(/Rejected on the device/)
    expect(prompts).toEqual([true, false])
  })
})
