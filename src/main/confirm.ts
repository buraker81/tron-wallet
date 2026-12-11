import { BrowserWindow, dialog } from 'electron'
import { confirmInfo } from './confirmSummary'
import { consumeApproval, prepareApproval, storeApproval } from './txApproval'
import { signableKeys } from './key'
import { tokensFor } from './tokens'
import { getNetwork } from './client'
import type { NetworkId, TxApprovalRequest, TxApprovalResult } from '../shared/types'

/**
 * Native confirmation before signing a value-moving tx on mainnet. It runs in the main process on the tx main built,
 * so a compromised renderer cannot sign silently. Testnets and non-gated contract types pass straight through.
 */
export async function confirmSigning(tx: any, network: NetworkId): Promise<void> {
  const info = confirmInfo(tx, network)
  if (!info) return
  // covered by a run the user approved once in a native dialog (ADR 0049)
  if (consumeApproval(tx, { network, tokens: tokensFor(network), now: Date.now() })) return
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

/**
 * One native approval for a set of transfers (ADR 0049). Testnets have no per-tx dialog, so nothing is asked or kept
 * there. Throws when the set is refused (validation) or cancelled.
 */
export async function approveTxSet(req: TxApprovalRequest): Promise<TxApprovalResult> {
  const network = getNetwork()
  if (network !== 'mainnet') return { id: '', prompted: false, expiresAt: 0 }
  const ctx = { network, own: signableKeys(), tokens: tokensFor(network), now: Date.now() }
  const p = prepareApproval(req, ctx)
  const opts = {
    type: 'warning' as const,
    title: 'Confirm transactions',
    message: p.title,
    detail: p.lines.join('\n'),
    buttons: ['Cancel', 'Approve all'],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  }
  const win = BrowserWindow.getFocusedWindow()
  const r = win ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts)
  if (r.response !== 1) throw new Error('Cancelled in the confirmation dialog')
  return { ...storeApproval(p, { network, now: Date.now() }), prompted: true }
}
