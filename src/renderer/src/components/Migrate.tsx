import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AccountPermissions,
  Balances,
  DelegationInfo,
  NetworkId,
  PermissionKey,
  PublicKey,
  RewardInfo,
  TokenConfig,
  TxOptions,
  TxResult
} from '../../../shared/types'
import { floor6, planRotate, planSweep, type MigrationStep } from '../../../shared/migration'
import type { RunTx } from '../App'
import { AddressInput, EMPTY_TX_OPTS, Field, TxOptionsInput, fmt, short, toOpts } from '../ui'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  tokens: TokenConfig[]
  network: NetworkId
  runTx: RunTx
  busy: boolean
}

type State = 'running' | 'done' | 'failed' | 'pending'
interface Status {
  state: State
  message?: string
}

/** everything fetched by "build plan"; the plan itself is recomputed from it (cheap, pure) */
interface Snapshot {
  to: string
  toActivated: boolean
  balances: Balances
  delegations: DelegationInfo
  rewards: RewardInfo
  permissions?: AccountPermissions
  fees: Record<string, number>
  /** per step: estimate error or estimate warnings */
  estNotes: Record<string, string>
  builtAt: number
}

/** the real API call of a step */
function exec(step: MigrationStep, id: number, opts?: TxOptions): Promise<TxResult> {
  const a = step.args as any[]
  const api = window.api
  switch (step.action) {
    case 'claimRewards':
      return api.claimRewards(id, opts)
    case 'withdrawUnfrozen':
      return api.withdrawUnfrozen(id, opts)
    case 'undelegate':
      return api.undelegate(id, a[0], a[1], a[2], opts)
    case 'sendToken':
      return api.sendToken(id, a[0], a[1], a[2], opts)
    case 'unstake':
      return api.unstake(id, a[0], a[1], opts)
    case 'sendTrx':
      return api.sendTrx(id, a[0], a[1], opts)
    default:
      return Promise.reject(new Error(`Unsupported step ${step.action}`))
  }
}

export function Migrate({ from, keys, tokens, network, runTx, busy }: Props) {
  const [mode, setMode] = useState<'sweep' | 'rotate'>('sweep')
  return (
    <div className="form">
      <div className="muted">
        Retire a key. <b>sweep</b> moves everything to another address, step by step. <b>rotate</b> keeps this address
        and replaces who controls it. Nothing is sent until you click a step.
      </div>
      <Field label="mode">
        <select aria-label="migration mode" value={mode} onChange={(e) => setMode(e.target.value as 'sweep' | 'rotate')} style={{ width: 260 }}>
          <option value="sweep">sweep: move to another address</option>
          <option value="rotate">rotate: keep address, new keys</option>
        </select>
      </Field>
      {mode === 'sweep' ? (
        <Sweep from={from} keys={keys} tokens={tokens} network={network} runTx={runTx} busy={busy} />
      ) : (
        <Rotate from={from} keys={keys} network={network} runTx={runTx} busy={busy} />
      )}
    </div>
  )
}

// ---------- sweep ----------

