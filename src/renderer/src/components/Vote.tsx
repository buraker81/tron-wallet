import { useEffect, useMemo, useState } from 'react'
import type { RewardInfo } from '../../../shared/types'
import type { Balances, NetworkId, PublicKey, SR } from '../../../shared/types'
import type { RunTx } from '../App'
import { Addr, Field, Loading, TxOptionsInput, EMPTY_TX_OPTS, fmt, fmtTime, short, toOpts, type TxOptsState } from '../ui'
import { FeeEstimate } from './FeeEstimate'
import type { TxReview } from './Review'
import { assessClaim, assessVotes } from '../../../shared/reviewRules'
import { aprFor, optimize, type OptimizeResult, type SrRewards } from '../../../shared/voteModel'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  balances?: Balances
  network: NetworkId
  runTx: RunTx
  busy: boolean
}

export function Vote({ from, balances, network, runTx, busy }: Props) {
  const [srs, setSrs] = useState<SR[]>([])
  const [error, setError] = useState<string>()
  const [votes, setVotes] = useState<Record<string, string>>({})
  const [filter, setFilter] = useState('')
  const [permId, setPermId] = useState(EMPTY_TX_OPTS)
  const [rewards, setRewards] = useState<SrRewards>()
  const [rewardsError, setRewardsError] = useState<string>()

  useEffect(() => {
    setSrs([])
    setError(undefined)
    // saved list of the last session first (display only), then the real read replaces it
    window.api.stateCache().then((c) => c.srs && setSrs((cur) => (cur.length ? cur : c.srs!.value))).catch(() => {})
    window.api.listSRs().then(setSrs).catch((e) => setError(e.message))
    setRewards(undefined)
    setRewardsError(undefined)
    window.api.srRewards().then(setRewards).catch((e) => setRewardsError(e.message))
  }, [network])

  const aprs = useMemo(() => {
    const m = new Map<string, number>()
    if (rewards) for (const r of rewards.srs) {
      const a = aprFor(rewards.params, rewards.srs, r.address)
      if (a !== undefined) m.set(r.address, a)
    }
    return m
  }, [rewards])
  const ranks = useMemo(() => new Map((rewards?.srs ?? []).map((r) => [r.address, r.rank])), [rewards])

  // prefill with current votes
  useEffect(() => {
    const cur: Record<string, string> = {}
    balances?.votes.forEach((v) => (cur[v.address] = String(v.count)))
    setVotes(cur)
  }, [from.id, balances?.votes])

  const total = Object.values(votes).reduce((s, v) => s + (Number(v) || 0), 0)
  const power = balances?.tronPower ?? 0
  const payload = Object.fromEntries(
    Object.entries(votes)
      .filter(([, v]) => Number(v) > 0)
      .map(([k, v]) => [k, Math.floor(Number(v))])
  )
  const shown = srs.filter(
    (s) => !filter || s.name.toLowerCase().includes(filter.toLowerCase()) || s.address.includes(filter)
  )

  return (
    <div className="form">
      <Rewards from={from} balances={balances} network={network} runTx={runTx} busy={busy} permId={permId} />
      <div className="row center">
        <span>
          <span className="muted">tron power</span> <b>{fmt(power, 0)}</b> · <span className="muted">allocated</span>{' '}
          <b className={total > power ? 'error' : ''}>{fmt(total, 0)}</b>
        </span>
        <div className="spacer" />
        <input aria-label="filter super representatives" placeholder="filter srs…" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="muted small">A vote transaction replaces all your previous votes.</div>
      <Optimizer
        rewards={rewards}
        error={rewardsError}
        power={power}
        current={balances?.votes ?? []}
        names={Object.fromEntries(srs.map((s) => [s.address, s.name]))}
        onApply={(alloc) => setVotes(Object.fromEntries(Object.entries(alloc).map(([k, v]) => [k, String(v)])))}
      />
      {error && <div className="error">{error}</div>}
      <div className="muted small">
        apr column: <b>estimate</b>, not a guarantee. hover a value for the model.
      </div>
      <div className="sr-list">
        {shown.length === 0 && !error && <Loading what="super representatives" />}
        {shown.map((s) => (
          <div key={s.address} className="sr-row">
            <span className="sr-name" title={s.name}>
              {s.name}
            </span>
            <span className="muted"><Addr address={s.address} /></span>
            <span className="muted small">{ranks.has(s.address) ? `#${ranks.get(s.address)} · ` : ''}{fmt(s.votes, 0)} votes</span>
            <span
              className="small r"
              title={APR_TIP(rewards)}
            >
              {aprs.has(s.address) ? `~${fmt(aprs.get(s.address)! * 100, 2)}%` : rewards ? '—' : '…'}
            </span>
            <input
              aria-label={`votes for ${s.name || s.address}`}
              className="vote-input"
              value={votes[s.address] ?? ''}
              placeholder="0"
              onChange={(e) => setVotes((v) => ({ ...v, [s.address]: e.target.value.replace(/[^0-9]/g, '') }))}
            />
          </div>
        ))}
      </div>
      <TxOptionsInput value={permId} onChange={setPermId} />
      <FeeEstimate
        action="vote"
        args={[payload]}
        opts={toOpts(permId)}
        enabled={Object.keys(payload).length > 0 && total <= power}
      />
      <button
        className="primary"
        disabled={busy || Object.keys(payload).length === 0 || total > power}
        onClick={() =>
          runTx(`Vote ${total} TP across ${Object.keys(payload).length} SR(s) #${from.id}`, () =>
            window.api.vote(from.id, payload, toOpts(permId)),
            {
              action: 'vote', args: [payload], opts: toOpts(permId),
              rows: [
                ...Object.entries(payload).map(([addr, count]) => ({
                  label: 'vote',
                  value: <><b>{fmt(count, 0)}</b> {srs.find((s) => s.address === addr)?.name ?? ''} <span className="mono-wrap muted">{addr}</span></>
                })),
                { label: 'total', value: `${fmt(total, 0)} of ${fmt(power, 0)} tron power` }
              ],
              findings: assessVotes(total, power)
            } satisfies TxReview
          )
        }
      >
        Submit votes
      </button>
    </div>
  )
}

