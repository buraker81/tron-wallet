// History sync paging against a fake TronGrid that binds a fingerprint to its query params, like the real one:
// a fingerprint sent with different min / max timestamps is rejected with HTTP 400.
import { rmTemp } from './tmp'
import { afterAll, describe, expect, it } from 'vitest'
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
const requests: { min?: number; max?: number; fingerprint?: string }[] = []

/** newest first, inclusive bounds, fingerprint = offset bound to the params it was issued for */
function fakePage(feed: string, q: { fingerprint?: string; min?: number; max?: number }): string {
  requests.push({ ...q })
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

setRowsEnv({ network: () => 'shasta', tokens: () => [], chainParameters: async () => [] })
engine.setHost({
  network: () => 'shasta',
  cachePath: () => join(dir, 'cache.sqlite'),
  tokens: () => [],
  labels: () => new Map(),
  own: () => new Set([ME]),
  knownBlacklisted: () => [],
  fetchPage: async (_n, _a, feed, q) => ({ text: fakePage(feed, q), source: 'fake', fallback: false }),
  txInfo: async () => undefined,
  checkSenders: async () => 0,
  balanceHistory: async () => ({ points: [], source: 'fake' }),
  progress: () => {},
  saved: () => {}
})

afterAll(() => rmTemp(dir))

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
})
