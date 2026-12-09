/**
 * Runs `fn` once the renderer is idle (after the first paint and the work queued behind it), at the latest after
 * `timeout` ms. Used for startup requests the first screen doesn't need (prices, reminders, node check, inbox badge,
 * label settings), so balances and the tab bar get the main process and the rate-limit queue first (W42, ADR 0039).
 * Returns a cancel function, so it fits `useEffect(() => whenIdle(...), deps)`.
 */
export function whenIdle(fn: () => void, timeout = 1000): () => void {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(fn, { timeout })
    return () => window.cancelIdleCallback(id)
  }
  const id = setTimeout(fn, 50)
  return () => clearTimeout(id)
}
