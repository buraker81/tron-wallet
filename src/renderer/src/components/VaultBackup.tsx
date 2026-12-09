import { useEffect, useState } from 'react'
import type { BackupPreview, MnemonicInfo, PublicKey } from '../../../shared/types'
import { Addr, Field, fmtTime, short } from '../ui'

const MIN_PW = 12

function Msg({ ok, err }: { ok?: string; err?: string }) {
  if (err) return <div className="error">{err}</div>
  if (ok) return <div className="ok">{ok}</div>
  return null
}

/** Encrypted backup file: export chosen seeds / keys / contacts, restore with a preview (ADR 0023). */
export function BackupSection() {
  const [seeds, setSeeds] = useState<MnemonicInfo[]>([])
  const [singles, setSingles] = useState<PublicKey[]>([])
  const [loadErr, setLoadErr] = useState<string>()
  const [pickSeeds, setPickSeeds] = useState<Set<string>>(new Set())
  const [pickKeys, setPickKeys] = useState<Set<number>>(new Set())
  const [withContacts, setWithContacts] = useState(true)
  const [vaultPw, setVaultPw] = useState('')
  const [bpw, setBpw] = useState('')
  const [bpw2, setBpw2] = useState('')
  const [busy, setBusy] = useState(false)
  const [out, setOut] = useState<{ ok?: string; err?: string }>({})

  useEffect(() => {
    Promise.all([window.api.listMnemonics(), window.api.listKeys()])
      .then(([m, k]) => {
        setSeeds(m)
        setSingles(k.keys.filter((x) => x.source !== 'file' && x.source !== 'hd' && x.source !== 'ledger'))
        setPickSeeds(new Set(m.map((x) => x.id)))
        setPickKeys(new Set(k.keys.filter((x) => x.source !== 'file' && x.source !== 'hd' && x.source !== 'ledger').map((x) => x.id)))
      })
      .catch((e) => setLoadErr(e.message))
  }, [])

  const toggle = <T,>(set: Set<T>, v: T, put: (s: Set<T>) => void) => {
    const n = new Set(set)
    if (n.has(v)) n.delete(v)
    else n.add(v)
    put(n)
  }

  const pwTooShort = bpw.length > 0 && bpw.length < MIN_PW
  const mismatch = bpw2 !== '' && bpw !== bpw2
  const nothing = pickSeeds.size === 0 && pickKeys.size === 0 && !withContacts
  const canExport = !busy && !nothing && !!vaultPw && bpw.length >= MIN_PW && bpw === bpw2

  const doExport = async () => {
    setBusy(true)
    setOut({})
    try {
      const r = await window.api.backupExport(
        { mnemonicIds: [...pickSeeds], keyIds: [...pickKeys], contacts: withContacts },
        vaultPw,
        bpw
      )
      if (!r) setOut({ err: 'cancelled, nothing was written' })
      else {
        setOut({ ok: `saved ${r.seeds} seeds, ${r.keys} single keys, ${r.contacts} contacts to ${r.path}` })
        setVaultPw('')
        setBpw('')
        setBpw2('')
      }
    } catch (e: any) {
      setOut({ err: e.message })
    } finally {
      setBusy(false)
    }
  }

  // ---------- restore ----------
  const [file, setFile] = useState<string>()
  const [rpw, setRpw] = useState('')
  const [rvault, setRvault] = useState('')
  const [preview, setPreview] = useState<BackupPreview>()
  const [rout, setRout] = useState<{ ok?: string; err?: string }>({})
  const [rbusy, setRbusy] = useState(false)

  const guard = async (fn: () => Promise<void>) => {
    setRbusy(true)
    setRout({})
    try {
      await fn()
    } catch (e: any) {
      setRout({ err: e.message })
    } finally {
      setRbusy(false)
    }
  }

  const newCount = preview ? preview.seeds.filter((s) => !s.exists).length + preview.keys.filter((k) => !k.exists).length : 0

  return (
    <div className="form wide-form">
      <div className="card form">
        <h3 className="sec-title">back up</h3>
        <p className="muted">
          One file with seed phrases, private keys, watch-only addresses and labels, encrypted with a separate backup
          password (scrypt + AES-256-GCM). Anyone with the file and that password controls these funds: keep it off this
          machine.
        </p>
        {loadErr && <div className="error">{loadErr}</div>}
        {seeds.length > 0 && (
          <table className="nodes">
            <thead>
              <tr><th /><th>seed</th><th>words</th><th>derived keys</th></tr>
            </thead>
            <tbody>
              {seeds.map((s) => (
                <tr key={s.id}>
                  <td><input type="checkbox" checked={pickSeeds.has(s.id)} onChange={() => toggle(pickSeeds, s.id, setPickSeeds)} aria-label={`include seed ${s.name}`} /></td>
                  <td>{s.name} {s.hasPassphrase && <span className="muted">+passphrase</span>}</td>
                  <td>{s.words}</td>
                  <td>{s.derived}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {singles.length > 0 && (
          <table className="nodes">
            <thead>
              <tr><th /><th>single key</th><th>address</th><th>type</th></tr>
            </thead>
            <tbody>
              {singles.map((k) => (
                <tr key={k.id}>
                  <td><input type="checkbox" checked={pickKeys.has(k.id)} onChange={() => toggle(pickKeys, k.id, setPickKeys)} aria-label={`include key ${k.label ?? k.id}`} /></td>
                  <td>{k.label ?? `#${k.id}`}</td>
                  <td><Addr address={k.address} /></td>
                  <td>{k.source === 'watch' ? 'watch-only' : k.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <label className="check">
          <input type="checkbox" checked={withContacts} onChange={(e) => setWithContacts(e.target.checked)} /> include contacts (address book)
        </label>
        <div className="row">
          <Field label="vault password">
            <input type="password" value={vaultPw} onChange={(e) => setVaultPw(e.target.value)} />
          </Field>
          <Field label={`backup password (min ${MIN_PW})`}>
            <input type="password" className={pwTooShort ? 'invalid' : ''} value={bpw} onChange={(e) => setBpw(e.target.value)} />
          </Field>
          <Field label="repeat backup password">
            <input type="password" className={mismatch ? 'invalid' : ''} value={bpw2} onChange={(e) => setBpw2(e.target.value)} />
          </Field>
        </div>
        <div className="row">
          <button className="primary" disabled={!canExport} onClick={doExport}>{busy ? 'encrypting…' : 'export backup'}</button>
        </div>
        <Msg {...out} />
      </div>

      <div className="card form">
        <h3 className="sec-title">restore</h3>
        <p className="muted">
          Choose a backup file, check what it contains, then import. Entries already in the vault are skipped, nothing is
          overwritten. Every key is checked against its address before anything is imported.
        </p>
        <div className="row">
          <button
            onClick={() =>
              guard(async () => {
                const r = await window.api.backupPick()
                if (r) {
                  setFile(r.name)
                  setPreview(undefined)
                }
              })
            }
          >
            choose file
          </button>
          <span className="mono">{file ?? <span className="muted">no file chosen</span>}</span>
        </div>
        {file && (
          <div className="row">
            <Field label="backup password">
              <input
                type="password"
                value={rpw}
                onChange={(e) => (setRpw(e.target.value), setPreview(undefined))}
                onKeyDown={(e) => e.key === 'Enter' && rpw && guard(async () => setPreview(await window.api.backupPreview(rpw)))}
              />
            </Field>
            <button disabled={!rpw || rbusy} onClick={() => guard(async () => setPreview(await window.api.backupPreview(rpw)))}>
              {rbusy && !preview ? 'decrypting…' : 'preview'}
            </button>
          </div>
        )}
        {preview && (
          <>
            <p className="muted">backup made {fmtTime(preview.createdAt)}</p>
            <table className="nodes">
              <thead>
                <tr><th>item</th><th>name</th><th>detail</th><th>status</th></tr>
              </thead>
              <tbody>
                {preview.seeds.map((s, i) => (
                  <tr key={`s${i}`}>
                    <td>seed</td>
                    <td>{s.name}</td>
                    <td>{s.words} words{s.hasPassphrase ? ' +passphrase' : ''}, {s.hdKeys} keys</td>
                    <td>{s.exists ? <span className="muted">exists, skipped</span> : 'new'}</td>
                  </tr>
                ))}
                {preview.keys.filter((k) => k.source !== 'hd').map((k) => (
                  <tr key={k.address}>
                    <td>{k.source === 'watch' ? 'watch-only' : 'key'}</td>
                    <td>{k.label || '-'}</td>
                    <td><Addr address={k.address} /></td>
                    <td>{k.exists ? <span className="muted">exists, skipped</span> : 'new'}</td>
                  </tr>
                ))}
                {preview.contacts && (
                  <tr>
                    <td>contacts</td>
                    <td>{preview.contacts.total}</td>
                    <td />
                    <td>{preview.contacts.existing > 0 ? <span className="muted">{preview.contacts.existing} exist, skipped</span> : 'new'}</td>
                  </tr>
                )}
              </tbody>
            </table>
            <div className="row">
              <Field label="vault password">
                <input type="password" value={rvault} onChange={(e) => setRvault(e.target.value)} />
              </Field>
              <button
                className="primary"
                disabled={!rvault || rbusy}
                onClick={() =>
                  guard(async () => {
                    const r = await window.api.backupRestore(rpw, rvault)
                    setRout({ ok: `imported ${r.seeds} seeds, ${r.keys} keys, ${r.contacts} contacts; skipped ${r.skipped}` })
                    setPreview(undefined)
                    setFile(undefined)
                    setRpw('')
                    setRvault('')
                  })
                }
              >
                {rbusy ? 'importing…' : newCount === 0 && !preview.contacts ? 'import (nothing new)' : 'import'}
              </button>
            </div>
          </>
        )}
        <Msg {...rout} />
      </div>
    </div>
  )
}
