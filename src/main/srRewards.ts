/**
 * SR reward inputs for the vote optimizer (ADR 0012): SRs ranked by votes, brokerage of the top ones, and the reward
 * chain parameters. Cached in memory for 10 minutes per network; brokerage calls go through the rate-limited client.
 */
import { fresh } from './requestCache'
import { getNetwork, toBase58, tw } from './client'
import { paramsFromChain, rankSRs, type SrInput, type SrRewards } from '../shared/voteModel'

const TTL_MS = 10 * 60_000
/** brokerage is read only for the top ranks (a call each; keyless mainnet allows ~3 req/s) */
export const BROKERAGE_TOP = 60
const BATCH = 4

const cache = new Map<string, { at: number; data: SrRewards }>()
const inflight = new Map<string, Promise<SrRewards>>()

async function load(): Promise<SrRewards> {
  const t = tw()
  const [list, chain]: [any[], any[]] = await Promise.all([
    t.trx.listSuperRepresentatives(),
    t.trx.getChainParameters().catch(() => [] as any[])
  ])
  const srs: SrInput[] = list.map((w) => ({
    address: toBase58(w.address),
    name: w.url || toBase58(w.address),
    votes: Number(w.voteCount ?? 0)
  }))
  const ranked = rankSRs(srs)
  const top = ranked.slice(0, BROKERAGE_TOP)
  for (let i = 0; i < top.length; i += BATCH) {
    await Promise.all(
      top.slice(i, i + BATCH).map(async (s) => {
        try {
          const pct = Number(await t.trx.getBrokerage(s.address))
          if (Number.isFinite(pct) && pct >= 0 && pct <= 100) s.brokerage = pct / 100
        } catch {
          /* leave undefined: no APR for this SR */
        }
      })
    )
  }
  return { srs: ranked, params: paramsFromChain(chain), fetchedAt: Date.now() }
}

export async function srRewards(force = false): Promise<SrRewards> {
  const key = getNetwork()
  const hit = cache.get(key)
  if (!force && hit && Date.now() - hit.at < TTL_MS) return hit.data
  let p = inflight.get(key)
  if (!p) {
    p = (force ? fresh(load) : load())
      .then((data) => {
        cache.set(key, { at: Date.now(), data })
        return data
      })
      .finally(() => inflight.delete(key))
    inflight.set(key, p)
  }
  return p
}
