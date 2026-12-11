import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ROW_GROUP, ROW_KEY, SORTS, arrangeRows, rowOffsets, scrollToRow, visibleWindow,
  type AccountSort, type Row
} from '../../../shared/accountList'
import type { Balances, PublicKey } from '../../../shared/types'
import { fmt, short } from '../ui'
import { Modal } from './Vault'

/** ADR 0046: searchable, sortable, grouped, keyboard-driven and virtualised list of the wallet's addresses. */

const LS_SORT = 'acct-sort'
const LS_ZERO = 'acct-hide-zero'
const LS_COLLAPSED = 'acct-collapsed'

const COLLAPSE_EVENT = 'acct-collapse'

/** Collapse a group in the sidebar (new address groups start collapsed, ADR 0049). */
export function collapseGroup(name: string): void {
  const cur = new Set(readJson<string[]>(LS_COLLAPSED, []))
  cur.add(name)
  localStorage.setItem(LS_COLLAPSED, JSON.stringify([...cur]))
  window.dispatchEvent(new CustomEvent(COLLAPSE_EVENT, { detail: name }))
}

const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key)
    return v === null ? fallback : (JSON.parse(v) as T)
  } catch {
    return fallback
  }
}

/** Non-zero token balances for the compact line: at most two, built-in USDT first. */
const sidebarTokens = (b: Balances) => (b.tokens ?? []).filter((x) => x.balance).slice(0, 2)

const rowId = (r: Row): string => (r.type === 'group' ? `g:${r.group}` : `k:${r.key.id}`)

