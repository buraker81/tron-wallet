/**
 * Waiting for a broadcast tx (renderer side). The full node reports a tx once it is in a block (~3 s); the solidity
 * node only after ~19 blocks (~1 min), so receipts and the history feed both read at the latest block.
 */

/** Delay before receipt poll number `attempt` (0-based): every 3 s for 30 s, then every 10 s; undefined = give up (~3 min). */
export function receiptPollDelay(attempt: number): number | undefined {
  if (attempt < 10) return 3_000
  if (attempt < 25) return 10_000
  return undefined
}

/**
 * After a tx of an address is in a block: when history views sync (ms). The feed is read at the latest block, so
 * the first sync finds it within seconds; the second catches a node that indexes late.
 */
export const HISTORY_SYNC_DELAYS_MS = [3_000, 30_000]

/** Addresses a tx touches as far as the UI knows: explicit list, else sender + recipient. Empty = unknown. */
export function touchedAddresses(o: { touch?: string[]; from?: string; to?: string }): string[] {
  if (o.touch?.length) return [...new Set(o.touch)]
  return [...new Set([o.from, o.to].filter((x): x is string => !!x && /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(x)))]
}
