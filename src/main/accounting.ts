/**
 * Accounting export (ADR 0038): cached history + daily USD closes -> CSV with FIFO cost basis. Mainnet only.
 * Only token identifiers and dates reach the price sources (priceHistory.ts), never an address.
 * The renderer never supplies a path: the save dialog is opened here.
 */
import { BrowserWindow, dialog } from 'electron'
import { basename, dirname, extname, join } from 'node:path'
import { getNetwork } from './client'
import { accountingBuild, accountingNeeds } from './historyCache'
import { loadPrices } from './priceHistory'
import { writePrivate } from './files'
import { dayStart } from '../shared/priceHistory'
import type { AccountingExportResult, AccountingPreview, AccountingRange } from '../shared/types'

/**
 * ADR 0047: the history items stay in the history engine process; it reports which prices it needs, this process
 * loads them (price sources, no address), the engine builds the rows and returns counts, summary and, for an export,
 * the CSV texts.
 */
async function compute(address: string, r: AccountingRange, csv: boolean): Promise<{ result: Awaited<ReturnType<typeof accountingBuild>>; preview: AccountingPreview }> {
  const network = getNetwork()
  if (network !== 'mainnet') throw new Error('The accounting export needs mainnet: testnet tokens have no market value')
  const from = dayStart(r.from)
  const to = dayStart(r.to) + 86_400_000
  if (!(from < to)) throw new Error('The end of the range is before its start')
  const { needed, count, complete } = await accountingNeeds(address, to)
  const loaded = await loadPrices(new Map(needed))
  const result = await accountingBuild(address, loaded.prices, { from, to }, csv ? new Date().toISOString() : undefined)
  const warnings = [...loaded.warnings]
  if (!count) warnings.push('No cached history for this address: open the history tab and sync it first')
  else if (!complete) warnings.push('The history cache is not complete (older transactions not loaded): cost basis may be wrong. Use "load older" in the history tab')
  return {
    result,
    preview: {
      address,
      from: r.from,
      to: r.to,
      rows: result.rows,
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
  return (await compute(address, range, false)).preview
}

/** Ask for a file name, write `<name>.csv` (transactions) and `<name>-summary.csv` next to it. */
export async function accountingExport(address: string, range: AccountingRange): Promise<AccountingExportResult | undefined> {
  const { result, preview } = await compute(address, range, true)
  if (!result.rows) throw new Error('There are no transactions in this range')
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
  writePrivate(path, result.csv!.rows)
  writePrivate(summaryPath, result.csv!.summary)
  return { path, summaryPath, rows: preview.rows }
}
