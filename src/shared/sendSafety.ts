/**
 * Send-safety checks for a typed recipient (pure, no I/O). The main process gathers the inputs (own keys, contacts,
 * past recipients from the history cache, on-chain facts) and the UI renders the findings. Nothing here blocks a
 * send: `needsConfirm` findings make the UI ask for an extra tick box.
 */
import { DEFAULT_ANOMALY_PARAMS, isLookalike } from './anomaly'
import { intelFindings, type RecipientIntel } from './recipientIntel'
import type { RecipientFacts, SafetyFinding, SafetySeverity } from './types'

/** What is being sent: decides how a contract recipient is judged. */
export type SendKind = 'trx' | 'token' | 'call' | 'delegate' | 'nft'

export interface Labeled {
  address: string
  label?: string
}

export interface SafetyInput {
  to: string
  from: string
  kind: SendKind
  /** own keys this wallet can sign with (watch-only entries go to `watched`) */
  own: Labeled[]
  /** watch-only addresses: listed in the wallet, but no key here. Not trusted: anyone's address can be watched */
  watched?: Labeled[]
  /** contacts valid on the current network */
  contacts: Labeled[]
  /** addresses the sender paid before (history cache); only reliable when `historyKnown` */
  past: string[]
  historyKnown: boolean
  facts: RecipientFacts
  /** result of a full base58check validation when the caller has one (main process); regex only otherwise */
  checksumOk?: boolean
  /** TRX burned to activate a new account (1 TRX + 0.1 TRX bandwidth by default) */
  activationFeeTrx?: number
  /** on-chain blacklist status / public tags / contract facts (docs/decisions/0015) */
  intel?: RecipientIntel
}

export const SEVERITY_RANK: Record<SafetySeverity, number> = { high: 0, medium: 1, low: 2, info: 3 }

const BASE58_ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/
export const looksLikeAddress = (a: string): boolean => BASE58_ADDRESS.test(a)

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-6)}`
const tag = (l: Labeled) => (l.label ? `${l.label} (${short(l.address)})` : short(l.address))

/** Findings for a recipient, most severe first. An empty / still being typed address gives no findings. */
export function assessRecipient(i: SafetyInput): SafetyFinding[] {
  const out: SafetyFinding[] = []
  const add = (rule: SafetyFinding['rule'], severity: SafetySeverity, message: string, extra: Partial<SafetyFinding> = {}) =>
    out.push({ rule, severity, message, needsConfirm: false, ...extra })

  const to = i.to.trim()
  if (!to) return out
  if (!looksLikeAddress(to) || i.checksumOk === false) {
    // while typing, a short string is not worth a red line; a 34 character one that fails is
    if (to.length >= 34) add('invalid', 'high', 'not a valid TRON address (typo? the checksum does not match)')
    return out
  }

  const ownHit = i.own.find((o) => o.address === to)
  const contactHit = i.contacts.find((c) => c.address === to)
  const pastHit = i.past.includes(to)

  if (to === i.from) {
    add('self', 'medium', 'the recipient is the sending address itself')
  } else if (ownHit) {
    add('known', 'info', `own address ${tag(ownHit)}`)
  } else if (contactHit) {
    add('known', 'info', `contact ${tag(contactHit)}`)
  }
  const watchHit = !ownHit && i.watched?.find((w) => w.address === to)
  if (watchHit && to !== i.from) {
    add(
      'watch-only',
      'medium',
      `watch-only address ${tag(watchHit)}: this wallet holds no key for it. Watching an address doesn't make it yours; send only if you control it elsewhere`
    )
  }

  const known = !!ownHit || !!contactHit || to === i.from
  // lookalike of anything trusted, unless the address is exactly that trusted address
  if (!known && !pastHit) {
    const { poisonPrefix: p, poisonSuffix: s } = DEFAULT_ANOMALY_PARAMS
    const trusted: { address: string; what: string }[] = [
      ...i.contacts.map((c) => ({ address: c.address, what: `contact ${tag(c)}` })),
      ...i.own.map((o) => ({ address: o.address, what: `your own address ${tag(o)}` })),
      ...(i.watched ?? []).map((w) => ({ address: w.address, what: `your watch-only address ${tag(w)}` })),
      ...i.past.map((a) => ({ address: a, what: `an address you paid before (${short(a)})` }))
    ]
    const seen = new Set<string>()
    for (const t of trusted) {
      if (seen.has(t.address) || !isLookalike(to, t.address, p, s)) continue
      seen.add(t.address)
      add(
        'lookalike',
        'high',
        `starts and ends like ${t.what} but is a different address: address poisoning pattern, compare every character`,
        { needsConfirm: true, similarTo: t.address }
      )
    }
  }

  if (i.facts.isContract) {
    if (i.kind === 'trx') {
      add('contract', 'high', 'the recipient is a smart contract: TRX sent to it may be locked or lost', { needsConfirm: true })
    } else if (i.kind === 'token') {
      add('contract', 'medium', 'the recipient is a smart contract: tokens sent to it are often unrecoverable')
    } else if (i.kind === 'nft') {
      add(
        'contract',
        'medium',
        'the recipient is a smart contract: safeTransferFrom reverts unless it implements onERC721Received, and an nft sent to a contract without a way out is stuck'
      )
    } else if (i.kind === 'delegate') {
      add('contract', 'medium', 'the receiver is a smart contract, not an account that can use the resources')
    }
  }

  if (i.facts.activated === false && !i.facts.isContract) {
    const fee = i.activationFeeTrx ?? 1.1
    if (i.kind === 'trx' || i.kind === 'token' || i.kind === 'delegate') {
      add('inactive', 'medium', `account is not activated on this network: the first transfer activates it and burns ${fee} TRX extra`)
    }
  }

  if (!known && !pastHit && i.kind !== 'call') {
    add(
      'first-time',
      'low',
      i.historyKnown ? 'first time you send to this address' : 'not in your contacts; no synced history to check earlier sends'
    )
  }

  out.push(...intelFindings(i.intel, i.kind))

  return out.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
}

/** True when a finding needs the extra confirm tick before the send button is enabled. */
export const needsConfirm = (findings: SafetyFinding[]): boolean => findings.some((f) => f.needsConfirm)
