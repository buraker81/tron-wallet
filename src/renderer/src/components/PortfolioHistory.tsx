import { useEffect, useState } from 'react'
import { fmtUsd } from '../../../shared/portfolio'
import type { PortfolioPoint } from '../../../shared/portfolioHistory'
import type { NetworkId, PortfolioHistory as Result, PortfolioRange } from '../../../shared/types'
import { Section, Status, fmt } from '../ui'
import { AXIS_W, PAD_B, PAD_T, Tooltip, niceTicks, short, useWidth } from './history/charts'

const RANGES: PortfolioRange[] = ['30d', '90d', '1y']
const dayLabel = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}`
const signed = (n: number) => `${n >= 0 ? '+' : '-'}${fmtUsd(Math.abs(n))}`

/** Total USD per day: one line, broken at gaps (never interpolated), dashed where amounts are approximate. */
function TotalChart({ points, height = 200 }: { points: PortfolioPoint[]; height?: number }) {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number>()
  const n = points.length
  const vals = points.flatMap((p) => (p.total === undefined ? [] : [p.total]))
  const ticks = niceTicks(vals.length ? Math.min(...vals) : 0, vals.length ? Math.max(...vals) : 1)
  const lo = ticks[0]
  const hi = ticks[ticks.length - 1]
  const plotW = Math.max(0, width - AXIS_W)
  const plotH = height - PAD_T - PAD_B
  const x = (i: number) => AXIS_W + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW)
  const y = (v: number) => PAD_T + plotH - ((v - lo) / (hi - lo || 1)) * plotH
  // segments between neighbouring days that both have a total; dashed when either side is approximate
  const solid: string[] = []
  const dashed: string[] = []
  for (let i = 1; i < n; i++) {
    const a = points[i - 1]
    const b = points[i]
    if (a.total === undefined || b.total === undefined) continue
    const seg = `M${x(i - 1).toFixed(1)},${y(a.total).toFixed(1)}L${x(i).toFixed(1)},${y(b.total).toFixed(1)}`
    ;(a.approximate || b.approximate ? dashed : solid).push(seg)
  }
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(plotW / 80))))
  const onMove = (e: React.MouseEvent<SVGRectElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    setHover(Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / (r.width || 1)) * (n - 1)))))
  }
  const hp = hover !== undefined ? points[hover] : undefined
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} role="img" aria-label="total portfolio value in usd per day">
          {ticks.map((t) => (
            <g key={t}>
              <line className="grid" x1={AXIS_W} x2={width} y1={y(t)} y2={y(t)} />
              <text className="axis" x={AXIS_W - 8} y={y(t) + 4} textAnchor="end">${short(t)}</text>
            </g>
          ))}
          {points.map((p, i) =>
            i % labelEvery === 0 || i === n - 1 ? (
              <text key={p.day} className="axis" x={x(i)} y={height - 6} textAnchor={i === n - 1 ? 'end' : 'middle'}>{dayLabel(p.day)}</text>
            ) : null
          )}
          {points.map((p, i) => (p.total === undefined ? <line key={p.day} className="gap-tick" x1={x(i)} x2={x(i)} y1={PAD_T + plotH - 6} y2={PAD_T + plotH} /> : null))}
          <path className="line" d={solid.join('')} />
          <path className="line approx" d={dashed.join('')} />
          {/* a single day between two gaps has no segment: draw it as a dot */}
          {points.map((p, i) =>
            p.total !== undefined && points[i - 1]?.total === undefined && points[i + 1]?.total === undefined ? <circle key={p.day} className="dot" cx={x(i)} cy={y(p.total)} r={3} /> : null
          )}
          {hp && (
            <g>
              <line className="crosshair" x1={x(hover!)} x2={x(hover!)} y1={PAD_T} y2={PAD_T + plotH} />
              {hp.total !== undefined && <circle className="dot" cx={x(hover!)} cy={y(hp.total)} r={4} />}
            </g>
          )}
          <rect className="hit" x={AXIS_W} y={0} width={plotW} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(undefined)} />
        </svg>
      )}
      {hp && width > 0 && (
        <Tooltip x={x(hover!)} width={width}>
          <div className="muted">{hp.day}{hp.live ? ' (live price)' : ''}</div>
          {hp.total !== undefined ? <b>{fmtUsd(hp.total)}</b> : <span>no value: {hp.gap}</span>}
          {hp.approximate && <div className="muted">approximate (older than the cached transfers)</div>}
        </Tooltip>
      )}
    </div>
  )
}

/** Portfolio over time (ADR 0041): signable accounts, mainnet, per asset. Wallet-wide, not tied to the selected account. */
export function PortfolioHistory({ network }: { network: NetworkId }) {
  const [range, setRange] = useState<PortfolioRange>('90d')
  const [watch, setWatch] = useState(false)
  const [res, setRes] = useState<Result>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const mainnet = network === 'mainnet'

  useEffect(() => {
    setRes(undefined)
    setError(undefined)
    if (!mainnet) return
    let live = true
    setLoading(true)
    window.api
      .portfolioHistory(range, watch)
      .then((r) => live && setRes(r))
      .catch((e: any) => live && setError(e?.message ?? String(e)))
      .finally(() => live && setLoading(false))
    return () => {
      live = false
    }
  }, [range, watch, network, mainnet])

  const s = res?.series
  const ch = s?.change
  return (
    <Section
      title={watch ? 'portfolio over time (incl. watch-only)' : 'portfolio over time'}
      actions={
        <div className="seg small-seg" role="group" aria-label="range">
          {RANGES.map((r) => (
            <button key={r} className={r === range ? 'on' : ''} aria-pressed={r === range} disabled={!mainnet} onClick={() => setRange(r)}>
              {r}
            </button>
          ))}
        </div>
      }
    >
      {!mainnet ? (
        <Status kind="empty">mainnet only: testnet tokens have no market value</Status>
      ) : (
        <>
          <p className="muted small">
            usd value per day of the accounts this wallet can sign for (daily close, 00:00 utc; today uses the live price). trx balances come from
            tronscan and this request sends the account addresses to tronscan, as the history tab does; staked trx is included only as far as
            tronscan counts it. token balances are rebuilt from the cached history, so sync it first. prices are fetched by token and date only.
            a day without a price is a gap, never filled in.
          </p>
          <label className="row center small">
            <input type="checkbox" checked={watch} onChange={(e) => setWatch(e.target.checked)} />
            <span>include watch-only addresses{res ? ` (${res.watchOnlyCount} in the wallet)` : ''}: they may belong to anyone</span>
          </label>
          {loading && <Status kind="loading">loading daily balances and prices (first load of a year can take a minute)…</Status>}
          {error && <div className="error">{error}</div>}
          {s && res && (
            <>
              <div className="row center">
                <span className="big">{ch ? fmtUsd(ch.endUsd) : '-'}</span>
                {ch && (
                  <span className={ch.abs >= 0 ? 'ok' : 'err'}>
                    {signed(ch.abs)}
                    {ch.pct !== undefined ? ` (${ch.pct >= 0 ? '+' : ''}${fmt(ch.pct * 100, 1)}%)` : ''} since {ch.from}
                  </span>
                )}
                <span className="muted small">{res.accounts} account(s)</span>
              </div>
              <TotalChart points={s.points} />
              <div className="muted small">
                dashed line: approximate days. ticks on the baseline: days without a value ({s.gaps}).
                {s.approximateDays > 0 && ` ${s.approximateDays} day(s) rebuild token balances from an incomplete history: load older transactions in the history tab for exact values.`}
              </div>
              <div className="table-scroll">
                <table className="nodes hist">
                  <thead>
                    <tr>
                      <th>asset</th>
                      <th className="num">start</th>
                      <th className="num">end</th>
                      <th className="num">start usd</th>
                      <th className="num">end usd</th>
                      <th className="num">change</th>
                      <th className="num">of total change</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.assets.map((a) => (
                      <tr key={a.key}>
                        <td>
                          {a.unit}
                          {a.unpriced && <span className="muted"> (no price, not in total)</span>}
                          {a.notSynced && <span className="muted"> (history not synced)</span>}
                        </td>
                        <td className="num">{a.startAmount !== undefined ? fmt(a.startAmount, 4) : '-'}</td>
                        <td className="num">{a.endAmount !== undefined ? fmt(a.endAmount, 4) : '-'}</td>
                        <td className="num">{a.startUsd !== undefined ? fmtUsd(a.startUsd) : '-'}</td>
                        <td className="num">{a.endUsd !== undefined ? fmtUsd(a.endUsd) : '-'}</td>
                        <td className="num">{a.changeUsd !== undefined ? signed(a.changeUsd) : '-'}</td>
                        <td className="num">{a.share !== undefined ? `${fmt(a.share * 100, 0)}%` : '-'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="muted small">trc10 tokens are not valued (no price source).</div>
              {res.warnings.map((w) => (
                <div key={w} className="warn small">{w}</div>
              ))}
            </>
          )}
        </>
      )}
    </Section>
  )
}