function Sweep({ from, keys, tokens, network, runTx, busy }: Props) {
  const [to, setTo] = useState('')
  const [reserve, setReserve] = useState('0')
  const [includeUnstake, setIncludeUnstake] = useState(false)
  const [txOpts, setTxOpts] = useState(EMPTY_TX_OPTS)
  const [snap, setSnap] = useState<Snapshot>()
  const [building, setBuilding] = useState<string>()
  const [error, setError] = useState<string>()
  const [status, setStatus] = useState<Record<string, Status>>({})
  const [running, setRunning] = useState(false)
  const stop = useRef(false)

  // a plan belongs to one source key and network
  useEffect(() => {
    setSnap(undefined)
    setStatus({})
    setError(undefined)
  }, [from.id, from.address, network])

  const tokenDecimals = useMemo(() => Object.fromEntries(tokens.map((t) => [t.id, t.decimals])), [tokens])
  const reserveTrx = Number(reserve) > 0 ? Number(reserve) : 0
  const validTo = to.startsWith('T') && to.length === 34 && to !== from.address

  const plan = useMemo(
    () =>
      snap &&
      planSweep({
        from: from.address,
        to: snap.to,
        toActivated: snap.toActivated,
        balances: snap.balances,
        delegations: snap.delegations,
        rewards: snap.rewards,
        permissions: snap.permissions,
        held: keys,
        fromId: from.id,
        tokenDecimals,
        now: snap.builtAt,
        reserveTrx,
        includeUnstake,
        fees: snap.fees
      }),
    [snap, keys, from.id, from.address, tokenDecimals, reserveTrx, includeUnstake]
  )

  const build = async () => {
    setError(undefined)
    setStatus({})
    setSnap(undefined)
    try {
      setBuilding('reading balances, delegations, rewards, permissions…')
      const [balances, delegations, rewards, permissions, dest] = await Promise.all([
        window.api.balances(from.address),
        window.api.delegationInfo(from.address),
        window.api.rewardInfo(from.address),
        window.api.getPermissions(from.address),
        window.api.balances(to).catch(() => undefined)
      ])
      const base = {
        to,
        toActivated: dest?.activated ?? true,
        balances,
        delegations,
        rewards,
        permissions,
        fees: {} as Record<string, number>,
        estNotes: {} as Record<string, string>,
        builtAt: Date.now()
      }
      if (!dest) base.estNotes.dest = 'destination state could not be read; assuming it is activated'
      const dry = planSweep({
        from: from.address, to, toActivated: base.toActivated, balances, delegations, rewards, permissions,
        held: keys, fromId: from.id, tokenDecimals, now: base.builtAt, reserveTrx, includeUnstake: true, fees: {}
      })
      // dry run: estimate every step that can run (the TRX step with a small placeholder amount)
      const todo = dry.steps.filter((s) => !s.blocked)
      const opts = toOpts(txOpts)
      for (let i = 0; i < todo.length; i++) {
        const s = todo[i]
        setBuilding(`estimating fees ${i + 1}/${todo.length}: ${s.label}`)
        const args = s.kind === 'trx' ? [to, Math.min(1, floor6(balances.trx))] : s.args
        if (s.kind === 'trx' && !(Number(args[1]) > 0)) continue
        try {
          const est = await window.api.estimateTx(s.action, from.id, args, opts)
          base.fees[s.id] = est.totalTrx
          if (est.warnings.length) base.estNotes[s.id] = est.warnings.join('; ')
        } catch (e: any) {
          base.estNotes[s.id] = `estimate unavailable: ${e.message}`
        }
      }
      setSnap(base)
    } catch (e: any) {
      setError(e.message)
    } finally {
      setBuilding(undefined)
    }
  }

  const stale = !!snap && snap.to !== to

  const runStep = async (step: MigrationStep): Promise<State> => {
    setStatus((s) => ({ ...s, [step.id]: { state: 'running' } }))
    const res = await runTx(`Migrate #${from.id} → ${short(snap!.to)}: ${step.label}`, () =>
      exec(step, from.id, toOpts(txOpts))
    )
    let st: Status
    if (!res) st = { state: 'failed', message: 'cancelled or failed, see the log' }
    else if (res.pending) st = { state: 'pending', message: 'signed, waiting for more signatures (sign-tx tab)' }
    else if (res.ok) st = { state: 'done' }
    else st = { state: 'failed', message: res.message }
    setStatus((s) => ({ ...s, [step.id]: st }))
    return st.state
  }

  // a step may run when every enabled, unblocked step before it is done (the TRX amount depends on them)
  const ready = (step: MigrationStep, st: Record<string, Status>) => {
    if (!plan) return false
    for (const s of plan.steps) {
      if (s.id === step.id) return true
      if (s.enabled && !s.blocked && st[s.id]?.state !== 'done') return false
    }
    return false
  }

  const runAll = async () => {
    if (!plan) return
    stop.current = false
    setRunning(true)
    const st = { ...status }
    for (const step of plan.steps) {
      if (!step.enabled || step.blocked || st[step.id]?.state === 'done') continue
      if (stop.current) break
      const r = await runStep(step)
      st[step.id] = { state: r }
      if (r !== 'done') break
    }
    setRunning(false)
  }

  const remaining = plan?.steps.filter((s) => s.enabled && !s.blocked && status[s.id]?.state !== 'done').length ?? 0

  return (
    <>
      <Field label="destination address">
        <AddressInput value={to} onChange={setTo} keys={keys} exclude={from.address} />
      </Field>
      <div className="row">
        <Field label="keep on source (trx, for fees)">
          <input value={reserve} onChange={(e) => setReserve(e.target.value.replace(/[^0-9.]/g, ''))} style={{ width: 140 }} />
        </Field>
        <label className="check" style={{ alignSelf: 'flex-end', paddingBottom: 6 }}>
          <input type="checkbox" checked={includeUnstake} onChange={(e) => setIncludeUnstake(e.target.checked)} />
          include unstake (withdraw after 14 days)
        </label>
      </div>
      <TxOptionsInput value={txOpts} onChange={setTxOpts} />
      <div className="row" style={{ alignItems: 'center' }}>
        <button className="primary" disabled={!validTo || !!building || busy || running} onClick={build}>
          {snap ? 'rebuild plan' : 'build plan'}
        </button>
        {building && <span className="muted">{building}</span>}
      </div>
      {to && !validTo && <div className="muted small">Enter a valid destination address other than the source.</div>}
      {validTo && keys.some((k) => k.address === to && !k.canSign) && (
        <div className="warn">
          {to} is watch-only in this wallet: there is no key for it here. Sweep to it only if you hold its key elsewhere.
        </div>
      )}
      {error && <div className="error">{error}</div>}

      {plan && snap && (
        <>
          {stale && <div className="warn">Destination changed: build the plan again before running.</div>}
          {plan.warnings.map((w) => (
            <div key={w} className="warn">
              {w}
            </div>
          ))}
          <table className="nodes">
            <thead>
              <tr>
                <th>#</th>
                <th>step</th>
                <th>est. fee (trx)</th>
                <th>status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {plan.steps.map((s, i) => {
                const st = status[s.id]
                const note = snap.estNotes[s.id]
                const can = s.enabled && !s.blocked && !stale && !busy && !running && st?.state !== 'done' && ready(s, status)
                return (
                  <tr key={s.id} className={s.enabled ? '' : 'muted'}>
                    <td>{i + 1}</td>
                    <td>
                      {s.label}
                      {note && <div className="warn small">! {note}</div>}
                    </td>
                    <td>{s.blocked || !s.enabled ? '' : fmt(s.estFeeTrx, 4)}</td>
                    <td>
                      {st ? (
                        <span className={st.state === 'done' ? 'ok' : st.state === 'failed' ? 'error' : 'warn'}>
                          {st.state}
                          {st.message ? `: ${st.message}` : ''}
                        </span>
                      ) : s.blocked ? (
                        <span className="warn">blocked: {s.blocked}</span>
                      ) : !s.enabled ? (
                        'off (later)'
                      ) : (
                        <span className="muted">to do</span>
                      )}
                    </td>
                    <td className="nowrap">
                      <button className="small-btn" disabled={!can} onClick={() => runStep(s)}>
                        run step
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="estimate">
            <div className="estimate-total">
              <span className="muted">estimated fees of the plan</span>
              <b>≈ {fmt(plan.totalFeeTrx, 4)} trx</b>
            </div>
            <div className="estimate-lines">
              <span>
                trx sent in the last step: {fmt(plan.trxAmount, 6)} (balance {fmt(snap.balances.trx, 6)}
                {reserveTrx > 0 ? `, keeping ${fmt(reserveTrx)} + fees` : ', after fees'})
              </span>
              <span className="muted">
                Estimates can be a little off (energy price, bandwidth recovery): keep a small reserve and build the plan
                again after each larger step.
              </span>
            </div>
          </div>
          {plan.notes.map((n) => (
            <div key={n} className="muted small">
              {n}
            </div>
          ))}
          {snap.estNotes.dest && <div className="muted small">{snap.estNotes.dest}</div>}
          <div className="row">
            <button className="primary" disabled={!remaining || stale || busy || running} onClick={runAll}>
              run all remaining ({remaining})
            </button>
            {running && (
              <button className="danger" onClick={() => (stop.current = true)}>
                stop after this step
              </button>
            )}
            <span className="muted small">
              Steps run in order and stop at the first failure or missing signature.
              {network === 'mainnet' && ' Every step asks for confirmation on mainnet.'}
            </span>
          </div>
        </>
      )}
    </>
  )
}

// ---------- rotate ----------

function Rotate({ from, keys, network, runTx, busy }: Omit<Props, 'tokens'>) {
  const [newKeys, setNewKeys] = useState<{ address: string; weight: string }[]>([{ address: '', weight: '1' }])
  const [outside, setOutside] = useState(false)
  const [threshold, setThreshold] = useState('1')
  // the tick confirms one specific key set: changing the keys asks again
  useEffect(() => setOutside(false), [JSON.stringify(newKeys), threshold])
  const [txOpts, setTxOpts] = useState(EMPTY_TX_OPTS)
  const [built, setBuilt] = useState<{ plan: ReturnType<typeof planRotate>; fee: number; feeNotes: string[]; signature: string }>()
  const [building, setBuilding] = useState(false)
  const [error, setError] = useState<string>()
  const [status, setStatus] = useState<Status>()

  useEffect(() => {
    setBuilt(undefined)
    setStatus(undefined)
    setError(undefined)
  }, [from.id, from.address, network])

  const keyList: PermissionKey[] = newKeys.map((k) => ({ address: k.address.trim(), weight: Number(k.weight) }))
  const signature = JSON.stringify([keyList, threshold])
  const setKey = (i: number, patch: Partial<{ address: string; weight: string }>) =>
    setNewKeys((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)))

  const build = async () => {
    setError(undefined)
    setStatus(undefined)
    setBuilding(true)
    try {
      const [balances, current] = await Promise.all([window.api.balances(from.address), window.api.getPermissions(from.address)])
      const common = { address: from.address, current, newKeys: keyList, threshold: Number(threshold), held: keys, trx: balances.trx }
      const first = planRotate({ ...common, feeTrx: 0 })
      let fee = 0
      const feeNotes: string[] = []
      if (!first.blocked) {
        try {
          const est = await window.api.estimateTx('updatePermissions', from.id, [first.owner, first.actives], toOpts(txOpts))
          fee = est.totalTrx
          feeNotes.push(...est.warnings)
        } catch (e: any) {
          feeNotes.push(`estimate unavailable: ${e.message}`)
        }
      }
      setBuilt({ plan: planRotate({ ...common, feeTrx: fee }), fee, feeNotes, signature })
    } catch (e: any) {
      setError(e.message)
    } finally {
      setBuilding(false)
    }
  }

  const stale = !!built && built.signature !== signature
  const plan = built?.plan

  const run = async () => {
    if (!plan) return
    setStatus({ state: 'running' })
    const res = await runTx(
      `Rotate keys of #${from.id}: owner + active → ${plan.owner.keys.map((k) => short(k.address)).join(', ')} (thr ${plan.owner.threshold})`,
      () => window.api.updatePermissions(from.id, plan.owner, plan.actives, toOpts(txOpts))
    )
    if (!res) setStatus({ state: 'failed', message: 'cancelled or failed, see the log' })
    else if (res.pending) setStatus({ state: 'pending', message: 'signed, waiting for more signatures (sign-tx tab)' })
    else if (res.ok) setStatus({ state: 'done' })
    else setStatus({ state: 'failed', message: res.message })
  }

  return (
    <>
      <div className="warn">
        Rotating changes the owner and every active permission of {short(from.address)} to the keys below. If you lose
        them the account is locked for good. The update costs 100 TRX.
      </div>
      <div className="field-label">new keys (owner and active)</div>
      {newKeys.map((k, i) => (
        <div key={i} className="row key-row">
          <AddressInput value={k.address} onChange={(v) => setKey(i, { address: v })} keys={keys} />
          <input
            value={k.weight}
            style={{ width: 70 }}
            title="weight"
            onChange={(e) => setKey(i, { weight: e.target.value.replace(/[^0-9]/g, '') })}
          />
          {newKeys.length > 1 && (
            <button className="link" onClick={() => setNewKeys((xs) => xs.filter((_, j) => j !== i))}>
              ✕
            </button>
          )}
        </div>
      ))}
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <button className="link" onClick={() => setNewKeys((xs) => [...xs, { address: '', weight: '1' }])}>
          + add key
        </button>
        <Field label="threshold">
          <input value={threshold} onChange={(e) => setThreshold(e.target.value.replace(/[^0-9]/g, ''))} style={{ width: 90 }} />
        </Field>
      </div>
      <TxOptionsInput value={txOpts} onChange={setTxOpts} />
      <div className="row" style={{ alignItems: 'center' }}>
        <button className="primary" disabled={building || busy} onClick={build}>
          {built ? 'rebuild plan' : 'build plan'}
        </button>
        {building && <span className="muted">estimating…</span>}
      </div>
      {error && <div className="error">{error}</div>}
      {plan && built && (
        <>
          {stale && <div className="warn">Keys changed: build the plan again before running.</div>}
          {plan.blocked && <div className="error">Blocked: {plan.blocked}</div>}
          {plan.warnings.map((w) => (
            <div key={w} className="warn">
              {w}
            </div>
          ))}
          <table className="nodes">
            <thead>
              <tr>
                <th>permission</th>
                <th>threshold</th>
                <th>keys (weight)</th>
              </tr>
            </thead>
            <tbody>
              {[plan.owner, ...plan.actives].map((p, i) => (
                <tr key={i}>
                  <td>{p.permission_name}</td>
                  <td>{p.threshold}</td>
                  <td className="mono">{p.keys.map((k) => `${short(k.address)} (${k.weight})`).join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="estimate">
            <div className="estimate-total">
              <span className="muted">estimated cost</span>
              <b>≈ {fmt(built.fee, 4)} trx</b>
            </div>
            {built.feeNotes.map((n) => (
              <span key={n} className="warn">
                ! {n}
              </span>
            ))}
          </div>
          <div className="row" style={{ alignItems: 'center' }}>
            {plan.needsConfirm && (
              <label className="check">
                <input type="checkbox" checked={outside} onChange={(e) => setOutside(e.target.checked)} />
                i hold the new owner keys outside this app
              </label>
            )}
            <button
              className="primary danger"
              disabled={!!plan.blocked || (!!plan.needsConfirm && !outside) || stale || busy || status?.state === 'running'}
              onClick={run}
            >
              update account permissions
            </button>
            {status && (
              <span className={status.state === 'done' ? 'ok' : status.state === 'failed' ? 'error' : 'warn'}>
                {status.state}
                {status.message ? `: ${status.message}` : ''}
              </span>
            )}
          </div>
        </>
      )}
    </>
  )
}
