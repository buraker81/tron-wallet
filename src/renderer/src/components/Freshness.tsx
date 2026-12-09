import { useEffect, useState } from 'react'
import { freshnessText } from '../../../shared/freshness'

/**
 * Muted marker for the selected account's numbers (ADR 0048): `updating…` while the saved copy is being replaced,
 * `saved 2 min ago` when only the saved copy is known, `updated 12 s ago` once it was read in this session.
 * Plain text (no colour alone), no live region: it must not interrupt a screen reader on every refresh.
 */
export function Freshness({ meta, loading }: { meta?: { at: number; cached: boolean }; loading: boolean }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [meta?.at, meta?.cached, loading])
  if (!meta) return null
  const text = freshnessText({ at: meta.at, cached: meta.cached, loading, now })
  return (
    <div className="freshness" data-testid="freshness" title={new Date(meta.at).toLocaleString('en-GB')}>
      {text}
    </div>
  )
}
