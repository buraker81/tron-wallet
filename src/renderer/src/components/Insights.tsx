import { useContext, useEffect, useMemo, useState } from 'react'
import { walletCanSign } from '../../../shared/signers'
import type { AdviceResult, Balances, NetworkId, PublicKey } from '../../../shared/types'
import type { Reminder } from '../../../shared/reminders'
import { planCost, type PlanInput } from '../../../shared/planner'
import {
  ANOMALY_RULES,
  DEFAULT_ANOMALY_PARAMS,
  type AnomalyResult,
  type AnomalyParams,
  type Severity
} from '../../../shared/anomaly'
import { RANGES, type RangeId } from '../../../shared/historyData'
import { loadAnomalyParams, saveAnomalyParams } from '../anomalyParams'
import { Loading, Status, TxContext, fmt, short } from '../ui'
import { PortfolioHistory } from './PortfolioHistory'
import { Counterparties, type HistoryFilterRequest } from './Counterparties'

const PARAM_INFO: { key: keyof AnomalyParams; label: string }[] = [
  { key: 'poisonPrefix', label: 'lookalike: leading chars' },
  { key: 'poisonSuffix', label: 'lookalike: trailing chars' },
  { key: 'dustTrx', label: 'dust below (trx)' },
  { key: 'dustToken', label: 'dust below (token)' },
  { key: 'largeFactor', label: 'large: × median' },
  { key: 'largeMin', label: 'large: at least' },
  { key: 'burstCount', label: 'burst: sends' },
  { key: 'burstMinutes', label: 'burst: within min' },
  { key: 'sweepSeconds', label: 'sweep: within s' },
  { key: 'sweepRatio', label: 'sweep: share left' },
  { key: 'highFeeTrx', label: 'high fee: at least trx' },
  { key: 'oddHourShare', label: 'odd hour: share below' },
  { key: 'minHistory', label: 'needs sends before' }
]

const KIND_LABEL = { warn: 'warn', action: 'to do', save: 'save', info: 'info' } as const

const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')

