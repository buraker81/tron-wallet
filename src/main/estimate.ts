/**
 * Fee / resource estimate for an action, using the same builder that would send it.
 *
 * Model (java-tron):
 * - Bandwidth: tx bytes ≈ raw_data + signatures (67 B each) + 64 B result overhead. Staked bandwidth is
 *   used first, then the free daily allowance; if neither covers the whole tx, bytes × getTransactionFee is burned.
 *   Creating a new account (TRX to an inactive address) cannot use free bandwidth: it uses staked bandwidth or burns
 *   getCreateAccountFee, plus getCreateNewAccountFeeInSystemContract.
 * - Energy (smart contracts): available energy is used first, the rest is burned at getEnergyFee per unit.
 * - Fixed extras: memo fee, multi-signature fee (> 1 signature), account permission update fee.
 */
import { getAddress, listKeys } from './key'
import { SUN, tw } from './client'
import { prepare, signersFor } from './multisig'
import { BUILDERS, TOKEN_FEE_LIMIT_TRX, trc20TransferParams } from './tron'
import { getToken } from './tokens'
import { callArgs, callRevertReason } from './contract'
import { RENTAL_FEE_LIMIT_TRX, rentalCall } from './rental'
import { NFT_FEE_LIMIT_TRX, NFT_TRANSFER_SIGNATURE, nftTransferParams } from './nft'
import { revertReason } from '../shared/abi'
import type { FeeEstimate, TxAction, TxOptions } from '../shared/types'
import { bandwidthCost, energyBurnTrx, txBytes } from './feeModel'

/** full-node hosts that answered "does not support estimate energy" */
const NO_ESTIMATE_ENERGY = new Set<string>()

