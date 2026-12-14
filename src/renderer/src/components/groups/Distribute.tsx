import { useEffect, useMemo, useState } from 'react'
import type { Balances, FeeEstimate, NetworkId, PublicKey, TokenConfig } from '../../../../shared/types'
import { runFees } from '../../../../shared/feeRun'
import {
  TRX,
  defaultSplit,
  distributionApproval,
  planDistribution,
  resultsCsv,
  seededRng,
  type AssetRange,
  type DistributionPlan,
  type DistributionRow,
  type Split
} from '../../../../shared/fleet'
import type { RunTx } from '../../App'
import { Actions, Addr, Field, Section, Status, fmt, short } from '../../ui'
import { Modal } from '../Vault'
import { Count, RunProgress, RunTag } from './parts'
import { downloadCsv, fleetMember, runCaptured, stamp, tokenBalance, useRunner } from './runner'

interface Props {
  from: PublicKey
  group: string
  members: PublicKey[]
  tokens: TokenConfig[]
  balances: Record<string, Balances>
  network: NetworkId
  runTx: RunTx
  busy: boolean
  onRefresh: (addresses: string[]) => void
}

const newSeed = () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0]

/** Decimal input: digits and one dot. */
const dec = (v: string) => v.replace(/[^0-9.]/g, '').replace(/(\..*)\./g, '$1')

function RangeInputs({ name, value, onChange, maxPlaces }: { name: string; value: AssetRange; onChange: (r: AssetRange) => void; maxPlaces: number }) {
  return (
    <div className="row tight">
      <Field label={`${name} min`}>
        <input className="w-xs" inputMode="decimal" value={value.min} onChange={(e) => onChange({ ...value, min: dec(e.target.value) })} />
      </Field>
      <Field label={`${name} max`}>
        <input className="w-xs" inputMode="decimal" value={value.max} onChange={(e) => onChange({ ...value, max: dec(e.target.value) })} />
      </Field>
      <Field label="decimals">
        <select value={value.places} onChange={(e) => onChange({ ...value, places: Number(e.target.value) })}>
          {Array.from({ length: Math.min(maxPlaces, 6) + 1 }, (_, i) => (
            <option key={i} value={i}>{i}</option>
          ))}
        </select>
      </Field>
    </div>
  )
}

interface FeeResult {
  sig: string
  total: number
  parts: { label: string; count: number; each: number }[]
  warnings: string[]
}

