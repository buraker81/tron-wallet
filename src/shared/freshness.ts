/** Age of a last-known value as text (ADR 0048): `12 s`, `5 min`, `3 h`, `2 d`. */
export function formatAge(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} h`
  return `${Math.floor(h / 24)} d`
}

export interface FreshnessInput {
  /** epoch ms of the read the value comes from */
  at: number
  /** true while the value is the saved copy from the last session (not read in this one yet) */
  cached: boolean
  /** a refresh is running */
  loading: boolean
  now: number
}

/** Muted marker text next to the account list: what the numbers on screen are. */
export function freshnessText({ at, cached, loading, now }: FreshnessInput): string {
  if (cached && loading) return 'updating…'
  const age = now - at
  if (cached) return `saved ${formatAge(age)} ago`
  return age < 5000 ? 'updated just now' : `updated ${formatAge(age)} ago`
}
