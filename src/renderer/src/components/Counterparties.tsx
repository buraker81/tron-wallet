import { useContext, useEffect, useMemo, useState } from 'react'
import { buildLabels } from '../../../shared/labels'
import { RANGES, type RangeId } from '../../../shared/historyData'
import type { CounterpartyResult, CounterpartySort, NetworkId, PublicKey } from '../../../shared/types'
import { usePublicLabels } from '../intelSettings'
import { Addr, Loading, Section, Status, TxContext, fmt, fmtDate } from '../ui'

const SORTS: { id: CounterpartySort; label: string }[] = [
  { id: 'count', label: 'txs' },
  { id: 'trx', label: 'trx' },
  { id: 'usdt', label: 'usdt' }
]
const LIMIT = 25

/** Request to open the history tab on one counterparty (search = the full address, range = the range shown here). */
export interface HistoryFilterRequest {
  search: string
  range: RangeId
}

type Row = CounterpartyResult['rows'][number]

/**
 * W47 / ADR 0044: who this account deals with, from the local history cache (no network). Labels: own key >
 * contact > watch-only (shared precedence), Tronscan tags only when the public-labels option is on (mainnet).
 */
export function Counterparties({
  address,
  network,
  keys,
  onFilterHistory,
  refreshKey
}: {
  address: string
  network: NetworkId
  keys: PublicKey[]
  onFilterHistory: (r: HistoryFilterRequest) => void
  /** bump to reload (after a sync) */
  refreshKey?: number
}) {
  const [range, setRange] = useState<RangeId>('90d')
  const [by, setBy] = useState<CounterpartySort>('count')
  const [res, setRes] = useState<CounterpartyResult>()
  const [error, setError] = useState<string>()
  const { contacts = [] } = useContext(TxContext)
  const days = range === 'all' ? 0 : RANGES.find((r) => r.id === range)!.days

  useEffect(() => {
    let alive = true
    setError(undefined)
    window.api
      .counterparties(address, { days, by, limit: LIMIT })
      .then((r) => alive && setRes(r))
      .catch((e) => alive && setError(e.message))
    return () => {
      alive = false
    }
  }, [address, network, days, by, refreshKey])

  const labels = useMemo(() => buildLabels({ keys, contacts }), [keys, contacts])
  const publicLabels = usePublicLabels()
  const [tags, setTags] = useState<Record<string, { level: 'scam' | 'caution' | 'label'; label: string } | undefined>>({})
  const addrKey = (res?.rows ?? []).map((r) => r.address).join(',')
  useEffect(() => {
    if (!publicLabels || network !== 'mainnet' || !res) return
    const todo = res.rows.map((r) => r.address).filter((a) => !labels[a] && !(a in tags)).slice(0, 30)
    if (!todo.length) return
    let alive = true
    ;(async () => {
      for (let i = 0; i < todo.length && alive; i += 10) {
        const chunk = todo.slice(i, i + 10)
        const got = await window.api.historyLabels(chunk).catch(() => ({}))
        // mark looked-up addresses even without a tag, so they are not asked again
        if (alive) setTags((t) => ({ ...Object.fromEntries(chunk.map((a) => [a, undefined])), ...t, ...got }))
      }
    })()
    return () => {
      alive = false
    }
  }, [addrKey, publicLabels, network])

  // bars: tx counts when sorted by count, else the volume of the sorted token
  const vol = (r: Row) => {
    if (by === 'count') return { in: r.countIn, out: r.countOut }
    const f = r.flows.find((x) => x.token === by)
    return { in: f?.in ?? 0, out: f?.out ?? 0 }
  }
  const max = Math.max(0, ...(res?.rows ?? []).flatMap((r) => [vol(r).in, vol(r).out]))
  const unit = by === 'count' ? 'txs' : by
  const digits = by === 'count' ? 0 : 2
  const pct = (n: number) => `${max ? (n / max) * 100 : 0}%`

  return (
    <Section
      title="counterparties"
      actions={
        <>
          <div className="seg small-seg" role="group" aria-label="counterparty range">
            {RANGES.map((r) => (
              <button key={r.id} className={range === r.id ? 'on' : ''} aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
                {r.label}
              </button>
            ))}
          </div>
          <div className="seg small-seg" role="group" aria-label="counterparty sort">
            {SORTS.map((s) => (
              <button key={s.id} className={by === s.id ? 'on' : ''} aria-pressed={by === s.id} onClick={() => setBy(s.id)}>
                {s.label}
              </button>
            ))}
          </div>
        </>
      }
    >
      <div className="muted small">
        From the cached history, no network. Sorted by {by === 'count' ? 'tx count' : `${by} volume`}; bars show {unit} in and out. Volume
        counts successful txs only.
      </div>
      {error && <div className="error">{error}</div>}
      {!res && !error && <Loading />}
      {res && !res.known && <Status kind="empty">no history cached yet: sync history first.</Status>}
      {res && res.known && res.rows.length === 0 && <Status kind="empty">no counterparties in this range.</Status>}
      {res && res.rows.length > 0 && (
        <div className="table-scroll">
          <table className="nodes hist cp-table">
            <thead>
              <tr>
                <th>counterparty</th>
                <th>txs</th>
                <th>in / out ({unit})</th>
                <th>flows</th>
                <th>fees paid</th>
                <th>first / last</th>
                <th>
                  <span className="sr-only">actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {res.rows.map((r) => {
                const v = vol(r)
                const tag = tags[r.address]
                const label = labels[r.address]?.text ?? tag?.label
                const scam = !labels[r.address] && tag?.level === 'scam'
                return (
                  <tr key={r.address}>
                    <td className="nowrap">
                      {label && <span className={scam ? 'error' : ''}>{label} </span>}
                      <Addr address={r.address} />
                    </td>
                    <td className="nowrap">
                      {fmt(r.count, 0)}{' '}
                      <span className="muted small">
                        ({fmt(r.countIn, 0)} in · {fmt(r.countOut, 0)} out)
                      </span>
                    </td>
                    <td className="cp-bars">
                      <div className="cp-bar-row">
                        <span className="cp-track" aria-hidden="true">
                          <span className="cp-bar in" style={{ width: pct(v.in) }} />
                        </span>
                        <span className="small">in {fmt(v.in, digits)}</span>
                      </div>
                      <div className="cp-bar-row">
                        <span className="cp-track" aria-hidden="true">
                          <span className="cp-bar out" style={{ width: pct(v.out) }} />
                        </span>
                        <span className="small">out {fmt(v.out, digits)}</span>
                      </div>
                    </td>
                    <td className="small">
                      {r.flows.length === 0 && <span className="muted">no volume</span>}
                      {r.flows.slice(0, 3).map((f) => (
                        <div key={f.token} className="nowrap" title={f.token}>
                          {f.unit || f.token.slice(0, 8)}: +{fmt(f.in, 2)} / −{fmt(f.out, 2)}
                        </div>
                      ))}
                      {r.flows.length > 3 && <div className="muted">+{r.flows.length - 3} more tokens</div>}
                    </td>
                    <td className="nowrap">{r.feeTrx ? `${fmt(r.feeTrx, 4)} trx` : <span className="muted">—</span>}</td>
                    <td className="nowrap small">
                      {fmtDate(r.first)}
                      <br />
                      {fmtDate(r.last)}
                    </td>
                    <td>
                      <button
                        className="small-btn nowrap"
                        onClick={() => onFilterHistory({ search: r.address, range })}
                        aria-label={`filter history by ${label ?? r.address}`}
                        title={`open history filtered by ${r.address}`}
                      >
                        filter history
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="muted small">
            top {res.rows.length} of {fmt(res.distinct, 0)} counterparties
          </div>
        </div>
      )}
    </Section>
  )
}
