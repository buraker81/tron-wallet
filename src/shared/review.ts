/** Amount rules for the pre-sign review screen (pure). Recipient rules live in sendSafety.ts. */
import type { SafetyFinding } from './types'

/**
 * Findings about an amount against the sender's balance. `amount` and `balance` are display numbers of the same
 * asset (balance null = unknown, no finding).
 */
export function assessAmount(amount: number, balance: number | null, symbol: string): SafetyFinding[] {
  if (balance === null || !(amount > 0)) return []
  if (amount > balance) {
    return [{ rule: 'amount', severity: 'high', message: `amount is above the balance (${balance} ${symbol}): the tx will fail`, needsConfirm: false }]
  }
  if (balance > 0 && amount / balance >= 0.9) {
    return [{ rule: 'amount', severity: 'medium', message: `sends ${Math.round((amount / balance) * 100)}% of the ${symbol} balance`, needsConfirm: false }]
  }
  return []
}
