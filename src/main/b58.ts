/**
 * Hex -> base58 address conversion, memoized. Pure (no node / key access), so the history engine process (ADR 0047)
 * can use it. hex -> base58 hashes twice (sha256) per address; history rows repeat the same few addresses.
 */
import { TronWeb } from 'tronweb'

export const SUN = 1_000_000

const b58 = new Map<string, string>()
export const toBase58 = (addr: string): string => {
  if (addr.startsWith('T')) return addr
  let a = b58.get(addr)
  if (a === undefined) {
    if (b58.size >= 100_000) b58.clear()
    b58.set(addr, (a = TronWeb.address.fromHex(addr) as string))
  }
  return a
}
