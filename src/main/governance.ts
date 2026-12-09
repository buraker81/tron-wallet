/**
 * Governance tab backend (ADR 0025, read-only): chain parameters and the proposal list, cached 5 min per network.
 * Nothing is signed. Requests go through tw() so the node's rate-limit queue applies.
 */
import { getNetwork, toBase58, tw } from './client'
import { contactsFor } from './contacts'
import { listSRs } from './tron'
import type { GovernanceResult, GovProposal } from '../shared/types'

const TTL_MS = 300_000

type Base = Omit<GovernanceResult, 'isSr'> & { srs: Set<string> }
const cache = new Map<string, { at: number; value: Base }>()

/** raw `listproposals` entry -> GovProposal (hex addresses to base58, parameters to {id, value}) */
export function decodeProposal(p: any, label: (address: string) => string | undefined = () => undefined): GovProposal {
  const proposer = p.proposer_address ? toBase58(p.proposer_address) : ''
  return {
    id: Number(p.proposal_id ?? 0),
    proposer,
    proposerLabel: label(proposer),
    createTime: Number(p.create_time ?? 0),
    expiration: Number(p.expiration_time ?? 0),
    state: String(p.state ?? 'PENDING'),
    approvals: (p.approvals ?? []).map((a: string) => toBase58(a)),
    changes: (p.parameters ?? []).map((x: any) => ({ id: Number(x.key ?? 0), value: Number(x.value ?? 0) }))
  }
}

async function load(): Promise<Base> {
  const t = tw()
  const [params, proposals, srs] = await Promise.all([
    t.trx.getChainParameters() as Promise<any[]>,
    (t.trx.listProposals() as Promise<any[]>).then(
      (v) => ({ ok: true as const, v }),
      (e: any) => ({ ok: false as const, error: String(e?.message ?? e) })
    ),
    listSRs().catch(() => [])
  ])
  const names = new Map(srs.map((s) => [s.address, s.name !== s.address ? s.name : '']))
  const contacts = new Map(contactsFor().map((c) => [c.address, c.label]))
  const label = (a: string) => names.get(a) || contacts.get(a) || undefined
  return {
    params: params.map((p) => ({ key: String(p.key), value: p.value === undefined ? undefined : Number(p.value) })),
    proposals: proposals.ok ? proposals.v.map((p) => decodeProposal(p, label)).sort((a, b) => b.id - a.id) : [],
    proposalsError: proposals.ok ? undefined : proposals.error,
    readAt: Date.now(),
    srs: new Set(srs.map((s) => s.address))
  }
}

export async function governance(address: string, fresh = false): Promise<GovernanceResult> {
  const net = getNetwork()
  let hit = cache.get(net)
  if (!hit || fresh || Date.now() - hit.at > TTL_MS) {
    const value = await load()
    // a failed proposal read is not cached for 5 minutes
    hit = { at: value.proposalsError ? 0 : Date.now(), value }
    cache.set(net, hit)
  }
  const { srs, ...rest } = hit.value
  return { ...rest, isSr: srs.has(address) }
}
