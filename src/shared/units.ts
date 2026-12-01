/** Token amount conversions without float rounding (a token can have up to 18+ decimals). */

/** "12.5" with 6 decimals → 12500000n. Throws on malformed input or more fractional digits than `decimals`. */
export function toRawUnits(amount: string | number, decimals: number): bigint {
  const s = String(amount).trim()
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s)
  if (!s || !m || (m[1] === '' && !m[2])) throw new Error(`Invalid amount: ${s}`)
  const frac = (m[2] ?? '').replace(/0+$/, '')
  if (frac.length > decimals) throw new Error(`Too many decimals: this token has ${decimals}`)
  return BigInt((m[1] || '0') + frac.padEnd(decimals, '0'))
}

/** 12500000n with 6 decimals → 12.5 (a display number; precision beyond ~15 digits is lost). */
export function fromRawUnits(raw: bigint | string, decimals: number): number {
  const s = BigInt(raw).toString().padStart(decimals + 1, '0')
  return Number(decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s)
}

/** true when the string is a positive amount the token can represent */
export function validAmount(amount: string, decimals: number): boolean {
  try {
    return toRawUnits(amount, decimals) > 0n
  } catch {
    return false
  }
}

/** TRC10 id from a tx's asset_name: hex encoded ("31303030363535") or plain ("1000655") */
export function trc10Id(assetName: unknown): string {
  const s = String(assetName ?? '')
  if (s.length >= 14 && /^(3[0-9])+$/.test(s)) return s.replace(/3([0-9])/g, '$1')
  if (/^\d+$/.test(s)) return s
  if (/^([0-9a-fA-F]{2})+$/.test(s)) return String.fromCharCode(...(s.match(/../g) ?? []).map((h) => parseInt(h, 16)))
  return s
}
