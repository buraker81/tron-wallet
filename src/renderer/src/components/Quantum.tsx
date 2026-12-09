import { useCallback, useEffect, useState } from 'react'
import type { MnemonicInfo, PublicKey, TxOptions } from '../../../shared/types'
import {
  anchorMemo,
  auditSummary,
  type ExposureRow,
  type PqBackupInfo,
  type PqCommitment,
  type PqCommitmentCheck,
  type PqRestoreResult,
  type PqStatus
} from '../../../shared/pqc'
import type { RunTx } from '../App'
import { Field, fmt, short } from '../ui'
import { FeeEstimate } from './FeeEstimate'
import { Modal, PasswordModal } from './Vault'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  runTx: RunTx
  busy: boolean
}

const when = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : '—')
const ANCHOR_AMOUNT = 0.000001 // 1 sun

/** Post-quantum readiness: exposure audit, PQ backup (X25519 + ML-KEM-768 + ML-DSA-65), PQ commitments. */
export function Quantum({ from, keys, runTx, busy }: Props) {
  const [status, setStatus] = useState<PqStatus>()
  const [error, setError] = useState<string>()
  const refresh = useCallback(() => window.api.pqStatus().then(setStatus).catch((e) => setError(e.message)), [])
  useEffect(() => {
    refresh()
    return window.api.onVaultChanged(refresh)
  }, [refresh])

  return (
    <div className="form wide">
      <div className="warn small">
        Experimental. TRON accepts only secp256k1 signatures, so none of this makes an address quantum-safe; it shows
        your exposure and prepares for a migration. PQ code: @noble/post-quantum (not independently audited).
      </div>
      {error && <div className="warn">! {error}</div>}
      <Audit keys={keys} />
      <Backup status={status} keys={keys} refresh={refresh} />
      <Commitments status={status} from={from} keys={keys} runTx={runTx} busy={busy} refresh={refresh} />
    </div>
  )
}

// ---------- audit ----------

