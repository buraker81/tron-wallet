// Portfolio over time (ADR 0041). Pure: daily amounts x daily USD closes -> series, gaps, period change, contributions.
// Separate from portfolio.ts (current values) because the price shape differs (asset -> day -> usd).

const DAY_MS = 86_400_000
const dayMs = (day: string): number => Date.parse(`${day}T00:00:00Z`)

/** Daily close prices: asset key -> "YYYY-MM-DD" (UTC) -> USD. */
export type DayPrices = Record<string, Record<string, number>>

/** UTC days ending at `end`, `count` of them, oldest first. */
export function lastDays(count: number, end = Date.now()): string[] {
  const out: string[] = []
  for (let i = count - 1; i >= 0; i--) out.push(new Date(end - i * DAY_MS).toISOString().slice(0, 10))
  return out
}

export interface BalanceDelta {
  time: number
  /** signed amount in token units (+ received, - sent) */
  delta: number
}

/**
 * Balance at the end of each day, rebuilt backwards from the current balance and the known transfers. A day is exact
 * when every transfer after it is known (history complete, or the oldest cached transfer is not newer than the end
 * of that day); `approxUntil` is the last day that is not.
 */
export function reconstructBalances(
  current: number,
  days: string[],
  deltas: BalanceDelta[],
  history: { complete: boolean; oldest?: number }
): { amounts: Record<string, number>; approxUntil?: string } {
  const sorted = [...deltas].sort((a, b) => b.time - a.time)
  const amounts: Record<string, number> = {}
  let bal = current
  let i = 0
  let approxUntil: string | undefined
  for (let k = days.length - 1; k >= 0; k--) {
    const end = dayMs(days[k]) + DAY_MS
    while (i < sorted.length && sorted[i].time >= end) bal -= sorted[i++].delta
    amounts[days[k]] = Math.abs(bal) < 1e-9 ? 0 : bal
    const exact = history.complete || (history.oldest !== undefined && history.oldest <= end)
    if (!exact && !approxUntil) approxUntil = days[k]
  }
  return { amounts, approxUntil }
}

export interface PortfolioAssetInput {
  /** price key: "trx" or a TRC20 contract */
  key: string
  unit: string
  /** amount at the end of each day; a missing day is unknown (gap) */
  amounts: Record<string, number>
  /** days up to and including this one are reconstructed from incomplete history */
  approxUntil?: string
  /** no cached history to rebuild from: amounts are the current balance only */
  notSynced?: boolean
}

export interface PortfolioPoint {
  day: string
  /** USD total; undefined = gap (an amount or a price is missing) */
  total?: number
  values: Record<string, number | undefined>
  approximate: boolean
  /** priced with the live price list because the day has no close yet */
  live: boolean
  /** why the total is missing */
  gap?: string
}

export interface PortfolioAssetRow {
  key: string
  unit: string
  startAmount?: number
  endAmount?: number
  startUsd?: number
  endUsd?: number
  changeUsd?: number
  /** share of the total change (undefined when the total did not change) */
  share?: number
  /** no price on any day of the range: left out of the total */
  unpriced: boolean
  notSynced: boolean
}

export interface PortfolioSeries {
  points: PortfolioPoint[]
  assets: PortfolioAssetRow[]
  /** first and last day with a total */
  change?: { from: string; to: string; startUsd: number; endUsd: number; abs: number; pct?: number }
  gaps: number
  approximateDays: number
}

/** Per-day USD totals of assets (amount x close). Gaps are never filled; unpriced assets stay out of the total. */
export function buildPortfolioSeries(
  days: string[],
  assets: PortfolioAssetInput[],
  prices: DayPrices,
  opts: { liveDay?: string } = {}
): PortfolioSeries {
  const priced = (a: PortfolioAssetInput) => days.some((d) => prices[a.key]?.[d] !== undefined)
  const counted = assets.filter(priced)
  const points: PortfolioPoint[] = days.map((day) => {
    const values: Record<string, number | undefined> = {}
    let total = 0
    let gap: string | undefined
    let approximate = false
    for (const a of counted) {
      const amount = a.amounts[day]
      const price = prices[a.key]?.[day]
      if (amount === undefined) {
        gap ??= `no ${a.unit} balance for this day`
        values[a.key] = undefined
        continue
      }
      if (a.approxUntil && day <= a.approxUntil) approximate = true
      if (price === undefined) {
        if (amount > 0) gap ??= `no ${a.unit} price for this day`
        values[a.key] = amount > 0 ? undefined : 0
        continue
      }
      values[a.key] = amount * price
      total += amount * price
    }
    return { day, total: gap ? undefined : total, values, approximate, live: day === opts.liveDay && !gap, gap }
  })
  const withTotal = points.filter((p) => p.total !== undefined)
  const first = withTotal[0]
  const last = withTotal[withTotal.length - 1]
  const abs = first && last ? last.total! - first.total! : undefined
  const rows: PortfolioAssetRow[] = assets.map((a) => {
    const isPriced = priced(a)
    const startUsd = isPriced ? first?.values[a.key] : undefined
    const endUsd = isPriced ? last?.values[a.key] : undefined
    const changeUsd = startUsd !== undefined && endUsd !== undefined ? endUsd - startUsd : undefined
    return {
      key: a.key,
      unit: a.unit,
      startAmount: first ? a.amounts[first.day] : undefined,
      endAmount: last ? a.amounts[last.day] : undefined,
      startUsd,
      endUsd,
      changeUsd,
      share: changeUsd !== undefined && abs !== undefined && Math.abs(abs) > 1e-9 ? changeUsd / abs : undefined,
      unpriced: !isPriced,
      notSynced: !!a.notSynced
    }
  })
  return {
    points,
    assets: rows,
    change:
      first && last && first.day !== last.day
        ? { from: first.day, to: last.day, startUsd: first.total!, endUsd: last.total!, abs: abs!, pct: first.total! > 0 ? abs! / first.total! : undefined }
        : undefined,
    gaps: points.filter((p) => p.total === undefined).length,
    approximateDays: points.filter((p) => p.approximate).length
  }
}
