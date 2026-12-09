import type { NetworkCheck, NetworkId } from '../shared/types'

/** Only https links to a known explorer host may leave the app (explorer links are `explorer + txid`). */
export function externalUrlAllowed(url: string, explorers: string[] = Object.values(NETWORKS).map((n) => n.explorer)): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'https:' && explorers.some((e) => new URL(e).hostname === u.hostname)
  } catch {
    return false
  }
}

export interface Network {
  id: NetworkId
  label: string
  /** Default public node (TronGrid). Seeded into nodes.json as a built-in node. */
  fullHost: string
  usdt: string
  explorer: string
  /** Tronscan API host (daily account analysis, used for the balance chart) */
  tronscanApi: string
  /** blockID of block 0, used to catch a node added under the wrong network (see nodes.ts genesisCheck) */
  genesis: string
}

export const NETWORKS: Record<NetworkId, Network> = {
  shasta: {
    id: 'shasta',
    label: 'Shasta',
    fullHost: 'https://api.shasta.trongrid.io',
    // Commonly used Shasta test USDT. Override with SHASTA_USDT env var.
    usdt: process.env.SHASTA_USDT || 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
    explorer: 'https://shasta.tronscan.org/#/transaction/',
    tronscanApi: 'https://shastapi.tronscan.org',
    genesis: '0000000000000000de1aa88295e1fcf982742f773e0419c5a9c134c994a9059e'
  },
  nile: {
    id: 'nile',
    label: 'Nile',
    fullHost: 'https://nile.trongrid.io',
    // Nile test USDT. Override with NILE_USDT env var.
    usdt: process.env.NILE_USDT || 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf',
    explorer: 'https://nile.tronscan.org/#/transaction/',
    tronscanApi: 'https://nileapi.tronscan.org',
    genesis: '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc'
  },
  mainnet: {
    id: 'mainnet',
    label: 'Mainnet',
    fullHost: 'https://api.trongrid.io',
    usdt: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    explorer: 'https://tronscan.org/#/transaction/',
    tronscanApi: 'https://apilist.tronscanapi.com',
    genesis: '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc'
  }
}

/** Known network whose genesis block has this id, if any. */
export function networkForGenesis(blockId: string | undefined): NetworkId | undefined {
  const id = blockId?.trim().toLowerCase()
  if (!id) return undefined
  return (Object.keys(NETWORKS) as NetworkId[]).find((n) => NETWORKS[n].genesis === id)
}

/** Compare a node's genesis block id with the network it was added under. */
export function genesisCheck(expected: NetworkId, blockId: string | undefined): NetworkCheck {
  if (!blockId) return { status: 'unknown', error: 'No genesis block in the response' }
  const genesis = blockId.toLowerCase()
  if (genesis === NETWORKS[expected].genesis) return { status: 'ok', actual: expected, genesis }
  const actual = networkForGenesis(genesis)
  return actual
    ? { status: 'mismatch', actual, genesis }
    : { status: 'unknown', genesis, error: 'Genesis block does not match any known network' }
}
