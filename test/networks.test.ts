import { describe, expect, it } from 'vitest'
import { NETWORKS, genesisCheck, networkForGenesis } from '../src/main/networks'

const SHASTA = '0000000000000000de1aa88295e1fcf982742f773e0419c5a9c134c994a9059e'
const NILE = '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc'
const MAINNET = '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc'

describe('networkForGenesis', () => {
  it('maps each known genesis block id to its network', () => {
    expect(networkForGenesis(SHASTA)).toBe('shasta')
    expect(networkForGenesis(NILE)).toBe('nile')
    expect(networkForGenesis(MAINNET)).toBe('mainnet')
  })

  it('ignores case and surrounding whitespace', () => {
    expect(networkForGenesis(` ${NILE.toUpperCase()} `)).toBe('nile')
  })

  it('returns undefined for unknown or missing ids', () => {
    expect(networkForGenesis('ab'.repeat(32))).toBeUndefined()
    expect(networkForGenesis('')).toBeUndefined()
    expect(networkForGenesis(undefined)).toBeUndefined()
  })

  it('has distinct genesis ids per network', () => {
    const ids = Object.values(NETWORKS).map((n) => n.genesis)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('genesisCheck', () => {
  it('ok when the genesis matches the expected network', () => {
    expect(genesisCheck('shasta', SHASTA)).toEqual({ status: 'ok', actual: 'shasta', genesis: SHASTA })
  })

  it('mismatch names the real network (Nile URL saved as Shasta)', () => {
    expect(genesisCheck('shasta', NILE)).toEqual({ status: 'mismatch', actual: 'nile', genesis: NILE })
    expect(genesisCheck('mainnet', SHASTA).actual).toBe('shasta')
  })

  it('unknown for a private chain or a missing block id', () => {
    const c = genesisCheck('mainnet', 'ab'.repeat(32))
    expect(c.status).toBe('unknown')
    expect(c.actual).toBeUndefined()
    expect(genesisCheck('nile', undefined).status).toBe('unknown')
  })
})
