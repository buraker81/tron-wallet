import { BrowserWindow, dialog } from 'electron'
import { confirmInfo } from './confirmSummary'
import type { NetworkId } from '../shared/types'

/**
 * Native confirmation before signing a value-moving tx on mainnet. It runs in the main process on the tx main built,
 * so a compromised renderer cannot sign silently. Testnets and non-gated contract types pass straight through.
 */
export async function confirmSigning(tx: any, network: NetworkId): Promise<void> {
  const info = confirmInfo(tx, network)
  if (!info) return
  const opts = {
    type: 'warning' as const,
    title: 'Confirm transaction',
    message: info.title,
    detail: info.lines.join('\n'),
    buttons: ['Cancel', 'Sign'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const win = BrowserWindow.getFocusedWindow()
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  if (r.response !== 1) throw new Error('Cancelled in the confirmation dialog')
}

/** Native confirmation for a spending-policy "confirm above" rule (W32). Runs on every network. */
export async function confirmPolicy(reasons: string[]): Promise<void> {
  const opts = {
    type: 'warning' as const,
    title: 'Spending policy',
    message: 'This transaction needs your confirmation',
    detail: reasons.join('\n'),
    buttons: ['Cancel', 'Confirm'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const win = BrowserWindow.getFocusedWindow()
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  if (r.response !== 1) throw new Error('Cancelled in the spending policy dialog')
}
