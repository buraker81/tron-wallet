import { GENESIS, SHASTA_USDT } from './setup'
import { beforeAll, describe, expect, it } from 'vitest'
import { TronWeb } from 'tronweb'
import { setNetwork, tw } from '../src/main/client'
import { BUILDERS, balances, delegationInfo, getPermissions, listSRs, rewardInfo } from '../src/main/tron'
import { prepare } from '../src/main/multisig'
import { estimateTx } from '../src/main/estimate'
import { callArgs, contractAbi, contractRead } from '../src/main/contract'
import { entrySignature, groupMethods, paramType } from '../src/shared/abi'
import { approvals } from '../src/main/approvals'
import { checkNode } from '../src/main/nodes'
import { srRewards } from '../src/main/srRewards'
import { aprFor, optimize } from '../src/shared/voteModel'
import { fetchRaw, processRows } from '../src/main/history'
import { lookupTx } from '../src/main/txlookup'
import { detectAnomalies } from '../src/shared/anomaly'
import { mergeFeeds, totals } from '../src/shared/historyData'
import { remindersFor } from '../src/main/reminders'
import { accountInfo, signMessage, verifyMessage } from '../src/main/messages'
import { governance } from '../src/main/governance'
import { formatById, lastChanges, paramRows, paramByKey, proposalStatus } from '../src/shared/governance'
import { addCollection, assertOwner, holdings, listCollections, metadata } from '../src/main/nft'
import { writeFileSync } from 'node:fs'
import { checkup } from '../src/main/checkup'
import * as vault from '../src/main/vault'
import { formatSigned, parseSignedMessage } from '../src/shared/messages'

