import { useEffect, useMemo, useState } from 'react'
import type { Balances, NetworkId, PublicKey, TokenConfig, TxResult } from '../../../../shared/types'
import {
  TRX,
  balanceString,
  planGroupSweep,
  resultsCsv,
  sweepApproval,
  sweepTrxAmount,
  type GroupSweepPlan,
  type MemberSweep,
  type SweepStep
} from '../../../../shared/fleet'
import type { RunTx } from '../../App'
import { Actions, AddressInput, Addr, Field, Section, fmt, short } from '../../ui'
import { useRecipientGuard } from '../RecipientGuard'
import { Modal } from '../Vault'
import { RunProgress, RunTag } from './parts'
import { downloadCsv, runCaptured, stamp, sweepMember, tokenBalance, useRunner, waitBalance, waitReceipt } from './runner'

interface Props {
  from: PublicKey
  group: string
  members: PublicKey[]
  keys: PublicKey[]
  tokens: TokenConfig[]
  balances: Record<string, Balances>
  network: NetworkId
  runTx: RunTx
  busy: boolean
  onRefresh: (addresses: string[]) => void
}

/** planning margin for the last TRX transfer: bandwidth burn once the free daily bandwidth is used by a token transfer */
const TRX_FEE_PLAN = 0.3
/** used until an estimate is in (about one USDT transfer to an existing holder at 100 sun per energy, with margin) */
const DEFAULT_TOKEN_FEE = 15
const verb = (s: SweepStep) => (s.kind === 'topup' ? 'top-up' : 'send')

