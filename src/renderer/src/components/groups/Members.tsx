import { useEffect, useMemo, useState } from 'react'
import type { Balances, PublicKey, TokenConfig } from '../../../../shared/types'
import { fileSafe, memberCsvColumns, membersCsv, numberedLabels } from '../../../../shared/fleet'
import { Actions, Addr, Field, fmt } from '../../ui'
import { downloadCsv, stamp, tokenBalance } from './runner'
import { collapseGroup } from '../AccountList'

interface Props {
  group: string
  members: PublicKey[]
  groupNames: string[]
  tokens: TokenConfig[]
  balances: Record<string, Balances>
  onSelect: (id: number) => void
  onRefresh: (addresses: string[]) => void
  /** after a move the group may be gone or renamed */
  onMoved: (group: string) => void
  /** every address that is in some group (the "all groups" export) */
  allGrouped: PublicKey[]
  network: string
}

const LS_CSV_COLS = 'fleet-csv-cols'
type CsvScope = 'group' | 'selected' | 'shown' | 'all'

/** ADR 0049: the members of a group, with names, balances, selection, move and relabel. */
export function Members({ group, members, groupNames, tokens, balances, onSelect, onRefresh, onMoved, allGrouped, network }: Props) {
  const [sel, setSel] = useState<Set<number>>(new Set())
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<number>()
  const [label, setLabel] = useState('')
  const [target, setTarget] = useState('')
  const [prefix, setPrefix] = useState(group)
  const [mode, setMode] = useState<'move' | 'relabel' | 'export'>()
  const [err, setErr] = useState<string>()
  const [working, setWorking] = useState(false)

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? members.filter((k) => `${k.label ?? ''} ${k.address} #${k.id}`.toLowerCase().includes(q)) : members
  }, [members, query])
  // token columns: listed tokens some member holds, plus the built-in one
  const cols = tokens.filter((t) => t.builtin || members.some((m) => (tokenBalance(balances[m.address], t.id) ?? 0) > 0))
  const loaded = members.filter((m) => balances[m.address])
  const sumTrx = loaded.reduce((s, m) => s + balances[m.address].trx, 0)
  const picked = members.filter((m) => sel.has(m.id))
  const allShown = shown.length > 0 && shown.every((m) => sel.has(m.id))
  const vaultMembers = (list: PublicKey[]) => list.filter((m) => m.source !== 'file')

  // CSV export (column picker); the choice of columns is remembered, the row scope is not
  const csvColumns = useMemo(() => memberCsvColumns(tokens), [tokens])
  const [csvCols, setCsvCols] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_CSV_COLS) ?? 'null')
      if (Array.isArray(saved) && saved.length) return saved.filter((x) => typeof x === 'string')
    } catch { /* default below */ }
    return csvColumns.filter((c) => c.default).map((c) => c.id)
  })
  const pickedCols = csvColumns.filter((c) => csvCols.includes(c.id))
  const [scope, setScope] = useState<CsvScope>('group')
  const [seedNames, setSeedNames] = useState<Record<string, string>>({})
  useEffect(() => {
    if (mode !== 'export') return
    // seed names only when the vault is open; otherwise the seed id is written
    window.api.listMnemonics().then((l) => setSeedNames(Object.fromEntries(l.map((m) => [m.id, m.name]))), () => {})
  }, [mode])
  const scopeRows: Record<CsvScope, PublicKey[]> = { group: members, selected: picked, shown, all: allGrouped }
  const csvRows = scopeRows[scope]
  const csvUnloaded = csvRows.filter((m) => !balances[m.address])
  const toggleCol = (id: string) => {
    const next = csvCols.includes(id) ? csvCols.filter((c) => c !== id) : [...csvCols, id]
    setCsvCols(next)
    localStorage.setItem(LS_CSV_COLS, JSON.stringify(next))
  }
  const exportCsv = () => {
    setErr(undefined)
    try {
      const text = membersCsv(csvRows.map((k) => ({ key: k, balance: balances[k.address], seedName: k.hd && seedNames[k.hd.mnemonicId] })), csvCols, tokens)
      downloadCsv(`${scope === 'all' ? 'all-groups' : `group-${fileSafe(group)}`}-${network}-${stamp()}.csv`, text)
      setMode(undefined)
    } catch (e: any) {
      setErr(e.message)
    }
  }

  const act = async (fn: () => Promise<void>) => {
    setErr(undefined)
    setWorking(true)
    try {
      await fn()
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setWorking(false)
    }
  }
  const saveLabel = (id: number) => act(async () => {
    await window.api.renameKey(id, label)
    setEditing(undefined)
  })
  const move = () => act(async () => {
    await window.api.setKeysGroup([...sel], target)
    const t = target.trim().replace(/ +/g, ' ')
    if (t && !groupNames.includes(t)) collapseGroup(t) // a new group starts collapsed in the sidebar, like created ones
    setSel(new Set())
    setMode(undefined)
    onMoved(picked.length === members.length ? target.trim() : group)
  })
  const relabel = () => act(async () => {
    const list = vaultMembers(picked.length ? picked : members)
    const names = numberedLabels(prefix, list.length)
    await window.api.renameKeys(list.map((m, i) => ({ id: m.id, label: names[i] })))
    setMode(undefined)
  })

  return (
    <div className="form fleet">
      <div className="row center">
        <input aria-label="filter members" className="w-l" placeholder="filter by name, address or #id" value={query} onChange={(e) => setQuery(e.target.value)} />
        <span className="muted small">
          {members.length} addresses · {fmt(sumTrx, 2)} trx
          {cols.map((t) => ` · ${fmt(loaded.reduce((s, m) => s + (tokenBalance(balances[m.address], t.id) ?? 0), 0), 2)} ${t.symbol}`).join('')}
          {loaded.length < members.length && ` · ${members.length - loaded.length} loading`}
        </span>
        <span className="spacer" />
        <button onClick={() => onRefresh(members.map((m) => m.address))}>refresh balances</button>
      </div>

      <div className="row center">
        <span className="muted small">{sel.size ? `${sel.size} selected` : 'select addresses to move them'}</span>
        <button disabled={!sel.size || working} onClick={() => (setMode('move'), setTarget(''))}>move to group…</button>
        <button disabled={working} onClick={() => (setMode('relabel'), setPrefix(group))}>
          {sel.size ? `rename ${sel.size}…` : 'rename all…'}
        </button>
        <span className="spacer" />
        <button disabled={working} onClick={() => (setMode(mode === 'export' ? undefined : 'export'), setScope(sel.size ? 'selected' : 'group'))}>
          export csv…
        </button>
      </div>
      {mode === 'export' && (
        <form className="fleet-export" onSubmit={(e) => (e.preventDefault(), exportCsv())}>
          <fieldset className="plain">
            <legend>columns</legend>
            <div className="fleet-cols">
              {csvColumns.map((c) => (
                <label key={c.id} className="inline">
                  <input type="checkbox" checked={csvCols.includes(c.id)} onChange={() => toggleCol(c.id)} />
                  {c.label}
                </label>
              ))}
            </div>
            <div className="row center">
              <button type="button" className="link small" onClick={() => (setCsvCols(csvColumns.map((c) => c.id)), localStorage.setItem(LS_CSV_COLS, JSON.stringify(csvColumns.map((c) => c.id))))}>all</button>
              <button type="button" className="link small" onClick={() => (setCsvCols(csvColumns.filter((c) => c.default).map((c) => c.id)), localStorage.removeItem(LS_CSV_COLS))}>default</button>
            </div>
          </fieldset>
          <fieldset className="plain">
            <legend>rows</legend>
            <div className="row center">
              {([
                ['group', `this group (${members.length})`, false],
                ['selected', `selected (${picked.length})`, !picked.length],
                ['shown', `matching the filter (${shown.length})`, !query.trim()],
                ['all', `all groups (${allGrouped.length})`, false]
              ] as [CsvScope, string, boolean][]).map(([v, text, disabled]) => (
                <label key={v} className="inline">
                  <input type="radio" name="csv-scope" checked={scope === v} disabled={disabled} onChange={() => setScope(v)} />
                  {text}
                </label>
              ))}
            </div>
          </fieldset>
          <span className="muted small">
            {pickedCols.length ? pickedCols.map((c) => c.label).join(', ') : 'no column picked'} · {network} balances · no private keys or seed phrases
          </span>
          {csvUnloaded.length > 0 && pickedCols.some((c) => !['name', 'address', 'group', 'id', 'type', 'seed', 'index', 'path'].includes(c.id)) && (
            <span className="warn small">
              {csvUnloaded.length} balance{csvUnloaded.length === 1 ? '' : 's'} not loaded: those cells stay empty.{' '}
              <button type="button" className="link" onClick={() => onRefresh(csvUnloaded.map((m) => m.address))}>load them</button>
            </span>
          )}
          <Actions align="start">
            <button type="button" className="ghost" onClick={() => setMode(undefined)}>cancel</button>
            <button className="primary" disabled={!pickedCols.length || !csvRows.length}>download {csvRows.length} rows</button>
          </Actions>
        </form>
      )}
      {mode === 'move' && (
        <form className="row" onSubmit={(e) => (e.preventDefault(), move())}>
          <Field label={`move ${sel.size} to group (empty = no group)`}>
            <input autoFocus list="fleet-groups" maxLength={40} value={target} onChange={(e) => setTarget(e.target.value)} />
          </Field>
          <datalist id="fleet-groups">{groupNames.filter((g) => g !== group).map((g) => <option key={g} value={g} />)}</datalist>
          <Actions align="start">
            <button type="button" className="ghost" onClick={() => setMode(undefined)}>cancel</button>
            <button className="primary" disabled={working}>move</button>
          </Actions>
        </form>
      )}
      {mode === 'relabel' && (
        <form className="row" onSubmit={(e) => (e.preventDefault(), relabel())}>
          <Field label="name prefix">
            <input autoFocus maxLength={150} value={prefix} onChange={(e) => setPrefix(e.target.value)} />
          </Field>
          <span className="muted small fleet-pool">
            {(() => {
              const n = vaultMembers(picked.length ? picked : members).length
              const ex = numberedLabels(prefix || '…', Math.max(n, 1))
              return `${ex[0]}${n > 1 ? ` … ${ex[n - 1]}` : ''} in table order`
            })()}
          </span>
          <Actions align="start">
            <button type="button" className="ghost" onClick={() => setMode(undefined)}>cancel</button>
            <button className="primary" disabled={working || !prefix.trim()}>rename</button>
          </Actions>
        </form>
      )}
      {err && <div className="error small" role="alert">{err}</div>}

      <div className="table-scroll fleet-table">
        <table className="nodes hist">
          <thead>
            <tr>
              <th>
                <input
                  type="checkbox"
                  aria-label="select all shown"
                  checked={allShown}
                  onChange={() => setSel((s) => {
                    const n = new Set(s)
                    for (const m of shown) allShown ? n.delete(m.id) : n.add(m.id)
                    return n
                  })}
                />
              </th>
              <th>name</th>
              <th>address</th>
              <th>trx</th>
              {cols.map((t) => <th key={t.id}>{t.symbol.toLowerCase()}</th>)}
            </tr>
          </thead>
          <tbody>
            {shown.map((m) => {
              const b = balances[m.address]
              return (
                <tr key={m.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`select ${m.label ?? m.address}`}
                      checked={sel.has(m.id)}
                      onChange={() => setSel((s) => {
                        const n = new Set(s)
                        if (!n.delete(m.id)) n.add(m.id)
                        return n
                      })}
                    />
                  </td>
                  <td>
                    {editing === m.id ? (
                      <form className="inline-edit" onSubmit={(e) => (e.preventDefault(), saveLabel(m.id))}>
                        <input autoFocus aria-label="name" value={label} maxLength={200} onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setEditing(undefined)} />
                        <button className="link">save</button>
                      </form>
                    ) : (
                      <>
                        <button className="link" title="open this account" onClick={() => onSelect(m.id)}>
                          {m.label || `#${m.id}`}
                        </button>
                        {m.source !== 'file' && (
                          <button className="link muted small" aria-label={`rename ${m.label ?? m.address}`} onClick={() => (setEditing(m.id), setLabel(m.label ?? ''))}>
                            rename
                          </button>
                        )}
                        {!m.canSign && <span className="tag">watch-only</span>}
                      </>
                    )}
                  </td>
                  <td><Addr address={m.address} /></td>
                  <td>{b ? (b.activated ? fmt(b.trx, 4) : <span className="muted">not active</span>) : <span className="muted">…</span>}</td>
                  {cols.map((t) => {
                    const v = tokenBalance(b, t.id)
                    return <td key={t.id}>{v === null ? <span className="muted">…</span> : v ? fmt(v, 4) : <span className="muted">0</span>}</td>
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
