import { useState } from 'react'
import type { Contact, ContactState, NetworkId } from '../../../shared/types'
import { Field, short } from '../ui'
import { countByStatus, defaultTicked, normalizeTags, selectable, type ImportPreview, type ImportRow } from '../../../shared/contactsIo'

interface Draft {
  id?: string
  label: string
  address: string
  network: NetworkId | 'any'
  note: string
  /** comma separated while typing */
  tags: string
}

const STATUS_CLASS: Record<ImportRow['status'], string> = { new: 'ok', changed: 'warn', identical: 'muted', invalid: 'error', lookalike: 'error' }

/** Address book: list, add, edit, remove. Saved in contacts.json next to keys.json. */
export function ContactsModal({
  state,
  network,
  prefill,
  onState,
  onClose
}: {
  state: ContactState
  network: NetworkId
  /** address to start a new contact with (from history / the send form) */
  prefill?: string
  onState: (s: ContactState) => void
  onClose: () => void
}) {
  const empty: Draft = { label: '', address: prefill ?? '', network: 'any', note: '', tags: '' }
  const [draft, setDraft] = useState<Draft>(empty)
  const [error, setError] = useState<string>()
  const [filter, setFilter] = useState('')
  const [tagFilter, setTagFilter] = useState<string>()
  const [preview, setPreview] = useState<ImportPreview>()
  const [ticked, setTicked] = useState<Set<number>>(new Set())
  const [info, setInfo] = useState<string>()

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))
  const save = async () => {
    setError(undefined)
    try {
      onState(await window.api.saveContact({ ...draft, tags: normalizeTags(draft.tags) }))
      setDraft({ ...empty, address: '' })
    } catch (e: any) {
      setError(e.message)
    }
  }
  const remove = async (c: Contact) => {
    setError(undefined)
    try {
      onState(await window.api.deleteContact(c.id))
      if (draft.id === c.id) setDraft({ ...empty, address: '' })
    } catch (e: any) {
      setError(e.message)
    }
  }
  const q = filter.trim().toLowerCase()
  const allTags = [...new Set(state.contacts.flatMap((c) => c.tags ?? []))].sort()
  const shown = state.contacts.filter(
    (c) => (!q || `${c.label} ${c.address} ${c.note} ${(c.tags ?? []).join(' ')}`.toLowerCase().includes(q)) && (!tagFilter || (c.tags ?? []).includes(tagFilter))
  )

  const run = async (f: () => Promise<void>) => {
    setError(undefined)
    setInfo(undefined)
    try {
      await f()
    } catch (e: any) {
      setError(e.message)
    }
  }
  const exportAs = (format: 'csv' | 'json') =>
    run(async () => {
      const r = await window.api.contactsExport(format)
      if (r) setInfo(`saved ${r.count} contacts to ${r.path}`)
    })
  const pick = () =>
    run(async () => {
      const p = await window.api.contactsImportPick()
      if (!p) return
      setPreview(p)
      setTicked(new Set(defaultTicked(p.rows)))
    })
  const apply = () =>
    run(async () => {
      const r = await window.api.contactsImportApply([...ticked])
      onState(r.state)
      setPreview(undefined)
      setInfo(`import done: ${r.result.added} added, ${r.result.updated} updated, ${r.result.skipped} skipped`)
    })
  const toggle = (i: number) =>
    setTicked((t) => {
      const n = new Set(t)
      if (n.has(i)) n.delete(i)
      else n.add(i)
      return n
    })
  const counts = preview ? countByStatus(preview.rows) : undefined

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal wide" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h3>contacts</h3>
          <div className="spacer" />
          <button onClick={onClose}>close</button>
        </div>
        <div className="muted small">
          Saved locally in <span className="mono">{state.path}</span> (git-ignored). Contacts are matched against what
          you type in send forms: a lookalike of a contact is flagged as address poisoning.
        </div>

        <div className="form">
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <Field label="label">
              <input value={draft.label} maxLength={40} onChange={(e) => set({ label: e.target.value })} placeholder="exchange" />
            </Field>
            <Field label="address">
              <input
                className="mono"
                style={{ width: 360 }}
                value={draft.address}
                onChange={(e) => set({ address: e.target.value.trim() })}
                placeholder="T..."
              />
            </Field>
            <Field label="network">
              <select value={draft.network} onChange={(e) => set({ network: e.target.value as Draft['network'] })}>
                <option value="any">any</option>
                <option value="shasta">shasta</option>
                <option value="nile">nile</option>
                <option value="mainnet">mainnet</option>
              </select>
            </Field>
          </div>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <Field label="note">
              <input style={{ width: 360 }} value={draft.note} onChange={(e) => set({ note: e.target.value })} />
            </Field>
            <Field label="tags (comma separated)">
              <input value={draft.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="exchange, family" />
            </Field>
            <button className="primary" disabled={!draft.label.trim() || !draft.address} onClick={save}>
              {draft.id ? 'update' : 'add contact'}
            </button>
            {draft.id && <button onClick={() => setDraft({ ...empty, address: '' })}>cancel edit</button>}
          </div>
          {error && <div className="error small">{error}</div>}
          {info && <div className="ok small">{info}</div>}
        </div>

        <div className="row">
          <button onClick={pick}>import csv / json…</button>
          <button onClick={() => exportAs('csv')} disabled={!state.contacts.length}>export csv</button>
          <button onClick={() => exportAs('json')} disabled={!state.contacts.length}>export json</button>
          <span className="muted small">csv columns: address,name,note,tags (tags separated by ;). Nothing is overwritten without your tick.</span>
        </div>

        {preview && counts && (
          <div className="form" aria-label="import preview">
            <div className="row">
              <b>import preview: {preview.name}</b>
              <span className="muted small">
                {counts.new} new, {counts.changed} changed, {counts.identical} identical, {counts.lookalike} lookalike, {counts.invalid} invalid
              </span>
              <div className="spacer" />
              <button className="primary" disabled={!ticked.size} onClick={apply}>
                import {ticked.size} selected
              </button>
              <button onClick={() => setPreview(undefined)}>cancel</button>
            </div>
            {counts.lookalike > 0 && (
              <div className="error small">
                lookalike rows start and end like an address you already know. A file that adds one can be an address poisoning attempt: they are not selected, tick one only if you have checked it character by character.
              </div>
            )}
            <table className="nodes">
              <thead>
                <tr>
                  <th />
                  <th>status</th>
                  <th>name</th>
                  <th>address</th>
                  <th>note</th>
                  <th>tags</th>
                  <th>details</th>
                </tr>
              </thead>
              <tbody>
                {preview.rows.map((r) => (
                  <tr key={r.index} className={r.status === 'identical' ? 'dim' : ''}>
                    <td>
                      <input type="checkbox" aria-label={`import row ${r.index + 1}`} disabled={!selectable(r)} checked={ticked.has(r.index)} onChange={() => toggle(r.index)} />
                    </td>
                    <td className={STATUS_CLASS[r.status]}>{r.status}</td>
                    <td>{r.name}</td>
                    <td className="mono" title={r.address}>{short(r.address)}</td>
                    <td className="muted">{r.note}</td>
                    <td className="muted">{r.tags.join(', ')}</td>
                    <td className="small">
                      {r.error && <span className="error">{r.error}</span>}
                      {r.status === 'changed' && r.existing && (
                        <span className="muted">
                          was: {r.existing.label}
                          {r.existing.note !== r.note ? ` / note "${r.existing.note}"` : ''}
                          {r.existing.tags.join(',') !== r.tags.join(',') ? ` / tags ${r.existing.tags.join(', ') || 'none'}` : ''}
                        </span>
                      )}
                      {r.lookalikeOf && (
                        <span className="error">
                          looks like {r.lookalikeOf.label} <span className="mono">{r.lookalikeOf.address}</span>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {allTags.length > 0 && (
          <div className="chips" aria-label="tags">
            <button className={`chip${!tagFilter ? ' on' : ''}`} onClick={() => setTagFilter(undefined)}>
              all
            </button>
            {allTags.map((t) => (
              <button key={t} className={`chip${tagFilter === t ? ' on' : ''}`} onClick={() => setTagFilter(tagFilter === t ? undefined : t)}>
                {t}
                <span className="count">{state.contacts.filter((c) => (c.tags ?? []).includes(t)).length}</span>
              </button>
            ))}
          </div>
        )}

        {state.contacts.length > 0 && (
          <input aria-label="filter contacts" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="filter contacts…" />
        )}
        <table className="nodes">
          <thead>
            <tr>
              <th>label</th>
              <th>address</th>
              <th>network</th>
              <th>note</th>
              <th>tags</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={6} className="muted">
                  {state.contacts.length ? 'no match' : 'no contacts yet. fill in label and address above and click add contact: saved addresses are checked when you send (lookalikes, first-time recipients).'}
                </td>
              </tr>
            )}
            {shown.map((c) => (
              <tr key={c.id} className={c.network !== 'any' && c.network !== network ? 'dim' : ''}>
                <td>{c.label}</td>
                <td className="mono" title={c.address}>
                  {short(c.address)}
                </td>
                <td>{c.network}</td>
                <td className="muted">{c.note}</td>
                <td className="muted">{(c.tags ?? []).join(', ')}</td>
                <td className="nowrap">
                  <button className="link" onClick={() => navigator.clipboard.writeText(c.address)}>
                    copy
                  </button>
                  <button className="link" onClick={() => setDraft({ ...c, tags: (c.tags ?? []).join(', ') })}>
                    edit
                  </button>
                  <button className="link" onClick={() => remove(c)}>
                    remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