/** Unclaimed voting rewards + claim (WithdrawBalance, once per 24 h). */
function Rewards({ from, balances, network, runTx, busy, permId }: {
  from: PublicKey
  balances?: Balances
  network: NetworkId
  runTx: RunTx
  busy: boolean
  permId: TxOptsState
}) {
  const [info, setInfo] = useState<RewardInfo>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    setError(undefined)
    window.api.rewardInfo(from.address).then(setInfo).catch((e) => setError(e.message))
  }, [from.address, network, balances])

  const cooling = !!info && info.nextClaim > Date.now()
  return (
    <div className="rewards">
      <div className="row center">
        <span className="muted">voting rewards</span>
        <b>{info ? `${fmt(info.claimable)} trx` : error ? '—' : '…'}</b>
        {info && info.lastClaim > 0 && (
          <span className="muted small">last claim {fmtTime(info.lastClaim)}</span>
        )}
        <span className="spacer" />
        <button
          data-due="claim"
          disabled={busy || !info || info.claimable <= 0 || cooling}
          title={cooling ? 'Rewards can be claimed once every 24 hours' : undefined}
          onClick={() =>
            runTx(`Claim ${fmt(info!.claimable)} TRX voting rewards #${from.id}`, () =>
              window.api.claimRewards(from.id, toOpts(permId)),
              {
                action: 'claimRewards', args: [], opts: toOpts(permId),
                rows: [
                  { label: 'claimable', value: `${fmt(info!.claimable)} trx` },
                  ...(info!.lastClaim > 0 ? [{ label: 'last claim', value: fmtTime(info!.lastClaim) }] : [])
                ],
                findings: assessClaim(info!.claimable, info!.nextClaim)
              } satisfies TxReview
            )
          }
        >
          claim
        </button>
      </div>
      {cooling && (
        <div className="muted small">next claim possible after {fmtTime(info!.nextClaim)}</div>
      )}
      {error && <div className="error small">{error}</div>}
      {/* slot keeps its height while rewards load, so the estimate does not push the list down */}
      <div className={!info || (info.claimable > 0 && !cooling) ? 'estimate-slot' : undefined}>
        {info && info.claimable > 0 && !cooling && (
          <FeeEstimate action="claimRewards" args={[]} opts={toOpts(permId)} enabled />
        )}
      </div>
    </div>
  )
}

const pct = (n: number) => `${fmt(n * 100, 2)}%`

