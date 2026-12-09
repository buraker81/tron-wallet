// W11 cold signing round trip against Shasta. Read-only: the unsigned tx is built by the node, the signature comes
// from a random scratch key (not a signer of the genesis account), so the tx is invalid for broadcast and is never sent.
import { GENESIS, SCRATCH } from './setup'
import { beforeAll, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { TronWeb } from 'tronweb'
import { setNetwork, tw } from '../src/main/client'
import { balances } from '../src/main/tron'
import { buildUnsigned } from '../src/main/cold'
import { inspectTx, signTx } from '../src/main/multisig'
import { initOffline, setOffline } from '../src/main/offline'
import { isOffline, setOfflineFlag } from '../src/main/offlineGuard'
import { addChunk, emptyAssembly, encodeChunks } from '../src/shared/qrChunks'
import { unwrapTx } from '../src/shared/coldEnvelope'

const pk = randomBytes(32).toString('hex')
const signer = TronWeb.address.fromPrivateKey(pk) as string
const recipient = TronWeb.address.fromPrivateKey(randomBytes(32).toString('hex')) as string

beforeAll(() => {
  process.env.OFFLINE_FILE = join(SCRATCH, 'offline.json')
  writeFileSync(
    process.env.KEYS_FILE!,
    JSON.stringify([
      { id: 1, address: GENESIS, privateKey: randomBytes(32).toString('hex') },
      { id: 2, address: signer, privateKey: pk }
    ])
  )
  setNetwork('shasta')
})

describe('cold signing round trip (shasta, never broadcast)', () => {
  let txJson = ''
  let signedJson = ''
  let envelope = ''

  it('online: builds an unsigned tx with a 6 h expiration and a note', async () => {
    const built = await buildUnsigned('sendTrx', 1, [recipient, 1], { expireMinutes: 360, note: 'cold test' }, 'send 1 TRX')
    envelope = built.json
    const u = unwrapTx(built.json)
    expect(u).toMatchObject({ network: 'shasta', stage: 'unsigned', label: 'send 1 TRX' })
    txJson = u.txJson
    const tx = JSON.parse(txJson)
    expect(tx.signature).toBeUndefined()
    const hours = (built.expiration - Date.now()) / 3_600_000
    expect(hours).toBeGreaterThan(5.9)
    expect(hours).toBeLessThan(6.1)
  })

  it('the envelope survives animated QR chunking', () => {
    const frames = encodeChunks(envelope)
    let asm = emptyAssembly()
    let payload: string | undefined
    for (const f of [...frames].reverse()) {
      const r = addChunk(asm, f)
      asm = r.state
      if (r.status === 'done') payload = r.payload
    }
    expect(payload).toBe(envelope)
  })

  it('offline: every network path refuses, local review and signing work', async () => {
    setOffline(true)
    expect(isOffline()).toBe(true)
    expect(() => tw()).toThrow(/Offline mode/)
    await expect(balances(GENESIS)).rejects.toThrow(/Offline mode/)

    const before = await inspectTx(envelope) // accepts the envelope too
    expect(before).toMatchObject({ offline: true, owner: GENESIS, contractType: 'TransferContract', signatures: 0, note: 'cold test' })
    expect(before.params.some(([, v]) => v === recipient)).toBe(true)

    const signed = await signTx(txJson, [2])
    signedJson = signed.json
    expect(signed.summary.approved).toEqual([signer])
    expect(signed.summary.signatures).toBe(1)

    // same key again: no duplicate signature
    expect((await signTx(signedJson, [2])).summary.signatures).toBe(1)
    // a different txid cannot be forged by editing: tampered tx is refused by txCheck
    const bad = JSON.parse(signedJson)
    bad.raw_data.contract[0].parameter.value.amount = 999
    await expect(inspectTx(JSON.stringify(bad))).rejects.toThrow(/does not match/)
  })

  it('the flag persists and is read back at startup', () => {
    setOfflineFlag(false)
    initOffline()
    expect(isOffline()).toBe(true)
  })

  it('online again: import of the signed tx goes through the node check', async () => {
    setOffline(false)
    expect(isOffline()).toBe(false)
    const s = await inspectTx(signedJson).catch((e: Error) => e)
    // the signer is not a key of the genesis account, so the node may reject the weight check; it must have asked
    if (s instanceof Error) expect(s.message).not.toMatch(/Offline mode/)
    else expect(s.offline).toBeUndefined()
  })
})
