import { describe, expect, it } from 'vitest'
import { pickSigners, walletCanSign } from '../src/shared/signers'
import type { PublicKey } from '../src/shared/types'

const key = (id: number, address: string, canSign = true): PublicKey => ({ id, address, source: 'file', canSign })

describe('pickSigners', () => {
  it('uses the own key alone when it reaches the threshold', () => {
    const r = pickSigners([{ address: 'A', weight: 1 }], 1, [key(1, 'A'), key(2, 'B')], 1)
    expect(r).toEqual({ ids: [1], weight: 1, threshold: 1, enough: true })
  })

  it('adds keys until a 2-of-3 threshold is reached, own key first', () => {
    const perm = [
      { address: 'A', weight: 1 },
      { address: 'B', weight: 1 },
      { address: 'C', weight: 1 }
    ]
    const r = pickSigners(perm, 2, [key(3, 'C'), key(2, 'B'), key(1, 'A')], 1)
    expect(r.ids[0]).toBe(1)
    expect(r.ids).toHaveLength(2)
    expect(r.enough).toBe(true)
  })

  it('prefers heavier keys after the own key', () => {
    const perm = [
      { address: 'B', weight: 1 },
      { address: 'C', weight: 3 }
    ]
    const r = pickSigners(perm, 3, [key(2, 'B'), key(3, 'C')], 1)
    expect(r.ids).toEqual([3])
    expect(r.weight).toBe(3)
  })

  it('moved owner: the account key is not in the permission, another held key signs', () => {
    const r = pickSigners([{ address: 'NEW', weight: 1 }], 1, [key(1, 'OLD'), key(7, 'NEW')], 1)
    expect(r).toEqual({ ids: [7], weight: 1, threshold: 1, enough: true })
  })

  it('reports insufficient weight with what it could collect', () => {
    const perm = [
      { address: 'A', weight: 1 },
      { address: 'B', weight: 1 }
    ]
    const r = pickSigners(perm, 2, [key(1, 'A'), key(9, 'X')], 1)
    expect(r).toEqual({ ids: [1], weight: 1, threshold: 2, enough: false })
  })

  it('skips watch-only keys and duplicate addresses', () => {
    const perm = [
      { address: 'A', weight: 1 },
      { address: 'B', weight: 1 }
    ]
    const r = pickSigners(perm, 2, [key(1, 'A'), key(5, 'A'), key(2, 'B', false)], 1)
    expect(r.ids).toEqual([1])
    expect(r.enough).toBe(false)
  })

  it('handles string weights from the node', () => {
    const r = pickSigners([{ address: 'A', weight: '2' as unknown as number }], 2, [key(1, 'A')], 1)
    expect(r.weight).toBe(2)
    expect(r.enough).toBe(true)
  })
})

describe('walletCanSign', () => {
  const ACC = 'TGzz8gjYiYRqpfmDwnLxfgPuLVNmpCswVp'
  const K = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
  const watch = { id: 5, address: ACC, source: 'watch' as const, canSign: false }
  const mine = { id: 1, address: K, source: 'file' as const, canSign: true }
  it('watch-only without permissions loaded: no', () => {
    expect(walletCanSign(watch, [watch, mine])).toBe(false)
  })
  it('watch-only whose owner moved to a key held here: yes', () => {
    const perms = { owner: { keys: [{ address: K, weight: 1 }], threshold: 1 }, actives: [] }
    expect(walletCanSign(watch, [watch, mine], perms)).toBe(true)
  })
  it('watch-only with a default owner (no permission field): no', () => {
    expect(walletCanSign(watch, [watch, mine], { owner: null, actives: [] })).toBe(false)
  })
  it('own signable key: yes', () => {
    expect(walletCanSign(mine, [mine])).toBe(true)
  })
})