export function Insights({
  from,
  keys,
  network,
  onTab,
  balances,
  reminders = [],
  onOpenReminder,
  onFilterHistory
}: {
  from?: PublicKey
  keys: PublicKey[]
  network: NetworkId
  onTab: (tab: string) => void
  balances?: Balances
  reminders?: Reminder[]
  onOpenReminder?: (r: Reminder) => void
  /** open the history tab filtered by a counterparty */
  onFilterHistory?: (r: HistoryFilterRequest) => void
}) {
  const { perms } = useContext(TxContext)
  // watch-only account (and no permission key held here): insights describe it, actions are someone else's
  const watching = !!from && !walletCanSign(from, keys, perms)
  const [range, setRange] = useState<RangeId>('90d')
  const [sev, setSev] = useState<Severity | 'all'>('all')
  const [params, setParams] = useState<AnomalyParams>(loadAnomalyParams)
  // the detection runs over the whole history: wait until the number inputs stop changing
  const [applied, setApplied] = useState<AnomalyParams>(params)
  useEffect(() => {
    const t = setTimeout(() => setApplied(params), 400)
    return () => clearTimeout(t)
  }, [params])
  const [anoms, setAnoms] = useState<AnomalyResult>()
  const [advice, setAdvice] = useState<AdviceResult>()
  const [error, setError] = useState<string>()
  const [adviceError, setAdviceError] = useState<string>()
  const [syncing, setSyncing] = useState(false)
  const [syncs, setSyncs] = useState(0)
  const [explorer, setExplorer] = useState('')
  const address = from?.address ?? ''
  const days = RANGES.find((r) => r.id === range)!.days
  const labels = useMemo(() => new Map(keys.map((k) => [k.address, `#${k.id}${k.label ? ` ${k.label}` : ''}`])), [keys])

  useEffect(() => {
    window.api.explorerUrl('').then(setExplorer)
  }, [network])

  const loadAnoms = async () => {
    if (!address) return
    try {
      setError(undefined)
      setAnoms(await window.api.historyAnomalies(address, days, applied))
    } catch (e: any) {
      setError(e.message)
    }
  }
  const loadAdvice = async () => {
    if (!address) return
    setAdvice(undefined)
    setAdviceError(undefined)
    try {
      setAdvice(await window.api.advice(address))
    } catch (e: any) {
      setAdviceError(e.message)
    }
  }

  useEffect(() => {
    setAnoms(undefined)
    void loadAnoms()
  }, [address, network, days, applied])
  useEffect(() => {
    void loadAdvice()
  }, [address, network])

  const sync = async () => {
    setSyncing(true)
    try {
      await window.api.historySync(address)
    } catch (e: any) {
      setError(e.message)
    } finally {
      setSyncing(false)
      setSyncs((n) => n + 1)
      void loadAnoms()
      void loadAdvice()
    }
  }

  if (!from) return <div className="muted">Select an address.</div>

  const counts = anoms?.counts ?? { high: 0, medium: 0, low: 0 }
  const shown = (anoms?.items ?? []).filter((a) => sev === 'all' || a.severity === sev)
  const ruleLabel = (r: string) => ANOMALY_RULES.find((x) => x.rule === r)?.label ?? r
  const inc = advice?.window.incoming

  return (
    <div className="insights">
      {reminders.length > 0 && (
        <div className="due-panel">
          <div className="panel-title">due</div>
          {reminders.map((r) => (
            <div key={r.id} className="due-item">
              <span className={`due-kind ${r.due ? 'warn' : 'muted'}`}>{r.due ? 'due' : 'soon'} {r.kind}</span>
              <span className="mono muted">{labels.get(r.address) ?? short(r.address)}</span>
              <span>{r.message}</span>
              <span className="spacer" />
              {onOpenReminder && <button className="small-btn" onClick={() => onOpenReminder(r)}>open</button>}
            </div>
          ))}
        </div>
      )}
      <div className="row center">
        <span className="panel-title">insights</span>
        <span className="mono muted">{from.address}</span>
        <span className="spacer" />
        <button className="ghost" disabled={syncing} onClick={sync} title="fetch new txs and incoming receipts">
          {syncing ? 'syncing…' : 'sync history'}
        </button>
      </div>
      <div className="muted small">
        Computed locally from the cached history (history tab) and the account state. Sync first for a new address.
      </div>

      <PortfolioHistory network={network} />

      {onFilterHistory && <Counterparties address={address} network={network} keys={keys} onFilterHistory={onFilterHistory} refreshKey={syncs} />}

      {watching && (
        <div className="warn">
          Watch-only account: this wallet holds no key for it. Suggestions and anomalies describe its activity ("sent"
          means this account sent); acting on them needs its key.
        </div>
      )}

      {/* suggestions */}
      <div className="panel">
        <div className="panel-head">
          <span className="panel-title">optimization</span>
          {advice && advice.suggestions.some((s) => s.saveTrx) && (
            <span className="big">
              ~{fmt(advice.suggestions.reduce((s, x) => s + (x.saveTrx ?? 0), 0), 2)} trx / 30d
            </span>
          )}
          <span className="spacer" />
          <span className="muted small">last {advice?.windowDays ?? 30} days</span>
        </div>
        {adviceError && <div className="error">{adviceError}</div>}
        {!advice && !adviceError && <Loading />}
        {advice && advice.suggestions.length === 0 && <Status kind="empty">nothing to optimize right now.</Status>}
        {advice?.suggestions.map((s) => (
          <div key={s.id} className={`suggestion ${s.kind}`}>
            <span className={`tag ${s.kind}`}>{KIND_LABEL[s.kind]}</span>
            <div className="suggestion-body">
              <b>{s.title}</b>
              <div className="muted small">{s.detail}</div>
            </div>
            {s.saveTrx ? <span className="ok nowrap">−{fmt(s.saveTrx, 2)} trx</span> : <span />}
            {s.tab && !watching ? (
              <button className="link" onClick={() => onTab(s.tab!)}>
                {s.tab} →
              </button>
            ) : (
              <span />
            )}
          </div>
        ))}
        {advice && (
          <div className="muted small">
            prices: {fmt(advice.prices.energySun, 0)} sun / energy · {fmt(advice.prices.bandwidthSun, 0)} sun / byte · 1 staked
            trx ≈ {fmt(advice.prices.energyPerTrx, 2)} energy / {fmt(advice.prices.bandwidthPerTrx, 2)} bandwidth per day
          </div>
        )}
      </div>

      {advice && <Planner prices={advice.prices} balances={balances} />}

      {/* incoming fees */}
      {inc && (
        <div className="panel">
          <div className="panel-head">
            <span className="panel-title">incoming txs · fees burned by senders</span>
            <span className="big">{fmt(inc.fee, 4)} trx</span>
            <span className="spacer" />
            <span className="muted small">last {advice!.windowDays} days</span>
            {onTab && (
              <button className="link" onClick={() => onTab('history')} title="per sender, per asset and per day in the history tab">
                details in history →
              </button>
            )}
          </div>
          <dl className="kv">
            <div className="kv-row">
              <dt>txs with known fee</dt>
              <dd>{fmt(inc.txs, 0)}</dd>
            </div>
            <div className="kv-row">
              <dt>energy burned / used</dt>
              <dd>
                {fmt(inc.fees.energy, 4)} trx · {fmt(inc.energy, 0)} energy
              </dd>
            </div>
            <div className="kv-row">
              <dt>bandwidth burned / used</dt>
              <dd>
                {fmt(inc.fees.bandwidth, 4)} trx · {fmt(inc.bandwidth, 0)} bytes
              </dd>
            </div>
            <div className="kv-row">
              <dt>activation of this account</dt>
              <dd>{inc.activations ? `${fmt(inc.fees.activation, 2)} trx (paid by the sender)` : '—'}</dd>
            </div>
            {inc.unknown > 0 && (
              <div className="kv-row">
                <dt>receipts pending</dt>
                <dd className="warn">{fmt(inc.unknown, 0)} token transfers (loaded in the background after sync)</dd>
              </div>
            )}
          </dl>
        </div>
      )}

      {/* anomalies */}
      <div className="panel">
        <div className="panel-head">
          <span className="panel-title">anomalies</span>
          <span className="flag high">!! {counts.high}</span>
          <span className="flag medium">! {counts.medium}</span>
          <span className="flag low">· {counts.low}</span>
          <span className="spacer" />
          <div className="seg small-seg" role="group" aria-label="severity">
            {(['all', 'high', 'medium', 'low'] as const).map((s) => (
              <button key={s} className={sev === s ? 'on' : ''} aria-pressed={sev === s} onClick={() => setSev(s)}>
                {s}
              </button>
            ))}
          </div>
          <div className="seg small-seg" role="group" aria-label="range">
            {RANGES.map((r) => (
              <button key={r.id} className={range === r.id ? 'on' : ''} aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
                {r.label}
              </button>
            ))}
          </div>
        </div>
        {error && <div className="error">{error}</div>}
        {!anoms && !error && <Loading />}
        {anoms && shown.length === 0 && <Status kind="empty">no anomalies in this range.</Status>}
        {shown.length > 0 && (
          <div className="table-scroll">
            <table className="nodes hist">
              <thead>
                <tr>
                  <th>time</th>
                  <th>severity</th>
                  <th>rule</th>
                  <th>detail</th>
                  <th>counterparty</th>
                  <th>tx</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, 300).map((a, i) => (
                  <tr key={a.txid + a.rule + i}>
                    <td className="nowrap muted">{when(a.time)}</td>
                    <td>
                      <span className={`flag ${a.severity}`}>{a.severity}</span>
                    </td>
                    <td className="nowrap" title={ANOMALY_RULES.find((x) => x.rule === a.rule)?.hint}>
                      {ruleLabel(a.rule)}
                    </td>
                    <td className="small">
                      {a.message}
                      {a.rule === 'approve' && (
                        <>
                          {' '}
                          <button className="link" onClick={() => onTab('approvals')}>
                            manage approvals
                          </button>
                        </>
                      )}
                    </td>
                    <td className="nowrap" title={a.counterparty}>
                      {a.counterparty ? short(a.counterparty) : ''}{' '}
                      <span className="muted">{a.counterparty ? labels.get(a.counterparty) : ''}</span>
                    </td>
                    <td>
                      <a href={explorer + a.txid} target="_blank" rel="noreferrer" className="mono" title={a.txid}>
                        {short(a.txid)}
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {shown.length > 300 && <div className="muted small">showing the newest 300 of {fmt(shown.length, 0)}</div>}
          </div>
        )}
        <details className="params">
          <summary>detection parameters</summary>
          <div className="param-grid">
            {PARAM_INFO.map((p) => (
              <label key={p.key} className="small">
                <span className="muted">{p.label}</span>
                <input
                  className="mono"
                  type="number"
                  step="any"
                  value={params[p.key]}
                  onChange={(e) => {
                    const v = Number(e.target.value)
                    if (!Number.isFinite(v) || v < 0) return
                    const next = { ...params, [p.key]: v }
                    setParams(next)
                    saveAnomalyParams(next)
                  }}
                />
              </label>
            ))}
          </div>
          <button
            className="ghost"
            onClick={() => {
              saveAnomalyParams(undefined)
              setParams({ ...DEFAULT_ANOMALY_PARAMS })
            }}
          >
            reset to defaults
          </button>
          <ul className="muted small rules">
            {ANOMALY_RULES.map((r) => (
              <li key={r.rule}>
                <b>{r.label}</b>: {r.hint}
              </li>
            ))}
          </ul>
        </details>
      </div>
    </div>
  )
}

const PLAN_KEY = 'costPlan'
const PLAN_FIELDS: { key: keyof PlanInput; label: string }[] = [
  { key: 'usdtExistingPerDay', label: 'usdt sends / day (holder)' },
  { key: 'usdtNewPerDay', label: 'usdt sends / day (new holder)' },
  { key: 'trxPerDay', label: 'trx sends / day' },
  { key: 'newAccountsPerDay', label: 'new accounts / day' }
]

/** What a planned daily volume costs: burn vs stake, at the chain's current prices and this account's resources. */
function Planner({ prices, balances }: { prices: AdviceResult['prices']; balances?: Balances }) {
  const [plan, setPlan] = useState<PlanInput>(() => {
    try {
      return { usdtExistingPerDay: 10, usdtNewPerDay: 0, trxPerDay: 0, newAccountsPerDay: 0, ...JSON.parse(localStorage.getItem(PLAN_KEY) ?? '{}') }
    } catch {
      return { usdtExistingPerDay: 10, usdtNewPerDay: 0, trxPerDay: 0, newAccountsPerDay: 0 }
    }
  })
  const have = { energy: balances?.energy.limit ?? 0, bandwidth: balances?.bandwidth.limit ?? 600 }
  const r = planCost(plan, prices, have)
  const set = (k: keyof PlanInput, v: string) => {
    const next = { ...plan, [k]: Math.max(0, Number(v) || 0) }
    setPlan(next)
    localStorage.setItem(PLAN_KEY, JSON.stringify(next))
  }
  return (
    <div className="panel">
      <div className="panel-head">
        <span className="panel-title">cost planner</span>
        <span className="big">{fmt(r.burnTrx30 + r.activationTrx30, 2)} trx / 30d</span>
        <span className="spacer" />
        <span className="muted small">with your current resources ({fmt(have.energy, 0)} energy · {fmt(have.bandwidth, 0)} bandwidth / day)</span>
      </div>
      <div className="param-grid">
        {PLAN_FIELDS.map((f) => (
          <label key={f.key} className="small">
            <span className="muted">{f.label}</span>
            <input className="mono" type="number" min={0} step="any" value={plan[f.key]} onChange={(e) => set(f.key, e.target.value)} />
          </label>
        ))}
      </div>
      <dl className="kv">
        <div className="kv-row">
          <dt>needed per day</dt>
          <dd>
            {fmt(r.energyPerDay, 0)} energy · {fmt(r.bytesPerDay, 0)} bandwidth
          </dd>
        </div>
        <div className="kv-row">
          <dt>burned if not covered</dt>
          <dd>{fmt(r.burnTrx30, 2)} trx / 30d</dd>
        </div>
        <div className="kv-row" title="activation fees can't be avoided by staking">
          <dt>account activations</dt>
          <dd>{fmt(r.activationTrx30, 2)} trx / 30d</dd>
        </div>
        <div className="kv-row">
          <dt>or stake instead</dt>
          <dd>
            {r.stakeEnergyTrx || r.stakeBandwidthTrx
              ? `${fmt(r.stakeEnergyTrx, 0)} trx for energy · ${fmt(r.stakeBandwidthTrx, 0)} trx for bandwidth (trx stays yours, 14-day unstake)`
              : 'already covered'}
          </dd>
        </div>
      </dl>
      <div className="muted small">
        Typical usage: usdt transfer ~65k energy (~130k to an address without usdt), ~345 bytes; trx transfer ~267 bytes.
      </div>
    </div>
  )
}
