import { useEffect, useState } from 'react'
import { formatReport, SLOW_MS, type DiagnosticsSnapshot } from '../../../shared/diagnostics'

const mb = (b: number) => `${(b / 1048576).toFixed(1)} MB`
const ms = (n: number) => `${n >= 100 ? n.toFixed(0) : n.toFixed(1)} ms`

/**
 * Settings → diagnostics (W48, docs/decisions/0045-diagnostics.md). Live numbers from the main process, refreshed
 * every 2 s only while this section is mounted (the settings dialog is open). Nothing here holds an address.
 */
export function Diagnostics() {
  const [snap, setSnap] = useState<DiagnosticsSnapshot>()
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let alive = true
    const load = () =>
      window.api
        .diagnostics()
        .then((s) => {
          if (alive) {
            setSnap(s)
            setError(undefined)
          }
        })
        .catch((e) => alive && setError(String(e?.message ?? e)))
    void load()
    const id = setInterval(load, 2000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [])

  const copy = async () => {
    if (!snap) return
    try {
      await navigator.clipboard.writeText(formatReport(snap))
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (e: any) {
      setError(String(e?.message ?? e))
    }
  }
  const reset = async () => {
    await window.api.resetDiagnostics()
    setSnap(await window.api.diagnostics())
  }

  return (
    <section className="set-sec" aria-label="diagnostics">
      <h3>diagnostics</h3>
      <p className="muted small">
        Measured in this app, kept in memory only. The report holds versions, timings, channel and endpoint names: no
        addresses, transaction ids, amounts or keys. It leaves this machine only if you paste it.
      </p>
      {error && <div className="warn small">! {error}</div>}
      {!snap ? (
        <p className="muted small">measuring...</p>
      ) : (
        <>
          <dl className="diag-grid">
            <dt>event loop lag, last 60 s</dt>
            <dd data-testid="diag-lag">
              max {ms(snap.lag.max)}, p95 {ms(snap.lag.p95)}, over {SLOW_MS} ms: {snap.lag.over}
            </dd>
            <dt>main memory</dt>
            <dd>
              heap {mb(snap.memory.heapUsed)} / {mb(snap.memory.heapTotal)}, rss {mb(snap.memory.rss)}, buffers {mb(snap.memory.arrayBuffers)}
            </dd>
            {snap.engine && (
              <>
                <dt>history engine</dt>
                <dd data-testid="diag-engine">
                  {snap.engine.state}
                  {snap.engine.restarts ? `, ${snap.engine.restarts} restarts` : ''}
                  {snap.engine.lag ? `, lag max ${ms(snap.engine.lag.max)}, p95 ${ms(snap.engine.lag.p95)}` : ''}
                  {snap.engine.memory ? `, heap ${mb(snap.engine.memory.heapUsed)}, rss ${mb(snap.engine.memory.rss)}` : ''}
                </dd>
              </>
            )}
            <dt>system</dt>
            <dd>
              {snap.env.platform} {snap.env.release} {snap.env.arch}, {snap.env.cpus} cpus, app {snap.env.app}, electron {snap.env.electron}
            </dd>
            <dt>history index</dt>
            <dd>{snap.index.length ? snap.index.map((i) => `${i.account} ${i.rows} rows ${mb(i.bytes)}`).join(', ') : 'none loaded'}</dd>
          </dl>

          <div className="table-scroll">
            <table className="nodes" aria-label="slowest ipc channels">
              <thead>
                <tr>
                  <th>ipc channel</th>
                  <th>calls</th>
                  <th>max</th>
                  <th>p95</th>
                </tr>
              </thead>
              <tbody>
                {snap.ipc.slice(0, 8).map((c) => (
                  <tr key={c.channel}>
                    <td>{c.channel}</td>
                    <td>{c.count}</td>
                    <td>{ms(c.max)}</td>
                    <td>{ms(c.p95)}</td>
                  </tr>
                ))}
                {!snap.ipc.length && (
                  <tr>
                    <td colSpan={4} className="muted">
                      no calls yet
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            provider requests: {snap.requests.reduce((a, r) => a + r.count, 0)} sent, {snap.requests.reduce((a, r) => a + r.saved, 0)} saved by the cache
            {snap.slow.length ? `; ${snap.slow.length} ipc calls over ${SLOW_MS} ms (see the report)` : ''}
          </p>
        </>
      )}
      <div className="actions start">
        <button disabled={!snap} onClick={() => void copy()}>
          copy report
        </button>
        <button disabled={!snap} onClick={() => void reset()}>
          reset counters
        </button>
        <span className="muted small" role="status">
          {copied ? 'copied' : ''}
        </span>
      </div>
    </section>
  )
}
