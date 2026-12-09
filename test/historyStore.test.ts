// W28 / ADR 0026: stored processed items equal the fresh processRows path; schema / context changes rebuild.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TronWeb } from 'tronweb'

const dir = mkdtempSync(join(tmpdir(), 'w28-'))
process.env.KEYS_FILE = join(dir, 'keys.json')
process.env.TOKENS_FILE = join(dir, 'tokens.json')

// no network: chain parameters come from a stub
vi.mock('../src/main/client', async (orig) => {
  const real: any = await orig()
  return { ...real, tw: () => ({ trx: { getChainParameters: async () => [{ key: 'getMemoFee', value: 1_000_000 }] } }) }
})

import { processContext, processRows, rowUid } from '../src/main/history'
import { ITEMS_SCHEMA, clearItems, createItemTables, loadFeedItems, storeItems } from '../src/main/historyStore'
import { capAnomalies } from '../src/shared/anomaly'
import type { Anomaly } from '../src/shared/anomaly'
import type { HistoryItem } from '../src/shared/types'

const hex = (b: string) => '41' + b.repeat(20)
const ME = TronWeb.address.fromHex(hex('11'))
const OTHER = TronWeb.address.fromHex(hex('22'))
const TOKEN = TronWeb.address.fromHex(hex('33'))
const NET = 'shasta'

const tx = (id: string, time: number, type: string, value: any, data?: string): any => ({
  txID: id,
  block_timestamp: time,
  ret: [{ contractRet: 'SUCCESS', fee: 1_100_000 }],
  net_fee: 100_000,
  signature: ['s'],
  raw_data: { contract: [{ type, parameter: { value } }], data }
})
const allRows = [
  tx('a1', 1000, 'TransferContract', { owner_address: hex('11'), to_address: hex('22'), amount: 5_000_000 }, '6869'),
  tx('a2', 2000, 'TransferContract', { owner_address: hex('22'), to_address: hex('11'), amount: 7_000_000 }),
  tx('a3', 3000, 'TransferAssetContract', { owner_address: hex('11'), to_address: hex('22'), asset_name: '31303030363535', amount: 12 }),
  tx('a4', 4000, 'TriggerSmartContract', {
    owner_address: hex('11'),
    contract_address: hex('33'),
    data: '095ea7b3' + '0'.repeat(24) + '44'.repeat(20) + 'f'.repeat(64)
  }),
  tx('a5', 5000, 'VoteWitnessContract', { owner_address: hex('11'), votes: [{ vote_address: hex('22'), vote_count: 3 }] })
]
const tokRows = [
  { transaction_id: 't1', block_timestamp: 1500, from: OTHER, to: ME, type: 'Transfer', value: '1500000', token_info: { address: TOKEN, symbol: 'AAA', decimals: 6 } },
  { transaction_id: 't2', block_timestamp: 2500, from: ME, to: OTHER, type: 'Transfer', value: '42', token_info: { address: TOKEN } }
]

let d: DatabaseSync

function seed(): void {
  d = new DatabaseSync(':memory:')
  d.exec(`CREATE TABLE rows (network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL, uid TEXT NOT NULL,
    time INTEGER NOT NULL, raw TEXT NOT NULL, PRIMARY KEY (network, address, feed, uid)) WITHOUT ROWID`)
  createItemTables(d)
  const ins = d.prepare('INSERT INTO rows VALUES (?, ?, ?, ?, ?, ?)')
  for (const r of allRows) ins.run(NET, ME, 'all', rowUid('all', r), r.block_timestamp, JSON.stringify(r))
  for (const r of tokRows) ins.run(NET, ME, 'trc20', rowUid('trc20', r), r.block_timestamp, JSON.stringify(r))
}
const now = () => Promise.resolve()
const load = async (feed: 'all' | 'trc20', ctx: string | undefined) => {
  const target = new Map<string, HistoryItem>()
  const r = await loadFeedItems(d, NET, ME, feed, ctx, (rows) => processRows(ME, feed, rows), target, now)
  return { target, ...r }
}
const fresh = async (feed: 'all' | 'trc20') => {
  const rows = feed === 'all' ? allRows : tokRows
  const items = await processRows(ME, feed, rows)
  return new Map(rows.map((r, i) => [rowUid(feed, r), items[i]]))
}
const addRow = (id: string, time: number) =>
  d
    .prepare('INSERT INTO rows VALUES (?, ?, ?, ?, ?, ?)')
    .run(NET, ME, 'all', id, time, JSON.stringify(tx(id, time, 'TransferContract', { owner_address: hex('22'), to_address: hex('11'), amount: 1 })))

