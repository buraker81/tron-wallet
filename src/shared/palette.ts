/** Command palette matching (pure). Every whitespace separated term must occur in the title or keywords. */
export interface PaletteCommand {
  id: string
  title: string
  group: string
  /** extra words that match but are not shown (full addresses, aliases) */
  keywords?: string
  /** right-aligned hint, e.g. a shortcut or a short address */
  hint?: string
}

/** Matching commands, best first: a hit earlier in the title ranks higher, ties keep the original order. */
export function filterCommands<T extends PaletteCommand>(cmds: T[], query: string): T[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return cmds
  const scored: { c: T; score: number; order: number }[] = []
  cmds.forEach((c, order) => {
    const title = c.title.toLowerCase()
    const hay = `${title} ${c.group.toLowerCase()} ${(c.keywords ?? '').toLowerCase()}`
    let score = 0
    for (const t of terms) {
      if (!hay.includes(t)) return
      const at = title.indexOf(t)
      // title hits beat keyword hits; word starts beat the middle of a word
      score += at < 0 ? 1000 : at + (at === 0 || title[at - 1] === ' ' ? 0 : 50)
    }
    scored.push({ c, score, order })
  })
  return scored.sort((a, b) => a.score - b.score || a.order - b.order).map((x) => x.c)
}

/** Next index in a list of `n` items for an arrow key, wrapping around. */
export const moveIndex = (cur: number, delta: 1 | -1, n: number): number => (n === 0 ? 0 : (cur + delta + n) % n)
