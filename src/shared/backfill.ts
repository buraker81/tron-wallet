/**
 * Parallel backfill of one history feed (ADR 0051): the time range below the stored rows is cut into adjacent
 * windows read side by side. The last window has no lower bound, so reading it to its end proves that the account's
 * first tx was reached, whatever the estimate of the windows was.
 */
export interface Part {
  /** inclusive block time bounds (ms); undefined = open */
  min?: number
  max?: number
  /** oldest / newest row time read so far */
  oldest?: number
  newest?: number
  pages: number
  /** every page of the window was read */
  done: boolean
}

/** pages a window is expected to hold */
export const PART_PAGES = 3
/** nothing on any TRON network is older than this (mainnet genesis: 2018-06-25) */
const FIRST_BLOCK_MS = 1_529_000_000_000

export const newPart = (max?: number, min?: number): Part => ({ min, max, pages: 0, done: false })

/**
 * `count` windows below `max`, newest first, each about PART_PAGES pages at `msPerPage`. Neighbours overlap by a
 * millisecond: no row is lost whether the API's bounds are inclusive or not (a row read twice is stored once).
 */
export function planParts(max: number, msPerPage: number, count: number): Part[] {
  const width = Math.max(3000, Math.ceil(msPerPage * PART_PAGES))
  const parts: Part[] = []
  let top = max
  while (parts.length < count - 1 && top - width > FIRST_BLOCK_MS) {
    parts.push(newPart(top, top - width))
    top = top - width + 1
  }
  parts.push(newPart(top))
  return parts
}

/** The window went below its start: the next one can begin at its oldest row without reading the same page forever. */
export const advanced = (p: Part): boolean => p.oldest !== undefined && p.oldest < (p.max ?? p.newest ?? 0)

/**
 * What can be recorded as stored without a hole: rows down to `oldest`, i.e. the finished windows from the top plus
 * the read part of the first unfinished one. `last` is the lowest window counted; `complete` = the account's first
 * tx was reached.
 */
export function storedPrefix(parts: readonly Part[]): { oldest?: number; complete: boolean; last: Part } {
  let oldest: number | undefined
  let last = parts[0]
  for (const p of parts) {
    last = p
    if (p.oldest !== undefined) oldest = oldest === undefined ? p.oldest : Math.min(oldest, p.oldest)
    if (!p.done) return { oldest, complete: false, last }
  }
  return { oldest, complete: last.min === undefined, last }
}

/**
 * ADR 0054: where to cut a capped account, or undefined when no feed is over `cap` × 1.25. `kth` = per feed the
 * time of its `cap`-th newest row (undefined = the feed has fewer). The cut is the start of the UTC day holding the
 * newest of those times (the densest feed keeps ~cap rows, the others fewer, every kept day whole), never today.
 */
export function capCutoff(counts: readonly number[], kth: readonly (number | undefined)[], cap: number, now: number): number | undefined {
  if (!counts.some((n) => n > cap * 1.25)) return undefined
  const times = kth.filter((t): t is number => t !== undefined)
  if (!times.length) return undefined
  const day = 86_400_000
  const cut = Math.floor(Math.max(...times) / day) * day
  return Math.min(cut, Math.floor(now / day) * day)
}

/** time covered per page of a window, for the next round's windows; undefined = nothing to go by */
export function msPerPage(p: Part): number | undefined {
  const top = p.max ?? p.newest
  return top === undefined || p.oldest === undefined || !p.pages || top <= p.oldest ? undefined : (top - p.oldest) / p.pages
}
