// History sync paging against a fake TronGrid that binds a fingerprint to its query params, like the real one:
// a fingerprint sent with different min / max timestamps is rejected with HTTP 400.
import { rmTemp } from './tmp'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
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

let parallel = 1
let onPage: (feed: string, q: { min?: number; max?: number }) => Promise<void> = async () => {}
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
    await onPage(feed, q)
    return { text, source: 'fake', fallback: false, parallel }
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
  parallel = 1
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
    expect(requests.some((r) => r.max === base + 101 * 1000)).toBe(true) // the oldest row of page 2 (it starts at page 1's oldest)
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

describe('parallel backfill (ADR 0051)', () => {
  /** uneven history: quiet years, bursts, many rows in one block */
  const uneven = (n: number, seed: number): any[] => {
    let x = seed
    const rnd = (): number => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648
    let t = base
    return Array.from({ length: n }, (_, i) => {
      const k = rnd()
      t += k < 0.6 ? 3000 : k < 0.7 ? 0 : k < 0.995 ? Math.floor(rnd() * 1000) * 3000 : 40 * 86_400_000
      return tx(i, t)
    })
  }
  const storedIds = (me: string): string[] => {
    const d = new DatabaseSync(join(dir, 'cache.sqlite'), { readOnly: true })
    const ids = d.prepare("SELECT uid FROM rows WHERE address=? AND feed='all'").all(me) as { uid: string }[]
    d.close()
    return ids.map((r) => r.uid)
  }
  /** every row at or above the recorded `oldest` is stored: a later sync only looks below it */
  const expectNoHole = (me: string): void => {
    const d = new DatabaseSync(join(dir, 'cache.sqlite'), { readOnly: true })
    const s = d.prepare("SELECT oldest FROM sync WHERE address=? AND feed='all'").get(me) as { oldest: number } | undefined
    const n = s ? (d.prepare("SELECT COUNT(*) AS n FROM rows WHERE address=? AND feed='all' AND time > ?").get(me, s.oldest) as { n: number }).n : 0
    d.close()
    if (s) expect(n).toBe(chain.filter((r) => r.block_timestamp > s.oldest).length)
  }

  it.each([1, 2, 3, 4])('reads the whole of an uneven history, several windows at once (seed %i)', async (seed) => {
    const me = account(0x40 + seed)
    chain = uneven(3500, seed)
    parallel = 8
    let active = 0
    let most = 0
    onPage = async () => {
      most = Math.max(most, ++active)
      await new Promise((r) => setTimeout(r, 2))
      active--
    }
    const done = allFeed(await engine.syncHistory(me))
    expect(done).toMatchObject({ count: 3500, complete: true, oldest: chain[0].block_timestamp, newest: chain[3499].block_timestamp })
    expect(new Set(storedIds(me)).size).toBe(3500)
    expect(most).toBeGreaterThan(3)
    expect(most).toBeLessThanOrEqual(6)
  }, 20_000)

  it('more rows in one block than a round reads: still gets below it', async () => {
    const me = account(0x46)
    chain = [...Array.from({ length: 50 }, (_, i) => tx(i, base + i * 3000)), ...Array.from({ length: 2500 }, (_, i) => tx(1000 + i, base + 900_000))]
    parallel = 8
    expect(allFeed(await engine.syncHistory(me))).toMatchObject({ count: 2550, complete: true, oldest: base })
  }, 20_000)

  it('stopped anywhere: no hole above the recorded position, and the next sync completes', async () => {
    for (const at of [2, 4, 7, 11]) {
      const me = account(0x50 + at)
      chain = uneven(3000, at)
      parallel = 8
      let n = 0
      onPage = async (feed) => {
        if (feed === 'all' && ++n === at) engine.stopHistorySync(me)
      }
      await engine.syncHistory(me)
      expectNoHole(me)
      onPage = async () => {}
      expect(allFeed(await engine.syncHistory(me))).toMatchObject({ count: 3000, complete: true })
    }
  }, 30_000)

  it('a window that fails: goes on one request at a time', async () => {
    const me = account(0x61)
    chain = uneven(3000, 9)
    parallel = 8
    let n = 0
    onPage = async (feed) => {
      if (feed === 'all' && ++n === 4) throw new Error('rate limited')
    }
    expect(allFeed(await engine.syncHistory(me))).toMatchObject({ count: 3000, complete: true })
  }, 20_000)

  it('the node stays down: the error is reported, nothing is skipped', async () => {
    const me = account(0x62)
    chain = uneven(3000, 10)
    parallel = 8
    let n = 0
    onPage = async (feed) => {
      if (feed === 'all' && ++n >= 6) throw new Error('down')
    }
    await expect(engine.syncHistory(me)).rejects.toThrow('down')
    expectNoHole(me)
    onPage = async () => {}
    expect(allFeed(await engine.syncHistory(me))).toMatchObject({ count: 3000, complete: true })
  }, 20_000)

  it('a one-at-a-time queue gets no windows', async () => {
    chain = uneven(1000, 3)
    await engine.syncHistory(account(0x63))
    expect(requests.filter((r) => r.min !== undefined).length).toBe(0)
  })
})

describe('row cap (ADR 0054)', () => {
  it('drops whole old days past the cap, keeps their day sums and never reads below the floor again', async () => {
    const { EMPTY_FILTERS } = await import('../src/shared/historyData')
    const me = account(0x7a)
    const DAY = 86_400_000
    const day0 = Math.floor(Date.now() / DAY) * DAY - 6 * DAY
    // 5 days of 100 txs each, the newest day yesterday
    chain = []
    for (let k = 0; k < 5; k++) for (let i = 0; i < 100; i++) chain.push(tx(10_000 + k * 100 + i, day0 + k * DAY + 3_600_000 + i * 1000))
    const q = { days: 30, filters: EMPTY_FILTERS, page: 0, pageSize: 50, tokens: [] }
    // known fee parameters: the processing context (and so stored day sums) exists, as in the app
    setRowsEnv({ network: () => 'shasta', tokens: () => [], chainParameters: async () => [{ key: 'getMemoFee', value: 1_000_000 }] })
    engine.setRowCap(150)
    try {
      const st = allFeed(await engine.syncHistory(me))
      // the 150th newest row lies in the second newest day: everything before that day is gone
      const cut = day0 + 3 * DAY
      expect(st).toMatchObject({ count: 200, oldest: cut, complete: false })
      expect((st as any).floor).toBe(cut)
      const r = await engine.historyQuery(me, q)
      expect(r.total).toBe(200) // rows that can be paged
      expect(r.rangeTotal).toBe(500) // totals still cover the dropped days
      expect(r.totals.txs).toBe(500)
      // nothing below the floor is requested again
      await new Promise((res) => setTimeout(res, 5100))
      requests.length = 0
      const again = allFeed(await engine.syncHistory(me))
      expect(requests.every((x) => x.max === undefined || x.max >= cut)).toBe(true)
      expect(again.count).toBe(200)
      // a cold start (index rebuilt from the database) still has the frozen days
      const s = await engine.historySummary(me, 30)
      if (s) expect(s.rangeTotal).toBe(500)
    } finally {
      engine.setRowCap(100_000)
    }
  }, 20_000)
})
