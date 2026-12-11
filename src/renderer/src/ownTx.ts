import type { NetworkId } from '../../shared/types'

/** A tx sent from this app was found in a block. History views of these addresses sync. */
export interface OwnTx {
  txid: string
  network: NetworkId
  /** empty = not known: every open view of that network syncs */
  addresses: string[]
}

const EVENT = 'own-tx-in-block'

export const emitOwnTx = (t: OwnTx): void => {
  window.dispatchEvent(new CustomEvent<OwnTx>(EVENT, { detail: t }))
}

export function onOwnTx(fn: (t: OwnTx) => void): () => void {
  const h = (e: Event) => fn((e as CustomEvent<OwnTx>).detail)
  window.addEventListener(EVENT, h)
  return () => window.removeEventListener(EVENT, h)
}