const fresh = () => TronWeb.address.fromPrivateKey(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')) as string

beforeAll(() => {
  setNetwork('shasta')
})

describe('shasta reads', () => {
  it('node is on the shasta chain (genesis check)', async () => {
    expect((await checkNode('trongrid-shasta')).status).toBe('ok')
  })

  it('balances / resources of the genesis account', async () => {
    const b = await balances(GENESIS)
    expect(b.activated).toBe(true)
    expect(b.trx).toBeGreaterThan(0)
    expect(b.energy.limit).toBeGreaterThanOrEqual(0)
  })

  it('an unused address is not activated', async () => {
    const b = await balances(fresh())
    expect(b.activated).toBe(false)
  })

  it('srRewards: SRs with rank, brokerage, params and finite APR numbers (W12)', async () => {
    const r = await srRewards(true)
    expect(r.srs.length).toBeGreaterThan(0)
    expect(r.srs[0].rank).toBe(1)
    expect(r.params.voteRewardTrx).toBeGreaterThan(0)
    expect(r.params.blocksPerDay).toBeGreaterThan(0)
    const withB = r.srs.filter((s) => s.brokerage !== undefined)
    expect(withB.length).toBeGreaterThan(0)
    for (const s of withB.slice(0, 5)) {
      const apr = aprFor(r.params, r.srs, s.address)!
      expect(Number.isFinite(apr)).toBe(true)
      expect(apr).toBeGreaterThanOrEqual(0)
    }
    const o = optimize(r.params, r.srs, { power: 10_000, maxSRs: 5, maxShare: 0.5, keepCurrent: false, current: {} })
    expect(Number.isFinite(o.suggestedDaily)).toBe(true)
  })

  it('SRs, permissions, delegations, rewards', async () => {
    expect((await listSRs()).length).toBeGreaterThan(0)
    const p = await getPermissions(GENESIS)
    // genesis accounts have no owner_permission field at all (defaults apply)
    expect(p.owner === null || p.owner.keys.length > 0).toBe(true)
    const d = await delegationInfo(GENESIS)
    expect(Array.isArray(d.out)).toBe(true)
    const r = await rewardInfo(GENESIS)
    expect(r.claimable).toBeGreaterThanOrEqual(0)
  })

  it('USDT balanceOf via contract read', async () => {
    const r = await contractRead({ contract: SHASTA_USDT, signature: 'balanceOf(address)', values: [GENESIS], callValue: '0', feeLimit: '100' }, GENESIS, 'uint256')
    expect(r).toBeTruthy()
  })
})

describe('shasta tx building (no broadcast)', () => {
  it('builds a TRX transfer with a note and longer expiration', async () => {
    const t = tw()
    const tx0 = await BUILDERS.sendTrx(t, GENESIS, [fresh(), 1])
    const tx = await prepare(t, tx0, { note: 'int test', expireMinutes: 30 })
    expect(tx.raw_data.contract[0].type).toBe('TransferContract')
    expect(tx.raw_data.data).toBeTruthy()
    expect(tx.raw_data.expiration - tx.raw_data.timestamp).toBeGreaterThan(20 * 60_000)
    expect(tx.signature).toBeUndefined()
  })

  it('builds stake / vote / delegate txs', async () => {
    const t = tw()
    expect((await BUILDERS.stake(t, GENESIS, [1, 'ENERGY'])).raw_data.contract[0].type).toBe('FreezeBalanceV2Contract')
    const sr = (await listSRs())[0].address
    expect((await BUILDERS.vote(t, GENESIS, [{ [sr]: 1 }])).raw_data.contract[0].type).toBe('VoteWitnessContract')
  })

  it('estimates a TRX send to a new address (activation fee)', async () => {
    const e = await estimateTx('sendTrx', 1, [fresh(), 1])
    expect(e.bytes).toBeGreaterThan(0)
    expect(e.fees.some((f) => /activ/i.test(f.label))).toBe(true)
  })

  it('estimates a USDT transfer (energy)', async () => {
    const e = await estimateTx('sendToken', 1, [`shasta:trc20:${SHASTA_USDT}`, fresh(), '1'])
    expect(e.energy.required).toBeGreaterThan(10_000)
  })
})

describe('shasta history', () => {
  it('fetches, processes and analyses one page of history', async () => {
    const all = await fetchRaw(GENESIS, 'all')
    const trc20 = await fetchRaw(GENESIS, 'trc20')
    expect(all.rows.length).toBeGreaterThan(0)
    const items = mergeFeeds(await processRows(GENESIS, 'all', all.rows), await processRows(GENESIS, 'trc20', trc20.rows))
    for (const x of items) {
      const parts = Object.values(x.fees).reduce((s, v) => s + v, 0)
      if (x.paidByMe && x.kind !== 'trc20') expect(Math.abs(parts - x.feeTrx)).toBeLessThan(1e-6)
    }
    const t = totals(items)
    expect(t.txs).toBe(items.length)
    expect(Array.isArray(detectAnomalies(items, { own: [GENESIS], listed: [] }))).toBe(true)
  })
})

describe('shasta: recipient checks, advice, prices', () => {
  it('flags an unactivated recipient and a contract recipient', async () => {
    const { checkRecipient } = await import('../src/main/safety')
    const fresh1 = fresh()
    const a = await checkRecipient(GENESIS, fresh1, 'trx')
    expect(JSON.stringify(a)).toMatch(/activat/i)
    const c = await checkRecipient(GENESIS, SHASTA_USDT, 'trx')
    expect(JSON.stringify(c)).toMatch(/contract/i)
  })

  it('USDT blacklist check returns a boolean or unsupported (read-only)', async () => {
    const { blacklistStatus, resetIntelCache } = await import('../src/main/intel')
    resetIntelCache()
    const r = await blacklistStatus(SHASTA_USDT, GENESIS, GENESIS)
    expect([true, false, 'unsupported']).toContain(r)
    // no third-party lookups unless enabled, and never on a testnet
    const { publicTags } = await import('../src/main/intel')
    expect(await publicTags(GENESIS)).toBeUndefined()
  })

  it('advice computes resource prices and suggestions', async () => {
    const { advice } = await import('../src/main/insights')
    const r = await advice(GENESIS)
    expect(r.prices.energySun).toBeGreaterThan(0)
    expect(r.prices.energyPerTrx).toBeGreaterThan(0)
    expect(Array.isArray(r.suggestions)).toBe(true)
  })

  it('prices are unsupported on testnets', async () => {
    const { getPrices } = await import('../src/main/prices')
    expect((await getPrices('shasta')).unsupported).toBe(true)
  })
})

describe('shasta approvals (read only)', () => {
  it('reads allowance(owner, spender) for a hand-added pair and classifies it', async () => {
    const spender = fresh()
    const r = await approvals(GENESIS, [{ token: SHASTA_USDT, spender }], true)
    const row = r.rows.find((x) => x.spender === spender)
    expect(row).toBeTruthy()
    expect(row!.symbol).toBe('USDT')
    expect(row!.allowance).toBe('0')
    expect(row!.risk).toBe('ok')
    expect(row!.spenderIsContract).toBe(false)
  })

  it('builds the revoke tx approve(spender, 0) without broadcasting', async () => {
    const spender = fresh()
    const call = { contract: SHASTA_USDT, signature: 'approve(address,uint256)', values: [spender, '0'], callValue: '0', feeLimit: '100' }
    const txn: any = await BUILDERS.contractCall(tw(), GENESIS, [call], undefined)
    expect(txn.raw_data.contract[0].type).toBe('TriggerSmartContract')
    expect(txn.raw_data.contract[0].parameter.value.data.startsWith('095ea7b3')).toBe(true)
  })
})

describe('shasta contract abi picker (W10, read-only)', () => {
  it('loads the USDT ABI and reads balanceOf / decimals through the picker path', async () => {
    const r = await contractAbi(SHASTA_USDT, true)
    expect(r.address).toBe(SHASTA_USDT)
    const g = groupMethods(r.entries)
    const bal = g.read.find((e) => e.name === 'balanceOf')!
    const dec = g.read.find((e) => e.name === 'decimals')!
    expect(bal && dec).toBeTruthy()
    expect(g.write.some((e) => e.name === 'transfer')).toBe(true)
    // second load comes from the cache
    expect((await contractAbi(SHASTA_USDT)).cached).toBe(true)

    // what the contract tab does after picking a method: signature + ABI outputs, values from the inputs
    const call = (e: typeof bal, values: string[]) => ({ contract: SHASTA_USDT, signature: entrySignature(e), values, callValue: '', feeLimit: '', inputs: e.inputs })
    const b = await contractRead(call(bal, [GENESIS]), GENESIS, bal.outputs.map(paramType).join(','), bal.outputs)
    expect(b.ok).toBe(true)
    expect(b.decoded?.[0].type).toBe('uint256')
    expect(b.decoded?.[0].value).toMatch(/^\d+$/)
    const d = await contractRead(call(dec, []), GENESIS, dec.outputs.map(paramType).join(','), dec.outputs)
    expect(d.ok).toBe(true)
    expect(Number(d.decoded?.[0].value)).toBeGreaterThanOrEqual(0)
  })

  it('rejects an address that is no contract', async () => {
    await expect(contractAbi(GENESIS, true)).rejects.toThrow()
  })

  it('encodes tuple parameters with hex addresses inside the tuple', () => {
    const { args } = callArgs(
      { contract: SHASTA_USDT, signature: 'f((address,uint256)[])', values: [`[["${GENESIS}","5"]]`], callValue: '', feeLimit: '' },
      GENESIS
    )
    const value = (args[3][0] as any).value as string[][]
    expect(value[0][0]).toMatch(/^0x[0-9a-f]{40}$/i)
    expect(args[1]).toBe('f((address,uint256)[])')
  })
})

describe('shasta reminders', () => {
  it('reads the account facts of the genesis account and a fresh address without throwing', async () => {
    const r = await remindersFor([GENESIS, fresh()], true)
    expect(Array.isArray(r)).toBe(true)
    for (const x of r) expect(x.network).toBe('shasta')
  })
})

describe('shasta governance (W27, read only)', () => {
  it('loads chain parameters and proposals, decodes them, every id has a table entry or a fallback', async () => {
    const g = await governance(GENESIS, true)
    expect(g.proposalsError).toBeUndefined()
    expect(g.params.length).toBeGreaterThan(30)
    const rows = paramRows(g.params, lastChanges(g.proposals))
    // the fee model's constants decode to sensible values
    const fee = rows.find((r) => r.key === 'getTransactionFee')!
    expect(fee.value).toBeGreaterThan(0)
    expect(fee.usedByApp).toBe(true)
    expect(fee.display).toMatch(/sun \/ byte$/)
    expect(rows.find((r) => r.key === 'getMemoFee')?.display).toMatch(/ trx$/)
    // proposals: newest first, addresses in base58, ids resolve or fall back visibly
    expect(g.proposals.length).toBeGreaterThan(0)
    for (let i = 1; i < g.proposals.length; i++) expect(g.proposals[i - 1].id).toBeGreaterThan(g.proposals[i].id)
    const now = Date.now()
    for (const p of g.proposals) {
      expect(p.proposer).toMatch(/^T[1-9A-HJ-NP-Za-km-z]{33}$/)
      expect(['open', 'approved', 'expired', 'rejected']).toContain(proposalStatus(p, now))
      for (const c of p.changes) {
        const f = formatById(c.id, c.value)
        expect(f.label.length).toBeGreaterThan(0)
        expect(f.display.length).toBeGreaterThan(0)
      }
    }
    // chain parameter keys that are proposal parameters map to a table entry
    const unknown = g.params.filter((x) => !paramByKey(x.key)).map((x) => x.key)
    console.log('chain keys without a table entry:', unknown.join(', ') || 'none')
    const unknownIds = [...new Set(g.proposals.flatMap((p) => p.changes).filter((c) => !formatById(c.id, 0).known).map((c) => c.id))]
    console.log('proposal ids without a table entry:', unknownIds.join(', ') || 'none')
  })
})

describe('shasta messages, account name, activation (W22, never broadcast)', () => {
  it('sign + verify round trip with a random scratch key (keys.json id 2)', async () => {
    const priv = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex')
    const addr = TronWeb.address.fromPrivateKey(priv) as string
    // the scratch keys.json (see setup.ts) gets a second, random key: it signs, nothing is ever sent
    const keysFile = process.env.KEYS_FILE!
    const cur = JSON.parse((await import('node:fs')).readFileSync(keysFile, 'utf8'))
    writeFileSync(keysFile, JSON.stringify([...cur.filter((k: any) => k.id !== 2), { id: 2, address: addr, privateKey: priv }]))
    const msg = 'hello shasta\nsecond line ü'
    const signed = await signMessage(2, msg)
    expect(signed).toMatchObject({ address: addr, message: msg, standard: 'TIP-191' })
    const parsed = parseSignedMessage(formatSigned(signed))
    expect(parsed.ok).toBe(true)
    expect(verifyMessage(msg, signed.signature, addr)).toMatchObject({ verdict: 'match', recovered: addr })
    expect(verifyMessage(msg, signed.signature, GENESIS).verdict).toBe('mismatch')
    expect(verifyMessage(msg + '!', signed.signature, addr).verdict).toBe('mismatch') // other text recovers another address
    expect(verifyMessage(msg, '0x' + '00'.repeat(65), addr).verdict).toBe('invalid')
    await expect(signMessage(2, '')).rejects.toThrow()
    await expect(signMessage(99, 'x')).rejects.toThrow()
  })

  it('accountInfo: genesis is activated, a fresh address is not', async () => {
    expect((await accountInfo(GENESIS)).activated).toBe(true)
    expect(await accountInfo(fresh())).toMatchObject({ activated: false, name: '' })
  })

  it('builds updateAccount and createAccount txs and estimates them', async () => {
    const t = tw()
    const name = await BUILDERS.setAccountName(t, GENESIS, ['int test'])
    expect(name.raw_data.contract[0].type).toBe('AccountUpdateContract')
    const target = fresh()
    const create = await BUILDERS.activateAccount(t, GENESIS, [target])
    expect(create.raw_data.contract[0].type).toBe('AccountCreateContract')
    const e = await estimateTx('activateAccount', 1, [target])
    expect(e.fees.map((f) => f.label)).toContain('activate new account')
    const again = await estimateTx('activateAccount', 1, [GENESIS])
    expect(again.warnings.join(' ')).toMatch(/already activated/)
    const n = await estimateTx('setAccountName', 1, ['int test'])
    expect(n.bytes).toBeGreaterThan(0)
  })
})

// W29: a small TRC721 on Shasta (token 666 held by TEkppj…, per the Tronscan inventory); nothing is broadcast
describe('shasta nfts (W29, read only)', () => {
  const COLLECTION = 'TQC7kvupoqYUyY2dCrhwEifaunTV1eYdi1'
  const HOLDER = 'TEkppjHrxfK6R9X6RW1PtxdRxhbopEHNVj'

  it('adds a collection, reads holdings without throwing and verifies ids on chain', async () => {
    const st = await addCollection(COLLECTION)
    expect(st.collections.some((c) => c.address === COLLECTION)).toBe(true)
    expect(listCollections().collections).toHaveLength(1)
    const h = await holdings(HOLDER, true)
    expect(h.collections).toHaveLength(1)
    const c = h.collections[0]
    expect(c.error).toBeUndefined()
    expect(c.ids).toContain('666')
    // whatever the source, every listed id is owned on chain
    for (const id of c.ids) await assertOwner(COLLECTION, id, HOLDER)
    // a fresh address holds nothing
    const none = await holdings(fresh(), true)
    expect(none.collections[0].ids).toEqual([])
  })

  it('rejects an address that is not an nft contract', async () => {
    await expect(addCollection(SHASTA_USDT)).rejects.toThrow()
    await expect(addCollection(fresh())).rejects.toThrow(/not a contract/)
  })

  it('reads tokenURI and owner without fetching the metadata host', async () => {
    const m = await metadata(COLLECTION, '666', false)
    expect(m.owner).toBe(HOLDER)
    expect(typeof m.uri).toBe('string')
    expect(m.metadata).toBeUndefined()
  })

  it('builds safeTransferFrom for the owner and refuses a non-owner (builder + estimate)', async () => {
    const t = tw()
    const tx = await BUILDERS.sendNft(t, HOLDER, [COLLECTION, GENESIS, '666'])
    const v = tx.raw_data.contract[0].parameter.value
    expect(v.data.startsWith('42842e0e')).toBe(true)
    expect(TronWeb.address.fromHex(v.contract_address)).toBe(COLLECTION)
    await expect(BUILDERS.sendNft(t, GENESIS, [COLLECTION, HOLDER, '666'])).rejects.toThrow(/owned by/)
    await expect(estimateTx('sendNft', 1, [COLLECTION, HOLDER, '666'])).rejects.toThrow(/owned by/)
    await expect(BUILDERS.sendNft(t, HOLDER, [COLLECTION, GENESIS, '999999999'])).rejects.toThrow(/does not exist/)
  })
})

describe('shasta tx lookup (read-only decode of real txs)', () => {
  const find = async (want: (x: any) => boolean): Promise<string | undefined> => {
    const head: any = await tw().trx.getCurrentBlock()
    const n = head.block_header.raw_data.number
    for (let b = n - 3; b > n - 300; b -= 5) {
      const blk: any = await tw().trx.getBlock(b)
      const hit = (blk.transactions ?? []).find(want)
      if (hit) return hit.txID
    }
    return undefined
  }
  const dataOf = (x: any) => String(x.raw_data.contract[0].parameter.value.data ?? '')

  it('TRC20 transfer from the genesis account decodes with the call, the Transfer event and the fee split', async () => {
    const { rows } = await fetchRaw(GENESIS, 'trc20', {})
    const row = rows.find((r: any) => r.type === 'Transfer')
    expect(row).toBeTruthy()
    const r = await lookupTx(row.transaction_id)
    expect(r.type).toBe('TriggerSmart')
    expect(r.result).toBe('SUCCESS')
    expect(r.call?.name).toBe('transfer')
    const moves = r.movements.filter((x) => x.kind === 'trc20')
    // one movement even though the call and the event both show it
    expect(moves).toHaveLength(1)
    expect(moves[0].raw).toBe(String(row.value))
    expect(moves[0].from).toBe(row.from)
    expect(moves[0].to).toBe(row.to)
    expect(r.events.some((e) => e.name === 'Transfer')).toBe(true)
    expect(r.fees.parts.reduce((s, p) => s + p.trx, 0)).toBeCloseTo(r.fees.totalTrx, 6)
    expect(r.confirmations).toBeGreaterThan(0)
    expect(r.raw.info).toBeTruthy()
  })

  it('a TRX transfer decodes to one trx movement', async () => {
    const id = await find((x) => x.raw_data.contract[0].type === 'TransferContract' && x.ret?.[0]?.contractRet === 'SUCCESS')
    if (!id) return
    const r = await lookupTx(id)
    expect(r.type).toBe('Transfer')
    expect(r.movements).toHaveLength(1)
    expect(r.movements[0]).toMatchObject({ kind: 'trx', source: 'tx' })
    expect(r.to).toBe(r.movements[0].to)
  })

  it('non-transfer types (vote, delegate, stake) decode as facts without movements', async () => {
    const { rows } = await fetchRaw(GENESIS, 'all', {})
    for (const type of ['VoteWitnessContract', 'DelegateResourceContract', 'FreezeBalanceV2Contract']) {
      const row = rows.find((x: any) => x.raw_data.contract[0].type === type)
      if (!row) continue
      const r = await lookupTx(row.txID)
      expect(r.type).toBe(type.replace(/Contract$/, ''))
      expect(r.movements).toEqual([])
      expect(r.facts.length).toBeGreaterThan(0)
      expect(r.owner).toMatch(/^T/)
    }
  })

  it('a contract call with an unknown selector keeps the raw words', async () => {
    const id = await find((x) => x.raw_data.contract[0].type === 'TriggerSmartContract' && dataOf(x).length >= 8 && !['a9059cbb', '095ea7b3', '23b872dd'].includes(dataOf(x).slice(0, 8)))
    if (!id) return
    const r = await lookupTx(id)
    expect(r.call).toBeTruthy()
    if (r.call!.source === 'unknown') expect(r.call!.words).toBeDefined()
  })

  it('accepts a tronscan link, rejects junk and reports an unknown txid', async () => {
    const { rows } = await fetchRaw(GENESIS, 'all', {})
    expect((await lookupTx(`https://shasta.tronscan.org/#/transaction/${rows[0].txID}`)).txid).toBe(rows[0].txID)
    await expect(lookupTx('not a txid')).rejects.toThrow(/Not a transaction id/)
    await expect(lookupTx('0'.repeat(64))).rejects.toThrow(/not found on shasta/)
  })
})

describe('security checkup (read-only)', () => {
  it('reads the facts of the genesis key and scores them', async () => {
    vault.initVault(() => process.env.VAULT_FILE!, () => {})
    const r = await checkup(true)
    expect(r.network).toBe('shasta')
    expect(r.lowered).toBe(true)
    expect(r.accounts.map((a) => a.id)).toContain(1)
    expect(r.score).toBeGreaterThanOrEqual(0)
    expect(r.score).toBeLessThanOrEqual(100)
    // the scratch keys.json holds a plaintext key, and no vault exists in the scratch dir
    expect(r.findings.map((f) => f.id)).toContain('plaintext-keys')
    expect(r.findings.every((f) => f.id !== 'backup-never')).toBe(true)
    // the genesis account has one owner key and a huge balance: high, lowered one step on a testnet
    expect(r.findings.find((f) => f.id === 'single-key-owner')).toMatchObject({ account: 1, severity: 'medium' })
    expect(r.watched).toEqual([])
    // second call is the cached result
    expect(await checkup()).toBe(r)
  })
})
