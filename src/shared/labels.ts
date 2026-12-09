/**
 * One label per address, one precedence everywhere (ADR 0032): own key > contact > watch-only > token / contract name >
 * Tronscan tag. The order in which sources are added does not matter; the higher rank wins. A watch-only address is not
 * trusted, so it never outranks a contact.
 */
export type LabelKind = 'own' | 'contact' | 'watch-only' | 'token' | 'contract' | 'tag' | 'scam'

export interface PartyLabel {
  kind: LabelKind
  text: string
}

export const LABEL_RANK: Record<LabelKind, number> = { own: 0, contact: 1, 'watch-only': 2, token: 3, contract: 3, tag: 4, scam: 4 }

/** Add a label unless the address already has one of the same or higher rank. */
export function addLabel(book: Record<string, PartyLabel>, address: string | undefined, label: PartyLabel): void {
  if (!address) return
  const cur = Object.prototype.hasOwnProperty.call(book, address) ? book[address] : undefined
  if (!cur || LABEL_RANK[label.kind] < LABEL_RANK[cur.kind]) book[address] = label
}

/** `#3 name` for a key entry */
export const keyText = (k: { id: number | string; label?: string }): string => `#${k.id}${k.label ? ` ${k.label}` : ''}`

export interface LabelSources {
  keys?: { id: number | string; label?: string; address: string; canSign: boolean }[]
  contacts?: { address: string; label: string }[]
  names?: { address: string; text: string; kind?: 'token' | 'contract' }[]
  tags?: { address: string; text: string; scam?: boolean }[]
}

/** Resolve all sources into one address -> label record. */
export function buildLabels(s: LabelSources): Record<string, PartyLabel> {
  const book: Record<string, PartyLabel> = {}
  for (const k of s.keys ?? [])
    addLabel(book, k.address, k.canSign ? { kind: 'own', text: keyText(k) } : { kind: 'watch-only', text: `watch-only ${keyText(k)}` })
  for (const c of s.contacts ?? []) addLabel(book, c.address, { kind: 'contact', text: c.label })
  for (const n of s.names ?? []) addLabel(book, n.address, { kind: n.kind ?? 'token', text: n.text })
  for (const t of s.tags ?? []) addLabel(book, t.address, { kind: t.scam ? 'scam' : 'tag', text: t.text })
  return book
}
