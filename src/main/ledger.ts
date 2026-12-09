/**
 * Ledger hardware wallet (TRON app), ADR 0021.
 *
 * Nothing secret is stored: a ledger key is an address and a derivation path in the vault. Signing sends the raw
 * transaction to the device and gets a signature back. All device access goes through the `LedgerDevice` interface so
 * tests can use a fake, and runs one conversation at a time.
 */
import { createHash } from 'node:crypto'
import { Trx, TronWeb, utils } from 'tronweb'
import * as vault from './vault'
import {
  LEDGER_MAX_INDEX,
  deviceErrorMessage,
  ledgerPath,
  normalizeSignature,
  planSigning,
  shouldFallbackToHash,
  SETTING_HINTS,
  type LedgerConfig,
  type SigningMode
} from '../shared/ledger'
import type { LedgerAddress, LedgerPrompt, LedgerStatus } from '../shared/types'

/** What the app needs from a device. The default implementation wraps hw-app-trx on a HID transport. */
export interface LedgerDevice {
  getAddress(path: string, display: boolean): Promise<{ address: string; publicKey: string }>
  getConfig(): Promise<LedgerConfig>
  /** signs raw_data_hex, the device shows the transaction */
  signTransaction(path: string, rawHex: string): Promise<string>
  /** blind: signs the txID hash */
  signTransactionHash(path: string, hashHex: string): Promise<string>
  /** TIP-191: the device adds the prefix and shows the message; returns r||s||v hex */
  signPersonalMessage(path: string, messageHex: string): Promise<string>
  close(): Promise<void>
}

let factory: () => Promise<LedgerDevice> = openHidDevice
let promptSink: (p: LedgerPrompt) => void = () => {}

/** Tests inject a fake device; pass undefined to restore the HID default. */
export function setLedgerFactory(f?: () => Promise<LedgerDevice>): void {
  factory = f ?? openHidDevice
}

/** The main window listens here to show "confirm on your ledger". */
export function setPromptSink(fn: (p: LedgerPrompt) => void): void {
  promptSink = fn
}

async function openHidDevice(): Promise<LedgerDevice> {
  const [{ default: Transport }, { default: Trx }] = await Promise.all([
    import('@ledgerhq/hw-transport-node-hid-noevents'),
    import('@ledgerhq/hw-app-trx')
  ])
  const paths: string[] = await Transport.list()
  if (!paths.length) throw new Error('No device found')
  const transport = await Transport.open(paths[0])
  const app = new Trx(transport as any)
  return {
    getAddress: (path, display) => app.getAddress(path, display),
    getConfig: async () => {
      const c = await app.getAppConfiguration()
      return {
        version: c.version,
        allowData: c.allowData,
        allowContract: c.allowContract,
        signByHash: c.signByHash,
        truncateAddress: c.truncateAddress
      }
    },
    signTransaction: (path, rawHex) => app.signTransaction(path, rawHex, []),
    signTransactionHash: (path, hash) => app.signTransactionHash(path, hash),
    signPersonalMessage: (path, messageHex) => app.signPersonalMessage(path, messageHex),
    close: () => transport.close()
  }
}

// one APDU conversation at a time: HID devices do not take concurrent requests
let queue: Promise<unknown> = Promise.resolve()
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn)
  queue = run.catch(() => {})
  return run
}

async function withDevice<T>(fn: (d: LedgerDevice) => Promise<T>): Promise<T> {
  return exclusive(async () => {
    let dev: LedgerDevice
    try {
      dev = await factory()
    } catch (e) {
      throw new Error(deviceErrorMessage(e))
    }
    try {
      return await fn(dev)
    } finally {
      await dev.close().catch(() => {})
    }
  })
}

/** Wrap device errors into plain messages (our own Errors pass through). */
const plain = (message: string) => Object.assign(new Error(message), { plain: true })

async function mapped<T>(p: Promise<T>): Promise<T> {
  try {
    return await p
  } catch (e: any) {
    if (e?.plain) throw e
    throw plain(deviceErrorMessage(e))
  }
}

// ---------- status / addresses / add ----------

export async function status(): Promise<LedgerStatus> {
  try {
    const config = await withDevice((d) => mapped(d.getConfig()))
    return { connected: true, config }
  } catch (e: any) {
    return { connected: false, error: e.message }
  }
}

