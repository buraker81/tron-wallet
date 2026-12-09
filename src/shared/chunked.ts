/**
 * Long pure computations written as generators that `yield` between slices of work. `runSync` drains one in a single
 * go (tests, small inputs); the main process drives it with `runYielding`, letting the event loop run (window
 * messages, IPC) between slices so a 100k-row account never blocks it for more than a slice.
 */

export type Steps<T> = Generator<void, T, void>

export function runSync<T>(g: Steps<T>): T {
  for (;;) {
    const r = g.next()
    if (r.done) return r.value
  }
}

export async function runYielding<T>(g: Steps<T>, pause: () => Promise<void>): Promise<T> {
  for (;;) {
    const r = g.next()
    if (r.done) return r.value
    await pause()
  }
}

/** Stable sort (same result as Array.prototype.sort): sorted runs of `run` items, then pairwise stable merges. */
export function* sortStable<T>(items: readonly T[], cmp: (a: T, b: T) => number, run = 8192, slice = 8192): Steps<T[]> {
  if (items.length <= run) return [...items].sort(cmp)
  let runs: T[][] = []
  for (let i = 0; i < items.length; i += run) {
    runs.push(items.slice(i, i + run).sort(cmp))
    yield
  }
  while (runs.length > 1) {
    const next: T[][] = []
    for (let i = 0; i < runs.length; i += 2) {
      if (i + 1 === runs.length) {
        next.push(runs[i])
        continue
      }
      const a = runs[i]
      const b = runs[i + 1]
      const out = new Array<T>(a.length + b.length)
      let x = 0
      let y = 0
      let k = 0
      while (x < a.length && y < b.length) {
        // ties take the left run first: that is what keeps the sort stable
        out[k++] = cmp(b[y], a[x]) < 0 ? b[y++] : a[x++]
        if (k % slice === 0) yield
      }
      while (x < a.length) out[k++] = a[x++]
      while (y < b.length) out[k++] = b[y++]
      next.push(out)
      yield
    }
    runs = next
  }
  return runs[0]
}
