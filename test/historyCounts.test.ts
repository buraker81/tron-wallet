// W45: raw row counts without COUNT(*) on the hot path — sliced count, stored count tied to sync.synced_at.
import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { COUNT_WINDOW, bumpRowCount, countRows, createItemTables, moveRowCount, saveRowCount, storedRowCount } from '../src/main/historyStore'

function db(rows: number, ties = false): DatabaseSync {
  const d = new DatabaseSync(':memory:')
  d.exec(`
    CREATE TABLE rows (network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL, uid TEXT NOT NULL,
      time INTEGER NOT NULL, raw TEXT NOT NULL, PRIMARY KEY (network, address, feed, uid)) WITHOUT ROWID;
    CREATE INDEX rows_by_time ON rows (network, address, feed, time);
    CREATE TABLE sync (network TEXT NOT NULL, address TEXT NOT NULL, feed TEXT NOT NULL, newest INTEGER, oldest INTEGER,
      complete INTEGER NOT NULL DEFAULT 0, synced_at INTEGER, PRIMARY KEY (network, address, feed));
  `)
  createItemTables(d)
  const ins = d.prepare('INSERT INTO rows VALUES (?, ?, ?, ?, ?, ?)')
  d.exec('BEGIN')
  for (let i = 0; i < rows; i++) ins.run('shasta', 'A', 'all', `u${i}`, ties ? Math.floor(i / 7) : i * 3, '{}')
  for (let i = 0; i < 10; i++) ins.run('shasta', 'B', 'all', `u${i}`, i, '{}')
  ins.run('shasta', 'A', 'trc20', 'x', 1, '{}')
  d.exec('COMMIT')
  return d
}
const now = () => Promise.resolve()

describe('row counts', () => {
  it('countRows walks the index in windows and matches COUNT(*)', async () => {
    const W = COUNT_WINDOW
    for (const [n, ties] of [[0, false], [1, false], [W - 1, false], [W, true], [W + 1, false], [3 * W, true], [5 * W + 123, true]] as const) {
      const d = db(n, ties)
      let yields = 0
      const got = await countRows(d, 'shasta', 'A', 'all', async () => void yields++)
      expect(got).toBe(n)
      expect(yields).toBe(n < W ? 0 : Math.floor(n / W))
    }
  })

  it('stored count: valid for the synced_at it was saved with, bumped by inserts, moved by a sync', async () => {
    const d = db(100)
    expect(storedRowCount(d, 'shasta', 'A', 'all')).toBeUndefined()
    bumpRowCount(d, 'shasta', 'A', 'all', 5) // unknown count: no row is created
    expect(storedRowCount(d, 'shasta', 'A', 'all')).toBeUndefined()
    saveRowCount(d, 'shasta', 'A', 'all', await countRows(d, 'shasta', 'A', 'all', now))
    expect(storedRowCount(d, 'shasta', 'A', 'all')).toBe(100)
    bumpRowCount(d, 'shasta', 'A', 'all', 3)
    expect(storedRowCount(d, 'shasta', 'A', 'all')).toBe(103)
    // our sync saves its state: the count follows
    moveRowCount(d, 'shasta', 'A', 'all', null, 1000)
    d.prepare("INSERT INTO sync (network, address, feed, synced_at) VALUES ('shasta', 'A', 'all', 1000)").run()
    expect(storedRowCount(d, 'shasta', 'A', 'all')).toBe(103)
    // something else (an older app version) synced: synced_at moved without the count -> unknown again
    d.prepare("UPDATE sync SET synced_at = 2000 WHERE address = 'A'").run()
    expect(storedRowCount(d, 'shasta', 'A', 'all')).toBeUndefined()
    // a count that was already stale is not revived by a later move
    moveRowCount(d, 'shasta', 'A', 'all', 2000, 3000)
    d.prepare("UPDATE sync SET synced_at = 3000 WHERE address = 'A'").run()
    expect(storedRowCount(d, 'shasta', 'A', 'all')).toBeUndefined()
    // other accounts / feeds untouched
    expect(storedRowCount(d, 'shasta', 'B', 'all')).toBeUndefined()
    saveRowCount(d, 'shasta', 'A', 'trc20', 1)
    expect(storedRowCount(d, 'shasta', 'A', 'trc20')).toBe(1)
  })
})
