/**
 * Path of the local SQLite cache (cache.sqlite next to keys.json). The history tables are opened only by the history
 * engine process (ADR 0047); a few small main-process stores (inbox, prices, reminders, sent txs) keep their own
 * tables in the same file. Two processes write the file, so every connection waits for a short lock instead of
 * failing with "database is locked" (engine write transactions last ~12 ms).
 */
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { keysPath } from './key'

export const cachePath = (): string => process.env.CACHE_FILE || join(dirname(keysPath()), 'cache.sqlite')

/** busy timeout for every connection to the cache file (ms) */
export const BUSY_TIMEOUT_MS = 2000

/** Open the cache file with the shared busy timeout. */
export function openCacheDb(path: string = cachePath()): DatabaseSync {
  const d = new DatabaseSync(path)
  d.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  return d
}
