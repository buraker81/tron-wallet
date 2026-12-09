// History → CSV (accounting export). Pure; one row per history item, amounts signed relative to the address.
import type { HistoryItem } from './types'
import { FEE_PARTS } from './txtypes'
import { csvCell as cell } from './csvGuard'

export const CSV_HEADER = [
  'time_utc',
  'txid',
  'type',
  'kind',
  'direction',
  'counterparty',
  'counterparty_label',
  'amount',
  'unit',
  'token',
  'result',
  'fee_trx',
  'fee_paid_by',
  ...FEE_PARTS.map((p) => `fee_${p.key}`),
  'energy',
  'bandwidth',
  'note',
  'flags'
]

/** One CSV line (no newline) of a history item. */
export function historyCsvLine(x: HistoryItem, labels: Map<string, string>, flags: Map<string, string[]>): string {
  const amount = x.value === undefined ? '' : x.sign < 0 ? -x.value : x.value
  return [
    new Date(x.time).toISOString(),
    x.txid,
    x.type,
    x.kind,
    x.direction,
    x.counterparty,
    x.counterparty ? labels.get(x.counterparty) : '',
    amount,
    x.unit,
    x.tokenContract,
    x.result,
    x.feeTrx || '',
    x.feeTrx ? (x.paidByMe ? 'me' : 'sender') : '',
    ...FEE_PARTS.map((p) => x.fees[p.key] || ''),
    x.energy || '',
    x.bandwidth || '',
    x.note,
    (flags.get(x.txid) ?? []).join(' ')
  ]
    .map(cell)
    .join(',')
}

export function historyCsv(
  items: HistoryItem[],
  labels: Map<string, string> = new Map(),
  flags: Map<string, string[]> = new Map()
): string {
  const lines = [CSV_HEADER.join(',')]
  for (const x of items) lines.push(historyCsvLine(x, labels, flags))
  return lines.join('\n') + '\n'
}
