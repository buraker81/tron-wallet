import { useEffect, useState } from 'react'
import { BACKUP_SECTIONS, type BackupPreview, type BackupSectionId, type MnemonicInfo, type PublicKey, type RestoreSelection } from '../../../shared/types'
import { Addr, Field, fmtTime, short } from '../ui'

const MIN_PW = 12

const SECTION_LABEL: Record<BackupSectionId, string> = {
  recurring: 'recurring templates',
  invoices: 'invoices',
  nfts: 'nft collections',
  tokens: 'token list',
  nodes: 'custom nodes',
  policies: 'spending policies',
  groups: 'account groups'
}
type Counts = Record<BackupSectionId, number> & { nodeKeys: number }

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
  const [counts, setCounts] = useState<Counts>()
  const [pickSec, setPickSec] = useState<Set<BackupSectionId>>(new Set())
  const [withNodeKeys, setWithNodeKeys] = useState(false)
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
    window.api.backupCounts().then(setCounts).catch((e) => setLoadErr(e.message))
  }, [])

  const toggle = <T,>(set: Set<T>, v: T, put: (s: Set<T>) => void) => {
    const n = new Set(set)
    if (n.has(v)) n.delete(v)
    else n.add(v)
    put(n)
  }

  const pwTooShort = bpw.length > 0 && bpw.length < MIN_PW
  const mismatch = bpw2 !== '' && bpw !== bpw2
  const nothing = pickSeeds.size === 0 && pickKeys.size === 0 && !withContacts && pickSec.size === 0
  const canExport = !busy && !nothing && !!vaultPw && bpw.length >= MIN_PW && bpw === bpw2

  const doExport = async () => {
    setBusy(true)
    setOut({})
    try {
      const r = await window.api.backupExport(
        {
          mnemonicIds: [...pickSeeds],
          keyIds: [...pickKeys],
          contacts: withContacts,
          ...Object.fromEntries(BACKUP_SECTIONS.map((id) => [id, pickSec.has(id)])),
          nodeKeys: pickSec.has('nodes') && withNodeKeys
        },
        vaultPw,
        bpw
      )
      if (!r) setOut({ err: 'cancelled, nothing was written' })
      else {
        const extra = Object.entries(r.sections ?? {}).map(([id, n]) => `${n} ${SECTION_LABEL[id as BackupSectionId]}`)
        setOut({ ok: `saved ${[`${r.seeds} seeds`, `${r.keys} single keys`, `${r.contacts} contacts`, ...extra].join(', ')} to ${r.path}` })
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
  const [rsel, setRsel] = useState<Required<RestoreSelection>>({ wallet: true, contacts: true, recurring: true, invoices: true, nfts: true, tokens: true, nodes: true, nodeKeys: false, policies: true, groups: true })
  const flip = (k: keyof RestoreSelection) => setRsel((x) => ({ ...x, [k]: !x[k] }))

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
  const hasWallet = !!preview && (preview.seeds.length > 0 || preview.keys.length > 0)
  const secs = preview?.sections ?? {}
  const anyTicked =
    (hasWallet && rsel.wallet) || (!!preview?.contacts && rsel.contacts) || BACKUP_SECTIONS.some((id) => secs[id] && rsel[id])
  const newAnywhere =
    newCount > 0 || (!!preview?.contacts && rsel.contacts && preview.contacts.total > preview.contacts.existing) ||
    BACKUP_SECTIONS.some((id) => secs[id] && rsel[id] && secs[id]!.total > secs[id]!.existing)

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
              <tr><th><span className="sr-only">actions</span></th><th>seed</th><th>words</th><th>derived keys</th></tr>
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
              <tr><th><span className="sr-only">actions</span></th><th>single key</th><th>address</th><th>type</th></tr>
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
        {counts && (
          <>
            {BACKUP_SECTIONS.map((id) => (
              <label className="check" key={id}>
                <input
                  type="checkbox"
                  checked={pickSec.has(id)}
                  disabled={counts[id] === 0}
                  onChange={() => toggle(pickSec, id, setPickSec)}
                  aria-label={`include ${SECTION_LABEL[id]}`}
                />{' '}
                include {SECTION_LABEL[id]} <span className="muted">({counts[id]})</span>
              </label>
            ))}
            {pickSec.has('nodes') && (
              <label className="check">
                <input type="checkbox" checked={withNodeKeys} disabled={counts.nodeKeys === 0} onChange={(e) => setWithNodeKeys(e.target.checked)} aria-label="include node api keys" />{' '}
                also include node api keys <span className="muted">({counts.nodeKeys})</span> <span className="error">contains secrets</span>
              </label>
            )}
            {pickSec.has('nodes') && (
              <div className="muted small">
                A key written into a node's url (path or query) is part of the url and is always included with that node.
              </div>
            )}
          </>
        )}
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
                {BACKUP_SECTIONS.filter((id) => secs[id]).map((id) => {
                  const x = secs[id]!
                  return (
                    <tr key={id}>
                      <td>{SECTION_LABEL[id]}</td>
                      <td>{x.total}</td>
                      <td>
                        {id === 'nodes' && x.secrets ? <span className="error">{x.secrets} with api key (secrets)</span> : null}
                        {id === 'policies' && x.scheduled ? <span className="muted">{x.scheduled} loosening(s) wait for the cool-down</span> : null}
                      </td>
                      <td>{x.existing > 0 ? <span className="muted">{x.existing} exist, skipped</span> : 'new'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <p className="muted">choose what to restore</p>
            {hasWallet && (
              <label className="check">
                <input type="checkbox" checked={rsel.wallet} onChange={() => flip('wallet')} aria-label="restore seeds and keys" /> seeds and keys
              </label>
            )}
            {preview.contacts && (
              <label className="check">
                <input type="checkbox" checked={rsel.contacts} onChange={() => flip('contacts')} aria-label="restore contacts" /> contacts ({preview.contacts.total})
              </label>
            )}
            {BACKUP_SECTIONS.filter((id) => secs[id]).map((id) => (
              <label className="check" key={id}>
                <input type="checkbox" checked={rsel[id]} onChange={() => flip(id)} aria-label={`restore ${SECTION_LABEL[id]}`} /> {SECTION_LABEL[id]} ({secs[id]!.total})
              </label>
            ))}
            {!!secs.nodes?.secrets && rsel.nodes && (
              <label className="check">
                <input type="checkbox" checked={rsel.nodeKeys} onChange={() => flip('nodeKeys')} aria-label="restore node api keys" /> also restore node api keys{' '}
                <span className="error">contains secrets</span>
              </label>
            )}
            <div className="row">
              <Field label="vault password">
                <input type="password" value={rvault} onChange={(e) => setRvault(e.target.value)} />
              </Field>
              <button
                className="primary"
                disabled={!rvault || rbusy || !anyTicked}
                onClick={() =>
                  guard(async () => {
                    const r = await window.api.backupRestore(rpw, rvault, { ...rsel, nodeKeys: rsel.nodes && rsel.nodeKeys })
                    const extra = Object.entries(r.sections ?? {}).map(([id, n]) => `${n} ${SECTION_LABEL[id as BackupSectionId]}`)
                    setRout({ ok: `imported ${[`${r.seeds} seeds`, `${r.keys} keys`, `${r.contacts} contacts`, ...extra].join(', ')}; skipped ${r.skipped}` })
                    setPreview(undefined)
                    setFile(undefined)
                    setRpw('')
                    setRvault('')
                  })
                }
              >
                {rbusy ? 'importing…' : !newAnywhere ? 'import (nothing new)' : 'import'}
              </button>
            </div>
          </>
        )}
        <Msg {...rout} />
      </div>
    </div>
  )
}