beforeAll(() => {
  writeFileSync(process.env.KEYS_FILE!, '[]')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('stored items', () => {
  it('stored path deep-equals the fresh processRows path', async () => {
    seed()
    for (const feed of ['all', 'trc20'] as const) {
      const ctx = await processContext(feed)
      expect(ctx).toBeTruthy()
      const first = await load(feed, ctx) // builds the store
      expect(first.stored).toBe(0)
      expect(first.processed).toBeGreaterThan(0)
      const second = await load(feed, ctx) // reads it
      expect(second.stored).toBe(first.processed)
      expect(second.processed).toBe(0)
      const want = await fresh(feed)
      expect([...second.target.keys()].sort()).toEqual([...want.keys()].sort())
      for (const [uid, item] of want) expect(second.target.get(uid)).toEqual(item)
      for (const [uid, item] of want) expect(first.target.get(uid)).toEqual(item)
    }
  })

  it('processes only rows without a stored item', async () => {
    seed()
    const ctx = await processContext('all')
    await load('all', ctx)
    addRow('a6', 6000)
    const r = await load('all', ctx)
    expect(r.stored).toBe(allRows.length)
    expect(r.processed).toBe(1)
    expect(r.target.size).toBe(allRows.length + 1)
    expect((await load('all', ctx)).processed).toBe(0)
  })

  it('a schema change rebuilds the feed', async () => {
    seed()
    const ctx = await processContext('all')
    await load('all', ctx)
    d.prepare('UPDATE items_meta SET schema = ? WHERE feed = ?').run(ITEMS_SCHEMA - 1, 'all')
    const r = await load('all', ctx)
    expect(r.stored).toBe(0)
    expect(r.processed).toBe(allRows.length)
  })

  it('unknown context: stored items are used, nothing new is written', async () => {
    seed()
    const ctx = await processContext('all')
    await load('all', ctx)
    const r = await load('all', undefined)
    expect(r.writable).toBe(false)
    expect(r.stored).toBe(allRows.length)
    addRow('a7', 7000)
    expect((await load('all', undefined)).processed).toBe(1)
    expect((await load('all', undefined)).processed).toBe(1) // still not stored
    expect((await load('all', ctx)).processed).toBe(1) // stored once the context is known
    expect((await load('all', ctx)).processed).toBe(0)
  })

  it('storeItems / clearItems', async () => {
    seed()
    const items = await processRows(ME, 'trc20', tokRows)
    storeItems(d, NET, ME, 'trc20', tokRows.map((r) => rowUid('trc20', r)), items)
    expect((d.prepare('SELECT COUNT(*) AS n FROM items').get() as any).n).toBe(2)
    clearItems(d, NET, ME)
    expect((d.prepare('SELECT COUNT(*) AS n FROM items').get() as any).n).toBe(0)
  })

  it('a changed token list invalidates the stored items and the output follows it', async () => {
    seed()
    const before = await processContext('all')
    const beforeTok = await processContext('trc20')
    expect(await processContext('all')).toBe(before)
    expect((await load('all', before)).target.get('a3')!.unit).toBe('trc10') // TRC10 not listed yet
    writeFileSync(
      process.env.TOKENS_FILE!,
      JSON.stringify({ tokens: [{ id: 'shasta:trc10:1000655', network: NET, type: 'trc10', address: '1000655', symbol: 'TST', name: 'Test', decimals: 2 }] })
    )
    vi.resetModules() // tokens.ts caches the file: load fresh copies of the modules that read it
    const h = await import('../src/main/history')
    const c = await import('../src/main/client')
    c.setNetwork(NET)
    const after = await h.processContext('all')
    expect(after).not.toBe(before)
    expect(await h.processContext('trc20')).toBe(beforeTok) // a TRC10 change does not touch the TRC20 feeds
    const target = new Map<string, HistoryItem>()
    const r = await loadFeedItems(d, NET, ME, 'all', after, (rows) => h.processRows(ME, 'all', rows), target, now)
    expect(r.stored).toBe(0)
    expect(r.processed).toBe(allRows.length)
    expect(target.get('a3')!.unit).toBe('tst')
  })
})

describe('fee parameters', () => {
  it('a saved value is used at once and refreshed in the background', async () => {
    vi.resetModules()
    const h = await import('../src/main/history')
    const c = await import('../src/main/client')
    c.setNetwork(NET)
    const saved = { createAccount: 0.1, createNewAccount: 1, memo: 9, multisig: 1, permission: 100 }
    const writes: any[] = []
    h.setFeeStore({ load: () => saved, save: (_n, p) => void writes.push(p) })
    const ctx = await h.processContext('all')
    expect(ctx).toBeTruthy()
    expect(writes).toHaveLength(0) // nothing waited for the node
    await new Promise((r) => setTimeout(r, 20))
    expect(writes).toHaveLength(1) // refreshed with the node's value (memo 1 TRX in the stub)
    expect(writes[0].memo).toBe(1)
  })
})

describe('capAnomalies', () => {
  const an = (i: number, severity: Anomaly['severity']): Anomaly => ({ txid: `x${i}`, time: i, rule: 'large-out', severity, message: '' }) as Anomaly
  it('keeps the newest per severity, counts everything', () => {
    const list = [
      ...Array.from({ length: 10 }, (_, i) => an(i, 'high')),
      ...Array.from({ length: 5 }, (_, i) => an(100 + i, 'low')),
      an(50, 'medium')
    ]
    const r = capAnomalies(list, 3)
    expect(r.counts).toEqual({ high: 10, medium: 1, low: 5 })
    expect(r.total).toBe(16)
    expect(r.items.filter((a) => a.severity === 'high').map((a) => a.time)).toEqual([9, 8, 7])
    expect(r.items.filter((a) => a.severity === 'low')).toHaveLength(3)
    expect(r.items.map((a) => a.time)).toEqual([...r.items.map((a) => a.time)].sort((a, b) => b - a))
  })
})