/** Addresses at `from .. from+count-1` (no on-device display). */
export async function list(from: number, count: number): Promise<LedgerAddress[]> {
  if (!Number.isInteger(from) || from < 0 || !Number.isInteger(count) || count < 1 || from + count - 1 > LEDGER_MAX_INDEX) {
    throw new Error(`Index range must stay within 0..${LEDGER_MAX_INDEX}`)
  }
  const added = new Map(vault.status().unlocked ? vault.listVaultKeys().map((k) => [k.address, k.id]) : [])
  return withDevice(async (d) => {
    const out: LedgerAddress[] = []
    for (let i = from; i < from + count; i++) {
      const path = ledgerPath(i)
      const { address } = await mapped(d.getAddress(path, false))
      out.push({ index: i, path, address, keyId: added.get(address) })
    }
    return out
  })
}

/** Add the address at `index` as a key. The address is shown on the device so the user can verify it. */
export async function addKey(index: number, label: string) {
  const path = ledgerPath(index)
  const address = await withDevice(async (d) => {
    promptSink({ active: true, text: `verify the address on your ledger (index ${index})` })
    try {
      return (await mapped(d.getAddress(path, true))).address
    } finally {
      promptSink({ active: false, text: '' })
    }
  })
  if (!TronWeb.isAddress(address)) throw new Error('The device returned an invalid address')
  return vault.addLedger(label, address, path, index)
}

// ---------- signing ----------

/**
 * Sign `tx` (unsigned or partly signed) on the device. Returns the signature (r||s||v hex, v = 0 / 1) after checking it
 * recovers to `address`; the caller appends it to `tx.signature`.
 */
export async function signOnDevice(tx: any, address: string, path: string): Promise<string> {
  if (!tx?.raw_data_hex || !tx?.txID) throw new Error('Transaction has no raw_data_hex / txID')
  const hash = createHash('sha256').update(Buffer.from(tx.raw_data_hex, 'hex')).digest('hex')
  if (hash !== String(tx.txID).toLowerCase()) throw new Error('txID does not match raw_data_hex: refusing to sign')
  return withDevice(async (d) => {
    const cfg = await mapped(d.getConfig())
    let mode: SigningMode
    try {
      mode = planSigning(tx, cfg)
    } catch (e: any) {
      throw plain(e.message)
    }
    promptSink({
      active: true,
      text:
        mode === 'hash'
          ? 'confirm on your ledger: blind signing, compare the hash shown with the txid ' + tx.txID.slice(0, 8) + '...'
          : 'confirm the transaction on your ledger'
    })
    try {
      let sig: string
      if (mode === 'direct') {
        try {
          sig = await d.signTransaction(path, tx.raw_data_hex)
        } catch (e) {
          if (!shouldFallbackToHash(e)) throw e
          if (!cfg.signByHash) throw plain(`${deviceErrorMessage(e)}. ${SETTING_HINTS.hash}`)
          mode = 'hash'
          promptSink({ active: true, text: 'confirm on your ledger: blind signing, compare the hash shown with the txid ' + tx.txID.slice(0, 8) + '...' })
          sig = await d.signTransactionHash(path, tx.txID)
        }
      } else {
        sig = await d.signTransactionHash(path, tx.txID)
      }
      const norm = normalizeSignature(sig)
      let recovered = ''
      try {
        recovered = TronWeb.address.fromHex((utils as any).crypto.ecRecover(tx.txID, norm))
      } catch {
        /* handled below */
      }
      if (recovered !== address) {
        throw plain(
          `The connected Ledger signed with ${recovered || 'an unreadable key'}, not ${address}: wrong device, seed or passphrase`
        )
      }
      return norm
    } catch (e: any) {
      if (e?.plain) throw e
      throw plain(deviceErrorMessage(e))
    } finally {
      promptSink({ active: false, text: '' })
    }
  })
}

/**
 * TIP-191 message signing on the device (ADR 0021, W24). The device applies the prefix; the signature is checked here
 * with TronWeb's `verifyMessageV2` and must recover to `address`, otherwise nothing is returned.
 * Returns the signature as 0x-less r||s||v hex with v = 27 / 28, like `Trx.signMessageV2` (which returns 0x + hex).
 */
export async function signMessageOnDevice(message: string, address: string, path: string): Promise<string> {
  const hex = Buffer.from(message, 'utf8').toString('hex')
  return withDevice(async (d) => {
    promptSink({ active: true, text: 'confirm the message on your ledger' })
    try {
      const norm = normalizeSignature(await d.signPersonalMessage(path, hex))
      let recovered = ''
      try {
        recovered = Trx.verifyMessageV2(message, norm)
      } catch {
        /* handled below */
      }
      if (recovered !== address) {
        throw plain(
          `The Ledger signature does not verify as TIP-191 for ${address} (recovered ${recovered || 'nothing'}): wrong device, seed or passphrase, or the TRON app hashes the message differently`
        )
      }
      return '0x' + norm
    } catch (e: any) {
      if (e?.plain) throw e
      throw plain(deviceErrorMessage(e))
    } finally {
      promptSink({ active: false, text: '' })
    }
  })
}
