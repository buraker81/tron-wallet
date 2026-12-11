import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MAX_ADDRESSES, MAX_AGE_MS, MAX_PRICES, MAX_SRS, StateStore, isWalletAddress } from '../src/main/stateCache'
import { formatAge, freshnessText } from '../src/shared/freshness'
import type { Balances } from '../src/shared/types'

let dir: string
let file: string
let clock = 1_700_000_000_000
const now = () => clock

const bal = (address: string, trx = 1): Balances =>
  ({
    address, activated: true, trx, usdt: 2, tokens: [], energy: { used: 0, limit: 0 }, bandwidth: { used: 0, limit: 600 },
    frozen: [], unfreezing: [], tronPower: 0, delegatedOut: { energy: 0, bandwidth: 0 }, delegatedIn: { energy: 0, bandwidth: 0 }, votes: []
  }) as Balances

const store = () => new StateStore(() => file, { now, debounceMs: 50 })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'state-cache-test-'))
  file = join(dir, 'state-cache.json')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

describe('StateStore', () => {
  it('stores per network and returns copies', () => {
    const s = store()
    s.putBalance('mainnet', bal('TA', 5))
    s.putBalance('shasta', bal('TA', 7))
    expect(s.slice('mainnet').balances.TA.value.trx).toBe(5)
    expect(s.slice('shasta').balances.TA.value.trx).toBe(7)
    expect(s.slice('nile').balances).toEqual({})
    const copy = s.slice('mainnet')
    copy.balances.TA.value.trx = 99
    expect(s.slice('mainnet').balances.TA.value.trx).toBe(5)
  })

  it('records the time of the successful read', () => {
    const s = store()
    s.putBalance('mainnet', bal('TA'))
    expect(s.slice('mainnet').balances.TA.at).toBe(clock)
    clock += 60_000
    s.putBalance('mainnet', bal('TA', 3))
    expect(s.slice('mainnet').balances.TA.at).toBe(clock)
  })

  it('writes debounced and atomically (no tmp file left), and reloads', async () => {
    const s = store()
    s.putBalance('mainnet', bal('TA', 5))
    s.putBalance('mainnet', bal('TB', 6))
    expect(existsSync(file)).toBe(false)
    await vi.advanceTimersByTimeAsync(60)
    expect(existsSync(file)).toBe(true)
    expect(readdirSync(dir)).toEqual(['state-cache.json'])
    const again = store().slice('mainnet')
    expect(Object.keys(again.balances).sort()).toEqual(['TA', 'TB'])
  })

  it('flush writes at once', () => {
    const s = store()
    s.putSrs('mainnet', [{ address: 'TS', name: 'sr', votes: 1 }])
    s.flush()
    expect(JSON.parse(readFileSync(file, 'utf8')).networks.mainnet.srs.value[0].name).toBe('sr')
  })

  it('holds public data only: no key material fields', () => {
    const s = store()
    s.putBalance('mainnet', bal('TA'))
    s.flush()
    const text = readFileSync(file, 'utf8')
    expect(text).not.toMatch(/privateKey|mnemonic|password/i)
  })

  it('is bounded: addresses (oldest dropped), SRs, prices', () => {
    const s = store()
    for (let i = 0; i < MAX_ADDRESSES + 5; i++) {
      clock += 1000
      s.putBalance('mainnet', bal(`T${i}`))
    }
    const keys = Object.keys(s.slice('mainnet').balances)
    expect(keys).toHaveLength(MAX_ADDRESSES)
    expect(keys).not.toContain('T0')
    expect(keys).toContain(`T${MAX_ADDRESSES + 4}`)
    s.putSrs('mainnet', Array.from({ length: MAX_SRS + 40 }, (_, i) => ({ address: `S${i}`, name: 'n', votes: i })))
    expect(s.slice('mainnet').srs!.value).toHaveLength(MAX_SRS)
    s.putPrices('mainnet', Object.fromEntries(Array.from({ length: MAX_PRICES + 10 }, (_, i) => [`id${i}`, 1])))
    expect(Object.keys(s.slice('mainnet').prices!.value)).toHaveLength(MAX_PRICES)
  })

  it('ignores a corrupt, foreign-version or wrongly shaped file', () => {
    writeFileSync(file, '{not json')
    expect(store().slice('mainnet').balances).toEqual({})
    writeFileSync(file, JSON.stringify({ version: 99, networks: { mainnet: { balances: { TA: { at: clock, value: bal('TA') } } } } }))
    expect(store().slice('mainnet').balances).toEqual({})
    writeFileSync(file, JSON.stringify({ version: 1, networks: { mainnet: { balances: { TA: { at: 'x', value: bal('TA') }, TB: { at: clock, value: bal('OTHER') } } } } }))
    expect(store().slice('mainnet').balances).toEqual({})
  })

  it('drops entries older than 30 days on load', () => {
    const s = store()
    s.putBalance('mainnet', bal('TA'))
    s.flush()
    clock += MAX_AGE_MS + 1000
    expect(store().slice('mainnet').balances).toEqual({})
  })

  it('a missing directory is created, a failing write is ignored', () => {
    const nested = new StateStore(() => join(dir, 'a', 'b', 'state-cache.json'), { now })
    nested.putBalance('mainnet', bal('TA'))
    nested.flush()
    expect(statSync(join(dir, 'a', 'b', 'state-cache.json')).isFile()).toBe(true)
    const bad = new StateStore(() => join(dir, 'a', 'b', 'state-cache.json', 'x'), { now })
    bad.putBalance('mainnet', bal('TA'))
    expect(() => bad.flush()).not.toThrow()
  })
})