export async function estimateTx(action: TxAction, id: number, args: any[], opts?: TxOptions): Promise<FeeEstimate> {
  const t = tw()
  const owner = getAddress(id)
  const [tx0, params, res]: any[] = await Promise.all([
    BUILDERS[action](t, owner, args, opts),
    t.trx.getChainParameters(),
    t.trx.getAccountResources(owner).catch(() => ({}))
  ])
  const tx = await prepare(t, tx0, opts)
  const p = (k: string, d = 0) => Number(params.find((x: any) => x.key === k)?.value ?? d)

  // signature count of the real tx (explicit signers, or what automatic selection would pick)
  const signerIds = await signersFor(t, tx, id, opts).catch(() => [id])
  const sigs = Math.max(1, new Set(signerIds.map((sid) => listKeys().find((k) => k.id === sid)?.address)).size)
  const bytes = txBytes(tx.raw_data_hex, sigs)
  const staked = Math.max(0, (res?.NetLimit ?? 0) - (res?.NetUsed ?? 0))
  const free = Math.max(0, (res?.freeNetLimit ?? 0) - (res?.freeNetUsed ?? 0))
  const fees: FeeEstimate['fees'] = []
  const warnings: string[] = []
  if (res?.freeNetLimit === undefined) warnings.push('sender account is not activated yet, the tx will fail')

  const token = action === 'sendToken' ? getToken(args[0]) : undefined
  const trc20 = token?.type === 'trc20' ? token : undefined

  // new account creation (TRX or TRC10 transfer to an inactive address)
  let createsAccount = false
  if (action === 'sendTrx' || token?.type === 'trc10') {
    const to: any = await t.trx.getAccount(action === 'sendTrx' ? args[0] : args[1]).catch(() => ({}))
    createsAccount = !to || Object.keys(to).length === 0
  }
  // explicit activation (AccountCreateContract): same bandwidth rule as a transfer that creates an account (no free
  // bandwidth: staked, else a flat 0.1 trx) plus the 1 trx system fee; verified on Shasta receipts (fee 1.1 trx,
  // net_fee 0.1 trx, 261 bytes)
  if (action === 'activateAccount') {
    const target: any = await t.trx.getAccount(args[0]).catch(() => undefined)
    if (target && Object.keys(target).length > 0) warnings.push('the account is already activated: the tx will fail')
    else createsAccount = true
  }

  const bandwidth = bandwidthCost({
    bytes,
    staked,
    free,
    createsAccount,
    transactionFee: p('getTransactionFee', 1000),
    createAccountFee: p('getCreateAccountFee', 100_000)
  })
  if (createsAccount) {
    fees.push({ label: 'activate new account', trx: p('getCreateNewAccountFeeInSystemContract', 1_000_000) / SUN })
  }

  // a name can be set once per account
  if (action === 'setAccountName') {
    const me: any = await t.trx.getAccount(owner).catch(() => undefined)
    if (me?.account_name) warnings.push('the account already has a name and TRON allows setting it once: the tx will fail')
  }

  // energy: only smart contract calls (token / nft transfer, or a custom call from the contract tab)
  let required = 0
  let call: readonly [string, string, object, any[], string] | undefined
  let feeLimitTrx = TOKEN_FEE_LIMIT_TRX
  let what = 'the transfer'
  let why = 'amount above the token balance, or the token blocks it'
  if (trc20) {
    call = [trc20.address, 'transfer(address,uint256)', {}, trc20TransferParams(trc20, args[1], args[2]), owner]
  } else if (action === 'sendNft') {
    call = [args[0], NFT_TRANSFER_SIGNATURE, {}, nftTransferParams(owner, args[1], String(args[2])), owner]
    feeLimitTrx = NFT_FEE_LIMIT_TRX
    why = 'the recipient contract refuses nfts (no onERC721Received), or the token is not transferable'
  } else if (action === 'rentEnergy' || action === 'returnEnergy') {
    call = (await rentalCall(t, action, owner, args)) as any
    feeLimitTrx = RENTAL_FEE_LIMIT_TRX
    what = 'the rental call'
    why = action === 'rentEnergy' ? 'the contract refuses it (paused, receiver not allowed, prepayment too low)' : 'there is no open order of this amount for that receiver'
  } else if (action === 'contractCall') {
    const c = callArgs(args[0], owner)
    call = c.args as any
    feeLimitTrx = c.prepared.feeLimitSun / SUN
    what = 'the call'
    why = 'require() failed, wrong parameters, or call value sent to a non-payable function'
  }
  if (call) {
    const reverts = (m: string) =>
      warnings.push(`${what} reverts (${m || 'revert'}): ${why}. The tx would fail and still burn energy`)
    const host = String(t.fullNode?.host ?? '')
    try {
      // TronGrid mainnet has no /wallet/estimateenergy: go straight to the constant call there (saves a request)
      if (NO_ESTIMATE_ENERGY.has(host)) throw new Error('this node does not support estimate energy')
      const e: any = await t.transactionBuilder.estimateEnergy(...(call as any as [string, string, object, any[], string]))
      required = Number(e?.energy_required ?? 0)
    } catch (err: any) {
      const msg = String(err?.message ?? err)
      if (/not support estimate energy/i.test(msg)) NO_ESTIMATE_ENERGY.add(host)
      if (/revert/i.test(msg)) reverts((await callRevertReason(t, call)) || msg)
      else {
        // nodes without /wallet/estimateenergy: fall back to a constant call
        const c: any = await t.transactionBuilder
          .triggerConstantContract(...(call as any as [string, string, object, any[], string]))
          .catch((e2: any) => ({ result: { result: false, message: Buffer.from(String(e2?.message ?? e2)).toString('hex') } }))
        // energy_used already includes energy_penalty (USDT on mainnet: used 64,895 = 29,650 + penalty 35,245,
        // matching receipts' energy_usage_total): adding the penalty again overcounted by ~1.8x
        required = Number(c?.energy_used ?? 0)
        if (c?.result?.result === false || c?.result?.message) {
          reverts(revertReason(c?.constant_result?.[0], c.result.message))
        } else warnings.push('energy from a constant call (node has no estimateenergy), may be low')
      }
    }
  }
  const availEnergy = Math.max(0, (res?.EnergyLimit ?? 0) - (res?.EnergyUsed ?? 0))
  const energyBurn = energyBurnTrx(required, availEnergy, p('getEnergyFee', 100))
  if (call && energyBurn > feeLimitTrx) {
    warnings.push(`energy cost ${energyBurn.toFixed(2)} trx is above the ${feeLimitTrx} trx fee limit, the tx would fail`)
  }

  if (tx.raw_data.data) fees.push({ label: 'note (memo)', trx: p('getMemoFee') / SUN })
  if (sigs > 1) fees.push({ label: 'multi-signature', trx: p('getMultiSignFee') / SUN })
  if (action === 'updatePermissions') {
    fees.push({ label: 'permission update', trx: p('getUpdateAccountPermissionFee', 100_000_000) / SUN })
  }

  const totalTrx = bandwidth.burnTrx + energyBurn + fees.reduce((s, f) => s + f.trx, 0)
  return {
    bytes,
    bandwidth,
    energy: { required, available: availEnergy, burnTrx: energyBurn },
    fees,
    totalTrx,
    warnings,
    createsAccount,
    prices: {
      bandwidthSun: p('getTransactionFee', 1000),
      energySun: p('getEnergyFee', 100),
      createAccountBandwidthSun: p('getCreateAccountFee', 100_000)
    }
  }
}
