// History sync paging against a fake TronGrid that binds a fingerprint to its query params, like the real one:
// a fingerprint sent with different min / max timestamps is rejected with HTTP 400.
import { rmTemp } from './tmp'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TronWeb } from 'tronweb'
import * as engine from '../src/main/historyEngine'
import { setRowsEnv } from '../src/main/historyRows'

const dir = mkdtempSync(join(tmpdir(), 'hsync-'))
const ME = TronWeb.address.fromHex('41' + '11'.repeat(20))
const OTHER = TronWeb.address.fromHex('41' + '22'.repeat(20))
const PAGE = 200

const tx = (i: number, time: number): any => ({
  txID: i.toString(16).padStart(64, '0'),
  block_timestamp: time,
  ret: [{ contractRet: 'SUCCESS', fee: 0 }],
  raw_data: {
    contract: [
      {
        type: 'TransferContract',
        parameter: { value: { owner_address: TronWeb.address.toHex(OTHER), to_address: TronWeb.address.toHex(ME), amount: 1 } }
      }
    ]
  }
})

let chain: any[] = []
let tokenRows: any[] = []
const requests: { min?: number; max?: number; fingerprint?: string }[] = []

/** newest first, inclusive bounds, fingerprint = offset bound to the params it was issued for */
function fakePage(feed: string, q: { fingerprint?: string; min?: number; max?: number }): string {
  requests.push({ ...q })
  if (feed === 'trc20') return JSON.stringify({ success: true, data: tokenRows, meta: {} })
  if (feed !== 'all') return JSON.stringify({ success: true, data: [], meta: {} })
  const params = JSON.stringify([q.min ?? null, q.max ?? null])
  let offset = 0
  if (q.fingerprint) {
    const [p, o] = JSON.parse(q.fingerprint)
    if (p !== params) throw new Error('History request failed: HTTP 400 (fingerprint does not match current set of params)')
    offset = o
  }
  const rows = chain
    .filter((r) => (q.min === undefined || r.block_timestamp >= q.min) && (q.max === undefined || r.block_timestamp <= q.max))
    .sort((a, b) => b.block_timestamp - a.block_timestamp)
  const data = rows.slice(offset, offset + PAGE)
  const more = offset + PAGE < rows.length
  return JSON.stringify({ success: true, data, meta: more ? { fingerprint: JSON.stringify([params, offset + PAGE]) } : {} })
}

let onPage: (feed: string) => Promise<void> = async () => {}
let txInfo: (txid: string) => Promise<any> = async () => undefined

setRowsEnv({ network: () => 'shasta', tokens: () => [], chainParameters: async () => [] })
engine.setHost({
  network: () => 'shasta',
  cachePath: () => join(dir, 'cache.sqlite'),
  tokens: () => [],
  labels: () => new Map(),
  own: () => new Set([ME]),
  knownBlacklisted: () => [],
  fetchPage: async (_n, _a, feed, q) => {
    await new Promise((r) => setTimeout(r, 1)) // a request never answers synchronously
    const text = fakePage(feed, q)
    await onPage(feed)
    return { text, source: 'fake', fallback: false }
  },
  txInfo: (_n, txid) => txInfo(txid),
  checkSenders: async () => 0,
  balanceHistory: async () => ({ points: [], source: 'fake' }),
  progress: () => {},
  saved: () => {}
})

afterAll(() => rmTemp(dir))
beforeEach(() => {
  requests.length = 0
  tokenRows = []
  onPage = async () => {}
  txInfo = async () => undefined
})
const account = (n: number): string => TronWeb.address.fromHex('41' + n.toString(16).padStart(2, '0').repeat(20))
const base = 1_700_000_000_000
const allFeed = (l: { feed: string; newest?: number; oldest?: number; complete: boolean; count: number }[]) => l.find((f) => f.feed === 'all')!

