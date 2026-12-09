import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AdviceResult, Balances, NetworkId, PublicKey } from '../../../shared/types'
import type { RunTx } from '../App'
import { AddressInput, Field, Status, TxOptionsInput, EMPTY_TX_OPTS, fmt, short, toOpts } from '../ui'
import { useRecipientGuard } from './RecipientGuard'
import { FeeEstimate } from './FeeEstimate'
import type { TxReview } from './Review'
import { assessRent, assessReturnEnergy } from '../../../shared/reviewRules'
import {
  STAKE_APR_ASSUMPTION, amountForEnergy, burnedEnergyPerDay, compareEnergy, quoteRent, ratePerDayPercent,
  type RentalInfo, type RentalOrder
} from '../../../shared/rental'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  balances?: Balances
  network: NetworkId
  runTx: RunTx
  busy: boolean
}

const RECEIVERS_KEY = 'rentReceivers'
const remembered = (): string[] => {
  try {
    const v = JSON.parse(localStorage.getItem(RECEIVERS_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 40) : []
  } catch {
    return []
  }
}
const remember = (a: string) => localStorage.setItem(RECEIVERS_KEY, JSON.stringify([...new Set([a, ...remembered()])].slice(0, 40)))

/** Energy rental from JustLend DAO (ADR 0035): compare burn / rent / stake, rent, view and return orders. */
export function Rent({ from, keys, balances, network, runTx, busy }: Props) {
  const [info, setInfo] = useState<RentalInfo>()
  const [advice, setAdvice] = useState<AdviceResult>()
  const [error, setError] = useState<string>()
  const [need, setNeed] = useState('')
  const [days, setDays] = useState('7')
  const [receiver, setReceiver] = useState('')
  const [permId, setPermId] = useState(EMPTY_TX_OPTS)
  const [lookup, setLookup] = useState('')

  const load = useCallback(() => {
    setError(undefined)
    window.api.rentalInfo(from.address, remembered()).then(setInfo, (e) => setError(e.message))
    window.api.advice(from.address).then(setAdvice, () => {})
  }, [from.address])
  useEffect(() => {
    setInfo(undefined)
    setAdvice(undefined)
    load()
  }, [load, network])
  useEffect(() => {
    if (balances) load()
  }, [balances])

  const burnedPerDay = advice ? burnedEnergyPerDay(advice.window.fees.energy, advice.prices.energySun, advice.windowDays) : 0
  // default: the energy this account burned TRX for per day (what staking did not cover)
  const needPerDay = need !== '' ? Number(need) : Math.round(burnedPerDay) || 65_000
  const nDays = Math.max(1, Math.floor(Number(days) || 0))
  const prices = advice?.prices
  const perTrx = info?.energyPerTrx || prices?.energyPerTrx || 0

  const cmp = useMemo(
    () =>
      prices
        ? compareEnergy({
            energyPerDay: needPerDay, haveEnergy: 0, days: nDays, energySun: prices.energySun, energyPerTrx: perTrx, rates: info?.rates
          })
        : undefined,
    [prices, needPerDay, nDays, perTrx, info?.rates]
  )

  const self = receiver.trim() === '' || receiver.trim() === from.address
  const target = self ? from.address : receiver.trim()
  const guard = useRecipientGuard(from.address, self ? '' : target, 'delegate')
  const amountSun = amountForEnergy(needPerDay, perTrx)
  const quote = info?.rates && amountSun > 0n && nDays > 0 ? quoteRent(amountSun, nDays, perTrx, info.rates) : undefined
  const o = toOpts(permId)
  const canRent = !!quote && !info?.rates?.paused && from.canSign && guard.ok && !busy && target.length === 34
  const burnPerDayTrx = prices ? (needPerDay * prices.energySun) / 1e6 : 0

  const rent = async () => {
    if (!quote) return
    const r = await runTx(
      `Rent ${fmt(quote.energy, 0)} energy/day for ${nDays}d #${from.id}${self ? '' : ` → ${short(target)}`}`,
      () => window.api.rentEnergy(from.id, target, quote.amountSun, nDays, o),
      {
        action: 'rentEnergy',
        kind: self ? undefined : 'delegate',
        to: self ? undefined : target,
        amount: String(quote.callValueTrx),
        asset: 'TRX prepaid to JustLend',
        balance: balances?.trx ?? null,
        args: [target, quote.amountSun, nDays],
        opts: o,
        rows: [
          { label: 'contract', value: `${info?.contract} (JustLend DAO energy rental)` },
          { label: 'receiver', value: self ? `this account ${from.address}` : target },
          { label: 'delegated stake', value: `${fmt(quote.amountTrx, 0)} trx` },
          { label: 'energy', value: `~${fmt(quote.energy, 0)} per day` },
          { label: 'rent', value: `~${fmt(quote.rentPerDayTrx, 2)} trx / day, ~${fmt(quote.rentTrx, 2)} trx for ${nDays} d, charged per second until returned` },
          { label: 'fee reserve', value: `${fmt(quote.feeTrx, 2)} trx (counted as spent)` },
          { label: 'deposit', value: `~${fmt(quote.depositTrx, 2)} trx, comes back on return minus the rent accrued` }
        ],
        findings: assessRent(quote, balances?.trx ?? null, burnPerDayTrx)
      } satisfies TxReview
    )
    if (r) {
      remember(target)
      load()
    }
  }

  const giveBack = (order: RentalOrder) =>
    runTx(
      `Return ${fmt(order.amountTrx, 0)} trx of rented energy #${from.id} (${short(order.receiver)})`,
      () => window.api.returnEnergy(from.id, order.receiver, order.amountSun, o),
      {
        action: 'returnEnergy',
        args: [order.receiver, order.amountSun],
        opts: o,
        rows: [
          { label: 'contract', value: `${info?.contract} (JustLend DAO energy rental)` },
          { label: 'receiver', value: order.receiver },
          { label: 'returned', value: `${fmt(order.amountTrx, 0)} trx of stake (~${fmt(order.energy, 0)} energy / day)` },
          { label: 'deposit', value: `~${fmt(order.depositTrx, 2)} trx after accrued rent, sent back to this account` }
        ],
        findings: assessReturnEnergy(order.liquidatable)
      } satisfies TxReview
    ).then((r) => r && load())

  const f2 = (n: number) => fmt(n, 2)
  const best = cmp?.best
  const mark = (k: string) => (best === k ? ' (cheapest)' : '')

  return (
    <div className="form">
      <div className="muted">
        Compare what covering your energy costs: burn trx, rent from JustLend DAO, or stake trx. Renting delegates stake
        of the JustLend contract to a receiver for a per-second price; you prepay and get what is left of the deposit
        back when you return it. Estimates: the rate moves with the market.
      </div>
      {error && <Status kind="error">{error}</Status>}
      {!info && !error && <Status kind="loading">loading…</Status>}
      {info && !info.contract && (
        <Status kind="empty">
          energy rental is only available on mainnet (JustLend DAO has no rental contract on {info.network}): the
          comparison below uses this network's prices and no rent option.
        </Status>
      )}

      <div className="row">
        <Field label="energy (per day)">
          <input
            value={need !== '' ? need : String(needPerDay)}
            onChange={(e) => setNeed(e.target.value.replace(/[^0-9]/g, ''))}
            className="w-s"
          />
        </Field>
        <Field label="days">
          <input value={days} onChange={(e) => setDays(e.target.value.replace(/[^0-9]/g, ''))} className="w-xs" />
        </Field>
      </div>
      <div className="muted small">
        {burnedPerDay > 0
          ? `you burned trx for ~${fmt(burnedPerDay, 0)} energy per day over the last ${advice?.windowDays} days (default above).`
          : advice
            ? 'no energy burned in the synced history: 65,000 (one usdt transfer a day) is a placeholder.'
            : 'reading your history…'}
      </div>

      {cmp && prices && (
        <table className="nodes">
          <thead>
            <tr>
              <th>option</th>
              <th>cost for {nDays} d (trx)</th>
              <th>what you give</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>burn{mark('burn')}</td>
              <td>{f2(cmp.burnTrx)}</td>
              <td>{fmt(prices.energySun, 0)} sun per energy, nothing locked</td>
            </tr>
            <tr>
              <td>rent{mark('rent')}</td>
              <td>{cmp.rent ? f2(cmp.rent.costTrx) : 'n/a'}</td>
              <td>
                {cmp.rent
                  ? `rent ${f2(cmp.rent.rentTrx)} + fee ${f2(cmp.rent.feeTrx)}; prepay ${f2(cmp.rent.callValueTrx)} trx, the rest comes back`
                  : info?.rates?.paused
                    ? 'paused by JustLend'
                    : 'not available on this network'}
              </td>
            </tr>
            <tr>
              <td>stake{mark('stake')}</td>
              <td>{f2(cmp.stakeOpportunityTrx)}</td>
              <td>
                locks {fmt(cmp.stakeLockTrx, 0)} trx (14-day unstake); cost = yield given up at an assumed{' '}
                {Math.round(STAKE_APR_ASSUMPTION * 100)} % a year
              </td>
            </tr>
          </tbody>
        </table>
      )}

      {info?.contract && info.rates && (
        <dl className="kv single">
          <div className="kv-row">
            <dt>rental rate</dt>
            <dd>
              {ratePerDayPercent(info.rates).toFixed(4)} % of the delegated trx per day
              {info.rates.paused ? ' · paused' : ''}
            </dd>
          </div>
          <div className="kv-row">
            <dt>1 staked trx</dt>
            <dd>{fmt(perTrx, 2)} energy per day</dd>
          </div>
          <div className="kv-row">
            <dt>contract</dt>
            <dd className="mono-wrap">{info.contract}</dd>
          </div>
        </dl>
      )}

      {info?.contract && (
        <>
          <div className="field-label">rent</div>
          {!from.canSign && <Status kind="empty">watch-only account: you can view orders but not rent or return.</Status>}
          <Field label="receiver (empty = this account)">
            <AddressInput value={receiver} onChange={setReceiver} keys={keys} />
          </Field>
          {guard.node}
          {quote ? (
            <dl className="kv single">
              <div className="kv-row">
                <dt>delegated stake</dt>
                <dd>{fmt(quote.amountTrx, 0)} trx → ~{fmt(quote.energy, 0)} energy / day</dd>
              </div>
              <div className="kv-row">
                <dt>prepay now</dt>
                <dd>{f2(quote.callValueTrx)} trx (rent {f2(quote.rentTrx)} + fee reserve {f2(quote.feeTrx)} + deposit {f2(quote.depositTrx)})</dd>
              </div>
              <div className="kv-row">
                <dt>comes back</dt>
                <dd>~{f2(quote.refundTrx)} trx when you return it after {nDays} d; rent runs per second until then</dd>
              </div>
            </dl>
          ) : (
            <Status kind="empty">enter the energy per day and the days.</Status>
          )}
          <TxOptionsInput value={permId} onChange={setPermId} />
          <FeeEstimate
            action="rentEnergy"
            args={[target, quote?.amountSun ?? '0', nDays]}
            opts={o}
            enabled={canRent}
          />
          <button className="primary" disabled={!canRent} onClick={() => void rent()}>
            rent energy
          </button>

          <div className="field-label">my orders</div>
          {!info ? null : info.orders.length === 0 ? (
            <Status kind="empty">no open rentals for this account (own addresses and receivers used before).</Status>
          ) : (
            <table className="nodes">
              <thead>
                <tr>
                  <th>receiver</th>
                  <th>delegated (trx)</th>
                  <th>energy / day</th>
                  <th>deposit left (trx)</th>
                  <th><span className="sr-only">actions</span></th>
                </tr>
              </thead>
              <tbody>
                {info.orders.map((od) => (
                  <tr key={od.receiver}>
                    <td className="mono-wrap">
                      {od.receiver === from.address ? 'this account' : short(od.receiver)}
                      {od.liquidatable && <span className="warn"> · liquidatable</span>}
                    </td>
                    <td>{fmt(od.amountTrx, 0)}</td>
                    <td>{fmt(od.energy, 0)}</td>
                    <td>{f2(od.depositTrx)}</td>
                    <td>
                      <button disabled={busy || !from.canSign} onClick={() => void giveBack(od)}>
                        return
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="row">
            <input
              value={lookup}
              onChange={(e) => setLookup(e.target.value.trim())}
              placeholder="look up an order for another receiver"
              className="w-l"
            />
            <button
              disabled={lookup.length !== 34}
              onClick={() => {
                remember(lookup)
                setLookup('')
                load()
              }}
            >
              add
            </button>
          </div>
          {info.badDebtTrx ? (
            <div className="muted small">contract bad debt: {fmt(info.badDebtTrx, 0)} trx (unpaid rent of liquidated orders).</div>
          ) : null}
        </>
      )}
    </div>
  )
}
