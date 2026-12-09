/**
 * Recipient intelligence rules (pure): on-chain USDT blacklist status, public Tronscan tags and contract facts turned
 * into send-safety findings. See docs/decisions/0015-recipient-intel.md. Tag text is untrusted third-party data:
 * it is sanitised and length capped before it reaches a message.
 */
import type { SafetyFinding } from './types'

/** Tronscan `/api/account/tag` colour tags (empty string = not set) */
export interface TronscanTags {
  redTag: string
  greyTag: string
  blueTag: string
  publicTag: string
}

export interface ContractInfo {
  name?: string
  /** Tronscan verify_status 2 */
  verified: boolean
  tags: TronscanTags
}

export interface RecipientIntel {
  /** TRC20 blacklist: true / false, 'unsupported' = token has no isBlackListed, undefined / null = not asked / failed */
  blacklisted?: boolean | 'unsupported' | null
  symbol?: string
  /** undefined = lookups off / not asked, null = no tags known or lookup failed */
  tags?: TronscanTags | null
  contract?: ContractInfo | null
}

export type TagLevel = 'scam' | 'caution' | 'label' | 'none'

const SCAM_WORDS = /scam|phish|fraud|hack|exploit|rug|blacklist|stolen|fake|ponzi/i
const MAX_TEXT = 60

/** plain text only: no control or bidi characters, capped length */
export function cleanTagText(v: unknown): string {
  // eslint-disable-next-line no-control-regex
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, ' ').trim().slice(0, MAX_TEXT) : ''
}

function pickTags(o: any): TronscanTags {
  return {
    redTag: cleanTagText(o?.redTag),
    greyTag: cleanTagText(o?.greyTag),
    blueTag: cleanTagText(o?.blueTag),
    publicTag: cleanTagText(o?.publicTag)
  }
}

/** Response of `/api/account/tag`; null for an error body (e.g. `{msg, code}` for contracts) or garbage. */
export function parseAccountTags(json: unknown): TronscanTags | null {
  const o = json as any
  if (!o || typeof o !== 'object' || 'code' in o || !('publicTag' in o || 'redTag' in o || 'greyTag' in o || 'blueTag' in o)) return null
  return pickTags(o)
}

/** Response of `/api/contract?contract=`; null when there is no row. */
export function parseContractInfo(json: unknown): ContractInfo | null {
  const row = (json as any)?.data?.[0]
  if (!row || typeof row !== 'object') return null
  const name = cleanTagText(row.name)
  return { ...(name ? { name } : {}), verified: Number(row.verify_status) === 2, tags: pickTags(row) }
}

/** scam: red tag, or any tag text with scam words; caution: grey tag; label: blue / public tag */
export function classifyTags(t: TronscanTags | null | undefined): { level: TagLevel; label?: string } {
  if (!t) return { level: 'none' }
  if (t.redTag) return { level: 'scam', label: t.redTag }
  const scamText = [t.greyTag, t.blueTag, t.publicTag].find((x) => x && SCAM_WORDS.test(x))
  if (scamText) return { level: 'scam', label: scamText }
  if (t.greyTag) return { level: 'caution', label: t.greyTag }
  const label = t.blueTag || t.publicTag
  return label ? { level: 'label', label } : { level: 'none' }
}

/** Findings from intel. `kind`: what is being sent ('token' is the only one the blacklist applies to). */
export function intelFindings(i: RecipientIntel | undefined, kind: string): SafetyFinding[] {
  const out: SafetyFinding[] = []
  if (!i) return out
  const sym = i.symbol ?? 'token'
  if (kind === 'token' && i.blacklisted === true) {
    out.push({
      rule: 'blacklist',
      severity: 'high',
      message: `the recipient is blacklisted by the ${sym} issuer: transfers to it can be frozen or fail, funds may be lost`,
      needsConfirm: true
    })
  }
  const tag = classifyTags(i.tags)
  if (tag.level === 'scam') {
    out.push({ rule: 'tag', severity: 'high', message: `tronscan tags this address "${tag.label}": reported scam / phishing risk`, needsConfirm: true })
  } else if (tag.level === 'caution') {
    out.push({ rule: 'tag', severity: 'medium', message: `tronscan flags this address "${tag.label}": treat with caution`, needsConfirm: false })
  } else if (tag.level === 'label') {
    out.push({ rule: 'tag', severity: 'info', message: `labelled on tronscan: ${tag.label}`, needsConfirm: false })
  }
  if (i.contract) {
    const c = classifyTags(i.contract.tags)
    if (c.level === 'scam' && tag.level !== 'scam') {
      out.push({ rule: 'tag', severity: 'high', message: `tronscan tags this contract "${c.label}": reported scam / phishing risk`, needsConfirm: true })
    }
    const n = i.contract.name ? ` "${i.contract.name}"` : ''
    out.push(
      i.contract.verified
        ? { rule: 'contract', severity: 'info', message: `verified contract${n} (tronscan)`, needsConfirm: false }
        : { rule: 'contract', severity: 'low', message: `contract${n} is not verified on tronscan`, needsConfirm: false }
    )
  }
  return out
}