export function AccountList({ keys, balances, balanceErrors, selectedId, onSelect, flash, copied, onCopy, onManageGroups }: {
  keys: PublicKey[]
  balances: Record<string, Balances>
  balanceErrors: Record<string, string>
  selectedId?: number
  onSelect: (id: number) => void
  flash: Set<string>
  copied?: string
  onCopy: (address: string) => void
  onManageGroups: () => void
}) {
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<AccountSort>(() => {
    const s = readJson<string>(LS_SORT, 'default')
    return (SORTS as string[]).includes(s) ? (s as AccountSort) : 'default'
  })
  const [hideZero, setHideZero] = useState<boolean>(() => readJson<boolean>(LS_ZERO, false) === true)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readJson<string[]>(LS_COLLAPSED, [])))
  const [cursor, setCursor] = useState<string>()
  const [scrollTop, setScrollTop] = useState(0)
  const [viewport, setViewport] = useState(400)
  const scroller = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  /** row id that should get DOM focus as soon as it is mounted (the virtual window may not contain it yet) */
  const focusPending = useRef<string | null>(null)
  /** the selection came from this list: its row is already in view, do not scroll back to it later */
  const ownSelect = useRef(false)

  useEffect(() => localStorage.setItem(LS_SORT, JSON.stringify(sort)), [sort])
  useEffect(() => localStorage.setItem(LS_ZERO, JSON.stringify(hideZero)), [hideZero])
  useEffect(() => localStorage.setItem(LS_COLLAPSED, JSON.stringify([...collapsed])), [collapsed])
  useEffect(() => {
    const on = (e: Event) => setCollapsed((c) => new Set(c).add(String((e as CustomEvent).detail)))
    window.addEventListener(COLLAPSE_EVENT, on)
    return () => window.removeEventListener(COLLAPSE_EVENT, on)
  }, [])

  const arranged = useMemo(
    () => arrangeRows(keys, balances, { query, sort, hideZero, collapsed, selectedId }),
    [keys, balances, query, sort, hideZero, collapsed, selectedId]
  )
  const { rows } = arranged
  const offsets = useMemo(() => rowOffsets(rows), [rows])
  const total = offsets[rows.length]
  const { start, end } = visibleWindow(offsets, scrollTop, viewport)

  const selectedIdx = rows.findIndex((r) => r.type === 'key' && r.key.id === selectedId)
  let cursorIdx = cursor === undefined ? -1 : rows.findIndex((r) => rowId(r) === cursor)
  if (cursorIdx < 0) cursorIdx = selectedIdx >= 0 ? selectedIdx : 0
  const tabStop = Math.min(Math.max(cursorIdx, start), Math.max(start, end - 1)) // always a mounted row
  // viewport height of the scroll area
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    setViewport(el.clientHeight || 400)
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setViewport(el.clientHeight || 400))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const scrollTo = (top: number) => {
    const el = scroller.current
    if (!el) return
    el.scrollTop = top
    setScrollTop(top)
  }
  const reveal = (i: number) => {
    if (i < 0 || i >= rows.length) return
    const el = scroller.current
    const cur = el ? el.scrollTop : scrollTop
    const next = scrollToRow(offsets, i, cur, el?.clientHeight || viewport)
    if (next !== cur) scrollTo(next)
  }

  // a search starts from the top; an external selection change (palette, live hit) scrolls its row into view
  useEffect(() => scrollTo(0), [query])
  useEffect(() => {
    if (ownSelect.current) ownSelect.current = false
    else if (selectedIdx >= 0) reveal(selectedIdx)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  // move DOM focus to the target row once it is mounted; retried on every render and for a few frames
  const tryFocus = () => {
    const id = focusPending.current
    if (!id) return
    const el = scroller.current?.querySelector<HTMLElement>(`[data-rowkey="${CSS.escape(id)}"]`)
    if (!el) return
    el.focus({ preventScroll: true })
    if (document.activeElement === el) focusPending.current = null
  }
  useEffect(tryFocus)

  // `/` focuses the search box (not while typing somewhere, not behind a modal)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      const t = e.target as HTMLElement | null
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return
      if (document.querySelector('.modal-backdrop')) return
      e.preventDefault()
      search.current?.focus()
      search.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const select = (id: number) => {
    ownSelect.current = id !== selectedId
    onSelect(id)
  }

  const toggle = (group: string) =>
    setCollapsed((c) => {
      const n = new Set(c)
      if (!n.delete(group)) n.add(group)
      return n
    })

  const moveTo = (i: number) => {
    const j = Math.min(rows.length - 1, Math.max(0, i))
    if (!rows[j]) return
    setCursor(rowId(rows[j]))
    focusPending.current = rowId(rows[j])
    reveal(j)
    let frames = 0
    const tick = () => {
      if (!focusPending.current || frames++ > 20) return
      tryFocus()
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  }

  const onListKey = (e: React.KeyboardEvent<HTMLUListElement>) => {
    const el = e.target as HTMLElement
    if (!el.dataset.rowkey) return // keys on the copy button etc. keep their own meaning
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight || viewport) / ROW_KEY) - 1)
    const i = rows.findIndex((r) => rowId(r) === el.dataset.rowkey)
    if (i < 0) return
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1, PageDown: i + page, PageUp: i - page }[e.key]
    if (to !== undefined) {
      e.preventDefault()
      moveTo(to)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const r = rows[i]
      if (r.type === 'group') toggle(r.group)
      else select(r.key.id)
    }
  }

  const filtered = arranged.shown !== arranged.total
  const renderRow = (r: Row, i: number) => {
    const id = rowId(r)
    const isCursor = i === tabStop
    if (r.type === 'group') {
      return (
        <li key={id} className="group-row" style={{ height: ROW_GROUP }}>
          <button
            data-rowkey={id}
            tabIndex={isCursor ? 0 : -1}
            aria-expanded={!r.collapsed}
            onClick={() => (setCursor(id), toggle(r.group))}
          >
            <span className="group-caret" aria-hidden="true">{r.collapsed ? '+' : '-'}</span>
            <span className="group-name">{r.group || 'ungrouped'}</span>
            <span className="muted">{r.shown === r.count ? r.count : `${r.shown}/${r.count}`}</span>
            <span className="group-total" title="TRX of the signable addresses in this group (watch-only is not counted)">{fmt(r.totalTrx, 0)} trx</span>
          </button>
        </li>
      )
    }
    const k = r.key
    const b = balances[k.address]
    return (
      <li
        key={id}
        data-rowkey={id}
        className={`${k.id === selectedId ? 'sel' : ''} ${flash.has(k.address) ? 'flash' : ''}`}
        style={{ height: ROW_KEY }}
        tabIndex={isCursor ? 0 : -1}
        aria-current={k.id === selectedId ? 'true' : undefined}
        aria-label={`address ${k.id}${k.label ? ` ${k.label}` : ''}${k.canSign ? '' : ' watch-only'}`}
        onClick={() => (setCursor(id), select(k.id))}
      >
        <div className="addr-line">
          <span className="addr-id">{String(k.id).padStart(2, '0')}</span>
          <span>{short(k.address)}</span>
          <span className={`src src-${k.source}`}>{k.source === 'file' ? 'file' : k.source}</span>
          <button
            className="copy"
            tabIndex={isCursor ? 0 : -1}
            aria-label={`copy address ${k.id}`}
            onClick={(e) => {
              e.stopPropagation()
              onCopy(k.address)
            }}
          >
            {copied === k.address ? 'copied' : 'copy'}
          </button>
        </div>
        <div className="addr-label">{k.label}</div>
        <div className="addr-bal">
          {b ? (
            <>
              {fmt(b.trx, 2)} trx
              {sidebarTokens(b).map((x) => (
                <span key={x.id}> · {fmt(x.balance!, 2)} {x.symbol.toLowerCase()}</span>
              ))}
              {!b.activated && <> · inactive</>}
            </>
          ) : balanceErrors[k.address] ? (
            <span className="error" title={balanceErrors[k.address]}>
              failed to load
            </span>
          ) : (
            '…'
          )}
        </div>
      </li>
    )
  }

  return (
    <>
      {keys.length > 1 && (
        <div className="acct-tools">
          <input
            ref={search}
            type="text"
            className="acct-search"
            aria-label="search addresses"
            aria-keyshortcuts="/"
            placeholder="search ( / )"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (query) setQuery('')
                else search.current?.blur()
              } else if (e.key === 'ArrowDown' && rows.length) {
                e.preventDefault()
                moveTo(selectedIdx >= 0 ? selectedIdx : 0)
              }
            }}
          />
          <div className="acct-opts">
            <select aria-label="sort addresses" title="sort order" value={sort} onChange={(e) => setSort(e.target.value as AccountSort)}>
              <option value="default">default</option>
              <option value="balance">balance</option>
              <option value="label">label</option>
            </select>
            <label className="inline" title="Hide addresses whose loaded balances are all zero (the selected one stays)">
              <input type="checkbox" checked={hideZero} onChange={(e) => setHideZero(e.target.checked)} />
              hide zero
            </label>
            <button className="ghost" onClick={onManageGroups} aria-label="manage groups" title="Rename or delete groups">
              groups
            </button>
          </div>
          <div className="acct-count muted" role="status">
            {filtered ? `showing ${arranged.shown} of ${arranged.total}` : ''}
          </div>
        </div>
      )}
      <div
        className="addr-scroll"
        ref={scroller}
        onScroll={(e) => {
          const t = e.currentTarget.scrollTop
          if (rows.length > 60) setScrollTop(t)
        }}
      >
        {rows.length === 0 && keys.length > 0 && <div className="muted pad">no address matches</div>}
        <ul
          className="addr-list"
          aria-label="addresses"
          onKeyDown={onListKey}
          style={rows.length > 60 ? { paddingTop: offsets[start], paddingBottom: total - offsets[end] } : undefined}
        >
          {rows.slice(start, end).map((r, j) => renderRow(r, start + j))}
        </ul>
      </div>
    </>
  )
}