describe('wallet addresses only', () => {
  it('a typed recipient is not a wallet address', () => {
    expect(isWalletAddress('TMine', () => ['TMine'])).toBe(true)
    expect(isWalletAddress('TStranger', () => ['TMine'])).toBe(false)
  })
})

describe('staleness text', () => {
  it('formats ages', () => {
    expect(formatAge(12_000)).toBe('12 s')
    expect(formatAge(5 * 60_000)).toBe('5 min')
    expect(formatAge(3 * 3600_000)).toBe('3 h')
    expect(formatAge(72 * 3600_000)).toBe('3 d')
    expect(formatAge(-5)).toBe('0 s')
  })
  it('says what the numbers are', () => {
    const t = 10_000_000
    expect(freshnessText({ at: t - 120_000, cached: true, loading: true, now: t })).toBe('updating…')
    expect(freshnessText({ at: t - 120_000, cached: true, loading: false, now: t })).toBe('saved 2 min ago')
    expect(freshnessText({ at: t - 2_000, cached: false, loading: false, now: t })).toBe('updated just now')
    expect(freshnessText({ at: t - 30_000, cached: false, loading: true, now: t })).toBe('updated 30 s ago')
  })
})

describe('the cache never feeds a decision (ADR 0048)', () => {
  const root = join(__dirname, '..', 'src', 'main')
  const src = (f: string) => readFileSync(join(root, f), 'utf8')
  const importsCache = (f: string) => /from '\.\/stateCache'/.test(src(f))

  it('signing, estimate, policy, recipient, recurring, cold, insights and contract modules do not import it', () => {
    for (const f of [
      'multisig.ts', 'estimate.ts', 'feeModel.ts', 'policies.ts', 'safety.ts', 'recurring.ts', 'cold.ts', 'insights.ts',
      'contract.ts', 'rental.ts', 'nft.ts', 'inbox.ts', 'invoices.ts', 'portfolio.ts', 'srRewards.ts', 'client.ts', 'requestCache.ts'
    ]) {
      expect(existsSync(join(root, f)), `${f} exists`).toBe(true)
      expect(importsCache(f), `${f} must not import stateCache`).toBe(false)
    }
  })

  it('writers only record; only the IPC handler reads a slice', () => {
    for (const f of ['tron.ts', 'prices.ts']) {
      const m = /import \{([^}]*)\} from '\.\/stateCache'/.exec(src(f))
      expect(m, `${f} imports stateCache`).not.toBeNull()
      for (const name of m![1].split(',').map((x) => x.trim())) expect(name).toMatch(/^remember[A-Z]/)
    }
    const readers = readdirSync(root).filter((f) => f.endsWith('.ts') && f !== 'stateCache.ts' && /stateCacheSlice|stateStore/.test(src(f)))
    expect(readers).toEqual(['index.ts'])
  })

  it('tron.balances records after a real read and returns the real result', () => {
    const body = /export async function balances[\s\S]*?\r?\n}\r?\n/.exec(src('tron.ts'))![0]
    expect(body).toMatch(/await balancesRead\(address\)/)
    expect(body).toMatch(/rememberBalance\(network, result\)/)
    expect(body).toMatch(/return result/)
  })
})
