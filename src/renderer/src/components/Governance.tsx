import { useEffect, useMemo, useState } from 'react'
import type { GovernanceResult, NetworkId, PublicKey } from '../../../shared/types'
import {
  ACTIVE_SRS,
  expiresIn,
  filterProposals,
  formatById,
  lastChanges,
  paramRows,
  proposalStatus,
  statusCounts,
  type ProposalFilter
} from '../../../shared/governance'
import { short } from '../ui'

const PAGE = 25
const FILTERS: ProposalFilter[] = ['all', 'open', 'approved', 'expired', 'rejected']
const day = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : 'n/a')
const dayTime = (ms: number) => (ms ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : 'n/a')

interface Props {
  from: PublicKey
  network: NetworkId
}

/** Chain parameters and SR proposals of the active network (read-only, ADR 0025). */
export function Governance({ from, network }: Props) {
  const [data, setData] = useState<GovernanceResult>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState<ProposalFilter>('all')
  const [shown, setShown] = useState(PAGE)
  const [onlyApp, setOnlyApp] = useState(false)
  const [now, setNow] = useState(Date.now())
  const address = from.address

  const load = async (fresh = false) => {
    setLoading(true)
    setError(undefined)
    try {
      setData(await window.api.governance(address, fresh))
      setNow(Date.now())
    } catch (e: any) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setData(undefined)
    setShown(PAGE)
    void load(false)
  }, [address, network])

  const changes = useMemo(() => lastChanges(data?.proposals ?? []), [data])
  const rows = useMemo(() => paramRows(data?.params ?? [], changes), [data, changes])
  const counts = useMemo(() => statusCounts(data?.proposals ?? [], now), [data, now])
  const list = useMemo(() => filterProposals(data?.proposals ?? [], filter, now), [data, filter, now])
  const visibleRows = onlyApp ? rows.filter((r) => r.usedByApp) : rows

  return (
    <div className="form">
      <div className="row" style={{ alignItems: 'center' }}>
        <button className="ghost" onClick={() => load(true)} disabled={loading}>
          {loading ? 'reading…' : 'refresh'}
        </button>
        <span className="spacer" />
        <span className="muted small">
          read-only: proposals are created and approved by super representatives
          {data?.isSr && ' · this account is a super representative'}
        </span>
      </div>
      {error && <div className="error">{error}</div>}
      {!data && !error && <div className="muted">Reading chain parameters…</div>}

      {data && (
        <>
          <div className="section-title">chain parameters</div>
          <div className="row" style={{ alignItems: 'center' }}>
            <label className="check">
              <input type="checkbox" checked={onlyApp} onChange={(e) => setOnlyApp(e.target.checked)} />
              <span className="muted">only the ones this app uses</span>
            </label>
            <span className="spacer" />
            <span className="muted small">
              {rows.length} parameters, <span className="ok">*</span> = used by fee estimates
            </span>
          </div>
          <div className="table-scroll">
            <table className="nodes hist">
              <thead>
                <tr>
                  <th>parameter</th>
                  <th>id</th>
                  <th>value</th>
                  <th>last changed by</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((r) => (
                  <tr key={r.key}>
                    <td title={r.key}>
                      {r.label}
                      {r.usedByApp && (
                        <span className="ok" title="used by fee estimates"> *</span>
                      )}
                      {!r.known && <span className="muted"> (not in the table)</span>}
                    </td>
                    <td className="muted nowrap">{r.id ?? ''}</td>
                    <td className="nowrap" title={`raw ${r.value}`}>
                      {r.display}
                    </td>
                    <td className="nowrap muted">
                      {r.changedBy
                        ? `proposal #${r.changedBy.proposalId}`
                        : r.id === undefined
                          ? 'chain state'
                          : 'genesis / unknown'}
                      {r.changedBy && ` ${day(r.changedBy.time)}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="section-title">proposals</div>
          {data.proposalsError ? (
            <div className="error">Proposals could not be read: {data.proposalsError}</div>
          ) : (
            <>
              <div className="row" style={{ alignItems: 'center' }}>
                <nav className="seg" aria-label="proposal filter">
                  {FILTERS.map((f) => (
                    <button
                      key={f}
                      className={f === filter ? 'on' : ''}
                      onClick={() => {
                        setFilter(f)
                        setShown(PAGE)
                      }}
                    >
                      {f} {counts[f]}
                    </button>
                  ))}
                </nav>
                <span className="spacer" />
                <span className="muted small">newest first, approvals out of {ACTIVE_SRS} active SRs</span>
              </div>
              {list.length === 0 && <div className="muted">No proposals in this filter.</div>}
              {list.length > 0 && (
                <div className="table-scroll">
                  <table className="nodes hist">
                    <thead>
                      <tr>
                        <th>id</th>
                        <th>proposer</th>
                        <th>changes</th>
                        <th>approvals</th>
                        <th>status</th>
                        <th>created</th>
                        <th>expires</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.slice(0, shown).map((p) => {
                        const status = proposalStatus(p, now)
                        const mine = p.approvals.includes(address)
                        return (
                          <tr key={p.id} id={`gov-p-${p.id}`}>
                            <td className="nowrap">#{p.id}</td>
                            <td className="nowrap" title={p.proposer}>
                              {p.proposerLabel ?? short(p.proposer)}
                              {p.proposerLabel && <span className="muted"> {short(p.proposer)}</span>}
                            </td>
                            <td>
                              {p.changes.map((c) => {
                                const f = formatById(c.id, c.value)
                                return (
                                  <div key={c.id} title={`parameter ${c.id}, raw ${c.value}`}>
                                    {f.label}: {f.display}
                                  </div>
                                )
                              })}
                            </td>
                            <td className="nowrap">
                              {p.approvals.length}
                              {mine && <span className="ok"> (this account)</span>}
                            </td>
                            <td className="nowrap">
                              <span className={`flag ${status === 'open' ? 'medium' : status === 'rejected' || status === 'expired' ? 'low' : ''}`}>
                                {status}
                              </span>
                            </td>
                            <td className="nowrap muted">{day(p.createTime)}</td>
                            <td className="nowrap muted" title={dayTime(p.expiration)}>
                              {status === 'open' ? `in ${expiresIn(p, now)}` : day(p.expiration)}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {list.length > shown && (
                <button className="ghost" onClick={() => setShown((n) => n + PAGE)}>
                  show more ({list.length - shown} left)
                </button>
              )}
            </>
          )}
        </>
      )}
    </div>
  )
}
