import { useState } from 'react'
import type { Balances, PublicKey, Resource } from '../../../shared/types'
import type { RunTx } from '../App'
import { Field, TxOptionsInput, EMPTY_TX_OPTS, fmt, toOpts } from '../ui'
import { FeeEstimate } from './FeeEstimate'
import type { TxReview } from './Review'
import { assessCancel, assessStake, assessUnstake, assessWithdraw } from '../../../shared/reviewRules'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  balances?: Balances
  runTx: RunTx
  busy: boolean
}

export function Stake({ from, balances, runTx, busy }: Props) {
  const [amount, setAmount] = useState('')
  const [resource, setResource] = useState<Resource>('ENERGY')
  const [permId, setPermId] = useState(EMPTY_TX_OPTS)
  const n = Number(amount)
  const now = Date.now()
  const withdrawable = (balances?.unfreezing ?? []).filter((u) => u.expireAt <= now).reduce((s, u) => s + u.amount, 0)
  const unfreezing = balances?.unfreezing ?? []
  const stillLocked = unfreezing.filter((u) => u.expireAt > now).reduce((s, u) => s + u.amount, 0)
  const staked = balances ? balances.frozen.filter((f) => f.type === resource).reduce((s, f) => s + f.amount, 0) : null
  const o = toOpts(permId)
  const rev = (review: Omit<TxReview, 'opts'>): TxReview => ({ ...review, opts: o })

  return (
    <div className="form">
      <div className="muted small">Stake 2.0: staking gives you resources and Tron Power (1 TRX = 1 vote).</div>
      <Field label="Amount (TRX)">
        <input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
      </Field>
      <Field label="Resource">
        <select value={resource} onChange={(e) => setResource(e.target.value as Resource)}>
          <option value="ENERGY">ENERGY</option>
          <option value="BANDWIDTH">BANDWIDTH</option>
        </select>
      </Field>
      <TxOptionsInput value={permId} onChange={setPermId} />
      <FeeEstimate action="stake" args={[n, resource]} opts={toOpts(permId)} enabled={n > 0} />
      <div className="row">
        <button
          className="primary"
          disabled={!(n > 0) || busy}
          onClick={() =>
            runTx(`Stake ${amount} TRX for ${resource} #${from.id}`, () =>
              window.api.stake(from.id, n, resource, o),
              rev({
                action: 'stake', amount: amount.trim(), asset: 'TRX', balance: balances?.trx ?? null, args: [n, resource],
                rows: [{ label: 'resource', value: resource.toLowerCase() }, { label: 'gives', value: `${fmt(n, 0)} tron power (votes) and ${resource.toLowerCase()}` }],
                findings: assessStake(n, balances?.trx ?? null)
              })
            )
          }
        >
          Stake
        </button>
        <button
          disabled={!(n > 0) || busy}
          onClick={() =>
            runTx(`Unstake ${amount} TRX from ${resource} #${from.id}`, () =>
              window.api.unstake(from.id, n, resource, o),
              rev({
                action: 'unstake', amount: amount.trim(), asset: 'TRX', args: [n, resource],
                rows: [
                  { label: 'resource', value: resource.toLowerCase() },
                  { label: 'staked now', value: staked === null ? 'unknown' : `${fmt(staked)} trx` },
                  { label: 'unlock', value: 'withdrawable after the unlock period (14 days on mainnet)' }
                ],
                findings: assessUnstake(n, staked, balances?.tronPower ?? 0, (balances?.votes ?? []).reduce((s, v) => s + v.count, 0))
              })
            )
          }
        >
          Unstake
        </button>
        <button
          disabled={busy}
          onClick={() =>
            runTx(`Withdraw unstaked TRX #${from.id}`, () => window.api.withdrawUnfrozen(from.id, o), rev({
              action: 'withdrawUnfrozen', args: [],
              rows: [{ label: 'ready now', value: `${fmt(withdrawable)} trx` }, { label: 'still locked', value: `${fmt(stillLocked)} trx` }],
              findings: assessWithdraw(withdrawable)
            }))
          }
        >
          Withdraw unstaked ({fmt(withdrawable)} TRX ready)
        </button>
        {(balances?.unfreezing.length ?? 0) > 0 && (
          <button
            disabled={busy}
            title="Re-stakes everything still unstaking and withdraws what is already unlocked"
            onClick={() =>
              runTx(`Cancel pending unstakes #${from.id}`, () => window.api.cancelUnstakes(from.id, o), rev({
                action: 'cancelUnstakes', args: [],
                rows: [
                  { label: 'pending', value: `${unfreezing.length} entr${unfreezing.length === 1 ? 'y' : 'ies'}, ${fmt(withdrawable + stillLocked)} trx` },
                  { label: 'effect', value: 'still-unstaking trx is staked again, unlocked trx is withdrawn' }
                ],
                findings: assessCancel(unfreezing.length)
              }))
            }
          >
            Cancel pending unstakes
          </button>
        )}
      </div>
      <div className="muted small">Unstaked TRX becomes withdrawable after the unlock period (14 days on mainnet).</div>
    </div>
  )
}
