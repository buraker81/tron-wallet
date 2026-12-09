/** Pure Ledger helpers (path, signature, signing mode, device errors). The device I/O lives in main/ledger.ts. */

export const LEDGER_MAX_INDEX = 99

export const ledgerPath = (index: number): string => {
  if (!Number.isInteger(index) || index < 0 || index > LEDGER_MAX_INDEX) {
    throw new Error(`Ledger index must be 0..${LEDGER_MAX_INDEX}`)
  }
  return `44'/195'/0'/0/${index}`
}

export interface LedgerConfig {
  version: string
  allowData: boolean
  allowContract: boolean
  signByHash: boolean
  truncateAddress: boolean
}

export type SigningMode = 'direct' | 'hash'

/** Normalise a device signature to TronWeb's r||s||v (v = 27 / 28 like TronWeb, 65 bytes, hex). The device may return 0 / 1. */
export function normalizeSignature(sig: string): string {
  const hex = sig.replace(/^0x/, '')
  if (!/^[0-9a-fA-F]{130}/.test(hex)) throw new Error('Unexpected signature from the device')
  const v = parseInt(hex.slice(128, 130), 16)
  const rec = v >= 27 ? v - 27 : v
  if (rec !== 0 && rec !== 1) throw new Error('Unexpected signature recovery id from the device')
  return hex.slice(0, 128).toLowerCase() + (27 + rec).toString(16)
}

export const SETTING_HINTS = {
  data: 'Enable "allow data" (memo) in the TRON app settings on the device, or remove the note.',
  contract: 'Enable "allow contract data" in the TRON app settings on the device (needed for TRC20 / contract calls).',
  hash: 'Enable "sign by hash" in the TRON app settings on the device (blind signing).'
}

/**
 * Decide how to sign. `direct` = the device parses the transaction and shows it. `hash` = blind signing of the txID.
 * Throws a plain message when the device settings do not allow what the tx needs.
 */
export function planSigning(tx: any, cfg: LedgerConfig): SigningMode {
  const type: string = tx?.raw_data?.contract?.[0]?.type ?? ''
  const hasData = !!tx?.raw_data?.data
  const needsContract = type === 'TriggerSmartContract' || type === 'CreateSmartContract'
  const blocked = (hasData && !cfg.allowData) || (needsContract && !cfg.allowContract)
  if (!blocked) return 'direct'
  if (cfg.signByHash) return 'hash'
  throw new Error(hasData && !cfg.allowData ? SETTING_HINTS.data : SETTING_HINTS.contract)
}

/** Direct signing failed in a way blind signing would fix (unknown contract type / oversized field). */
export function shouldFallbackToHash(e: unknown): boolean {
  const msg = String((e as any)?.message ?? e)
  return (e as any)?.statusCode === 0x6a80 || /Too many bytes to encode/i.test(msg)
}

const STATUS_MESSAGES: Record<number, string> = {
  0x6985: 'Rejected on the device',
  0x5515: 'Ledger is locked: unlock it with your PIN',
  0x6e00: 'The TRON app is not open on the Ledger: open it',
  0x6e01: 'The TRON app is not open on the Ledger: open it',
  0x6d00: 'The TRON app is not open on the Ledger: open it',
  0x6511: 'The TRON app is not open on the Ledger: open it',
  0x6a80: 'The device could not read this transaction (invalid data or unsupported type)',
  0x6b00: 'The device rejected the request (wrong parameters)',
  0x6700: 'The device rejected the request (wrong length)',
  0x6982: 'The device security status is not satisfied (unlock it)'
}

/** Plain-English message for a transport / app error. */
export function deviceErrorMessage(e: unknown): string {
  const err = e as any
  const code: number | undefined = typeof err?.statusCode === 'number' ? err.statusCode : undefined
  if (code !== undefined && STATUS_MESSAGES[code]) return STATUS_MESSAGES[code]
  const msg = String(err?.message ?? e)
  if (err?.name === 'LockedDeviceError') return STATUS_MESSAGES[0x5515]
  if (/disconnected|cannot write to hid|can't open device|CantOpenDevice|device is busy|access denied/i.test(msg)) {
    return 'Cannot talk to the Ledger (disconnected or used by another app such as Ledger Live): close other apps and reconnect'
  }
  if (/no device|NoDevice|not found/i.test(msg) && code === undefined) {
    return 'No Ledger found: connect it, unlock it and open the TRON app'
  }
  if (code !== undefined) return `Ledger error 0x${code.toString(16)}: ${msg}`
  return `Ledger: ${msg}`
}