/** Rename / delete dialog for groups (ADR 0046). Deleting a group only ungroups its addresses. */
export function GroupsModal({ keys, onClose }: { keys: PublicKey[]; onClose: () => void }) {
  const counts = new Map<string, number>()
  for (const k of keys) if (k.group) counts.set(k.group, (counts.get(k.group) ?? 0) + 1)
  const groups = [...counts.keys()].sort((a, b) => a.localeCompare(b))
  const [names, setNames] = useState<Record<string, string>>({})
  const [err, setErr] = useState<string>()
  const run = async (f: () => Promise<void>) => {
    setErr(undefined)
    try {
      await f()
    } catch (e: any) {
      setErr(e.message)
    }
  }
  return (
    <Modal title="groups" onClose={onClose}>
      <div className="form">
        <p className="muted">Groups are labels only. Assign an address to a group from its header (group). Deleting a group never removes addresses.</p>
        {groups.length === 0 && <p className="muted">no groups yet</p>}
        {groups.map((g) => (
          <form
            key={g}
            className="row"
            onSubmit={(e) => {
              e.preventDefault()
              const to = (names[g] ?? g).trim()
              if (to && to !== g) run(() => window.api.renameGroup(g, to).then(() => setNames(({ [g]: _x, ...rest }) => rest)))
            }}
          >
            <input aria-label={`name of group ${g}`} value={names[g] ?? g} maxLength={40} onChange={(e) => setNames({ ...names, [g]: e.target.value })} />
            <span className="muted">{counts.get(g)}</span>
            <button className="link" disabled={!(names[g] ?? g).trim() || (names[g] ?? g).trim() === g}>rename</button>
            <button type="button" className="link danger-link" onClick={() => run(() => window.api.deleteGroup(g))}>
              delete
            </button>
          </form>
        ))}
        {err && <div className="error">{err}</div>}
        <div className="actions">
          <button onClick={onClose}>close</button>
        </div>
      </div>
    </Modal>
  )
}
