import { describe, expect, it } from 'vitest'
import { buildTemplate, diffPermissions, validateProposal, TRANSFER_OPS } from '../src/shared/permissionTemplates'
import { DEFAULT_OPS, encodeOperations } from '../src/shared/operations'
import type { AccountPermissions, PublicKey } from '../src/shared/types'

const A = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const B = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs'
const C = 'TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf'
const D = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
const key = (id: number, address: string, canSign = true): PublicKey => ({ id, address, source: 'file', canSign })
const ctx = (held: PublicKey[], extra = {}) => ({ address: A, held, trx: 500, feeTrx: 100, ...extra })

describe('buildTemplate', () => {
  it('2-of-3: owner and active 2 of 3, default ops', () => {
    const p = buildTemplate('multisig', { keys: [A, B, C] })
    expect(p.owner.threshold).toBe(2)
    expect(p.owner.keys).toHaveLength(3)
    expect(p.actives[0]).toMatchObject({ type: 2, threshold: 2, operations: DEFAULT_OPS })
  })

  it('hot/cold: cold owner threshold, hot key transfers only', () => {
    const p = buildTemplate('hotcold', { keys: [A, B], hot: C, threshold: 2 })
    expect(p.owner.threshold).toBe(2)
    expect(p.actives[0].keys).toEqual([{ address: C, weight: 1 }])
    expect(p.actives[0].operations).toBe(TRANSFER_OPS)
    expect(TRANSFER_OPS).toBe(encodeOperations([1, 2, 31]))
  })

  it('team: owner needs one more than active, capped by members', () => {
    expect(buildTemplate('team', { keys: [A, B, C, D], threshold: 2 })).toMatchObject({ owner: { threshold: 3 }, actives: [{ threshold: 2 }] })
    expect(buildTemplate('team', { keys: [A, B], threshold: 2 }).owner.threshold).toBe(2)
  })

  it('custom keeps the current permissions', () => {
    const cur: AccountPermissions = { owner: { type: 0, permission_name: 'owner', threshold: 1, keys: [{ address: A, weight: 1 }] }, witness: null, actives: [] }
    expect(buildTemplate('custom', { keys: [] }, cur).owner).toBe(cur.owner)
  })
})

describe('validateProposal', () => {
  it('accepts a template reachable with wallet keys', () => {
    const r = validateProposal(buildTemplate('multisig', { keys: [A, B, C] }), ctx([key(1, A), key(2, B)]))
    expect(r.errors).toEqual([])
    expect(r.needsOwnerConfirm).toBe(false)
  })

  it('needs an explicit confirm when the owner is outside the wallet', () => {
    const r = validateProposal(buildTemplate('multisig', { keys: [A, B, C] }), ctx([key(1, A)]))
    expect(r.errors).toEqual([])
    expect(r.needsOwnerConfirm).toBe(true)
  })

  it('watch-only keys do not count as reachable', () => {
    const r = validateProposal(buildTemplate('multisig', { keys: [A, B, C] }), ctx([key(1, A), key(2, B, false)]))
    expect(r.needsOwnerConfirm).toBe(true)
  })

  it('reports limit violations', () => {
    const p = buildTemplate('multisig', { keys: [A, B, C] })
    p.owner.threshold = 4
    p.owner.keys.push({ address: A, weight: 0 }, { address: 'bad', weight: 1 }, { address: D, weight: 1 }, { address: D, weight: 1 })
    const r = validateProposal(p, ctx([key(1, A)], { trx: 10 }))
    expect(r.errors.join('|')).toMatch(/at most 5 keys/)
    expect(r.errors.join('|')).toMatch(/not a valid address/)
    expect(r.errors.join('|')).toMatch(/listed twice/)
    expect(r.errors.join('|')).toMatch(/weight must be above 0|every weight/)
    expect(r.errors.join('|')).toMatch(/not enough trx/)
  })

  it('threshold above total weight is an error', () => {
    const p = buildTemplate('multisig', { keys: [A, B] })
    p.owner.threshold = 3
    expect(validateProposal(p, ctx([key(1, A)])).errors.join()).toMatch(/above the total weight 2/)
  })

  it('rejects duplicate / too many actives and warns about op 46', () => {
    const p = buildTemplate('multisig', { keys: [A, B, C] })
    p.actives = Array.from({ length: 9 }, () => ({ ...p.actives[0], operations: encodeOperations([46]) }))
    const r = validateProposal(p, ctx([key(1, A), key(2, B)]))
    expect(r.errors.join()).toMatch(/at most 8/)
    expect(r.errors.join()).toMatch(/unique/)
    expect(r.warnings.join()).toMatch(/AccountPermissionUpdate/)
  })
})

describe('diffPermissions', () => {
  const cur: AccountPermissions = {
    owner: { type: 0, permission_name: 'owner', threshold: 1, keys: [{ address: A, weight: 1 }] },
    witness: null,
    actives: [{ type: 2, permission_name: 'active0', threshold: 1, operations: DEFAULT_OPS, keys: [{ address: A, weight: 1 }] }]
  }

  it('shows threshold, key and new active changes', () => {
    const d = diffPermissions(cur, buildTemplate('hotcold', { keys: [A, B], hot: C, threshold: 2 }))
    const text = d.map((l) => l.text).join('\n')
    expect(text).toContain('owner: threshold 1 -> 2')
    expect(text).toContain(`owner: + ${B}`)
    expect(text).toContain('active "hot": new')
    expect(text).toContain('active "active0": removed')
  })

  it('is all unchanged for identical permissions', () => {
    const d = diffPermissions(cur, { owner: cur.owner!, actives: cur.actives })
    expect(d.every((l) => l.kind === 'same')).toBe(true)
  })

  it('lists operation changes', () => {
    const d = diffPermissions(cur, { owner: cur.owner!, actives: [{ ...cur.actives[0], operations: TRANSFER_OPS }] })
    expect(d.some((l) => l.kind === 'removed' && l.text.includes('operations -'))).toBe(true)
  })
})
