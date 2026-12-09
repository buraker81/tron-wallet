// W16 multisig inbox against Shasta. Read-only: the tx is built by the node and signed with random scratch keys that
// are not signers of the genesis account, so it can never be broadcast (and nothing here broadcasts).
import { GENESIS, SCRATCH } from './setup'
import { beforeAll, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { TronWeb, utils } from 'tronweb'
import { setNetwork } from '../src/main/client'
import { buildUnsigned } from '../src/main/cold'
import { inboxAdd, inboxList, inboxRemove } from '../src/main/inbox'
import { unwrapTx } from '../src/shared/coldEnvelope'

const pkA = randomBytes(32).toString('hex')
const pkB = randomBytes(32).toString('hex')
const addrA = TronWeb.address.fromPrivateKey(pkA) as string
const addrB = TronWeb.address.fromPrivateKey(pkB) as string
const recipient = TronWeb.address.fromPrivateKey(randomBytes(32).toString('hex')) as string

const sign = (json: string, pk: string): string => {
  const tx = JSON.parse(json)
  ;(utils as any).crypto.signTransaction(pk, tx)
  return JSON.stringify(tx)
}

beforeAll(() => {
  process.env.OFFLINE_FILE = join(SCRATCH, 'offline.json')
  setNetwork('shasta')
})

describe('multisig inbox (shasta, never broadcast)', () => {
  let unsigned = ''
  let txid = ''

  it('adds a partially signed tx and lists it', async () => {
    const built = await buildUnsigned('sendTrx', 1, [recipient, 1], { expireMinutes: 120, note: 'inbox test' }, 'send 1 TRX')
    unsigned = unwrapTx(built.json).txJson
    txid = built.txid
    const it1 = await inboxAdd(sign(unsigned, pkA), 'import', 'inbox test tx')
    expect(it1).toMatchObject({ txid, network: 'shasta', owner: GENESIS, kind: 'TransferContract', label: 'inbox test tx', state: 'pending' })
    expect(it1.signers).toEqual([addrA])
    const list = await inboxList()
    expect(list.map((i) => i.txid)).toContain(txid)
  })

  it('the same txid merges signatures instead of adding a row', async () => {
    const it2 = await inboxAdd(sign(unsigned, pkB), 'envelope')
    expect(new Set(it2.signers)).toEqual(new Set([addrA, addrB]))
    expect(JSON.parse(it2.json).signature).toHaveLength(2)
    expect(it2.source).toBe('import') // the first source is kept
    const list = (await inboxList()).filter((i) => i.txid === txid)
    expect(list).toHaveLength(1)
    // adding the same signatures again changes nothing
    const again = await inboxAdd(sign(unsigned, pkA), 'import')
    expect(JSON.parse(again.json).signature).toHaveLength(2)
  })

  it('refresh keeps the row and remove deletes it', async () => {
    const list = await inboxList(true)
    expect(list.find((i) => i.txid === txid)?.signers).toHaveLength(2)
    inboxRemove(txid)
    expect((await inboxList()).some((i) => i.txid === txid)).toBe(false)
  })
})
