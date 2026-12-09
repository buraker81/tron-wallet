/**
 * Inputs the main process pushes to the history engine process (ADR 0047). Only what the engine needs to compute
 * history results: no private keys, no vault, no node settings or API keys (network requests stay in the main
 * process). Sent in parts, each only when it changed since the last push.
 */
import type { NetworkId, TokenConfig } from './types'

export interface EngineInputs {
  network: NetworkId
  cachePath: string
  /** listed tokens per network */
  tokens: Partial<Record<NetworkId, TokenConfig[]>>
  /** address -> label text (own key > contact > watch-only) of one network */
  labels: { network: NetworkId; entries: [string, string][] }
  /** addresses of keys that can sign here (watch-only is never "own") */
  own: string[]
  /** USDT blacklist hits known to the main process: `${network}:${contract}:${address}` -> time of the check */
  blacklist: [string, number][]
}

export type InputPart = keyof EngineInputs
export const INPUT_PARTS: InputPart[] = ['network', 'cachePath', 'tokens', 'labels', 'own', 'blacklist']

/** history senders (W18) are checked once per day: a hit older than this is not used */
export const SENDER_TTL_MS = 24 * 3600_000

/** Senders from `addresses` that a check within SENDER_TTL_MS found blacklisted on `contract`. */
export function knownBlacklistedIn(hits: Map<string, number>, network: string, contract: string, addresses: string[], now = Date.now()): string[] {
  const out: string[] = []
  if (!hits.size) return out
  for (const a of addresses) {
    const at = hits.get(`${network}:${contract}:${a}`)
    if (at !== undefined && now - at < SENDER_TTL_MS) out.push(a)
  }
  return out
}

/**
 * Which parts changed: compares each part's JSON with the last one sent (kept in `sent`, updated). Returns the
 * changed parts only, so an unchanged label book is not cloned to the other process on every call.
 */
export function changedParts(next: Partial<EngineInputs>, sent: Partial<Record<InputPart, string>>): Partial<EngineInputs> {
  const out: Partial<EngineInputs> = {}
  for (const k of INPUT_PARTS) {
    if (!(k in next)) continue
    const json = JSON.stringify(next[k])
    if (sent[k] === json) continue
    sent[k] = json
    ;(out as any)[k] = next[k]
  }
  return out
}
