import { describe, expect, it } from 'vitest'
import { runSync, runYielding, sortStable } from '../src/shared/chunked'

const rnd = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0
  return seed / 4294967296
}

describe('sortStable', () => {
  it('gives the same result as Array.sort, ties included (stability)', () => {
    const r = rnd(7)
    // few distinct keys: lots of ties, so a merge that is not stable shows up in the id order
    const items = Array.from({ length: 5000 }, (_, id) => ({ id, k: Math.floor(r() * 40) }))
    const cmp = (a: { k: number }, b: { k: number }) => b.k - a.k
    for (const run of [1, 7, 64, 1000, 10_000]) {
      expect(runSync(sortStable(items, cmp, run, 13))).toEqual([...items].sort(cmp))
    }
  })

  it('handles empty and tiny inputs and does not modify the input', () => {
    expect(runSync(sortStable([], (a: number, b: number) => a - b))).toEqual([])
    const xs = [3, 1, 2]
    expect(runSync(sortStable(xs, (a, b) => a - b, 1, 1))).toEqual([1, 2, 3])
    expect(xs).toEqual([3, 1, 2])
  })

  it('yields between slices so the caller can pause', async () => {
    const items = Array.from({ length: 5000 }, (_, i) => (i * 7919) % 5000)
    let pauses = 0
    const out = await runYielding(sortStable(items, (a, b) => a - b, 500, 500), async () => void pauses++)
    expect(out).toEqual([...items].sort((a, b) => a - b))
    expect(pauses).toBeGreaterThan(10)
  })
})
