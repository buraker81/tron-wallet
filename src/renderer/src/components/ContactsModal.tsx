import { useState } from 'react'
import type { Contact, ContactState, NetworkId } from '../../../shared/types'
import { Field, short } from '../ui'

interface Draft {
  id?: string
  label: string
  address: string
  network: NetworkId | 'any'
  note: string
}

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
  const empty: Draft = { label: '', address: prefill ?? '', network: 'any', note: '' }
  const [draft, setDraft] = useState<Draft>(empty)
  const [error, setError] = useState<string>()
  const [filter, setFilter] = useState('')

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))
  const save = async () => {
    setError(undefined)
    try {
      onState(await window.api.saveContact(draft))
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
  const shown = state.contacts.filter(
    (c) => !q || `${c.label} ${c.address} ${c.note}`.toLowerCase().includes(q)
  )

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
            <button className="primary" disabled={!draft.label.trim() || !draft.address} onClick={save}>
              {draft.id ? 'update' : 'add contact'}
            </button>
            {draft.id && <button onClick={() => setDraft({ ...empty, address: '' })}>cancel edit</button>}
          </div>
          {error && <div className="error small">{error}</div>}
        </div>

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
              <th />
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={5} className="muted">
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
                <td className="nowrap">
                  <button className="link" onClick={() => navigator.clipboard.writeText(c.address)}>
                    copy
                  </button>
                  <button className="link" onClick={() => setDraft(c)}>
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