function APR_TIP(r?: SrRewards): string {
  if (!r) return 'estimated apr: loading chain parameters'
  const p = r.params
  return (
    'ESTIMATE, not a guarantee. apr = daily reward per vote x 365, voter share = (1 - brokerage).\n' +
    `vote reward: ${p.voteRewardTrx} trx/block x ${Math.round(p.blocksPerDay)} blocks/day shared by the top ${p.voteRankers} by votes.\n` +
    `block reward (top ${p.activeSRs} only): ${p.blockRewardTrx} trx/block, 1/${p.activeSRs} of it per SR.\n` +
    'ignores missed blocks, rank and brokerage changes (next maintenance), and the dilution by your own votes.' +
    (p.defaults ? '\n(some chain parameters were missing: defaults used)' : '')
  )
}

/** Suggested vote split for the tron power (ADR 0012); "apply" fills the form, nothing is sent from here. */
function Optimizer({ rewards, error, power, current, names, onApply }: {
  rewards?: SrRewards
  error?: string
  power: number
  current: { address: string; count: number }[]
  names: Record<string, string>
  onApply: (alloc: Record<string, number>) => void
}) {
  const [n, setN] = useState('10')
  const [share, setShare] = useState('25')
  const [keep, setKeep] = useState(false)
  const [res, setRes] = useState<OptimizeResult>()
  const cur = useMemo(() => Object.fromEntries(current.map((v) => [v.address, v.count])), [current])
  useEffect(() => setRes(undefined), [rewards, power, current])

  const nNum = Math.max(1, Math.floor(Number(n) || 1))
  const shareNum = Math.min(100, Math.max(1, Number(share) || 100))
  const run = () => {
    if (!rewards) return
    setRes(optimize(rewards.params, rewards.srs, { power, maxSRs: nNum, maxShare: shareNum / 100, keepCurrent: keep, current: cur }))
  }
  const row = (addr: string) => rewards?.srs.find((r) => r.address === addr)
  const aprOf = (addr: string) => (rewards ? aprFor(rewards.params, rewards.srs, addr) : undefined)

  return (
    <div className="rewards">
      <h3 className="sec-title">vote optimizer</h3>
      <div className="row">
        <Field label="max srs">
          <input className="w-xs" value={n} onChange={(e) => setN(e.target.value.replace(/[^0-9]/g, ''))} />
        </Field>
        <Field label="max share per sr (%)">
          <input className="w-xs" value={share} onChange={(e) => setShare(e.target.value.replace(/[^0-9.]/g, ''))} />
        </Field>
        <label className="check align-end">
          <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> keep current votes (place only the unused power)
        </label>
        <span className="spacer" />
        {!rewards && !error && <span className="muted small">loading brokerage of the top SRs…</span>}
        <button disabled={!rewards || power < 1} onClick={run} title={power < 1 ? 'no tron power: stake first' : undefined}>
          suggest
        </button>
      </div>
      {error && <div className="error small">{error}</div>}
      {res && rewards && (
        <>
          <div className="small">
            estimated income: now <b>{fmt(res.currentDaily, 2)}</b> trx/day, suggested <b>{fmt(res.suggestedDaily, 2)}</b> trx/day
            {res.currentDaily > 0 && (
              <span className="muted"> ({res.suggestedDaily >= res.currentDaily ? '+' : ''}{pct(res.suggestedDaily / res.currentDaily - 1)})</span>
            )}
            <span className="muted"> · estimate, not a guarantee</span>
          </div>
          {res.unallocated > 0 && (
            <div className="error small">{fmt(res.unallocated, 0)} votes could not be placed: raise max SRs or max share.</div>
          )}
          <div className="small">
            {Object.entries(res.allocation)
              .sort((a, b) => b[1] - a[1])
              .map(([addr, v]) => (
                <div key={addr} className="row">
                  <span className="sr-name" title={addr}>{names[addr] ?? row(addr)?.name ?? addr}</span>
                  <span className="spacer" />
                  <span>{fmt(v, 0)}</span>
                  <span className="muted">{power > 0 ? pct(v / power) : ''}</span>
                  <span className="muted">apr ~{aprOf(addr) !== undefined ? pct(aprOf(addr)!) : '—'}</span>
                </div>
              ))}
          </div>
          <div className="row center">
            <span className="muted small">a vote replaces all your votes: applying fills the form with this complete set; nothing is sent until you submit.</span>
            <span className="spacer" />
            <button onClick={() => onApply(res.allocation)}>apply to form</button>
          </div>
        </>
      )}
    </div>
  )
}
