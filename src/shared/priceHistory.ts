// Historical daily USD closes (ADR 0038): parsers of the two public price formats + range helpers. Pure.
const DAY = 86_400_000

export const dayStart = (day: string): number => Date.parse(`${day}T00:00:00Z`)
export const dayString = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/**
 * Binance klines (`/api/v3/klines?interval=1d`): `[openTime, open, high, low, close, ...]`.
 * The candle opened on day D closes at 23:59:59.999 UTC of D: its close is the close of D.
 */
export function parseBinanceKlines(json: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!Array.isArray(json)) return out
  for (const k of json) {
    if (!Array.isArray(k)) continue
    const open = Number(k[0])
    const close = Number(k[4])
    if (Number.isFinite(open) && open % DAY === 0 && Number.isFinite(close) && close > 0) out[dayString(open)] = close
  }
  return out
}

/**
 * CoinGecko `market_chart/range`: `{ prices: [[ms, usd], ...] }`. Ranges over 90 days give one point per day at
 * 00:00 UTC. A point stamped exactly 00:00 UTC of D+1 is the close of D; points off midnight (hourly data, "now")
 * are ignored, so the day in progress never gets a price.
 */
export function parseCoinGeckoRange(json: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  const prices = (json as any)?.prices
  if (!Array.isArray(prices)) return out
  for (const p of prices) {
    if (!Array.isArray(p)) continue
    const t = Number(p[0])
    const usd = Number(p[1])
    if (Number.isFinite(t) && t % DAY === 0 && Number.isFinite(usd) && usd > 0) out[dayString(t - DAY)] = usd
  }
  return out
}

/** Contract lookup answer `/coins/tron/contract/{address}`: the coin id, if any. */
export function parseCoinId(json: unknown): string | undefined {
  const id = (json as any)?.id
  return typeof id === 'string' && /^[a-z0-9._-]{1,100}$/i.test(id) ? id : undefined
}

/** First and last day (inclusive) of a sorted day list, or undefined when empty. */
export function span(days: string[]): { from: string; to: string } | undefined {
  return days.length ? { from: days[0], to: days[days.length - 1] } : undefined
}
