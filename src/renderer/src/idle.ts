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

/**
 * `setInterval` that does not poll a hidden window (minimized, other desktop): a tick that falls in hidden time is
 * remembered and run once when the window is visible again. Returns a cancel function (ADR 0043).
 */
export function visibleInterval(fn: () => void, ms: number): () => void {
  let missed = false
  const t = setInterval(() => {
    if (document.hidden) missed = true
    else fn()
  }, ms)
  const onVisible = () => {
    if (!document.hidden && missed) {
      missed = false
      fn()
    }
  }
  document.addEventListener('visibilitychange', onVisible)
  return () => {
    clearInterval(t)
    document.removeEventListener('visibilitychange', onVisible)
  }
}
