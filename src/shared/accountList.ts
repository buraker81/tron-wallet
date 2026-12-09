import type { PublicKey } from './types'

/** ADR 0046: pure filter / sort / group logic of the sidebar account list. */

export type AccountSort = 'default' | 'balance' | 'label'
export const SORTS: AccountSort[] = ['default', 'balance', 'label']

/** the part of Balances the list needs */
export interface BalanceLite {
  trx: number
  tokens?: { balance: number | null }[]
}

export const MAX_GROUP_LEN = 40
/** group key of the keys that have no group */
export const UNGROUPED = ''

/** Trim and validate a group name; '' means "no group". Throws on control characters or an over-long name. */
export function normalizeGroup(name: string): string {
  const t = name.trim()
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(t)) throw new Error('Group name has control characters')
  const g = t.replace(/ +/g, ' ')
  if (g.length > MAX_GROUP_LEN) throw new Error(`Group name is longer than ${MAX_GROUP_LEN} characters`)
  return g
}

/** Lowercase search text of a key: id, address, label, group. */
export const haystack = (k: PublicKey): string => `#${k.id} ${k.address} ${k.label ?? ''} ${k.group ?? ''}`.toLowerCase()

export function matchesQuery(k: PublicKey, query: string): boolean {
  const q = query.trim().toLowerCase()
  if (!q) return true
  return haystack(k).includes(q)
}

/** True only when the balance is loaded and TRX and every listed token are zero. Unknown is never "zero". */
export function isZeroBalance(b: BalanceLite | undefined): boolean {
  if (!b) return false
  return b.trx === 0 && (b.tokens ?? []).every((t) => !t.balance)
}

export function sortKeys(keys: PublicKey[], sort: AccountSort, balances: Record<string, BalanceLite | undefined>): PublicKey[] {
  if (sort === 'default') return keys
  const out = [...keys]
  if (sort === 'balance') {
    out.sort((a, b) => {
      const x = balances[a.address]?.trx
      const y = balances[b.address]?.trx
      if (x === undefined && y === undefined) return a.id - b.id
      if (x === undefined) return 1
      if (y === undefined) return -1
      return y - x || a.id - b.id
    })
  } else {
    out.sort((a, b) => {
      const x = (a.label ?? '').toLowerCase()
      const y = (b.label ?? '').toLowerCase()
      if (!x !== !y) return x ? -1 : 1
      return x < y ? -1 : x > y ? 1 : a.id - b.id
    })
  }
  return out
}

export type Row =
  | { type: 'group'; group: string; count: number; shown: number; totalTrx: number; collapsed: boolean }
  | { type: 'key'; key: PublicKey }

export interface ArrangeOpts {
  query: string
  sort: AccountSort
  hideZero: boolean
  collapsed: ReadonlySet<string>
  selectedId?: number
}

export interface Arranged {
  rows: Row[]
  /** keys that passed the filters */
  shown: number
  total: number
  /** distinct group names, sorted */
  groups: string[]
}

const byName = (a: string, b: string): number => {
  const x = a.toLowerCase()
  const y = b.toLowerCase()
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0
}

/**
 * Filter, sort and group. Ungrouped keys come first; named groups follow alphabetically. A group header is emitted
 * only when at least one group exists (otherwise the list stays flat). The total of a group counts the TRX of its
 * signable keys only: a watch-only address can be anyone's, so it never adds to a total.
 */
export function arrangeRows(keys: PublicKey[], balances: Record<string, BalanceLite | undefined>, o: ArrangeOpts): Arranged {
  const groups = [...new Set(keys.map((k) => k.group ?? UNGROUPED).filter((g) => g !== UNGROUPED))].sort(byName)
  const query = o.query.trim()
  const q = query.toLowerCase()
  const visible = (k: PublicKey, groupHit: boolean) =>
    (!q || groupHit || haystack(k).includes(q)) && !(o.hideZero && k.id !== o.selectedId && isZeroBalance(balances[k.address]))
  const sorted = sortKeys(keys, o.sort, balances)
  const rows: Row[] = []
  let shown = 0
  const order = groups.length ? [UNGROUPED, ...groups] : [UNGROUPED]
  for (const g of order) {
    const members = sorted.filter((k) => (k.group ?? UNGROUPED) === g)
    if (!members.length) continue
    const groupHit = !!q && g !== UNGROUPED && g.toLowerCase().includes(q)
    const vis = members.filter((k) => visible(k, groupHit))
    shown += vis.length
    if (!vis.length) continue
    if (groups.length) {
      const totalTrx = members.reduce((s, k) => s + (k.canSign ? (balances[k.address]?.trx ?? 0) : 0), 0)
      // a search shows the groups it hits expanded; collapsing only applies to the browsing view
      const collapsed = !q && o.collapsed.has(g)
      rows.push({ type: 'group', group: g, count: members.length, shown: vis.length, totalTrx, collapsed })
      if (collapsed) continue
    }
    for (const k of vis) rows.push({ type: 'key', key: k })
  }
  return { rows, shown, total: keys.length, groups }
}

export const ROW_KEY = 66
export const ROW_GROUP = 30
export const VIRTUAL_THRESHOLD = 60
export const OVERSCAN = 6

export const rowHeight = (r: Row): number => (r.type === 'group' ? ROW_GROUP : ROW_KEY)

/** prefix offsets: offsets[i] is the top of row i, offsets[rows.length] the total height */
export function rowOffsets(rows: Row[]): number[] {
  const out = new Array<number>(rows.length + 1)
  let y = 0
  for (let i = 0; i < rows.length; i++) {
    out[i] = y
    y += rowHeight(rows[i])
  }
  out[rows.length] = y
  return out
}

/** Index window [start, end) to render for a scroll position; everything when below the threshold. */
export function visibleWindow(offsets: number[], scrollTop: number, viewport: number): { start: number; end: number } {
  const n = offsets.length - 1
  if (n <= VIRTUAL_THRESHOLD) return { start: 0, end: n }
  // binary search: last row whose top <= scrollTop
  let lo = 0
  let hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (offsets[mid] <= scrollTop) lo = mid
    else hi = mid - 1
  }
  let end = lo
  while (end < n && offsets[end] < scrollTop + viewport) end++
  return { start: Math.max(0, lo - OVERSCAN), end: Math.min(n, end + OVERSCAN) }
}

/** scrollTop that brings row i fully into view (unchanged when it already is) */
export function scrollToRow(offsets: number[], i: number, scrollTop: number, viewport: number): number {
  const top = offsets[i]
  const bottom = offsets[i + 1]
  if (top < scrollTop) return top
  if (bottom > scrollTop + viewport) return bottom - viewport
  return scrollTop
}
