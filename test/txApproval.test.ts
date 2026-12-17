import { beforeEach, describe, expect, it } from 'vitest'
import { TronWeb } from 'tronweb'
import {
  APPROVAL_TTL_MS,
  MAX_EXTERNAL_RECIPIENTS,
  activeApprovals,
  clearApprovals,
  consumeApproval,
  prepareApproval,
  revokeApproval,
  storeApproval,
  storeStanding,
  transferOf,
  withStanding,
  type ApprovalContext
} from '../src/main/txApproval'
import type { PublicKey, TokenConfig } from '../src/shared/types'

const addr = (i: number) => TronWeb.address.fromPrivateKey(i.toString(16).padStart(64, '0')) as string
const hex = (a: string) => TronWeb.address.toHex(a)
const FUNDER = addr(1)
const M1 = addr(2)
const M2 = addr(3)
const OUT = addr(99)
const USDT: TokenConfig = { id: 'mainnet:trc20:usdt', network: 'mainnet', type: 'trc20', address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', symbol: 'USDT', name: 'Tether', decimals: 6, builtin: true }
const T10: TokenConfig = { id: 'mainnet:trc10:1002000', network: 'mainnet', type: 'trc10', address: '1002000', symbol: 'BTT', name: 'BitTorrent', decimals: 6 }
const key = (id: number, address: string, o: Partial<PublicKey> = {}): PublicKey => ({ id, address, canSign: true, source: 'hd', label: `k${id}`, ...o }) as PublicKey
const now = 1_800_000_000_000
const ctx = (o: Partial<ApprovalContext> = {}): ApprovalContext => ({
  network: 'mainnet',
  own: [key(1, FUNDER, { group: undefined }), key(2, M1, { group: 'drop' }), key(3, M2, { group: 'drop' })],
  tokens: [USDT, T10],
  now,
  ...o
})

const trxTx = (from: string, to: string, sun: number) => ({
  raw_data: { contract: [{ type: 'TransferContract', parameter: { value: { owner_address: hex(from), to_address: hex(to), amount: sun } } }] }
})
const trc20Tx = (from: string, to: string, raw: bigint, o: { contract?: string; callValue?: number; extra?: string } = {}) => ({
  raw_data: {
    contract: [{
      type: 'TriggerSmartContract',
      parameter: {
        value: {
          owner_address: hex(from),
          contract_address: hex(o.contract ?? USDT.address),
          data: 'a9059cbb' + '0'.repeat(24) + hex(to).slice(2) + raw.toString(16).padStart(64, '0') + (o.extra ?? ''),
          ...(o.callValue ? { call_value: o.callValue } : {})
        }
      }
    }]
  }
})
const trc10Tx = (from: string, to: string, raw: number) => ({
  raw_data: { contract: [{ type: 'TransferAssetContract', parameter: { value: { owner_address: hex(from), to_address: hex(to), asset_name: '31303032303030', amount: raw } } }] }
})

beforeEach(() => clearApprovals())

describe('prepareApproval', () => {
  it('summarises own recipients by count and group, outside ones in full', () => {
    const p = prepareApproval({ purpose: 'distribute to group drop', items: [
      { from: FUNDER, to: M1, asset: 'trx', amount: '10.5' },
      { from: FUNDER, to: M2, asset: USDT.id, amount: '3' },
      { from: FUNDER, to: OUT, asset: USDT.id, amount: '1' }
    ] }, ctx())
    expect(p.title).toBe('Approve 3 transactions')
    const text = p.lines.join('\n')
    expect(text).toContain('purpose: distribute to group drop')
    expect(text).toContain(`from: ${FUNDER} (yours: #1 k1)`)
    expect(text).toContain(`to: ${M1} (yours: #2 k2)`)
    expect(text).toContain(`to: ${OUT}`)
    expect(text).toContain('total at most: 10.5 TRX, 4 USDT')
  })
  it('more than five own recipients are counted with their groups', () => {
    const own = [key(1, FUNDER), ...Array.from({ length: 8 }, (_, i) => key(10 + i, addr(10 + i), { group: 'drop' }))]
    const items = own.slice(1).map((k) => ({ from: FUNDER, to: k.address, asset: 'trx', amount: '1' }))
    const p = prepareApproval({ purpose: '', items }, ctx({ own }))
    expect(p.lines.join('\n')).toContain('to: 8 of your own addresses (group: drop)')
  })
  it('refuses senders it cannot sign for, bad recipients, unknown assets, bad amounts, empty sets', () => {
    const one = (o: object) => ({ purpose: '', items: [{ from: FUNDER, to: M1, asset: 'trx', amount: '1', ...o }] })
    expect(() => prepareApproval(one({ from: OUT }), ctx())).toThrow(/not a key this app can sign with/)
    expect(() => prepareApproval(one({}), ctx({ own: [key(1, FUNDER, { canSign: false })] }))).toThrow(/not a key/)
    expect(() => prepareApproval(one({ to: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zz' }), ctx())).toThrow(/not a valid address/)
    expect(() => prepareApproval(one({ to: FUNDER }), ctx())).toThrow(/own sender/)
    expect(() => prepareApproval(one({ asset: 'nile:trc20:x' }), ctx())).toThrow(/Unknown asset/)
    expect(() => prepareApproval(one({ amount: '0' }), ctx())).toThrow(/above 0/)
    expect(() => prepareApproval(one({ amount: '1.0000001' }), ctx())).toThrow(/Invalid amount/)
    expect(() => prepareApproval({ purpose: '', items: [] }, ctx())).toThrow(/Nothing to approve/)
  })
  it('refuses more outside recipients than the dialog lists', () => {
    const items = Array.from({ length: MAX_EXTERNAL_RECIPIENTS + 1 }, (_, i) => ({ from: FUNDER, to: addr(500 + i), asset: 'trx', amount: '1' }))
    expect(() => prepareApproval({ purpose: '', items }, ctx())).toThrow(/each transaction will ask/)
  })
  it('strips control characters from the purpose and cuts it', () => {
    const p = prepareApproval({ purpose: 'a\nb' + 'x'.repeat(200), items: [{ from: FUNDER, to: M1, asset: 'trx', amount: '1' }] }, ctx())
    expect(p.lines[0]).toMatch(/^purpose: a bx+$/)
    expect(p.lines[0].length).toBeLessThanOrEqual('purpose: '.length + 80)
  })
})

describe('transferOf', () => {
  const c = { network: 'mainnet' as const, tokens: [USDT, T10] }
  it('reads TRX, listed TRC20 and listed TRC10 transfers', () => {
    expect(transferOf(trxTx(FUNDER, M1, 1_500_000), c)).toEqual({ from: FUNDER, to: M1, asset: 'trx', raw: 1_500_000n })
    expect(transferOf(trc20Tx(FUNDER, M1, 3_000_000n), c)).toEqual({ from: FUNDER, to: M1, asset: USDT.id, raw: 3_000_000n })
    expect(transferOf(trc10Tx(FUNDER, M1, 7), c)).toEqual({ from: FUNDER, to: M1, asset: T10.id, raw: 7n })
  })
  it('ignores unlisted contracts, call value, extra data, other networks and multi-contract txs', () => {
    expect(transferOf(trc20Tx(FUNDER, M1, 1n, { contract: OUT }), c)).toBeUndefined()
    expect(transferOf(trc20Tx(FUNDER, M1, 1n, { callValue: 5 }), c)).toBeUndefined()
    expect(transferOf(trc20Tx(FUNDER, M1, 1n, { extra: '00'.repeat(32) }), c)).toBeUndefined()
    expect(transferOf(trc20Tx(FUNDER, M1, 1n), { network: 'nile', tokens: [USDT] })).toBeUndefined()
    const two = trxTx(FUNDER, M1, 1)
    two.raw_data.contract.push(two.raw_data.contract[0])
    expect(transferOf(two, c)).toBeUndefined()
    const approve = trc20Tx(FUNDER, M1, 1n)
    approve.raw_data.contract[0].parameter.value.data = '095ea7b3' + approve.raw_data.contract[0].parameter.value.data.slice(8)
    expect(transferOf(approve, c)).toBeUndefined()
  })
})

describe('consumeApproval', () => {
  const approve = (items: { from: string; to: string; asset: string; amount: string }[], at = now) =>
    storeApproval(prepareApproval({ purpose: '', items }, ctx({ now: at })), { network: 'mainnet', now: at })
  const c = (o: Partial<ApprovalContext> = {}) => ({ network: 'mainnet' as const, tokens: [USDT, T10], now: now + 1000, ...o })

  it('covers a matching transfer once, up to its amount', () => {
    approve([{ from: FUNDER, to: M1, asset: 'trx', amount: '10' }, { from: FUNDER, to: M1, asset: USDT.id, amount: '3.5' }])
    expect(consumeApproval(trxTx(FUNDER, M1, 10_000_001), c())).toBe(false) // above the max
    expect(consumeApproval(trxTx(FUNDER, M2, 1), c())).toBe(false) // other recipient
    expect(consumeApproval(trxTx(M1, FUNDER, 1), c())).toBe(false) // other sender
    expect(consumeApproval(trxTx(FUNDER, M1, 9_000_000), c())).toBe(true)
    expect(consumeApproval(trxTx(FUNDER, M1, 1), c())).toBe(false) // used
    expect(consumeApproval(trc20Tx(FUNDER, M1, 3_500_000n), c())).toBe(true)
    expect(activeApprovals(now)).toBe(0) // every item used: dropped
  })
  it('expires, stays on its network, and can be revoked or cleared', () => {
    approve([{ from: FUNDER, to: M1, asset: 'trx', amount: '10' }])
    expect(consumeApproval(trxTx(FUNDER, M1, 1), c({ network: 'nile' }))).toBe(false)
    expect(consumeApproval(trxTx(FUNDER, M1, 1), c({ now: now + APPROVAL_TTL_MS + 1 }))).toBe(false)
    const { id } = approve([{ from: FUNDER, to: M1, asset: 'trx', amount: '10' }])
    revokeApproval(id)
    expect(consumeApproval(trxTx(FUNDER, M1, 1), c())).toBe(false)
    approve([{ from: FUNDER, to: M1, asset: 'trx', amount: '10' }])
    clearApprovals()
    expect(consumeApproval(trxTx(FUNDER, M1, 1), c())).toBe(false)
  })
  it('a zero amount or a non-transfer is never covered', () => {
    approve([{ from: FUNDER, to: M1, asset: 'trx', amount: '10' }])
    expect(consumeApproval(trxTx(FUNDER, M1, 0), c())).toBe(false)
    expect(consumeApproval({ raw_data: { contract: [{ type: 'AccountPermissionUpdateContract', parameter: { value: { owner_address: hex(FUNDER) } } }] } }, c())).toBe(false)
  })
})

describe('resource actions (ADR 0050)', () => {
  const val = (type: string, value: object) => ({ raw_data: { contract: [{ type, parameter: { value: { owner_address: hex(FUNDER), ...value } } }] } })
  const delegateTx = (to: string, trx: number, o: object = {}) => val('DelegateResourceContract', { receiver_address: hex(to), balance: trx * 1e6, resource: 'ENERGY', ...o })
  const reclaimTx = (to: string, trx: number, o: object = {}) => val('UnDelegateResourceContract', { receiver_address: hex(to), balance: trx * 1e6, resource: 'ENERGY', ...o })
  const activateTx = (to: string) => val('AccountCreateContract', { account_address: hex(to) })
  const c = { network: 'mainnet' as const, tokens: [USDT], now: now + 1000 }
  const set = (items: { from: string; to: string; asset: string; amount: string }[]) =>
    storeApproval(prepareApproval({ purpose: 'sweep group drop', items }, ctx()), { network: 'mainnet', now })

  it('reads activate, delegate and reclaim; bandwidth when the resource is omitted; a locked delegation is not covered', () => {
    expect(transferOf(activateTx(M1), c)).toEqual({ from: FUNDER, to: M1, asset: 'activate', raw: 0n })
    expect(transferOf(delegateTx(M1, 715), c)).toEqual({ from: FUNDER, to: M1, asset: 'delegate:energy', raw: 715_000_000n })
    expect(transferOf(reclaimTx(M1, 715, { resource: undefined }), c)?.asset).toBe('reclaim:bandwidth')
    expect(transferOf(delegateTx(M1, 715, { lock: true, lock_period: 28800 }), c)).toBeUndefined()
  })
  it('the dialog lists activations and lending, not as a cost total', () => {
    const p = prepareApproval({ purpose: 'sweep', items: [
      { from: FUNDER, to: M1, asset: 'activate', amount: '1' },
      { from: FUNDER, to: M1, asset: 'delegate:energy', amount: '715' },
      { from: FUNDER, to: M2, asset: 'delegate:energy', amount: '700' },
      { from: FUNDER, to: M1, asset: 'reclaim:energy', amount: '715' }
    ] }, ctx())
    const text = p.lines.join('\n')
    expect(text).toContain('activates 1 of your addresses (1 TRX fee each)')
    expect(text).toContain('lends staked energy: 2 times, at most 715 TRX of stake each, no lock, reclaimed after use')
    expect(text).not.toContain('total at most')
  })
  it('resources are only lent to own keys', () => {
    expect(() => prepareApproval({ purpose: '', items: [{ from: FUNDER, to: OUT, asset: 'delegate:energy', amount: '10' }] }, ctx())).toThrow(/only lent to your own keys/)
    expect(() => prepareApproval({ purpose: '', items: [{ from: FUNDER, to: OUT, asset: 'activate', amount: '1' }] }, ctx())).toThrow(/only lent to your own keys/)
  })
  it('consumes each once, up to the approved stake; activation matches without an amount', () => {
    set([
      { from: FUNDER, to: M1, asset: 'activate', amount: '1' },
      { from: FUNDER, to: M1, asset: 'delegate:energy', amount: '715' },
      { from: FUNDER, to: M1, asset: 'reclaim:energy', amount: '715' }
    ])
    expect(consumeApproval(delegateTx(M1, 716), c)).toBe(false)
    expect(consumeApproval(delegateTx(M1, 715, { resource: 'BANDWIDTH' }), c)).toBe(false)
    expect(consumeApproval(delegateTx(M2, 715), c)).toBe(false)
    expect(consumeApproval(activateTx(M1), c)).toBe(true)
    expect(consumeApproval(activateTx(M1), c)).toBe(false)
    expect(consumeApproval(delegateTx(M1, 715), c)).toBe(true)
    expect(consumeApproval(reclaimTx(M1, 715), c)).toBe(true)
  })
})

describe('standing approval (ADR 0052)', () => {
  const DEST = OUT
  const make = () => storeStanding({
    network: 'mainnet', members: new Set([M1, M2]), destination: DEST, payer: FUNDER, assets: new Set(['trx', USDT.id]),
    lendMax: 5000n * 1_000_000n, topupPerDay: 20n * 1_000_000n, activationsPerDay: 1
  })
  const deleg = (to: string, sun: number, o: object = {}) => ({ raw_data: { contract: [{ type: 'DelegateResourceContract', parameter: { value: { owner_address: hex(FUNDER), receiver_address: hex(to), balance: sun, resource: 'ENERGY', ...o } } }] } })
  const create = (to: string) => ({ raw_data: { contract: [{ type: 'AccountCreateContract', parameter: { value: { owner_address: hex(FUNDER), account_address: hex(to) } } }] } })
  const c = { network: 'mainnet' as const, tokens: [USDT, T10], now }

  it('only applies inside the engine context', async () => {
    const id = make()
    expect(consumeApproval(trc20Tx(M1, DEST, 5n), c)).toBe(false)
    expect(await withStanding(id, async () => consumeApproval(trc20Tx(M1, DEST, 5n), c))).toBe(true)
  })

  it('covers member → destination sweeps of the profile assets, many times', async () => {
    const id = make()
    const ok = (tx: any) => withStanding(id, async () => consumeApproval(tx, c))
    expect(await ok(trc20Tx(M1, DEST, 5n))).toBe(true)
    expect(await ok(trc20Tx(M2, DEST, 9n))).toBe(true)
    expect(await ok(trxTx(M1, DEST, 3))).toBe(true)
    expect(await ok(trc20Tx(M1, OUT === DEST ? FUNDER : OUT, 5n))).toBe(false) // another recipient
    expect(await ok(trc10Tx(M1, DEST, 5))).toBe(false) // asset not swept
  })

  it('covers payer resources within the caps', async () => {
    const id = make()
    const ok = (tx: any) => withStanding(id, async () => consumeApproval(tx, c))
    expect(await ok(deleg(M1, 5000 * 1_000_000))).toBe(true)
    expect(await ok(deleg(M1, 5001 * 1_000_000))).toBe(false)
    expect(await ok(deleg(M1, 10, { lock: true }))).toBe(false)
    expect(await ok(deleg(OUT, 10))).toBe(false) // not a member
    expect(await ok(create(M1))).toBe(true)
    expect(await ok(create(M2))).toBe(false) // one activation a day
    expect(await ok(trxTx(FUNDER, M1, 15_000_000))).toBe(true)
    expect(await ok(trxTx(FUNDER, M2, 6_000_000))).toBe(false) // 21 > 20 TRX a day
    expect(await withStanding(id, async () => consumeApproval(trxTx(FUNDER, M2, 5_000_000), { ...c, now: now + 86_400_000 }))).toBe(true)
  })

  it('zero-trx without lending: the payer signs nothing', async () => {
    const id = storeStanding({
      network: 'mainnet', members: new Set([M1]), destination: DEST, payer: FUNDER, assets: new Set([USDT.id]),
      lendMax: 0n, topupPerDay: 0n, activationsPerDay: 0
    })
    const ok = (tx: any) => withStanding(id, async () => consumeApproval(tx, c))
    expect(await ok(trc20Tx(M1, DEST, 5n))).toBe(true)
    expect(await ok(create(M1))).toBe(false)
    expect(await ok(deleg(M1, 1_000_000))).toBe(false)
    expect(await ok(trxTx(FUNDER, M1, 1))).toBe(false)
    const reclaim = { raw_data: { contract: [{ type: 'UnDelegateResourceContract', parameter: { value: { owner_address: hex(FUNDER), receiver_address: hex(M1), balance: 1_000_000, resource: 'ENERGY' } } }] } }
    expect(await ok(reclaim)).toBe(false)
  })

  it('is cleared with the other approvals', async () => {
    const id = make()
    clearApprovals()
    expect(await withStanding(id, async () => consumeApproval(trc20Tx(M1, DEST, 5n), c))).toBe(false)
  })
})
