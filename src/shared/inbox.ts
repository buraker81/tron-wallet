/** Pure helpers of the multisig inbox (ADR 0016): signature merge, weight, progress, remaining signers. */
import type { InboxState, PermissionKey } from './types'

/** Union of the signatures of two copies of the same tx (same txID and raw_data_hex). Order: `a` first. */
export function mergeSignatures(a: any, b: any): any {
  if (!a?.txID || a.txID !== b?.txID) throw new Error('Not the same transaction (txID differs)')
  if (a.raw_data_hex && b.raw_data_hex && String(a.raw_data_hex).toLowerCase() !== String(b.raw_data_hex).toLowerCase()) {
    throw new Error('Same txID but different raw_data_hex: refusing to merge')
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const s of [...(a.signature ?? []), ...(b.signature ?? [])]) {
    const k = String(s).toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  const merged = { ...a }
  if (out.length) merged.signature = out
  else delete merged.signature
  return merged
}

/** Weight of the signers that are keys of the permission; undefined when the keys are not known. */
export function weightOf(keys: PermissionKey[], signers: string[]): number | undefined {
  if (keys.length === 0) return undefined
  const w = new Map(keys.map((k) => [k.address, k.weight]))
  let sum = 0
  for (const s of new Set(signers)) sum += w.get(s) ?? 0
  return sum
}

export function inboxState(weight: number | undefined, threshold: number, expiration: number, now = Date.now()): InboxState {
  if (expiration <= now) return 'expired'
  if (weight !== undefined && threshold > 0 && weight >= threshold) return 'ready'
  return 'pending'
}

/** "1 / 2 weight", or the signature count when the weight is unknown */
export function progressText(weight: number | undefined, threshold: number, signatures: number): string {
  if (weight === undefined || threshold <= 0) return `${signatures} signature${signatures === 1 ? '' : 's'} (weight unknown)`
  return `${weight} / ${threshold} weight`
}

/** Addresses of the permission that this wallet can sign with and that have not signed yet. */
export function remainingLocal(keys: PermissionKey[], signers: string[], signable: string[]): string[] {
  const done = new Set(signers)
  const mine = new Set(signable)
  return keys.map((k) => k.address).filter((a) => mine.has(a) && !done.has(a))
}

export function expiresText(expiration: number, now = Date.now()): string {
  const s = Math.round((expiration - now) / 1000)
  if (s <= 0) return 'expired'
  if (s < 120) return `${s}s`
  if (s < 7200) return `${Math.round(s / 60)} min`
  if (s < 172800) return `${(s / 3600).toFixed(1)} h`
  return `${Math.round(s / 86400)} d`
}
