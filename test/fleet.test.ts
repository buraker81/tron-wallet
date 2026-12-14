import { describe, expect, it } from 'vitest'
import {
  TRX,
  balanceString,
  defaultSplit,
  fileSafe,
  memberCsvColumns,
  membersCsv,
  distributionApproval,
  nextLabelNumber,
  numberedLabels,
  planDistribution,
  planGroupSweep,
  randomAmount,
  rangeError,
  rawToString,
  resultsCsv,
  seededRng,
  shuffle,
  sweepApproval,
  stakeFor,
  sweepTrxAmount,
  topUpFor,
  type DistributionInput,
  type FleetMember,
  type SweepMember
} from '../src/shared/fleet'
import { toRawUnits } from '../src/shared/units'

const A = (i: number) => `T${String(i).padStart(33, 'A').replace(/0/g, 'B')}`
const FUNDER = 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy'
const DEST = 'TUjAyeqQMLm4nCHYCBnqYVxTVgsQF9UyAA'
const USDT = { id: 'shasta:trc20:USDT', symbol: 'USDT', decimals: 6 }

const member = (i: number, o: Partial<FleetMember> = {}): FleetMember => ({
  id: 100 + i, address: A(i), label: `drop ${i}`, canSign: true, activated: false, trx: 0, token: 0, ...o
})
const input = (o: Partial<DistributionInput> = {}): DistributionInput => ({
  members: Array.from({ length: 20 }, (_, i) => member(i + 1)),
  split: { tokenOnly: 8, trxOnly: 8, both: 4 },
  trx: { min: '10', max: '20', places: 2 },
  token: { ...USDT, min: '3', max: '5', places: 2 },
  skipFunded: true,
  funder: FUNDER,
  rng: seededRng(42),
  ...o
})

describe('labels', () => {
  it('numbers continue after the highest one used by the prefix', () => {
    expect(nextLabelNumber(['drop 01', 'drop 07', 'drop x', 'other 99', undefined, 'drops 50'], 'drop')).toBe(8)
    expect(nextLabelNumber([], 'drop')).toBe(1)
    expect(nextLabelNumber(['a.b 03'], 'a.b')).toBe(4) // prefix is not a regex
    expect(nextLabelNumber(['axb 03'], 'a.b')).toBe(1)
  })
  it('pads to at least two digits, more when needed', () => {
    expect(numberedLabels('drop', 3)).toEqual(['drop 01', 'drop 02', 'drop 03'])
    expect(numberedLabels('drop', 2, 99)).toEqual(['drop 099', 'drop 100'])
  })
})

describe('random amounts', () => {
  it('stay inside the range with the requested decimals', () => {
    const rng = seededRng(7)
    const r = { min: '3', max: '5', places: 2 }
    for (let i = 0; i < 2000; i++) {
      const a = randomAmount(rng, r)
      expect(Number(a)).toBeGreaterThanOrEqual(3)
      expect(Number(a)).toBeLessThanOrEqual(5)
      expect((a.split('.')[1] ?? '').length).toBeLessThanOrEqual(2)
    }
  })
  it('reach both ends and whole numbers with 0 places', () => {
    const rng = seededRng(1)
    const seen = new Set<string>()
    for (let i = 0; i < 500; i++) seen.add(randomAmount(rng, { min: '10', max: '12', places: 0 }))
    expect([...seen].sort()).toEqual(['10', '11', '12'])
  })
  it('rawToString is exact', () => {
    expect(rawToString(1234500n, 6)).toBe('1.2345')
    expect(rawToString(5n, 6)).toBe('0.000005')
    expect(rawToString(7n, 0)).toBe('7')
  })
  it('range errors', () => {
    expect(rangeError({ min: '3', max: '5', places: 2 }, 6, 'x')).toBeUndefined()
    expect(rangeError({ min: '5', max: '3', places: 2 }, 6, 'x')).toMatch(/below min/)
    expect(rangeError({ min: '0', max: '3', places: 2 }, 6, 'x')).toMatch(/above 0/)
    expect(rangeError({ min: '1.234', max: '3', places: 2 }, 6, 'x')).toMatch(/at most 2 decimal/)
    expect(rangeError({ min: '1', max: '3', places: 7 }, 6, 'x')).toMatch(/0-6/)
    expect(rangeError({ min: 'abc', max: '3', places: 2 }, 6, 'x')).toBeDefined()
  })
  it('shuffle is a permutation and deterministic per seed', () => {
    const a = Array.from({ length: 50 }, (_, i) => i)
    const s1 = shuffle(a, seededRng(3))
    expect([...s1].sort((x, y) => x - y)).toEqual(a)
    expect(shuffle(a, seededRng(3))).toEqual(s1)
    expect(s1).not.toEqual(a)
  })
})