function Audit({ keys }: { keys: PublicKey[] }) {
  const [rows, setRows] = useState<ExposureRow[]>()
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState<string>()
  const run = async () => {
    setLoading(true)
    setErr(undefined)
    try {
      setRows(await window.api.pqAudit())
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setLoading(false)
    }
  }
  const sum = rows && auditSummary(rows)
  const id = (address: string) => keys.find((k) => k.address === address)?.id
  return (
    <div className="card">
      <b>exposure audit</b>
      <p className="muted small">
        An address whose public key is on chain (it ever sent a transaction) is exposed to a future quantum attacker. A
        never-used address only exposes a hash. Reads history + balances from the active network.
      </p>
      <button className="primary" disabled={loading} onClick={run}>
        {loading ? 'Auditing…' : rows ? 'Run again' : 'Run audit'}
      </button>
      {err && <div className="warn">! {err}</div>}
      {sum && (
        <div className="muted small">
          {sum.exposed} exposed · {sum.hashOnly} hash-only · {sum.unknown} unknown · {fmt(sum.trxAtRisk, 2)} TRX on exposed addresses
        </div>
      )}
      {rows && (
        <div className="table-scroll">
          <table className="nodes">
            <thead>
              <tr><th>key</th><th>address</th><th>public key</th><th>risk</th><th>trx</th><th>tokens</th><th>first signed</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.address} title={r.advice}>
                  <td>#{id(r.address) ?? '?'}</td>
                  <td className="mono">{short(r.address)}</td>
                  <td className={r.status === 'exposed' ? 'warn' : ''}>
                    {r.status}
                    {r.exposedVia && <span className="muted small"> · co-signer of {r.exposedVia.length}</span>}
                    {r.basis === 'sent-txs' && r.status === 'exposed' && <span className="muted small" title="signatures could not be scanned: any sent tx counts"> · by sent txs</span>}
                  </td>
                  <td className={r.risk === 'high' ? 'error' : r.risk === 'medium' ? 'warn' : ''}>{r.risk}</td>
                  <td>{r.trx === undefined ? '?' : fmt(r.trx, 2)}</td>
                  <td>{r.tokenSymbols.join(', ') || '—'}</td>
                  <td>{when(r.firstSentAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="muted small">Hover a row for advice. Mitigation today: sweep funds to a never-used address and do not reuse addresses.</div>
        </div>
      )}
    </div>
  )
}

// ---------- backup ----------

function Backup({ status, keys, refresh }: { status?: PqStatus; keys: PublicKey[]; refresh: () => void }) {
  const [seeds, setSeeds] = useState<MnemonicInfo[]>([])
  const [pickSeeds, setPickSeeds] = useState<string[]>([])
  const [pickKeys, setPickKeys] = useState<number[]>([])
  const [modal, setModal] = useState<'recipient' | 'export'>()
  const [secret, setSecret] = useState<{ fingerprint: string; secretText: string }>()
  const [msg, setMsg] = useState<string>()
  const [err, setErr] = useState<string>()
  const unlocked = !!status?.unlocked
  const vaultKeys = keys.filter((k) => k.source !== 'file' && k.canSign)

  useEffect(() => {
    if (unlocked) window.api.listMnemonics().then(setSeeds).catch(() => setSeeds([]))
  }, [unlocked, keys.length])

  const toggle = <T,>(list: T[], v: T, set: (l: T[]) => void) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v])
  const guard = async (f: () => Promise<void>) => {
    setErr(undefined)
    setMsg(undefined)
    try {
      await f()
    } catch (e: any) {
      setErr(e.message)
    }
  }

  return (
    <div className="card">
      <b>pq backup</b>
      <p className="muted small">
        Encrypts the chosen mnemonics and private keys to a recipient key with hybrid X25519 + ML-KEM-768, then
        AES-256-GCM, and signs the file with ML-DSA-65. Decryption needs the recipient secret key, which is shown once
        and not stored. Keep it apart from the backup file.
      </p>
      {!unlocked ? (
        <div className="muted">Unlock the vault to use backups.</div>
      ) : (
        <>
          <div className="row">
            <span>
              recipient key:{' '}
              {status?.recipient ? (
                <span className="mono">{status.recipient.fingerprint} <span className="muted">({when(status.recipient.createdAt)})</span></span>
              ) : (
                <span className="muted">none</span>
              )}
            </span>
            <button onClick={() => setModal('recipient')}>{status?.recipient ? 'replace recipient key' : 'generate recipient key'}</button>
          </div>
          {status?.recipient && status.signer && (
            <div className="muted small">signer (ML-DSA-65) <span className="mono">{status.signer.fingerprint}</span></div>
          )}

          <Field label="Include in the export">
            <div className="params">
              {seeds.map((s) => (
                <label key={s.id}>
                  <input type="checkbox" checked={pickSeeds.includes(s.id)} onChange={() => toggle(pickSeeds, s.id, setPickSeeds)} /> seed "{s.name}" ({s.words} words, {s.derived} keys)
                </label>
              ))}
              {vaultKeys.map((k) => (
                <label key={k.id}>
                  <input type="checkbox" checked={pickKeys.includes(k.id)} onChange={() => toggle(pickKeys, k.id, setPickKeys)} /> #{k.id} {k.label ?? ''} <span className="mono">{short(k.address)}</span>
                </label>
              ))}
              {!seeds.length && !vaultKeys.length && <span className="muted">The vault has no secrets.</span>}
            </div>
          </Field>
          <button className="primary" disabled={!status?.recipient || (!pickSeeds.length && !pickKeys.length)} onClick={() => setModal('export')}>
            Export encrypted backup
          </button>
          {msg && <div className="ok">{msg}</div>}
          {err && <div className="warn">! {err}</div>}
          <Restore refresh={refresh} />
        </>
      )}

      {modal === 'recipient' && (
        <PasswordModal
          title="generate recipient key"
          confirmLabel="generate"
          onClose={() => setModal(undefined)}
          action={async (pw) => {
            setSecret(await window.api.pqGenerateRecipient(pw))
            setModal(undefined)
            refresh()
          }}
        />
      )}
      {modal === 'export' && (
        <PasswordModal
          title="export pq backup"
          confirmLabel="export"
          onClose={() => setModal(undefined)}
          action={async (pw) => {
            const r = await window.api.pqExportBackup({ mnemonicIds: pickSeeds, keyIds: pickKeys }, pw)
            setModal(undefined)
            refresh()
            setMsg(r.path ? `Saved ${r.mnemonics} seed(s) and ${r.keys} key(s) to ${r.path}` : 'Cancelled: nothing was written')
          }}
        />
      )}
      {secret && (
        <Modal title="recipient secret key" danger onClose={() => setSecret(undefined)}>
          <div className="form">
            <div className="warn">
              This is the only copy. Without it the backups cannot be decrypted; with it and the backup file anyone can
              read the secrets. Store it offline, away from the backup file.
            </div>
            <div className="muted small">fingerprint <span className="mono">{secret.fingerprint}</span></div>
            <textarea readOnly rows={5} value={secret.secretText} onFocus={(e) => e.currentTarget.select()} />
            <div className="actions">
              <button onClick={() => navigator.clipboard.writeText(secret.secretText)}>copy</button>
              <button onClick={() => guard(async () => void (await window.api.pqSaveText(secret.secretText, 'tron-wallet-recipient-secret.txt')))}>save to file</button>
              <button className="primary" onClick={() => setSecret(undefined)}>done</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}

function Restore({ refresh }: { refresh: () => void }) {
  const [picked, setPicked] = useState<{ path: string; info: PqBackupInfo }>()
  const [secret, setSecret] = useState('')
  const [res, setRes] = useState<string>()
  const [err, setErr] = useState<string>()
  const [working, setWorking] = useState(false)
  const [askPw, setAskPw] = useState(false)
  const run = async (f: () => Promise<string>) => {
    setWorking(true)
    setErr(undefined)
    setRes(undefined)
    try {
      setRes(await f())
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setWorking(false)
    }
  }
  const restoreText = (r: PqRestoreResult) =>
    `Restored: ${r.mnemonicsAdded} seed(s) and ${r.keysAdded} key(s) added; ${r.mnemonicsSkipped + r.keysSkipped} already present or invalid.`
  return (
    <div className="form">
      <b className="small">import / verify</b>
      <div className="row">
        <button
          onClick={() =>
            run(async () => {
              const p = await window.api.pqPickBackup()
              setPicked(p)
              return p ? '' : 'Cancelled'
            })
          }
        >
          choose backup file
        </button>
        {picked && <span className="mono small">{picked.path}</span>}
      </div>
      {picked && (
        <div className="estimate">
          <div className="estimate-total">
            <span className="muted">signature (ML-DSA-65)</span>
            <b className={picked.info.signatureValid ? 'ok' : 'error'}>{picked.info.signatureValid ? 'valid' : 'INVALID'}</b>
            <span className="muted">created {picked.info.createdAt.slice(0, 10)}</span>
          </div>
          <div className="estimate-lines">
            <span>signer <span className="mono">{picked.info.signerFingerprint}</span> {picked.info.signerIsThisVault ? '(this vault)' : '(not this vault: pin it if you trust it)'}</span>
            <span>recipient <span className="mono">{picked.info.recipientFingerprint}</span></span>
          </div>
        </div>
      )}
      {picked?.info.signatureValid && (
        <>
          <Field label="Recipient secret key">
            <textarea rows={3} value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="tronpq-sk1:..." />
          </Field>
          <div className="row">
            <button
              disabled={!secret.trim() || working}
              onClick={() => run(async () => { const t = await window.api.pqTestBackup(picked.path, secret); return `Decrypts: ${t.mnemonics} seed(s), ${t.keys} key(s). Nothing imported.` })}
            >
              test decrypt
            </button>
            <button
              className="primary"
              disabled={!secret.trim() || working}
              onClick={() => setAskPw(true)}
            >
              restore into vault
            </button>
          </div>
        </>
      )}
      {askPw && picked && (
        <PasswordModal
          title="restore pq backup"
          confirmLabel="restore"
          onClose={() => setAskPw(false)}
          action={async (pw) => {
            const r = await window.api.pqRestoreBackup(picked.path, secret, pw)
            setAskPw(false)
            refresh()
            setSecret('')
            setRes(restoreText(r))
          }}
        />
      )}
      {res && <div className="ok">{res}</div>}
      {err && <div className="warn">! {err}</div>}
    </div>
  )
}

// ---------- commitments ----------

function Commitments({ status, from, keys, runTx, busy, refresh }: { status?: PqStatus; from: PublicKey; keys: PublicKey[]; runTx: RunTx; busy: boolean; refresh: () => void }) {
  const [c, setC] = useState<PqCommitment>()
  const [check, setCheck] = useState<PqCommitmentCheck>()
  const [dest, setDest] = useState('')
  const [err, setErr] = useState<string>()
  const [msg, setMsg] = useState<string>()
  const [working, setWorking] = useState(false)
  const unlocked = !!status?.unlocked
  const has = status?.commitments.find((x) => x.address === from.address)
  const [pwFor, setPwFor] = useState<'renew' | 'delete'>()

  useEffect(() => {
    setC(undefined)
    setCheck(undefined)
    setMsg(undefined)
    if (unlocked && has) window.api.pqGetCommitment(from.address).then(setC).catch(() => {})
  }, [from.address, unlocked, has?.createdAt])

  const guard = async (f: () => Promise<void>) => {
    setWorking(true)
    setErr(undefined)
    setMsg(undefined)
    try {
      await f()
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setWorking(false)
    }
  }
  const others = keys.filter((k) => k.address !== from.address)
  const opts: TxOptions | undefined = c ? { note: anchorMemo(c.digest) } : undefined

  return (
    <div className="card">
      <b>pq commitment · #{from.id}</b>
      <p className="muted small">
        Generates an ML-DSA-65 key for this address and a statement binding both public keys, signed by the TRON key and
        the ML-DSA key. It proves nothing today; it is evidence for a future PQ migration. Keep the exported file.
      </p>
      {!unlocked ? (
        <div className="muted">Unlock the vault to use commitments.</div>
      ) : !from.canSign ? (
        <div className="muted">Watch-only address: no key to sign with.</div>
      ) : (
        <>
          <div className="row">
            <button className="primary" disabled={working || (!!has)} onClick={() => guard(async () => { setC(await window.api.pqCreateCommitment(from.id)); refresh() })}>
              Create commitment
            </button>
            {has && (
              <>
                <button disabled={working} onClick={() => setPwFor('renew')}>renew</button>
                <button disabled={working} onClick={() => guard(async () => { const p = await window.api.pqExportCommitment(from.address); setMsg(p ? `Saved to ${p}` : 'Cancelled') })}>export</button>
                <button disabled={working} onClick={() => setPwFor('delete')}>delete</button>
              </>
            )}
          </div>
          {c && (
            <>
              <pre className="mono-wrap small">{c.statement}</pre>
              <div className="muted small mono-wrap">digest {c.digest}</div>
              <div className="form">
                <b className="small">on-chain anchor (optional)</b>
                <div className="muted small">
                  A 1 sun transfer to another of your addresses with memo <span className="mono">{anchorMemo(c.digest).slice(0, 14)}…</span>. Costs the memo fee (1 TRX) plus bandwidth, and 1 TRX more if the destination is not activated. Self transfers are not possible on TRON.
                </div>
                <Field label="Destination (one of your keys)">
                  <select value={dest} onChange={(e) => setDest(e.target.value)}>
                    <option value="">Pick…</option>
                    {others.map((k) => (
                      <option key={k.id} value={k.address}>#{k.id} {short(k.address)}</option>
                    ))}
                  </select>
                </Field>
                <FeeEstimate action="sendTrx" args={[dest, ANCHOR_AMOUNT]} opts={opts} enabled={!!dest} />
                <button
                  disabled={!dest || busy}
                  onClick={() => runTx(`PQ anchor #${from.id} → ${short(dest)}`, () => window.api.sendTrx(from.id, dest, ANCHOR_AMOUNT, opts))}
                >
                  Anchor on chain
                </button>
              </div>
            </>
          )}
        </>
      )}
      <div className="row">
        <button
          disabled={working}
          onClick={() => guard(async () => { const r = await window.api.pqVerifyCommitmentFile(); if (r) setCheck(r) })}
        >
          verify a commitment file
        </button>
        {c && <button disabled={working} onClick={() => guard(async () => setCheck(await window.api.pqVerifyCommitment(JSON.stringify(c))))}>verify this one</button>}
      </div>
      {check && (
        <div className="estimate">
          <div className="estimate-total">
            <b className={check.ok ? 'ok' : 'error'}>{check.ok ? 'valid' : 'INVALID'}</b>
            <span className="mono">{check.address}</span>
          </div>
          <div className="estimate-lines">
            <span>tron signature: {check.tronSignatureValid ? 'ok' : 'failed'} · ml-dsa signature: {check.mldsaSignatureValid ? 'ok' : 'failed'} · key hash: {check.keyHashMatches ? 'ok' : 'mismatch'}</span>
            {check.created && <span>created {check.created}</span>}
            {check.error && <span className="warn">! {check.error}</span>}
          </div>
        </div>
      )}
      {msg && <div className="ok">{msg}</div>}
      {err && <div className="warn">! {err}</div>}
      {pwFor && (
        <PasswordModal
          title={pwFor === 'renew' ? 'renew pq commitment' : 'delete pq commitment'}
          confirmLabel={pwFor}
          onClose={() => setPwFor(undefined)}
          action={async (pw) => {
            if (pwFor === 'renew') {
              setC(await window.api.pqCreateCommitment(from.id, true, pw))
              setMsg('New ML-DSA key and statement created (the old ones are replaced)')
            } else {
              await window.api.pqDeleteCommitment(from.address, pw)
              setC(undefined)
            }
            setPwFor(undefined)
            refresh()
          }}
        />
      )}
    </div>
  )
}
