/** Txids broadcast by this process, so live alerts can tell "sent by this app" from "sent by someone else". */
const sent = new Set<string>()

export function markSent(txid: string | undefined): void {
  if (!txid) return
  sent.add(txid)
  if (sent.size > 5000) sent.delete(sent.values().next().value as string)
}

export const wasSent = (txid: string): boolean => sent.has(txid)
