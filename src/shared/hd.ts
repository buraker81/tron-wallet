/** Pure HD helpers shared by main and renderer. */

/** BIP32 non-hardened child indexes are 0 .. 2^31 - 1. */
export const MAX_HD_INDEX = 2 ** 31 - 1

/** Parse a user-typed index; returns an error message instead of throwing. */
export function parseHdIndex(raw: string | number): { index?: number; error?: string } {
  const s = String(raw).trim()
  if (!/^\d+$/.test(s)) return { error: 'Index must be a non-negative integer' }
  const n = Number(s)
  if (!Number.isSafeInteger(n) || n > MAX_HD_INDEX) return { error: `Index must be between 0 and ${MAX_HD_INDEX}` }
  return { index: n }
}

/** Indexes below `nextIndex` that have no key in the vault (sorted ascending). */
export function hdGaps(indexes: number[], nextIndex: number): number[] {
  const have = new Set(indexes)
  const out: number[] = []
  for (let i = 0; i < nextIndex; i++) if (!have.has(i)) out.push(i)
  return out
}

/** Compact display of a sorted index list: [0,1,2,5,7,8] -> "0-2, 5, 7-8". */
export function formatRanges(list: number[]): string {
  const parts: string[] = []
  for (let i = 0; i < list.length; i++) {
    const start = list[i]
    while (i + 1 < list.length && list[i + 1] === list[i] + 1) i++
    parts.push(start === list[i] ? `${start}` : `${start}-${list[i]}`)
  }
  return parts.join(', ')
}
