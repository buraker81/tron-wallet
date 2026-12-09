/** JSON envelope used to carry a transaction between an online and an offline instance (ADR 0011). */
import type { NetworkId } from './types'

export type ColdStage = 'unsigned' | 'signed'

export interface ColdEnvelope {
  type: 'tron-wallet-tx'
  version: 1
  stage: ColdStage
  network: NetworkId
  createdAt: number
  label: string
  tx: any
}

export function wrapTx(tx: any, stage: ColdStage, network: NetworkId, label: string, createdAt = Date.now()): ColdEnvelope {
  return { type: 'tron-wallet-tx', version: 1, stage, network, createdAt, label, tx }
}

export const envelopeFileName = (e: ColdEnvelope) => `tron-tx-${String(e.tx?.txID ?? 'unknown').slice(0, 8)}-${e.stage}.json`

export interface Imported {
  /** bare TRON tx JSON, as the sign-tx tab and main expect */
  txJson: string
  network?: NetworkId
  stage?: ColdStage
  label?: string
}

/** Accepts an envelope or a bare tx JSON (TronWeb / wallet-cli, or `{ transaction }` wrappers). */
export function unwrapTx(text: string): Imported {
  let v: any
  try {
    v = JSON.parse(text)
  } catch {
    throw new Error('Not valid JSON')
  }
  if (v?.type === 'tron-wallet-tx') {
    if (v.version !== 1) throw new Error(`Unsupported envelope version ${v.version}`)
    if (!v.tx?.raw_data || !v.tx?.txID) throw new Error('Envelope has no transaction')
    return { txJson: JSON.stringify(v.tx), network: v.network, stage: v.stage, label: typeof v.label === 'string' ? v.label : undefined }
  }
  return { txJson: text }
}
