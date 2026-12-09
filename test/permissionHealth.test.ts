import { describe, expect, it } from 'vitest'
import { permissionHealth } from '../src/shared/permissionHealth'
import { DEFAULT_OPS, PRESETS, encodeOperations } from '../src/shared/operations'
import type { AccountPermissions, Permission, PublicKey } from '../src/shared/types'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const C = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'
const key = (id: number, address: string, canSign = true): PublicKey => ({ id, address, source: 'file', canSign })
const owner = (threshold: number, addrs: string[], w = 1): Permission => ({
  type: 0, permission_name: 'owner', threshold, keys: addrs.map((address) => ({ address, weight: w }))
})
const active = (threshold: number, addrs: string[], operations = DEFAULT_OPS, name = 'active0'): Permission => ({
  type: 2, permission_name: name, threshold, operations, keys: addrs.map((address) => ({ address, weight: 1 }))
})
const perms = (o: Permission | null, actives: Permission[], witness: Permission | null = null): AccountPermissions => ({ owner: o, witness, actives })
const ids = (p: AccountPermissions, held: PublicKey[]) => permissionHealth(p, A, held).map((f) => f.id)
const held = [key(1, A), key(2, B), key(3, C)]

describe('permissionHealth', () => {
  it('healthy 2-of-3 has no findings', () => {
    expect(ids(perms(owner(2, [A, B, C]), [active(2, [A, B, C])]), held)).toEqual([])
  })

  it('null permissions yield nothing; missing owner is info', () => {
    expect(permissionHealth(null, A, held)).toEqual([])
    expect(permissionHealth(perms(null, []), A, held)[0]).toMatchObject({ id: 'default-permissions', severity: 'info' })
  })

  it('flags an unreachable threshold as high', () => {
    const f = permissionHealth(perms(owner(3, [A, B]), [active(1, [A])]), A, held)
    expect(f[0]).toMatchObject({ severity: 'high', id: 'threshold-unreachable-owner' })
  })

  it('flags one key reaching the threshold of a multi-key permission', () => {
    const f = permissionHealth(perms(owner(1, [A, B]), [active(2, [A, B])]), A, held)
    expect(f.find((x) => x.id === 'threshold-meaningless-owner')?.severity).toBe('high')
  })

  it('flags single key owner + full active', () => {
    const all = PRESETS.find((p) => p.name === 'All')!.ids
    expect(ids(perms(owner(1, [A]), [active(1, [A], encodeOperations(all))]), held)).toContain('single-key-all')
    expect(ids(perms(owner(1, [A]), [active(1, [A])]), held)).not.toContain('single-key-all')
  })

  it('active with permission-update: high when below owner threshold, else medium', () => {
    const ops = encodeOperations([1, 46])
    const low = permissionHealth(perms(owner(2, [A, B]), [active(1, [A, B], ops)]), A, held)
    expect(low.find((x) => x.id.startsWith('active-can-update'))?.severity).toBe('high')
    const same = permissionHealth(perms(owner(2, [A, B]), [active(2, [A, B], ops)]), A, held)
    expect(same.find((x) => x.id.startsWith('active-can-update'))?.severity).toBe('medium')
  })

  it('owner outside the wallet and external active keys', () => {
    const f = ids(perms(owner(2, [A, B, C]), [active(1, [A, C])]), [key(1, A)])
    expect(f).toContain('owner-external')
    expect(f).toContain('keys-external-active0')
  })

  it('watch-only holders do not count', () => {
    expect(ids(perms(owner(1, [B]), [active(1, [B])]), [key(2, B, false)])).toContain('owner-external')
  })

  it('empty operations and witness oddities', () => {
    const w: Permission = { type: 1, permission_name: 'witness', threshold: 1, keys: [{ address: A, weight: 1 }, { address: B, weight: 1 }] }
    const f = ids(perms(owner(1, [A]), [active(1, [A], encodeOperations([]))], w), held)
    expect(f).toContain('active-empty-active0')
    expect(f).toContain('witness-oddity')
    const w2: Permission = { ...w, keys: [{ address: 'TZzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz', weight: 1 }] }
    expect(permissionHealth(perms(owner(1, [A]), [active(1, [A])], w2), A, held).find((x) => x.id === 'witness-oddity')?.severity).toBe('low')
  })

  it('sorted by severity', () => {
    const f = permissionHealth(perms(owner(3, [A, B]), [active(1, [A], encodeOperations([]))]), A, held)
    const rank = { high: 0, medium: 1, low: 2, info: 3 }
    expect(f.map((x) => rank[x.severity])).toEqual([...f.map((x) => rank[x.severity])].sort())
  })
})