/** ADR 0049: spread random TRX / token amounts from the selected account over a group's members. */
export function Distribute({ from, group, members, tokens, balances, network, runTx, busy, onRefresh }: Props) {
  const usdt = tokens.find((t) => t.builtin) ?? tokens[0]
  const [tokenId, setTokenId] = useState<string>(usdt?.id ?? '')
  const token = tokens.find((t) => t.id === tokenId)
  const [split, setSplit] = useState<Split>(() => defaultSplit(members.length))
  const [trx, setTrx] = useState<AssetRange>({ min: '10', max: '20', places: 2 })
  const [tok, setTok] = useState<AssetRange>({ min: '3', max: '5', places: 2 })
  const [skipFunded, setSkipFunded] = useState(true)
  const [seed, setSeed] = useState(newSeed)
  const [fee, setFee] = useState<FeeResult>()
  const [feeBusy, setFeeBusy] = useState(false)
  const [feeError, setFeeError] = useState<string>()
  const [reviewing, setReviewing] = useState(false)
  const [stopOnError, setStopOnError] = useState(true)
  /** the plan being run: frozen at start so balance refreshes (funded members) don't reshuffle it */
  const [frozen, setFrozen] = useState<DistributionPlan>()
  const runner = useRunner()
  const { results, running } = runner

  useEffect(() => {
    if (!tokens.some((t) => t.id === tokenId)) setTokenId(usdt?.id ?? '')
  }, [tokens.map((t) => t.id).join()]) // eslint-disable-line react-hooks/exhaustive-deps

  const fleet = useMemo(() => members.map((k) => fleetMember(k, balances[k.address], token?.id)), [members, balances, token?.id])
  const poolSize = fleet.filter((m) => m.address !== from.address && !(skipFunded && ((m.trx ?? 0) > 0 || (m.token ?? 0) > 0))).length
  // a new group (or a different one) starts with the default split for its free members
  useEffect(() => {
    if (!running && !frozen) setSplit(defaultSplit(poolSize))
  }, [group, poolSize > 0]) // eslint-disable-line react-hooks/exhaustive-deps

  const live = useMemo(
    () =>
      planDistribution({
        members: fleet,
        split,
        trx,
        token: token ? { id: token.id, symbol: token.symbol, decimals: token.decimals, ...tok } : undefined,
        skipFunded,
        funder: from.address,
        rng: seededRng(seed)
      }),
    [fleet, split, trx, tok, token, skipFunded, from.address, seed]
  )
  const plan = frozen ?? live
  const unknown = fleet.filter((m) => m.trx === null).length

  // fees: one estimate per shape (asset x activated x holds the token), like batch payouts
  const sig = JSON.stringify([from.id, network, plan.rows.map((r) => [r.id, r.amount])])
  const feeFresh = fee?.sig === sig ? fee : undefined
  const estimate = async () => {
    setFeeBusy(true)
    setFeeError(undefined)
    try {
      const shapes = new Map<string, { label: string; rows: DistributionRow[]; est?: FeeEstimate }>()
      const keyOf = new Map<DistributionRow, string>()
      for (const r of plan.rows) {
        const m = fleet.find((x) => x.address === r.address)
        const holds = r.asset !== TRX && (m?.token ?? 0) > 0
        const key = `${r.asset}|${r.activated === true}|${holds}`
        const label = r.asset === TRX ? `trx to ${r.activated ? 'active' : 'new'} address` : `${r.symbol} to ${holds ? 'holder' : 'new holder'}`
        shapes.set(key, { label, rows: [...(shapes.get(key)?.rows ?? []), r] })
        keyOf.set(r, key)
      }
      const warnings = new Set<string>()
      for (const shape of shapes.values()) {
        const r = shape.rows[0]
        shape.est =
          r.asset === TRX
            ? await window.api.estimateTx('sendTrx', from.id, [r.address, Number(r.amount)])
            : await window.api.estimateTx('sendToken', from.id, [r.asset, r.address, r.amount])
        shape.est.warnings.forEach((w) => warnings.add(w))
      }
      // replay the run in send order: the free bandwidth and staked energy cover the first txs only (feeRun.ts)
      const run = runFees(plan.rows.map((r) => shapes.get(keyOf.get(r)!)!.est!))
      const byKey = new Map<string, number>()
      plan.rows.forEach((r, i) => byKey.set(keyOf.get(r)!, (byKey.get(keyOf.get(r)!) ?? 0) + run.each[i]))
      const parts: FeeResult['parts'] = [...shapes.entries()].map(([k, sh]) => ({ label: sh.label, count: sh.rows.length, each: byKey.get(k)! / sh.rows.length }))
      setFee({ sig, total: run.total, parts, warnings: [...warnings] })
    } catch (e: any) {
      setFeeError(e.message)
    } finally {
      setFeeBusy(false)
    }
  }

  const bal = balances[from.address]
  const trxTotal = Number(plan.totals.trx)
  const tokTotal = Number(plan.totals.token)
  const feeTotal = feeFresh?.total ?? 0
  const trxAfter = bal ? bal.trx - trxTotal - feeTotal : null
  const tokHeld = token ? tokenBalance(bal, token.id) : null
  const tokAfter = tokHeld === null ? null : tokHeld - tokTotal
  const short_: string[] = []
  if (trxAfter !== null && trxAfter < 0) short_.push(`TRX: needs ${fmt(trxTotal + feeTotal, 4)}${feeFresh ? ' incl. fees' : ''}, holds ${fmt(bal!.trx, 4)}`)
  if (tokAfter !== null && tokAfter < 0 && token) short_.push(`${token.symbol}: needs ${fmt(tokTotal, 6)}, holds ${fmt(tokHeld!, 6)}`)

  const todo = plan.rows.filter((r) => !results[r.id] || results[r.id].state === 'waiting')
  const failed = plan.rows.filter((r) => results[r.id]?.state === 'failed')
  const started = Object.keys(results).length > 0

  const send = async (rows: DistributionRow[]) => {
    setReviewing(false)
    const p = frozen ?? plan
    setFrozen(p)
    await runner.run(`distribute to group ${group}`, distributionApproval(from.address, rows), async () => {
      for (const r of rows) {
        if (runner.stopRef.current) break
        runner.set(r.id, { state: 'sending' })
        const isTrx = r.asset === TRX
        const { res, error } = await runCaptured(
          (fn) =>
            runTx(`Group ${group}: ${r.amount} ${r.symbol} → ${r.label ?? short(r.address)}`, fn, {
              action: isTrx ? 'sendTrx' : 'sendToken',
              kind: isTrx ? 'trx' : 'token',
              tokenId: isTrx ? undefined : r.asset,
              to: r.address,
              amount: r.amount,
              asset: r.symbol,
              args: isTrx ? [r.address, Number(r.amount)] : [r.asset, r.address, r.amount],
              preconfirmed: true,
              touch: [from.address, r.address]
            }),
          () => (isTrx ? window.api.sendTrx(from.id, r.address, Number(r.amount)) : window.api.sendToken(from.id, r.asset, r.address, r.amount))
        )
        if (!res) runner.set(r.id, { state: 'failed', message: error })
        else if (res.pending) runner.set(r.id, { state: 'failed', txid: res.txid, message: 'needs more signatures (sign-tx tab)' })
        else if (res.ok) runner.set(r.id, { state: 'sent', txid: res.txid })
        else runner.set(r.id, { state: 'failed', txid: res.txid, message: res.message })
        if ((!res || !res.ok) && stopOnError) break
      }
    })
    onRefresh([from.address, ...rows.map((r) => r.address)])
  }

  const newPlan = () => {
    setFrozen(undefined)
    runner.reset()
    setSeed(newSeed())
    setSplit(defaultSplit(poolSize)) // funded members left the pool
  }

  const csvRows = plan.rows.map((r) => ({ id: r.id, from: from.address, to: r.address, label: r.label, symbol: r.symbol, amount: r.amount }))
  const splitSum = split.tokenOnly + split.trxOnly + split.both

  if (!from.canSign) {
    return <Status kind="empty">#{from.id} is watch-only: pick an account this app can sign with in the sidebar to fund the group.</Status>
  }

  return (
    <div className="form fleet">
      <div className="muted small">
        from <b>#{from.id}{from.label ? ` ${from.label}` : ''}</b> <Addr address={from.address} />
        {bal && <> · {fmt(bal.trx, 4)} trx{token && tokHeld !== null ? ` · ${fmt(tokHeld, 4)} ${token.symbol}` : ''}</>} → group <b>{group}</b> ({members.length} addresses)
      </div>

      <fieldset className="plain" disabled={running || !!frozen}>
        <div className="row">
          <Field label="token">
            <select value={tokenId} onChange={(e) => setTokenId(e.target.value)}>
              {tokens.map((t) => (
                <option key={t.id} value={t.id}>{t.symbol}</option>
              ))}
            </select>
          </Field>
          <Count label={`${token?.symbol ?? 'token'} only`} value={split.tokenOnly} onChange={(n) => setSplit({ ...split, tokenOnly: n })} max={500} />
          <Count label="trx only" value={split.trxOnly} onChange={(n) => setSplit({ ...split, trxOnly: n })} max={500} />
          <Count label="both" value={split.both} onChange={(n) => setSplit({ ...split, both: n })} max={500} />
          <span className="muted small fleet-pool">
            {splitSum} of {poolSize} addresses{poolSize - splitSum > 0 ? ` · ${poolSize - splitSum} get nothing` : ''}
          </span>
          <button type="button" className="link" onClick={() => setSplit(defaultSplit(poolSize))}>default split</button>
        </div>
        <div className="row">
          {split.trxOnly + split.both > 0 && <RangeInputs name="trx" value={trx} onChange={setTrx} maxPlaces={6} />}
          {split.tokenOnly + split.both > 0 && token && <RangeInputs name={token.symbol.toLowerCase()} value={tok} onChange={setTok} maxPlaces={token.decimals} />}
        </div>
        <div className="row center">
          <label className="check">
            <input type="checkbox" checked={skipFunded} onChange={(e) => setSkipFunded(e.target.checked)} />
            <span>skip addresses that already hold trx or {token?.symbol ?? 'the token'}</span>
          </label>
          <button type="button" onClick={() => setSeed(newSeed())} title="Pick other addresses and other random amounts">
            shuffle again
          </button>
        </div>
      </fieldset>

      {unknown > 0 && <div className="muted small">{unknown} balance{unknown === 1 ? ' is' : 's are'} still loading: those addresses count as empty.</div>}
      {plan.errors.map((e) => (
        <div key={e} className="warn small">! {e}</div>
      ))}

      {plan.rows.length > 0 && (
        <>
          <Section
            title={`${plan.rows.length} transfers`}
            actions={<span className="muted small">trx first: it activates the address; token transfers do not</span>}
          >
            <div className="table-scroll fleet-table">
              <table className="nodes hist">
                <thead>
                  <tr>
                    <th>address</th>
                    <th>amount</th>
                    <th>status</th>
                  </tr>
                </thead>
                <tbody>
                  {plan.rows.map((r) => (
                    <tr key={r.id}>
                      <td>
                        {r.label && <span>{r.label} </span>}
                        <Addr address={r.address} />
                        {r.activated === false && r.asset === TRX && <span className="muted small"> new</span>}
                      </td>
                      <td>{r.amount} {r.symbol}</td>
                      <td><RunTag r={results[r.id]} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>

          <div className="estimate">
            <div className="estimate-lines">
              <span>
                total{' '}
                {[
                  split.trxOnly + split.both > 0 && (
                    <span key="trx">
                      <b>{fmt(trxTotal, 6)} trx</b> to {split.trxOnly + split.both}
                    </span>
                  ),
                  split.tokenOnly + split.both > 0 && (
                    <span key="tok">
                      <b>{fmt(tokTotal, 6)} {token?.symbol}</b> to {split.tokenOnly + split.both}
                    </span>
                  )
                ]
                  .filter(Boolean)
                  .flatMap((el, i) => (i ? [' · ', el] : [el]))}
              </span>
              {feeFresh ? (
                <span>
                  fees ≈ {fmt(feeFresh.total, 4)} trx{' '}
                  <span className="muted">({feeFresh.parts.map((p) => `${p.count} ${p.label} × ${fmt(p.each, 4)}`).join(' + ')})</span>
                </span>
              ) : (
                <span className="muted">{fee ? 'fee estimate is outdated' : 'fees not estimated yet'}</span>
              )}
              {feeFresh?.warnings.map((w) => (
                <span key={w} className="warn">! {w}</span>
              ))}
              {feeError && <span className="warn">! estimate failed: {feeError}</span>}
              {bal && (
                <span className="muted">
                  left on #{from.id} after the run: {trxAfter === null ? '?' : fmt(trxAfter, 4)} trx{feeFresh ? '' : ' (before fees)'}
                  {token && tokAfter !== null ? ` · ${fmt(tokAfter, 4)} ${token.symbol}` : ''}
                </span>
              )}
              {short_.map((s) => (
                <span key={s} className="warn">! not enough {s}</span>
              ))}
            </div>
          </div>

          {plan.warnings.map((w) => (
            <div key={w} className="muted small">{w}</div>
          ))}
          <div className="muted small">Funding many addresses from one account links them on chain.</div>

          <label className="check">
            <input type="checkbox" checked={stopOnError} disabled={running} onChange={(e) => setStopOnError(e.target.checked)} />
            <span>stop on the first failure</span>
          </label>
          <Actions align="start">
            <button onClick={estimate} disabled={feeBusy || running}>{feeBusy ? 'estimating…' : 'estimate fees'}</button>
            {!running && todo.length > 0 && (
              <button className="primary" disabled={busy || short_.length > 0} onClick={() => setReviewing(true)}>
                {started ? `resume (${todo.length} left)` : `review ${todo.length} transfers`}
              </button>
            )}
            {running && <button className="danger" onClick={() => (runner.stopRef.current = true)}>stop after this tx</button>}
            {!running && failed.length > 0 && (
              <button title="Check the log first: a failed transfer may still have been broadcast" onClick={() => send(failed)} disabled={busy}>
                retry {failed.length} failed
              </button>
            )}
            {started && <button onClick={() => downloadCsv(`distribute-${network}-${stamp()}.csv`, resultsCsv(csvRows, results))}>export results csv</button>}
            {frozen && !running && <button className="ghost" onClick={newPlan}>new plan</button>}
          </Actions>
          <RunProgress total={plan.rows.length} results={results} />
          {runner.error && <div className="error small" role="alert">{runner.error}</div>}
        </>
      )}

      {reviewing && (
        <Modal title="review distribution" onClose={() => setReviewing(false)} danger={network === 'mainnet'}>
          {network === 'mainnet' && <div className="warn small">mainnet: these are real transactions. One system dialog asks you to approve the whole run.</div>}
          <div className="review-rows">
            <div className="review-row"><span className="muted">from</span><span>#{from.id} <span className="mono-wrap">{from.address}</span></span></div>
            <div className="review-row"><span className="muted">to</span><span>group <b>{group}</b>: {new Set(todo.map((r) => r.address)).size} of your own addresses</span></div>
            <div className="review-row"><span className="muted">transfers</span><span><b>{todo.length}</b>, one after another</span></div>
            <div className="review-row">
              <span className="muted">total</span>
              <span>
                {fmt(todo.filter((r) => r.asset === TRX).reduce((s, r) => s + Number(r.amount), 0), 6)} TRX ·{' '}
                {fmt(todo.filter((r) => r.asset !== TRX).reduce((s, r) => s + Number(r.amount), 0), 6)} {token?.symbol}
              </span>
            </div>
            <div className="review-row"><span className="muted">fees</span><span>{feeFresh ? `≈ ${fmt(feeFresh.total, 4)} trx (estimate)` : 'not estimated'}</span></div>
          </div>
          <Actions>
            <button className="ghost" onClick={() => setReviewing(false)}>cancel</button>
            <button className={network === 'mainnet' ? 'danger' : 'primary'} onClick={() => send(todo)}>send {todo.length} transfers</button>
          </Actions>
        </Modal>
      )}
    </div>
  )
}