describe('planDistribution', () => {
  it('assigns exclusive token-only / trx-only / both sets and sends TRX first', () => {
    const p = planDistribution(input())
    expect(p.errors).toEqual([])
    const trx = p.rows.filter((r) => r.asset === TRX)
    const tok = p.rows.filter((r) => r.asset !== TRX)
    expect(trx).toHaveLength(12)
    expect(tok).toHaveLength(12)
    expect(p.rows.findIndex((r) => r.asset !== TRX)).toBe(12) // every TRX row before any token row
    const t = new Set(trx.map((r) => r.address))
    const k = new Set(tok.map((r) => r.address))
    const both = [...t].filter((a) => k.has(a))
    expect(both).toHaveLength(4)
    expect(p.counts).toMatchObject({ tokenOnly: 8, trxOnly: 8, both: 4, none: 0, pool: 20 })
    expect(p.tokenOnlyAddresses).toHaveLength(8)
    expect(p.tokenOnlyAddresses.every((a) => !t.has(a))).toBe(true)
    for (const r of trx) expect(Number(r.amount)).toBeGreaterThanOrEqual(10)
    for (const r of tok) expect(Number(r.amount)).toBeLessThanOrEqual(5)
  })
  it('totals are exact sums', () => {
    const p = planDistribution(input())
    const sum = (asset: string, d: number) => p.rows.filter((r) => (asset === TRX ? r.asset === TRX : r.asset !== TRX)).reduce((s, r) => s + toRawUnits(r.amount, d), 0n)
    expect(toRawUnits(p.totals.trx, 6)).toBe(sum(TRX, 6))
    expect(toRawUnits(p.totals.token, 6)).toBe(sum('tok', 6))
  })
  it('same seed, same plan; another seed, another plan', () => {
    expect(planDistribution(input()).rows).toEqual(planDistribution(input()).rows)
    expect(planDistribution(input({ rng: seededRng(43) })).rows).not.toEqual(planDistribution(input()).rows)
  })
  it('skips funded members and the funder; leaves the rest with nothing', () => {
    const members = [member(1, { trx: 5 }), member(2, { token: 1 }), member(3), member(4), { ...member(5), address: FUNDER }]
    const p = planDistribution(input({ members, split: { tokenOnly: 1, trxOnly: 0, both: 0 } }))
    expect(p.errors).toEqual([])
    expect(p.counts).toMatchObject({ members: 4, funded: 2, pool: 2, none: 1 })
    expect(p.rows.every((r) => [A(3), A(4)].includes(r.address))).toBe(true)
    expect(p.warnings.join(' ')).toMatch(/funding address is in the group/)
    // without skipping, funded members can be picked again
    const q = planDistribution(input({ members, split: { tokenOnly: 4, trxOnly: 0, both: 0 }, skipFunded: false }))
    expect(q.errors).toEqual([])
    expect(q.rows).toHaveLength(4)
  })
  it('errors: split larger than the pool, nothing to send, missing token, bad range', () => {
    expect(planDistribution(input({ split: { tokenOnly: 10, trxOnly: 10, both: 1 } })).errors.join()).toMatch(/needs 21 addresses but 20 are available/)
    expect(planDistribution(input({ split: { tokenOnly: 0, trxOnly: 0, both: 0 } })).errors.join()).toMatch(/Nothing to send/)
    expect(planDistribution(input({ token: undefined })).errors.join()).toMatch(/Pick a token/)
    expect(planDistribution(input({ trx: { min: '30', max: '20', places: 2 } })).errors.join()).toMatch(/TRX: max is below min/)
    // TRX only needs no token
    expect(planDistribution(input({ token: undefined, split: { tokenOnly: 0, trxOnly: 5, both: 0 } })).errors).toEqual([])
  })
  it('defaultSplit covers every address', () => {
    for (const n of [0, 1, 2, 5, 20, 33, 200]) {
      const s = defaultSplit(n)
      expect(s.tokenOnly + s.trxOnly + s.both).toBe(n)
      expect(Math.min(s.tokenOnly, s.trxOnly, s.both)).toBeGreaterThanOrEqual(0)
    }
  })
  it('approval items mirror the rows', () => {
    const p = planDistribution(input())
    const items = distributionApproval(FUNDER, p.rows)
    expect(items).toHaveLength(p.rows.length)
    expect(items[0]).toEqual({ from: FUNDER, to: p.rows[0].address, asset: p.rows[0].asset, amount: p.rows[0].amount })
  })
})

