import { useRef, useState } from 'react'
import type { Balances, PublicKey, TokenConfig } from '../../../../shared/types'
import type { ApprovalItem, FleetMember, RunResult, SweepMember } from '../../../../shared/fleet'

/** Sequential run state shared by distribute and sweep (ADR 0049): per-row results, stop, one approval per run. */
export function useRunner() {
  const [results, setResults] = useState<Record<string, RunResult>>({})
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string>()
  const stopRef = useRef(false)
  const set = (id: string, r: RunResult) => setResults((m) => ({ ...m, [id]: r }))

  /**
   * Ask main for one approval of `items` (a native dialog on mainnet, nothing on testnets), run `body`, then drop
   * what is left of the approval. Cancelling the dialog cancels the run.
   */
  const run = async (purpose: string, items: ApprovalItem[], body: () => Promise<void>) => {
    stopRef.current = false
    setError(undefined)
    setRunning(true)
    let approvalId = ''
    try {
      try {
        approvalId = (await window.api.approveTxSet({ purpose, items })).id
      } catch (e: any) {
        // too many outside recipients for one dialog: every tx asks on its own (the run still works)
        if (!/each transaction will ask/.test(e.message)) {
          setError(e.message)
          return
        }
      }
      await body()
    } finally {
      if (approvalId) window.api.revokeTxSet(approvalId).catch(() => {})
      setResults((m) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v.state === 'sending' ? { state: 'waiting' as const } : v])))
      setRunning(false)
    }
  }
  const reset = () => {
    setResults({})
    setError(undefined)
  }
  return { results, set, running, stopRef, run, reset, error, setError }
}

/**
 * Run a tx through `runTx` and keep the error text: runTx logs a thrown error and resolves to undefined, but a run's
 * table should say why a row failed (spending policy, cancelled dialog, node error).
 */
export async function runCaptured<T>(runTx: (fn: () => Promise<T>) => Promise<T | undefined>, fn: () => Promise<T>): Promise<{ res?: T; error?: string }> {
  let error: string | undefined
  const res = await runTx(() => fn().catch((e: Error) => {
    error = e.message
    throw e
  }))
  return { res, error: res ? undefined : (error ?? 'cancelled') }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Wait until a tx is in a block (receipt found) or the timeout passes. Resolves to the receipt result or undefined. */
export async function waitReceipt(txid: string, timeoutMs = 90_000): Promise<string | undefined> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    await sleep(3000)
    const r = await window.api.txReceipt(txid).catch(() => undefined)
    if (r?.found) return r.result ?? 'SUCCESS'
  }
  return undefined
}

/** Poll a fresh balance until `ok` holds or the timeout passes; returns the last balance read. */
export async function waitBalance(address: string, ok: (b: Balances) => boolean, timeoutMs = 30_000): Promise<Balances | undefined> {
  const end = Date.now() + timeoutMs
  let last: Balances | undefined
  for (;;) {
    last = await window.api.balances(address, true, 'high').catch(() => last)
    if ((last && ok(last)) || Date.now() >= end) return last
    await sleep(3000)
  }
}

export const tokenBalance = (b: Balances | undefined, id: string): number | null =>
  !b ? null : (b.tokens.find((t) => t.id === id)?.balance ?? 0)

export function fleetMember(k: PublicKey, b: Balances | undefined, tokenId: string | undefined): FleetMember {
  return {
    id: k.id,
    address: k.address,
    label: k.label,
    canSign: k.canSign,
    activated: b ? b.activated : null,
    trx: b ? b.trx : null,
    token: tokenId ? tokenBalance(b, tokenId) : null
  }
}

export function sweepMember(k: PublicKey, b: Balances | undefined, tokens: TokenConfig[]): SweepMember {
  return {
    id: k.id,
    address: k.address,
    label: k.label,
    canSign: k.canSign,
    activated: b ? b.activated : null,
    trx: b ? b.trx : null,
    tokens: tokens.map((t) => ({ id: t.id, symbol: t.symbol, decimals: t.decimals, balance: tokenBalance(b, t.id) })),
    bandwidthLeft: b ? Math.max(0, b.bandwidth.limit - b.bandwidth.used) : null
  }
}

export function downloadCsv(name: string, text: string): void {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

/** 20261211-1054 (UTC), for file names */
export const stamp = () => new Date().toISOString().slice(0, 16).replace(/-/g, '').replace('T', '-').replace(':', '')