/** ADR 0049: move what a group holds to one address; members short of TRX for token fees get a top-up first. */
export function Sweep({ from, group, members, keys, tokens, balances, network, runTx, busy, onRefresh }: Props) {
  const [to, setTo] = useState(from.address)
  const inGroup = useMemo(() => new Set(members.map((m) => m.address)), [members])
  const payers = keys.filter((k) => k.canSign && !inGroup.has(k.address))
  const [payerId, setPayerId] = useState<number | undefined>(payers.find((k) => k.id === from.id)?.id ?? payers[0]?.id)
  const payer = payers.find((k) => k.id === payerId)
  const held = useMemo(
    () => tokens.filter((t) => members.some((m) => (tokenBalance(balances[m.address], t.id) ?? 0) > 0)),
    [tokens, members, balances]
  )
  const [assets, setAssets] = useState<Set<string>>(() => new Set([TRX, ...tokens.map((t) => t.id)]))
  const [tokenFee, setTokenFee] = useState<string>(String(DEFAULT_TOKEN_FEE))
  const [feeNote, setFeeNote] = useState<string>('default, not estimated yet')
  const [estimating, setEstimating] = useState(false)
  const [reviewing, setReviewing] = useState(false)
  const [stopOnError, setStopOnError] = useState(true)
  const [frozen, setFrozen] = useState<GroupSweepPlan>()
  const runner = useRunner()
  const { results, running } = runner
  // the senders are the members: check the destination as seen from one of them (not from the gas payer)
  const guard = useRecipientGuard(members.find((m) => m.canSign)?.address ?? from.address, to, 'trx')

  useEffect(() => {
    if (!running && !frozen) setTo(from.address)
  }, [from.address]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!payers.some((k) => k.id === payerId)) setPayerId(payers.find((k) => k.id === from.id)?.id ?? payers[0]?.id)
  }, [payers.map((k) => k.id).join(), from.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const sweepMembers = useMemo(() => members.map((k) => sweepMember(k, balances[k.address], tokens)), [members, balances, tokens])
  const live = useMemo(
    () =>
      planGroupSweep({
        members: sweepMembers,
        to,
        assets: [...assets].filter((a) => a === TRX || held.some((t) => t.id === a)),
        tokenFeeTrx: Math.max(0, Number(tokenFee) || 0),
        trxFeeTrx: TRX_FEE_PLAN,
        payer: payer ? { id: payer.id, address: payer.address, trx: balances[payer.address]?.trx ?? null } : undefined
      }),
    [sweepMembers, to, assets, held, tokenFee, payer, balances]
  )
  const plan = frozen ?? live
  const active = plan.members.filter((m) => m.steps.length)
  const skipped = plan.members.filter((m) => m.skip)

  /** fee of one token transfer from a member: estimated on a member that can be estimated, else from the payer */
  const estimate = async () => {
    const tok = held.find((t) => assets.has(t.id))
    if (!tok) return
    setEstimating(true)
    try {
      const m = sweepMembers.find((x) => x.activated && (tokenBalance(balances[x.address], tok.id) ?? 0) > 0)
      const e = m
        ? await window.api.estimateTx('sendToken', m.id, [tok.id, to, balanceString(tokenBalance(balances[m.address], tok.id)!, tok.decimals)])
        : payer
          ? await window.api.estimateTx('sendToken', payer.id, [tok.id, to, '0.000001'])
          : undefined
      if (!e) return
      // a member has no staked energy: its estimate is what it burns. The payer may have some: price it as burned.
      const short_ = e.energy.required - e.energy.available
      const fee = m ? e.totalTrx : short_ > 0 ? (e.energy.burnTrx / short_) * e.energy.required + e.bandwidth.burnTrx : 0
      if (fee > 0) {
        setTokenFee(String(Math.ceil(fee * 100) / 100))
        setFeeNote(`estimated on ${m ? `#${m.id}` : `#${payer!.id} (no member could be estimated)`}`)
      } else setFeeNote('could not estimate the energy: kept the value above, edit it if needed')
    } catch (e: any) {
      setFeeNote(`estimate failed (${e.message}): kept the value above`)
    } finally {
      setEstimating(false)
    }
  }
  const estKey = `${to}|${[...assets].join()}|${held.map((t) => t.id).join()}|${network}`
  useEffect(() => {
    if (!running && !frozen && to.length === 34 && held.some((t) => assets.has(t.id))) estimate()
  }, [estKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const stepsOf = (m: MemberSweep) => m.steps
  const pendingSteps = (m: MemberSweep) => stepsOf(m).filter((s) => results[s.id]?.state !== 'sent' && results[s.id]?.state !== 'skipped')
  const failedMembers = active.filter((m) => m.steps.some((s) => results[s.id]?.state === 'failed'))
  // resume = members not failed with work left (a stopped run leaves them part-way); failed ones go through retry
  const todoMembers = active.filter((m) => !failedMembers.includes(m) && pendingSteps(m).length > 0)
  const started = Object.keys(results).length > 0

  const result = (s: SweepStep, { res, error }: { res?: TxResult; error?: string }, amount?: string): boolean => {
    if (!res) runner.set(s.id, { state: 'failed', message: error, amount })
    else if (res.pending) runner.set(s.id, { state: 'failed', txid: res.txid, message: 'needs more signatures (sign-tx tab)', amount })
    else if (res.ok) runner.set(s.id, { state: 'sent', txid: res.txid, amount })
    else runner.set(s.id, { state: 'failed', txid: res.txid, message: res.message, amount })
    return !!res?.ok
  }
  const fail = (steps: SweepStep[], message: string) => steps.forEach((s) => runner.set(s.id, { state: 'failed', message }))

  /** one member: top-up (wait until it arrived), token transfers (wait for each receipt), then the TRX left */
  const sweepOne = async (m: MemberSweep): Promise<boolean> => {
    const steps = pendingSteps(m)
    const label = m.label ?? short(m.address)
    for (let i = 0; i < steps.length; i++) {
      if (runner.stopRef.current) return true
      const s = steps[i]
      const rest = steps.slice(i + 1)
      runner.set(s.id, { state: 'sending' })
      if (s.kind === 'topup') {
        const before = (await window.api.balances(m.address, true, 'high').catch(() => undefined))?.trx ?? 0
        const amt = Number(s.amount)
        const r = await runCaptured((fn) => runTx(`Group ${group}: gas top-up ${s.amount} trx → ${label}`, fn, {
          action: 'sendTrx', kind: 'trx', to: m.address, amount: s.amount, asset: 'TRX', args: [m.address, amt], preconfirmed: true, touch: [s.from, m.address]
        }), () => window.api.sendTrx(s.signerId, m.address, amt))
        if (!result(s, r)) return fail(rest, 'top-up failed'), false
        const b = await waitBalance(m.address, (x) => x.trx >= before + amt - 1e-6)
        if (!b || b.trx < before + amt - 1e-6) return fail(rest, 'top-up not visible on chain yet: retry in a moment'), false
        continue
      }
      const b = await window.api.balances(m.address, true, 'high').catch(() => undefined)
      if (!b) return fail([s, ...rest], 'could not read the balance'), false
      if (s.kind === 'token') {
        const tok = tokens.find((t) => t.id === s.asset)!
        const have = tokenBalance(b, s.asset) ?? 0
        if (!(have > 0)) {
          runner.set(s.id, { state: 'skipped', message: 'nothing left' })
          continue
        }
        const amount = balanceString(have, tok.decimals)
        const r = await runCaptured((fn) => runTx(`Group ${group}: ${amount} ${s.symbol} ${label} → ${short(s.to)}`, fn, {
          action: 'sendToken', kind: 'token', tokenId: s.asset, to: s.to, amount, asset: s.symbol, args: [s.asset, s.to, amount], preconfirmed: true, touch: [m.address, s.to]
        }), () => window.api.sendToken(m.memberId, s.asset, s.to, amount))
        if (!result(s, r, amount)) return fail(rest, 'an earlier step failed'), false
        // the TRX step reads the balance after the energy burn: wait for the block
        if (rest.length) await waitReceipt(r.res!.txid)
        continue
      }
      // TRX: what is there now minus the fee of this very transfer
      const e = await window.api.estimateTx('sendTrx', m.memberId, [s.to, 0.000001]).catch(() => undefined)
      const amount = sweepTrxAmount(b.trx, e ? e.totalTrx : TRX_FEE_PLAN)
      if (!(amount > 0)) {
        runner.set(s.id, { state: 'skipped', message: 'nothing left after the fee' })
        continue
      }
      const r = await runCaptured((fn) => runTx(`Group ${group}: ${amount} trx ${label} → ${short(s.to)}`, fn, {
        action: 'sendTrx', kind: 'trx', to: s.to, amount: String(amount), asset: 'TRX', args: [s.to, amount], preconfirmed: true, touch: [m.address, s.to]
      }), () => window.api.sendTrx(m.memberId, s.to, amount))
      if (!result(s, r, String(amount))) return false
    }
    return true
  }

  const send = async (list: MemberSweep[]) => {
    setReviewing(false)
    const p = frozen ?? plan
    setFrozen(p)
    const items = sweepApproval(p, { members: sweepMembers })
    await runner.run(`sweep group ${group}`, items, async () => {
      for (const m of list) {
        if (runner.stopRef.current) break
        const ok = await sweepOne(m)
        if (!ok && stopOnError) break
      }
    })
    onRefresh([to, ...(payer ? [payer.address] : []), ...list.map((m) => m.address)])
  }

  const newPlan = () => {
    setFrozen(undefined)
    runner.reset()
  }
  const toggle = (a: string) => setAssets((s) => {
    const n = new Set(s)
    if (!n.delete(a)) n.add(a)
    return n
  })
  const csvRows = plan.steps.map((s) => ({ id: s.id, from: s.from, to: s.to, label: plan.members.find((m) => m.memberId === s.memberId)?.label, symbol: s.symbol, amount: s.amount }))
  const ready = !running && !busy && guard.ok && !plan.errors.length && todoMembers.length > 0
  const totalsText = plan.totals.map((t) => `${fmt(t.amount, 6)} ${t.symbol}`).join(' · ') || 'nothing'

  return (
    <div className="form fleet">
      <fieldset className="plain" disabled={running || !!frozen}>
        <Field label="sweep to">
          <AddressInput value={to} onChange={setTo} keys={keys.filter((k) => !inGroup.has(k.address))} />
        </Field>
        {guard.node}
        <div className="row center">
          <span className="muted small">assets</span>
          <label className="check">
            <input type="checkbox" checked={assets.has(TRX)} onChange={() => toggle(TRX)} />
            <span>trx</span>
          </label>
          {held.map((t) => (
            <label key={t.id} className="check">
              <input type="checkbox" checked={assets.has(t.id)} onChange={() => toggle(t.id)} />
              <span>{t.symbol}</span>
            </label>
          ))}
          {held.length === 0 && <span className="muted small">no member holds a listed token</span>}
        </div>
        {held.some((t) => assets.has(t.id)) && (
          <div className="row">
            <Field label="gas payer (top-ups)">
              <select value={payerId ?? ''} onChange={(e) => setPayerId(Number(e.target.value))}>
                {payers.length === 0 && <option value="">no signable key outside the group</option>}
                {payers.map((k) => (
                  <option key={k.id} value={k.id}>
                    #{k.id} {k.label ?? short(k.address)} · {fmt(balances[k.address]?.trx ?? 0, 2)} trx
                  </option>
                ))}
              </select>
            </Field>
            <Field label="fee per token transfer (trx)">
              <input className="w-xs" inputMode="decimal" value={tokenFee} onChange={(e) => setTokenFee(e.target.value.replace(/[^0-9.]/g, ''))} />
            </Field>
            <button type="button" onClick={estimate} disabled={estimating}>{estimating ? 'estimating…' : 'estimate'}</button>
            <span className="muted small fleet-pool">{feeNote}</span>
          </div>
        )}
      </fieldset>

      {plan.errors.map((e) => (
        <div key={e} className="warn small">! {e}</div>
      ))}

      {active.length > 0 && (
        <Section title={`${active.length} address${active.length === 1 ? '' : 'es'} to sweep`} actions={<span className="muted small">{plan.steps.length} transfers</span>}>
          <div className="table-scroll fleet-table">
            <table className="nodes hist">
              <thead>
                <tr>
                  <th>address</th>
                  <th>transfers</th>
                  <th>status</th>
                </tr>
              </thead>
              <tbody>
                {active.map((m) => (
                  <tr key={m.address}>
                    <td>
                      {m.label && <span>{m.label} </span>}
                      <Addr address={m.address} />
                    </td>
                    <td>
                      {m.steps.map((s) => (
                        <div key={s.id} className={s.kind === 'topup' ? 'muted' : ''}>
                          {verb(s)} {results[s.id]?.amount ?? s.amount} {s.symbol}
                          {s.kind === 'trx' && !results[s.id]?.amount && <span className="muted"> (≈, exact at send)</span>}
                        </div>
                      ))}
                    </td>
                    <td>
                      {m.steps.map((s) => (
                        <div key={s.id}><RunTag r={results[s.id]} /></div>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
      {skipped.length > 0 && (
        <details className="small">
          <summary className="muted">{skipped.length} skipped</summary>
          {skipped.map((m) => (
            <div key={m.address} className="muted">
              {m.label ?? short(m.address)}: {m.skip}
            </div>
          ))}
        </details>
      )}

      {active.length > 0 && (
        <>
          <div className="estimate">
            <div className="estimate-lines">
              <span>arrives at <Addr address={to} />: <b>{totalsText}</b></span>
              {plan.topUps.count > 0 && (
                <span>
                  gas top-ups: {plan.topUps.count} × from #{payer?.id} = {fmt(plan.topUps.trx, 2)} trx
                  {plan.topUps.activations > 0 && ` + ${plan.topUps.activations} activation${plan.topUps.activations === 1 ? '' : 's'} (1.1 trx each)`}
                  {assets.has(TRX) && <span className="muted"> · what the fees don't burn comes back with the trx</span>}
                </span>
              )}
              <span className="muted">fees burned by the members ≈ {fmt(plan.memberFeesTrx, 2)} trx</span>
            </div>
          </div>
          {plan.warnings.map((w) => (
            <div key={w} className="muted small">{w}</div>
          ))}
          <label className="check">
            <input type="checkbox" checked={stopOnError} disabled={running} onChange={(e) => setStopOnError(e.target.checked)} />
            <span>stop on the first failure</span>
          </label>
          <Actions align="start">
            {!running && todoMembers.length > 0 && (
              <button className="primary" disabled={!ready} onClick={() => setReviewing(true)}>
                {started ? `resume (${todoMembers.length} addresses left)` : `review sweep of ${todoMembers.length} addresses`}
              </button>
            )}
            {running && <button className="danger" onClick={() => (runner.stopRef.current = true)}>stop after this tx</button>}
            {!running && failedMembers.length > 0 && (
              <button title="Check the log first: a failed transfer may still have been broadcast" disabled={busy} onClick={() => send(failedMembers)}>
                retry {failedMembers.length} failed
              </button>
            )}
            {started && <button onClick={() => downloadCsv(`sweep-${network}-${stamp()}.csv`, resultsCsv(csvRows, results))}>export results csv</button>}
            {frozen && !running && <button className="ghost" onClick={newPlan}>new plan</button>}
          </Actions>
          <RunProgress total={plan.steps.length} results={results} />
          {runner.error && <div className="error small" role="alert">{runner.error}</div>}
        </>
      )}

      {reviewing && (
        <Modal title="review sweep" onClose={() => setReviewing(false)} danger={network === 'mainnet'}>
          {network === 'mainnet' && <div className="warn small">mainnet: these are real transactions. One system dialog asks you to approve the whole run.</div>}
          <div className="review-rows">
            <div className="review-row"><span className="muted">from</span><span>group <b>{group}</b>: {todoMembers.length} addresses</span></div>
            <div className="review-row"><span className="muted">to</span><span className="mono-wrap">{to}</span></div>
            <div className="review-row"><span className="muted">arrives</span><span>{totalsText} <span className="muted">(trx after fees, exact at send)</span></span></div>
            {plan.topUps.count > 0 && (
              <div className="review-row"><span className="muted">gas</span><span>{plan.topUps.count} top-ups, {fmt(plan.topUps.trx, 2)} trx from #{payer?.id}</span></div>
            )}
            <div className="review-row"><span className="muted">transfers</span><span>{todoMembers.reduce((s, m) => s + pendingSteps(m).length, 0)}, one after another</span></div>
          </div>
          <div className="muted small">Sweeping many addresses to one links them on chain.</div>
          <Actions>
            <button className="ghost" onClick={() => setReviewing(false)}>cancel</button>
            <button className={network === 'mainnet' ? 'danger' : 'primary'} onClick={() => send(todoMembers)}>sweep {todoMembers.length} addresses</button>
          </Actions>
        </Modal>
      )}
    </div>
  )
}
