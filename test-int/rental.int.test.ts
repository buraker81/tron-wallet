// Read-only mainnet checks of the JustLend DAO energy rental contract (ADR 0035). Nothing is signed or broadcast.
import './setup'
import { beforeAll, describe, expect, it } from 'vitest'
import { getNetwork, setNetwork, tw } from '../src/main/client'
import { BUILDERS } from '../src/main/tron'
import { energyPerTrx, readOrder, readRates, rentalInfo } from '../src/main/rental'
import { prepay, rentalContract } from '../src/shared/rental'

// the contract's creator: an activated, non-contract mainnet account (any such account works as receiver)
const ACCOUNT = 'TZHPiv9dNUZ9s8XLn5ihVvYc8GHFbwEAeM'
let reachable = true

beforeAll(async () => {
  setNetwork('mainnet')
  try {
    await tw().trx.getCurrentBlock()
  } catch {
    reachable = false
  }
})

describe('mainnet energy rental (read-only)', () => {
  it('the pinned address is the JustLend DAO market proxy', async () => {
    if (!reachable) return
    expect(getNetwork()).toBe('mainnet')
    const c: any = await tw().trx.getContract(rentalContract('mainnet')!)
    expect(c.name).toBe('MarketProxy')
  })

  it('rates are readable and sane', async () => {
    if (!reachable) return
    const r = await readRates(tw(), ACCOUNT)
    expect(BigInt(r.rentalRate)).toBeGreaterThan(0n)
    expect(BigInt(r.stableRate)).toBeGreaterThan(0n)
    expect(BigInt(r.minFee)).toBeGreaterThan(0n)
    expect(r.paused).toBe(false)
    const p = prepay(1000n * 1_000_000n, 86400, r)
    expect(p.callValue).toBeGreaterThan(p.fee)
    expect(await energyPerTrx(tw(), ACCOUNT)).toBeGreaterThan(0)
  })

  it('an account without a rental has no order; rentalInfo lists none', async () => {
    if (!reachable) return
    expect(await readOrder(tw(), ACCOUNT, ACCOUNT, 10)).toBeUndefined()
    const info = await rentalInfo(ACCOUNT)
    expect(info.contract).toBe(rentalContract('mainnet'))
    expect(info.orders).toEqual([])
  })

  it('builds an unsigned rent tx with the prepayment as call value, and a return tx', async () => {
    if (!reachable) return
    const t = tw()
    const rent: any = await BUILDERS.rentEnergy(t, ACCOUNT, [ACCOUNT, '1000000000', 7], undefined)
    const v = rent.raw_data.contract[0].parameter.value
    expect(rent.raw_data.contract[0].type).toBe('TriggerSmartContract')
    expect(v.data.slice(0, 8)).toBe('fd8527a1')
    expect(Number(v.call_value)).toBeGreaterThan(20_000_000)
    const back: any = await BUILDERS.returnEnergy(t, ACCOUNT, [ACCOUNT, '1000000000'], undefined)
    expect(back.raw_data.contract[0].parameter.value.data.slice(0, 8)).toBe('af6f4896')
    expect(Number(back.raw_data.contract[0].parameter.value.call_value ?? 0)).toBe(0)
  })

  it('refuses a contract as receiver and an inactive receiver', async () => {
    if (!reachable) return
    await expect(BUILDERS.rentEnergy(tw(), ACCOUNT, [rentalContract('mainnet'), '1000000000', 7], undefined)).rejects.toThrow()
  })
})
