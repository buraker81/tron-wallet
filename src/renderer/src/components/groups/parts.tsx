import type { RunResult } from '../../../../shared/fleet'
import { short } from '../../ui'

/** Status cell of a run row. */
export function RunTag({ r, idle = 'waiting' }: { r?: RunResult; idle?: string }) {
  if (!r || r.state === 'waiting') return <span className="muted">{idle}</span>
  if (r.state === 'sending') return <span className="warn">sending…</span>
  if (r.state === 'sent') return <span className="ok" title={r.txid}>sent {r.txid && short(r.txid)}</span>
  if (r.state === 'skipped') return <span className="muted" title={r.message}>skipped{r.message ? `: ${r.message}` : ''}</span>
  return <span className="error" title={r.message}>failed{r.message ? `: ${r.message.slice(0, 60)}` : ''}</span>
}

/** Progress line of a run: `12 / 40 sent · 1 failed`. */
export function RunProgress({ total, results }: { total: number; results: Record<string, RunResult> }) {
  const v = Object.values(results)
  const sent = v.filter((r) => r.state === 'sent').length
  const failed = v.filter((r) => r.state === 'failed').length
  const skipped = v.filter((r) => r.state === 'skipped').length
  if (!v.length) return null
  return (
    <div className="muted small" role="status">
      {sent} / {total} sent{failed > 0 && <span className="error"> · {failed} failed</span>}
      {skipped > 0 && ` · ${skipped} skipped`}
    </div>
  )
}

/** Whole-number input that keeps an empty string while typing. */
export function Count({ label, value, onChange, max, className = 'w-xs' }: {
  label: string
  value: number
  onChange: (n: number) => void
  max?: number
  className?: string
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <input
        className={className}
        inputMode="numeric"
        value={Number.isFinite(value) ? String(value) : ''}
        onChange={(e) => {
          const d = e.target.value.replace(/[^0-9]/g, '')
          const n = d === '' ? 0 : Number(d)
          onChange(max !== undefined ? Math.min(n, max) : n)
        }}
      />
    </label>
  )
}
