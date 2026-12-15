/**
 * Run `fn` over `items` with at most `size` calls in flight, started in order. After a failure or once `stopped()`
 * is true no new call starts; the calls in flight are awaited, then the first error is thrown.
 */
export async function runPool<T>(items: readonly T[], size: number, fn: (item: T) => Promise<void>, stopped: () => boolean = () => false): Promise<void> {
  let next = 0
  const errors: unknown[] = []
  const worker = async (): Promise<void> => {
    while (next < items.length && !errors.length && !stopped()) {
      try {
        await fn(items[next++])
      } catch (e) {
        errors.push(e)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker))
  if (errors.length) throw errors[0]
}

/** At most `size` calls at once over everything sharing the limiter; the others wait in order. */
export function limiter(size: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0
  const waiting: (() => void)[] = []
  return async (fn) => {
    if (active >= size) await new Promise<void>((r) => waiting.push(r))
    else active++
    try {
      return await fn()
    } finally {
      const next = waiting.shift()
      if (next) next() // hands its place over
      else active--
    }
  }
}
