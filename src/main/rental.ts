/**
 * Energy rental (W37, ADR 0035): chain reads of the JustLend DAO rental contract, and the call arguments shared by the
 * `rentEnergy` / `returnEnergy` builders (tron.ts) and the fee estimate (estimate.ts). Mainnet only.
 */
import type { TronWeb } from 'tronweb'
import { getNetwork, tw } from './client'
import { listKeys } from './key'
import {
  RESOURCE_ENERGY, prepay, rentalContract, type RentalInfo, type RentalOrder, type RentalRates
} from '../shared/rental'

/** fee limit (max TRX burned for energy) of the rental calls */
export const RENTAL_FEE_LIMIT_TRX = 100

function contractOf(): string {
  const c = rentalContract(getNetwork())
  if (!c) throw new Error(`energy rental is not available on ${getNetwork()} (JustLend DAO runs it on mainnet only)`)
  return c
}

async function view(t: TronWeb, signature: string, params: { type: string; value: any }[], owner: string): Promise<bigint[]> {
  const res: any = await t.transactionBuilder.triggerConstantContract(contractOf(), signature, {}, params, owner)
  const hex: string = res?.constant_result?.[0] ?? ''
  if (!hex) throw new Error(`${signature}: empty answer from the rental contract`)
  const words: bigint[] = []
  for (let i = 0; i + 64 <= hex.length; i += 64) words.push(BigInt('0x' + hex.slice(i, i + 64)))
  return words
}

const uint = (v: number | bigint) => ({ type: 'uint256', value: v.toString() })

/** current rates; `amountSun` only selects the rate band of `_rentalRate(amount, type)` */
export async function readRates(t: TronWeb, owner: string, amountSun = 1_000_000_000n): Promise<RentalRates> {
  const one = (sig: string, params: { type: string; value: any }[] = []) => view(t, sig, params, owner).then((w) => w[0])
  const [rentalRate, stableRate, feeRatio, minFee, threshold, paused] = await Promise.all([
    one('_rentalRate(uint256,uint256)', [uint(amountSun), uint(RESOURCE_ENERGY)]),
    one('_stableRate(uint256)', [uint(RESOURCE_ENERGY)]),
    one('feeRatio()'),
    one('minFee()'),
    one('liquidateThreshold()'),
    one('rentPaused(uint256)', [uint(RESOURCE_ENERGY)])
  ])
  return {
    rentalRate: rentalRate.toString(),
    stableRate: stableRate.toString(),
    feeRatio: feeRatio.toString(),
    minFee: minFee.toString(),
    liquidateThreshold: threshold.toString(),
    paused: paused !== 0n
  }
}

/** energy per day of 1 staked TRX (the contract delegates its own stake: same ratio) */
export async function energyPerTrx(t: TronWeb, address: string): Promise<number> {
  const r: any = await t.trx.getAccountResources(address).catch(() => ({}))
  return Number(r?.TotalEnergyWeight) > 0 ? Number(r.TotalEnergyLimit) / Number(r.TotalEnergyWeight) : 0
}

/** The receiver of a rental must be an activated regular account (docs); checked before anything is built. */
async function assertReceiver(t: TronWeb, receiver: string) {
  const acc: any = await t.trx.getAccount(receiver).catch(() => ({}))
  if (!acc || Object.keys(acc).length === 0) throw new Error('the receiver is not activated: it must be an existing account')
  const isContract = await t.trx
    .getContract(receiver)
    .then((c: any) => !!c?.contract_address)
    .catch(() => false)
  if (isContract) throw new Error('the receiver is a smart contract: the rental contract only delegates to accounts')
}

/**
 * Arguments of triggerSmartContract for a rental action: [contract, signature, options, params, from].
 * `rentEnergy` args: [receiver, amountSun (digits), days]; the prepayment is computed from live chain reads here, so
 * send, estimate and policy check all see the same call value. `returnEnergy` args: [receiver, amountSun (digits)].
 */
