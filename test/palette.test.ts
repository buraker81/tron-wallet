import { describe, expect, it } from 'vitest'
import { filterCommands, moveIndex, type PaletteCommand } from '../src/shared/palette'

const cmds: PaletteCommand[] = [
  { id: 'tab:history', title: 'go to history', group: 'tab' },
  { id: 'tab:send-trx', title: 'go to send-trx', group: 'tab' },
  { id: 'theme', title: 'toggle theme', group: 'app', keywords: 'dark light' },
  { id: 'copy', title: 'copy address #1', group: 'address', keywords: 'TXyZjVcYurrbE43b2MfMtN34uA3tJL85zy' }
]

describe('filterCommands', () => {
  it('returns everything for an empty query', () => {
    expect(filterCommands(cmds, '  ')).toHaveLength(4)
  })
  it('requires every term, case-insensitive', () => {
    expect(filterCommands(cmds, 'GO hist').map((c) => c.id)).toEqual(['tab:history'])
    expect(filterCommands(cmds, 'go zzz')).toEqual([])
  })
  it('matches keywords', () => {
    expect(filterCommands(cmds, 'dark').map((c) => c.id)).toEqual(['theme'])
    expect(filterCommands(cmds, 'txyz').map((c) => c.id)).toEqual(['copy'])
    expect(filterCommands(cmds, 'send').map((c) => c.id)).toEqual(['tab:send-trx'])
  })
  it('word start beats mid-word', () => {
    const l: PaletteCommand[] = [
      { id: 'a', title: 'xxsend', group: 'g' },
      { id: 'b', title: 'a send', group: 'g' }
    ]
    expect(filterCommands(l, 'send')[0].id).toBe('b')
  })
})

describe('moveIndex', () => {
  it('wraps', () => {
    expect(moveIndex(0, -1, 3)).toBe(2)
    expect(moveIndex(2, 1, 3)).toBe(0)
    expect(moveIndex(0, 1, 0)).toBe(0)
  })
})
