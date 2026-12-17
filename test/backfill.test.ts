import { describe, expect, it } from 'vitest'
import { advanced, msPerPage, newPart, planParts, storedPrefix, type Part } from '../src/shared/backfill'
import { limiter } from '../src/shared/pool'

const T = 1_700_000_000_000
const part = (p: Partial<Part>): Part => ({ ...newPart(), ...p })

describe('planParts', () => {
  it('covers everything below max without a gap; the last window is open', () => {
    const parts = planParts(T, 10_000, 4)
    expect(parts.length).toBe(4)
    expect(parts[0].max).toBe(T)
    for (let i = 1; i < 4; i++) expect(parts[i].max!).toBeGreaterThanOrEqual(parts[i - 1].min!)
    expect(parts[3].min).toBeUndefined()
  })
  it('opens no windows before the first TRON block', () => {
    expect(planParts(T, 1e12, 4)).toEqual([newPart(T)])
  })
})

describe('storedPrefix', () => {
  it('stops at the first unfinished window', () => {
    const parts = [part({ min: 80, max: 100, oldest: 85, done: true }), part({ min: 60, max: 81, oldest: 70 }), part({ max: 61, oldest: 10, done: true })]
    expect(storedPrefix(parts)).toEqual({ oldest: 70, complete: false, last: parts[1] })
  })
  it('is complete only when the open window is done too', () => {
    const top = part({ min: 80, max: 100, oldest: 85, done: true })
    expect(storedPrefix([top]).complete).toBe(false)
    expect(storedPrefix([top, part({ max: 81, done: true })])).toMatchObject({ oldest: 85, complete: true })
  })
})

it('advanced / msPerPage', () => {
  expect(advanced(part({ max: 100, oldest: 100 }))).toBe(false)
  expect(advanced(part({ newest: 100, oldest: 40 }))).toBe(true)
  expect(msPerPage(part({ max: 100, oldest: 40, pages: 3 }))).toBe(20)
  expect(msPerPage(part({ max: 100, pages: 1 }))).toBeUndefined()
})

it('limiter: never more than `size` at once, survives failures', async () => {
  const limit = limiter(2)
  let active = 0
  let most = 0
  const run = (i: number): Promise<number> =>
    limit(async () => {
      most = Math.max(most, ++active)
      await new Promise((r) => setTimeout(r, 2))
      active--
      if (i === 1) throw new Error('x')
      return i
    })
  const out = await Promise.allSettled([0, 1, 2, 3, 4].map(run))
  expect(out.filter((o) => o.status === 'fulfilled').length).toBe(4)
  expect(most).toBe(2)
})

it('limiter: a size function is read when places free up, order kept', async () => {
  let size = 1
  const limit = limiter(() => size)
  let active = 0
  let most = 0
  const order: number[] = []
  const run = (i: number): Promise<void> =>
    limit(async () => {
      order.push(i)
      most = Math.max(most, ++active)
      if (i === 0) size = 3 // the first call learns the real size
      await new Promise((r) => setTimeout(r, 2))
      active--
    })
  await Promise.all([0, 1, 2, 3, 4, 5].map(run))
  expect(order).toEqual([0, 1, 2, 3, 4, 5])
  expect(most).toBe(3)
})
