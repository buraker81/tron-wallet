import { describe, expect, it } from 'vitest'
import { TronWeb } from 'tronweb'
import {
  decryptBackup, encryptBackup, generateRecipient, generateSigner, generateCommitmentKeys,
  makeCommitment, parseBackup, verifyBackup, verifyCommitment
} from '../src/main/pqcrypto'

const payload = { mnemonics: [{ id: 'm1', name: 'seed', phrase: 'abandon ability able' }], keys: [{ label: 'k', address: 'T1', privateKey: 'ab'.repeat(32), source: 'random' }] }

describe('backup', () => {
  const r = generateRecipient()
  const signer = generateSigner()
  const file = encryptBackup(payload, r.publicKeys, signer)

  it('round-trips and the signature verifies', () => {
    expect(verifyBackup(file).signatureValid).toBe(true)
    expect(decryptBackup(parseBackup(JSON.stringify(file)), r.secretText)).toEqual(payload)
  })
  it('does not contain the plaintext', () => {
    expect(JSON.stringify(file)).not.toContain('abandon')
  })
  it('rejects a modified ciphertext or header', () => {
    const ct = JSON.parse(JSON.stringify(file))
    const raw = Buffer.from(ct.cipher.ciphertext, 'base64')
    raw[0] ^= 1
    ct.cipher.ciphertext = raw.toString('base64')
    expect(verifyBackup(ct).signatureValid).toBe(false)
    expect(() => decryptBackup(ct, r.secretText)).toThrow(/Signature/)
    const hd = JSON.parse(JSON.stringify(file))
    hd.createdAt = '2020-01-01T00:00:00.000Z'
    expect(verifyBackup(hd).signatureValid).toBe(false)
  })
  it('rejects the wrong secret key', () => {
    expect(() => decryptBackup(file, generateRecipient().secretText)).toThrow(/does not belong/)
    expect(() => decryptBackup(file, 'nope')).toThrow(/recipient secret/)
  })
  it('rejects other formats', () => {
    expect(() => parseBackup('{"format":"x"}')).toThrow()
    expect(() => parseBackup('not json')).toThrow()
  })
})

describe('commitment', () => {
  const tw = new TronWeb({ fullHost: 'http://localhost:1' })
  const pk = 'cd'.repeat(32)
  const address = TronWeb.address.fromPrivateKey(pk) as string
  const sign = async (m: string) => tw.trx.signMessageV2(m, pk)
  const recover = async (m: string, s: string) => tw.trx.verifyMessageV2(m, s)

  it('signs with both keys and verifies', async () => {
    const keys = generateCommitmentKeys()
    const c = await makeCommitment(address, keys, sign)
    const check = await verifyCommitment(c, recover)
    expect(check).toMatchObject({ ok: true, tronSignatureValid: true, mldsaSignatureValid: true, keyHashMatches: true, address })
  })
  it('detects a swapped ML-DSA key and a tampered statement', async () => {
    const c = await makeCommitment(address, generateCommitmentKeys(), sign)
    const other = generateCommitmentKeys()
    expect((await verifyCommitment({ ...c, mldsa65PublicKey: Buffer.from(other.publicKey).toString('base64') }, recover)).ok).toBe(false)
    expect((await verifyCommitment({ ...c, statement: c.statement.replace('created: 20', 'created: 21') }, recover)).ok).toBe(false)
  })
})
