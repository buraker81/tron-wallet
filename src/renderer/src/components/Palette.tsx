import { useEffect, useMemo, useRef, useState } from 'react'
import { filterCommands, moveIndex, type PaletteCommand } from '../../../shared/palette'

export interface RunnableCommand extends PaletteCommand {
  run: () => void
}

/** Cmd/Ctrl+K command palette: type to filter, arrows move, enter runs, esc closes. */
export function Palette({
  commands,
  dynamic,
  onClose
}: {
  commands: RunnableCommand[]
  /** commands that depend on what was typed (e.g. a pasted txid); shown first, not filtered */
  dynamic?: (query: string) => RunnableCommand[]
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const shown = useMemo(() => [...(dynamic?.(query.trim()) ?? []), ...filterCommands(commands, query)], [commands, dynamic, query])
  const at = Math.min(index, Math.max(0, shown.length - 1))

  useEffect(() => setIndex(0), [query])
  useEffect(() => {
    listRef.current?.querySelector('.on')?.scrollIntoView({ block: 'nearest' })
  }, [at, shown])

  const run = (c?: RunnableCommand) => {
    if (!c) return
    onClose()
    c.run()
  }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setIndex(moveIndex(at, 1, shown.length))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setIndex(moveIndex(at, -1, shown.length))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      run(shown[at])
    } else if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    }
  }

  return (
    <div className="modal-backdrop palette-backdrop" onClick={onClose}>
      <div className="modal palette" role="dialog" aria-modal="true" aria-label="command palette" onClick={(e) => e.stopPropagation()} onKeyDown={onKey}>
        <input
          autoFocus
          className="palette-input"
          role="combobox"
          aria-label="command"
          aria-expanded="true"
          aria-controls="palette-list"
          aria-autocomplete="list"
          aria-activedescendant={shown.length ? `palette-opt-${at}` : undefined}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="type a command: go to history, select #2, toggle theme…"
          spellCheck={false}
        />
        <div className="palette-list" id="palette-list" ref={listRef} role="listbox" aria-label="commands" tabIndex={-1} onMouseDown={(e) => e.preventDefault()}>
          {shown.length === 0 && <div className="muted pad" role="status">no command matches</div>}
          {shown.map((c, i) => (
            <div
              key={c.id}
              id={`palette-opt-${i}`}
              role="option"
              aria-selected={i === at}
              className={`palette-item ${i === at ? 'on' : ''}`}
              onMouseMove={() => setIndex(i)}
              onClick={() => run(c)}
            >
              <span className="palette-group">{c.group}</span>
              <span className="palette-title">{c.title}</span>
              {c.hint && <span className="muted palette-hint">{c.hint}</span>}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