describe('history sync paging', () => {
  it('keeps the query params fixed while following a fingerprint (forward sync over several pages)', async () => {
    const base = 1_700_000_000_000
    chain = [0, 1, 2].map((i) => tx(i, base + i * 1000))
    await engine.syncHistory(ME)
    // more than two pages arrived since the last sync
    for (let i = 0; i < 450; i++) chain.push(tx(100 + i, base + 1_000_000 + i * 3000))
    await new Promise((r) => setTimeout(r, 5100)) // past the reuse window of the previous run
    requests.length = 0
    await engine.syncHistory(ME) // throws on the 400
    const forward = requests.filter((r) => r.min !== undefined)
    expect(forward.length).toBe(3)
    expect(new Set(forward.map((r) => r.min)).size).toBe(1)
  }, 20_000)

  it('stopping a forward sync halfway leaves no hole: the next sync reads the skipped pages', async () => {
    const me = account(0x31)
    chain = [tx(1, base)]
    await engine.syncHistory(me)
    for (let i = 0; i < 450; i++) chain.push(tx(100 + i, base + 1_000_000 + i * 3000))
    await new Promise((r) => setTimeout(r, 5100))
    onPage = async (feed) => {
      if (feed === 'all') engine.stopHistorySync(me)
    }
    const stopped = allFeed(await engine.syncHistory(me))
    expect(stopped.count).toBe(201)
    expect(stopped.newest).toBe(base)
    onPage = async () => {}
    const done = allFeed(await engine.syncHistory(me))
    expect(done.count).toBe(451)
    expect(done.newest).toBe(base + 1_000_000 + 449 * 3000)
  }, 20_000)

  it('a failed backfill resumes after the last stored page', async () => {
    const me = account(0x32)
    chain = Array.from({ length: 500 }, (_, i) => tx(i, base + i * 1000))
    let pages = 0
    onPage = async (feed) => {
      if (feed === 'all' && ++pages === 3) throw new Error('timeout')
    }
    await expect(engine.syncHistory(me)).rejects.toThrow('timeout')
    onPage = async () => {}
    requests.length = 0
    const done = allFeed(await engine.syncHistory(me))
    expect(requests.some((r) => r.max === base + 100 * 1000)).toBe(true) // the oldest row of page 2
    expect(done).toMatchObject({ count: 500, complete: true, oldest: base, newest: base + 499 * 1000 })
  })

  it('reads the feeds side by side', async () => {
    chain = []
    let active = 0
    let most = 0
    onPage = async () => {
      most = Math.max(most, ++active)
      await new Promise((r) => setTimeout(r, 20))
      active--
    }
    await engine.syncHistory(account(0x33))
    expect(most).toBe(3)
  })

  it('a cleared account is not written again by the sync that was running', async () => {
    const me = account(0x34)
    chain = Array.from({ length: 300 }, (_, i) => tx(i, base + i * 1000))
    onPage = async (feed) => {
      if (feed === 'all') engine.clearHistory(me)
    }
    expect(allFeed(await engine.syncHistory(me))).toMatchObject({ count: 0, newest: undefined, complete: false })
  })

  it('reads receipts four at a time, each one once', async () => {
    const me = account(0x35)
    chain = []
    tokenRows = Array.from({ length: 30 }, (_, i) => ({
      transaction_id: (5000 + i).toString(16).padStart(64, '0'),
      token_info: { symbol: 'TST', address: account(0x77), decimals: 6, name: 'Test' },
      block_timestamp: base + i * 1000,
      from: OTHER,
      to: me,
      type: 'Transfer',
      value: '1000000'
    }))
    const asked: string[] = []
    let active = 0
    let most = 0
    txInfo = async (id) => {
      asked.push(id)
      most = Math.max(most, ++active)
      await new Promise((r) => setTimeout(r, 5))
      active--
      return { id, fee: 1000, receipt: { energy_fee: 1000, energy_usage_total: 10 } }
    }
    await engine.syncHistory(me)
    expect(most).toBe(4)
    expect(asked.length).toBe(30)
    expect(new Set(asked).size).toBe(30)
  })
})
