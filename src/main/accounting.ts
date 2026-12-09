/**
 * Accounting export (ADR 0038): cached history + daily USD closes -> CSV with FIFO cost basis. Mainnet only.
 * Only token identifiers and dates reach the price sources (priceHistory.ts), never an address.
 * The renderer never supplies a path: the save dialog is opened here.
 */
import { BrowserWindow, dialog } from 'electron'
import { basename, dirname, extname, join } from 'node:path'
import { getNetwork } from './client'
import { historyAll } from './historyCache'
import { loadPrices } from './priceHistory'
import { writePrivate } from './files'
import { buildAccounting, neededDays, rowsCsv, summaryCsv, type AccountingResult } from '../shared/accounting'
import { dayStart } from '../shared/priceHistory'
import type { AccountingExportResult, AccountingPreview, AccountingRange } from '../shared/types'

async function compute(address: string, r: AccountingRange): Promise<{ result: AccountingResult; preview: AccountingPreview }> {
  const network = getNetwork()
  if (network !== 'mainnet') throw new Error('The accounting export needs mainnet: testnet tokens have no market value')
  const from = dayStart(r.from)
  const to = dayStart(r.to) + 86_400_000
  if (!(from < to)) throw new Error('The end of the range is before its start')
  const { items, complete } = await historyAll(address)
  const loaded = await loadPrices(neededDays(items, to))
  const result = buildAccounting(items, loaded.prices, { from, to })
  const warnings = [...loaded.warnings]
  if (!items.length) warnings.push('No cached history for this address: open the history tab and sync it first')
  else if (!complete) warnings.push('The history cache is not complete (older transactions not loaded): cost basis may be wrong. Use "load older" in the history tab')
  return {
    result,
    preview: {
      address,
      from: r.from,
      to: r.to,
      rows: result.rows.length,
      summary: result.summary,
      missingPrices: result.missingPrices,
      unknownGains: result.unknownGains,
      unmatchedAmount: result.unmatchedAmount,
      historyComplete: complete,
      warnings,
      requests: loaded.requests
    }
  }
}

export async function accountingPreview(address: string, range: AccountingRange): Promise<AccountingPreview> {
  return (await compute(address, range)).preview
}

/** Ask for a file name, write `<name>.csv` (transactions) and `<name>-summary.csv` next to it. */
export async function accountingExport(address: string, range: AccountingRange): Promise<AccountingExportResult | undefined> {
  const { result, preview } = await compute(address, range)
  if (!result.rows.length) throw new Error('There are no transactions in this range')
  const opts = {
    defaultPath: `tron-wallet-accounting-${range.from}-${range.to}.csv`,
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  }
  const win = BrowserWindow.getFocusedWindow()
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
  if (r.canceled || !r.filePath) return undefined
  const base = basename(r.filePath, extname(r.filePath))
  const path = join(dirname(r.filePath), `${base}.csv`)
  const summaryPath = join(dirname(r.filePath), `${base}-summary.csv`)
  writePrivate(path, rowsCsv(result.rows))
  writePrivate(summaryPath, summaryCsv(result.summary, new Date().toISOString()))
  return { path, summaryPath, rows: preview.rows }
}
