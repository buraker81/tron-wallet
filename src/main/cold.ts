/**
 * Cold signing helpers (ADR 0011): build an unsigned tx on an online instance and wrap it for export, plus the
 * native file dialogs for tx files. Offline inspect / sign live in multisig.ts (they share its tx parser).
 */
import { dialog } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { getAddress } from './key'
import { getNetwork, tw } from './client'
import { prepare } from './multisig'
import { BUILDERS } from './tron'
import { wrapTx } from '../shared/coldEnvelope'
import type { SavedFile, TxAction, TxOptions, UnsignedBuild } from '../shared/types'

const EXPORTABLE: TxAction[] = ['sendTrx', 'sendToken']
const MAX_FILE_BYTES = 2_000_000

/** Same builder as a normal send, then note + expiration (`opts.expireMinutes`, at most 24 h). Never signs. */
export async function buildUnsigned(
  action: TxAction,
  id: number,
  args: unknown[],
  opts: TxOptions | undefined,
  label: string
): Promise<UnsignedBuild> {
  if (!EXPORTABLE.includes(action)) throw new Error(`"${action}" cannot be exported unsigned yet`)
  const t = tw()
  const from = getAddress(id)
  let tx = await BUILDERS[action](t, from, args as any[], opts)
  tx = await prepare(t, tx, opts)
  delete tx.signature
  const env = wrapTx(tx, 'unsigned', getNetwork(), label)
  return { json: JSON.stringify(env), txid: tx.txID, expiration: tx.raw_data.expiration, label }
}

/** Save a tx file (envelope JSON) through a save dialog. Undefined when cancelled. */
export async function saveTxFile(name: string, text: string): Promise<SavedFile | undefined> {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, '_')
  const r = await dialog.showSaveDialog({ defaultPath: safe, filters: [{ name: 'Transaction', extensions: ['json'] }] })
  if (r.canceled || !r.filePath) return undefined
  writeFileSync(r.filePath, text, { mode: 0o600 })
  return { path: r.filePath }
}

/** Pick a tx file. The content is only parsed and shown, never executed. */
export async function openTxFile(): Promise<{ path: string; text: string } | undefined> {
  const r = await dialog.showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Transaction', extensions: ['json', 'txt'] }] })
  if (r.canceled || !r.filePaths[0]) return undefined
  const buf = readFileSync(r.filePaths[0])
  if (buf.length > MAX_FILE_BYTES) throw new Error('File is too large for a transaction')
  return { path: r.filePaths[0], text: buf.toString('utf8') }
}