const sm = (i: number, o: Partial<SweepMember> = {}, usdt: number | null = 0): SweepMember => ({
  id: 200 + i, address: A(i), label: `drop ${i}`, canSign: true, activated: true, trx: 0,
  tokens: [{ id: USDT.id, symbol: 'USDT', decimals: 6, balance: usdt }], ...o
})
const payer = { id: 1, address: FUNDER, trx: 1000 }

describe('planGroupSweep', () => {
  it('top-up formula: est × 1.15 + 0.5 − trx, rounded up to 0.1', () => {
    expect(topUpFor(0, 1, 13)).toBe(15.5) // 14.95 + 0.5 = 15.45 → 15.5
    expect(topUpFor(20, 1, 13)).toBe(0)
    expect(topUpFor(10, 1, 13)).toBe(5.5)
    expect(topUpFor(0, 0, 13)).toBe(0)
    expect(topUpFor(0, 2, 6.4)).toBe(15.3) // 14.72 + 0.5 = 15.22 → 15.3
  })
  it('token-only member: top-up, token, then the TRX left over', () => {
    const p = planGroupSweep({ members: [sm(1, { activated: false }, 4.2)], to: DEST, assets: [TRX, USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0.3, payer })
    expect(p.errors).toEqual([])
    expect(p.steps.map((s) => s.kind)).toEqual(['topup', 'token', 'trx'])
    expect(p.steps[0]).toMatchObject({ from: FUNDER, to: A(1), amount: '15.5', signerId: 1 })
    expect(p.steps[1]).toMatchObject({ from: A(1), to: DEST, amount: '4.2', signerId: 201 })
    expect(Number(p.steps[2].amount)).toBeCloseTo(15.5 - 13 - 0.3, 6)
    expect(p.topUps).toEqual({ count: 1, trx: 15.5, activations: 1 })
    expect(p.totals.find((t) => t.asset === USDT.id)?.amount).toBe(4.2)
  })
  it('TRX-only member: one TRX step, no top-up', () => {
    const p = planGroupSweep({ members: [sm(1, { trx: 12.34 })], to: DEST, assets: [TRX, USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0, payer })
    expect(p.steps.map((s) => [s.kind, s.amount])).toEqual([['trx', '12.34']])
    expect(p.topUps.count).toBe(0)
  })
  it('skips: destination, watch-only, unloaded, empty, dust', () => {
    const members = [
      sm(1, { address: DEST, trx: 50 }),
      sm(2, { canSign: false, trx: 50 }),
      sm(3, { trx: null }),
      sm(4),
      sm(5, { trx: 0.1 })
    ]
    const p = planGroupSweep({ members, to: DEST, assets: [TRX], tokenFeeTrx: 13, trxFeeTrx: 0.3, payer })
    expect(p.members.map((m) => m.skip)).toEqual(['the destination itself', 'watch-only: no key here', 'balance not loaded', 'nothing to sweep', 'only dust left'])
    expect(p.errors.join()).toMatch(/Nothing to sweep/)
  })
  it('TRX not swept: top-up leftovers stay on members (warned)', () => {
    const p = planGroupSweep({ members: [sm(1, {}, 3)], to: DEST, assets: [USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0.3, payer })
    expect(p.steps.map((s) => s.kind)).toEqual(['topup', 'token'])
    expect(p.members[0].leftover).toBeCloseTo(2.5, 6)
    expect(p.warnings.join()).toMatch(/stays on the members/)
  })
  it("the payer's own fee for each top-up to an active member counts against its TRX", () => {
    const members = [sm(1, { trx: 0 }, 3), sm(2, { trx: 0 }, 3)]
    const run = (trx: number) => planGroupSweep({ members, to: DEST, assets: [USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0, payer: { ...payer, trx } })
    const topUps = run(1000).topUps.trx
    // holding exactly the top-ups is not enough: each top-up burns ~0.27 TRX of bandwidth past the free 600
    expect(run(topUps).errors.join()).toMatch(/gas payer holds/)
    expect(run(topUps + 0.6).errors).toEqual([])
  })

  it('payer problems: missing, inside the group, not enough TRX', () => {
    expect(planGroupSweep({ members: [sm(1, {}, 3)], to: DEST, assets: [USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0 }).members[0].skip).toMatch(/pick a gas payer/)
    const inside = planGroupSweep({ members: [sm(1, {}, 3), sm(2, { address: FUNDER, trx: 100 })], to: DEST, assets: [USDT.id, TRX], tokenFeeTrx: 13, trxFeeTrx: 0, payer })
    expect(inside.errors.join()).toMatch(/gas payer is in the group/)
    const poor = planGroupSweep({ members: [sm(1, { activated: false }, 3), sm(2, { activated: false }, 3)], to: DEST, assets: [USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0, payer: { ...payer, trx: 20 } })
    expect(poor.errors.join()).toMatch(/top-ups need about 33.2 TRX/) // 2 × 15.5 + 2 activations × 1.1
  })
  it('invalid destination and no assets are errors', () => {
    expect(planGroupSweep({ members: [sm(1, { trx: 5 })], to: 'nope', assets: [TRX], tokenFeeTrx: 1, trxFeeTrx: 0, payer }).errors.join()).toMatch(/not a valid address/)
    expect(planGroupSweep({ members: [sm(1, { trx: 5 })], to: DEST, assets: [], tokenFeeTrx: 1, trxFeeTrx: 0, payer }).errors.join()).toMatch(/at least one asset/)
  })
  it('approval: the TRX step is approved up to balance + top-up', () => {
    const members = [sm(1, { trx: 1 }, 4)]
    const p = planGroupSweep({ members, to: DEST, assets: [TRX, USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0.3, payer })
    const items = sweepApproval(p, { members })
    expect(items.map((i) => [i.from, i.to, i.asset, i.amount])).toEqual([
      [FUNDER, A(1), TRX, '14.5'],
      [A(1), DEST, USDT.id, '4'],
      [A(1), DEST, TRX, '15.5']
    ])
  })
  it('sweepTrxAmount and balanceString round down', () => {
    expect(sweepTrxAmount(10, 0.268)).toBe(9.732)
    expect(sweepTrxAmount(0.2, 0.268)).toBe(0)
    expect(balanceString(4.2, 6)).toBe('4.2')
    expect(balanceString(1.23456789, 6)).toBe('1.234567')
    expect(balanceString(0.1 + 0.2, 6)).toBe('0.3')
  })
})

describe('resultsCsv', () => {
  it('writes the actual amount, status and guards formulas', () => {
    const csv = resultsCsv(
      [{ id: 'a', from: FUNDER, to: DEST, label: '=cmd', symbol: 'TRX', amount: '1.5' }],
      { a: { state: 'sent', txid: 'ff', amount: '1.4' } }
    )
    expect(csv.split('\n')[1]).toBe(`${FUNDER},${DEST},'=cmd,1.4,TRX,sent,ff,`)
  })
})

describe('membersCsv', () => {
  const tokens = [{ id: USDT.id, symbol: 'USDT', builtin: true }, { id: 'shasta:trc10:1000655', symbol: 'T10' }]
  const hd = { id: 7, address: A(1), label: 'drop 01', source: 'hd' as const, canSign: true, group: 'drop', hd: { mnemonicId: 'ab12', index: 3, path: "m/44'/195'/0'/0/3" } }
  const watch = { id: 8, address: A(2), label: '=HYPERLINK("x")', source: 'watch' as const, canSign: false, group: 'drop' }
  const bal = { activated: true, trx: 12.5, tokens: [{ id: USDT.id, balance: 4.2 }], energy: { used: 100, limit: 300 }, bandwidth: { used: 700, limit: 600 } }

  it('default columns: name, address, trx, the built-in token', () => {
    expect(memberCsvColumns(tokens).filter((c) => c.default).map((c) => c.id)).toEqual(['name', 'address', 'trx', `token:${USDT.id}`])
  })
  it('writes picked columns in the fixed order, empty cells for unloaded balances, formula guard', () => {
    const csv = membersCsv(
      [{ key: hd, balance: bal, seedName: 'airdrop seed' }, { key: watch }],
      ['trx', 'name', 'address', 'type', 'seed', 'index', 'path', `token:${USDT.id}`, 'token:shasta:trc10:1000655', 'energy', 'bandwidth', 'activated'],
      tokens
    )
    expect(csv.split('\n')).toEqual([
      'name,address,type,seed,index,path,activated,trx,USDT,T10,energy left,bandwidth left',
      `drop 01,${A(1)},hd,airdrop seed,3,m/44'/195'/0'/0/3,yes,12.5,4.2,0,200,0`,
      `"'=HYPERLINK(""x"")",${A(2)},watch-only,,,,,,,,,`,
      ''
    ])
  })
  it('seed falls back to the seed id when its name is unknown; no column is a refusal', () => {
    expect(membersCsv([{ key: hd }], ['seed', 'group', 'id'], tokens)).toBe('group,id,seed\ndrop,7,ab12\n')
    expect(() => membersCsv([{ key: hd }], [], tokens)).toThrow(/at least one column/)
  })
  it('never offers a secret as a column', () => {
    expect(memberCsvColumns(tokens).map((c) => c.id).join()).not.toMatch(/key|private|phrase|mnemonic|secret/)
  })
  it('fileSafe', () => {
    expect(fileSafe(' air drop/1 ')).toBe('air-drop-1')
    expect(fileSafe('///')).toBe('group')
  })
})

describe('planGroupSweep: lend energy (ADR 0050)', () => {
  // 100 energy per TRX of stake: a 65k transfer needs ceil(65000 × 1.1 / 100) = 715 TRX of stake
  const lendFacts = { energyPerTrx: 100, netPerTrx: 1, tokenEnergy: 65_000, tokenBytes: 345, maxEnergyTrx: 2000, maxBandwidthTrx: 1000 }
  const base = { to: DEST, assets: [TRX, USDT.id], tokenFeeTrx: 13, trxFeeTrx: 0.3, payer, gas: 'lend' as const, lend: lendFacts }

  it('stakeFor rounds up to whole TRX, at least 1', () => {
    expect(stakeFor(65_000, 100)).toBe(715)
    expect(stakeFor(10, 100)).toBe(1)
    expect(stakeFor(10, 0)).toBe(0)
  })
  it('new member: activate, lend, token, reclaim; nothing burned by the member', () => {
    const p = planGroupSweep({ ...base, members: [sm(1, { activated: false }, 4)] })
    expect(p.errors).toEqual([])
    expect(p.steps.map((s) => `${s.kind}:${s.asset}:${s.amount}`)).toEqual([
      'activate:trx:1', 'lend:energy:715', `token:${USDT.id}:4`, 'reclaim:energy:715'
    ])
    expect(p.steps.filter((s) => s.kind !== 'token').every((s) => s.signerId === payer.id && s.to === A(1))).toBe(true)
    expect(p.lend).toMatchObject({ count: 1, activations: 1, maxEnergyTrx: 715, fallback: 0, payerTxs: 3 })
    expect(p.topUps.count).toBe(0)
    expect(p.memberFeesTrx).toBe(0)
    expect(p.payerCostTrx).toBeCloseTo(1 + 3 * 0.3, 6)
    expect(p.members[0].lent).toBe(true)
  })
  it('member with TRX: no activation, the TRX goes after the token and before the reclaim', () => {
    const p = planGroupSweep({ ...base, members: [sm(1, { trx: 5 }, 4)] })
    expect(p.steps.map((s) => s.kind)).toEqual(['lend', 'token', 'trx', 'reclaim'])
    expect(p.steps[2].amount).toBe('4.7')
  })
  it('two tokens do not fit the free bandwidth: bandwidth is lent too and reclaimed first', () => {
    const tokens = [{ id: USDT.id, symbol: 'USDT', decimals: 6, balance: 3 }, { id: 'shasta:trc20:K', symbol: 'K', decimals: 6, balance: 9 }]
    const p = planGroupSweep({ ...base, assets: [TRX, USDT.id, 'shasta:trc20:K'], members: [sm(1, { tokens })] })
    expect(p.steps.map((s) => `${s.kind}:${s.asset}`)).toEqual([
      'lend:energy', 'lend:bandwidth', `token:${USDT.id}`, 'token:shasta:trc20:K', 'reclaim:bandwidth', 'reclaim:energy'
    ])
    expect(p.steps[0].amount).toBe('1430') // 2 × 65k
    expect(p.steps[1].amount).toBe('760') // 690 bytes × 1.1 / 1, rounded up
  })
  it('budget: used energy stays on the payer, members beyond it fall back to top-ups (warned)', () => {
    const members = [1, 2, 3, 4].map((i) => sm(i, {}, 3))
    const p = planGroupSweep({ ...base, lend: { ...lendFacts, maxEnergyTrx: 2100 }, members })
    // each lends 715 but uses 650 of the stake for a day: 2100 → 1450 → 800 → 150 < 715: three lent, one topped up
    expect(p.members.map((m) => (m.lent ? 'lend' : m.topUp ? 'topup' : '?'))).toEqual(['lend', 'lend', 'lend', 'topup'])
    expect(p.lend.fallback).toBe(1)
    expect(p.warnings.join()).toMatch(/covers 3 of 4 members today/)
  })
  it('no staked energy: everyone tops up, said once', () => {
    const p = planGroupSweep({ ...base, lend: { ...lendFacts, maxEnergyTrx: 0 }, members: [sm(1, {}, 3), sm(2, {}, 3)] })
    expect(p.lend.count).toBe(0)
    expect(p.topUps.count).toBe(2)
    expect(p.warnings.join()).toMatch(/no staked energy it can lend/)
  })
  it('members holding only TRX need nothing lent', () => {
    const p = planGroupSweep({ ...base, members: [sm(1, { trx: 9 })] })
    expect(p.steps.map((s) => s.kind)).toEqual(['trx'])
    expect(p.lend.count).toBe(0)
  })
  it('payer short of TRX for activations and its own fees', () => {
    const p = planGroupSweep({ ...base, payer: { ...payer, trx: 1 }, members: [sm(1, { activated: false }, 3)] })
    expect(p.errors.join()).toMatch(/activations and its own fees need about 1.9 TRX/)
  })
  it('approval items name the resource actions', () => {
    const members = [sm(1, { activated: false }, 4)]
    const p = planGroupSweep({ ...base, members })
    expect(sweepApproval(p, { members }).map((i) => `${i.asset}:${i.amount}`)).toEqual(['activate:1', 'delegate:energy:715', `${USDT.id}:4`, 'reclaim:energy:715'])
  })
})