export async function rentalCall(
  t: TronWeb,
  action: 'rentEnergy' | 'returnEnergy',
  from: string,
  args: any[]
): Promise<readonly [string, string, { callValue?: number; feeLimit: number }, { type: string; value: any }[], string]> {
  const contract = contractOf()
  const receiver = String(args[0])
  const amountSun = BigInt(args[1])
  if (amountSun <= 0n) throw new Error('the amount must be positive')
  if (action === 'returnEnergy') {
    return [
      contract, 'returnResource(address,uint256,uint256)', { feeLimit: RENTAL_FEE_LIMIT_TRX * 1_000_000 },
      [{ type: 'address', value: receiver }, uint(amountSun), uint(RESOURCE_ENERGY)], from
    ]
  }
  const days = Number(args[2])
  if (!(days > 0)) throw new Error('days must be positive')
  if (amountSun < 1_000_000n) throw new Error('rent at least 1 trx of delegated stake')
  await assertReceiver(t, receiver)
  const rates = await readRates(t, from, amountSun)
  if (rates.paused) throw new Error('JustLend has paused new energy rentals')
  const p = prepay(amountSun, days * 86_400, rates)
  if (p.callValue > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('prepayment too large')
  return [
    contract, 'rentResource(address,uint256,uint256)',
    { callValue: Number(p.callValue), feeLimit: RENTAL_FEE_LIMIT_TRX * 1_000_000 },
    [{ type: 'address', value: receiver }, uint(amountSun), uint(RESOURCE_ENERGY)], from
  ]
}

/** unsigned tx of a rental action (the `BUILDERS` entries) */
export async function buildRental(
  t: TronWeb,
  action: 'rentEnergy' | 'returnEnergy',
  from: string,
  args: any[],
  permissionId: { permissionId?: number }
): Promise<any> {
  const [contract, signature, options, params, owner] = await rentalCall(t, action, from, args)
  const { transaction, result } = await t.transactionBuilder.triggerSmartContract(
    contract, signature, { ...options, ...permissionId }, params as any[], owner
  )
  if (!transaction || result?.result === false) throw new Error(result?.message ?? `${action} could not be built`)
  return transaction
}

/** One order (renter, receiver): undefined when none is open. */
export async function readOrder(t: TronWeb, renter: string, receiver: string, perTrx: number): Promise<RentalOrder | undefined> {
  const params = [
    { type: 'address', value: renter },
    { type: 'address', value: receiver },
    uint(RESOURCE_ENERGY)
  ]
  const [amount] = await view(t, 'rentals(address,address,uint256)', params, renter)
  if (amount === 0n) return undefined
  const [deposit, , liquidatable] = await view(t, 'getRentInfo(address,address,uint256)', params, renter)
  return {
    renter,
    receiver,
    amountSun: amount.toString(),
    amountTrx: Number(amount) / 1e6,
    energy: (Number(amount) / 1e6) * perTrx,
    depositTrx: Number(deposit) / 1e6,
    liquidatable: liquidatable !== 0n
  }
}

/**
 * State of the rental market for `address` and its open orders. Receivers looked at: every own address (incl.
 * watch-only, view only) plus `extraReceivers` (receivers used before, remembered by the UI).
 */
export async function rentalInfo(address: string, extraReceivers: string[] = []): Promise<RentalInfo> {
  const network = getNetwork()
  const contract = rentalContract(network)
  if (!contract) return { network, energyPerTrx: await energyPerTrx(tw(), address), orders: [] }
  const t = tw()
  const [rates, perTrx, bad] = await Promise.all([
    readRates(t, address),
    energyPerTrx(t, address),
    view(t, 'badDebt()', [], address).then((w) => w[0]).catch(() => 0n)
  ])
  const receivers = [...new Set([address, ...listKeys().map((k) => k.address), ...extraReceivers])].slice(0, 40)
  const orders: RentalOrder[] = []
  // sequential: each lookup is two constant calls and the provider is rate limited
  for (const r of receivers) {
    const o = await readOrder(t, address, r, perTrx).catch(() => undefined)
    if (o) orders.push(o)
  }
  return { network, contract, rates, energyPerTrx: perTrx, badDebtTrx: Number(bad) / 1e6, orders }
}
