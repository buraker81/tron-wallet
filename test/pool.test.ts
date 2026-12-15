import { describe, expect, it } from 'vitest'
import { runPool } from '../src/shared/pool'

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('runPool', () => {
  it('visits every item once, in order, with at most `size` in flight', async () => {
    const seen: number[] = []
    let active = 0
    let most = 0
    await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
      seen.push(n)
      most = Math.max(most, ++active)
      await tick()
      active--
    })
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(most).toBe(3)
  })

  it('starts nothing new after a failure, waits for the calls in flight, then throws', async () => {
    const started: number[] = []
    let finished = 0
    const run = runPool([1, 2, 3, 4, 5], 2, async (n) => {
      started.push(n)
      if (n === 1) throw new Error('boom')
      await tick(15)
      finished++
    })
    await expect(run).rejects.toThrow('boom')
    expect(started).toEqual([1, 2])
    expect(finished).toBe(1)
  })

  it('stops when asked to', async () => {
    let n = 0
    await runPool([1, 2, 3, 4], 1, async () => void n++, () => n >= 2)
    expect(n).toBe(2)
  })
})
