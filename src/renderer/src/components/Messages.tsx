import { useContext, useEffect, useState } from 'react'
import type { AccountInfo, PublicKey, VerifyResult } from '../../../shared/types'
import { checkAccountName, checkMessage, formatSigned, normalizeSignature, parseSignedMessage } from '../../../shared/messages'
import { assessAccountName, assessActivate } from '../../../shared/reviewRules'
import { walletCanSign } from '../../../shared/signers'
import type { RunTx } from '../App'
import { AddressInput, EMPTY_TX_OPTS, Field, TxContext, TxOptionsInput, short, toOpts } from '../ui'
import { FeeEstimate } from './FeeEstimate'
import { useRecipientGuard } from './RecipientGuard'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  runTx: RunTx
  busy: boolean
}

const VERDICT_TEXT: Record<VerifyResult['verdict'], string> = {
  match: 'ok: the signature was made by this address',
  mismatch: 'mismatch: the signature is valid, but made by another address',
  invalid: 'invalid: this is not a valid TIP-191 signature of this message',
  unchecked: 'valid signature; no address was given to compare with'
}

/** sign / verify TIP-191 messages, name the account, activate a new address (docs/decisions/0022-messages.md) */
export function Messages({ from, keys, runTx, busy }: Props) {
  return (
    <div className="form">
      <Sign from={from} keys={keys} />
      <hr className="rule" />
      <Verify />
      <hr className="rule" />
      <AccountName from={from} runTx={runTx} busy={busy} />
      <hr className="rule" />
      <Activate from={from} keys={keys} runTx={runTx} busy={busy} />
    </div>
  )
}

function Sign({ from, keys }: { from: PublicKey; keys: PublicKey[] }) {
  const signable = keys.filter((k) => k.canSign)
  const [id, setId] = useState<number>()
  const chosen = signable.find((k) => k.id === id) ?? signable.find((k) => k.id === from.id) ?? signable[0]
  const [message, setMessage] = useState('')
  const [json, setJson] = useState<string>()
  const [error, setError] = useState<string>()
  const [copied, setCopied] = useState(false)
  const [working, setWorking] = useState(false)
  const problem = message ? checkMessage(message) : undefined
  useEffect(() => setJson(undefined), [message, chosen?.id])

  const sign = async () => {
    if (!chosen) return
    setWorking(true)
    setError(undefined)
    try {
      setJson(formatSigned(await window.api.signMessage(chosen.id, message)))
    } catch (e: any) {
      setJson(undefined)
      setError(e.message)
    } finally {
      setWorking(false)
    }
  }

  return (
    <section className="form" aria-label="sign a message">
      <h3 className="sec-title">sign a message</h3>
      <div className="muted small">
        TIP-191 signature: proves you control an address without sending a transaction. It costs nothing and cannot
        move funds, but anyone who sees it can reuse it where the same text is accepted: sign only text you read, and
        look for a domain, date or nonce in challenges.
      </div>
      {signable.length === 0 ? (
        <div className="muted">no key in this wallet can sign (watch-only addresses have no private key)</div>
      ) : (
        <>
          <Field label="signing key">
            <select value={chosen?.id} onChange={(e) => setId(Number(e.target.value))}>
              {signable.map((k) => (
                <option key={k.id} value={k.id}>
                  #{k.id} {k.label ? `${k.label} ` : ''}{short(k.address)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="message">
            <textarea rows={4} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="text to sign" />
          </Field>
          {problem && <div className="warn small">{problem}</div>}
          <div className="row">
            <button className="primary" disabled={!message || !!problem || working} onClick={sign}>
              {working ? 'signing…' : 'Sign message'}
            </button>
          </div>
          {error && <div className="warn small">{error}</div>}
          {json && (
            <>
              <textarea className="mono tx-json" readOnly rows={8} value={json} aria-label="signed message json" />
              <div className="row">
                <button
                  onClick={() => {
                    navigator.clipboard?.writeText(json)
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1200)
                  }}
                >
                  {copied ? 'copied' : 'copy json'}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  )
}

function Verify() {
  const [paste, setPaste] = useState('')
  const [address, setAddress] = useState('')
  const [message, setMessage] = useState('')
  const [signature, setSignature] = useState('')
  const [pasteNote, setPasteNote] = useState<{ ok: boolean; text: string }>()
  const [result, setResult] = useState<VerifyResult>()
  const [working, setWorking] = useState(false)
  const { keys } = useContext(TxContext)
  useEffect(() => setResult(undefined), [address, message, signature])

  const onPaste = (text: string) => {
    setPaste(text)
    if (!text.trim()) return setPasteNote(undefined)
    const p = parseSignedMessage(text)
    if (!p.ok) return setPasteNote({ ok: false, text: p.error })
    setAddress(p.value.address)
    setMessage(p.value.message)
    setSignature(p.value.signature)
    setPasteNote({ ok: true, text: 'fields filled from the json' })
  }

  const sigOk = !!normalizeSignature(signature)
  const ready = !!message && !checkMessage(message) && sigOk
  const verify = async () => {
    setWorking(true)
    try {
      setResult(await window.api.verifyMessage(message, signature, address || undefined))
    } catch (e: any) {
      setResult({ verdict: 'invalid', error: e.message })
    } finally {
      setWorking(false)
    }
  }
  const own = result?.recovered ? keys.find((k) => k.address === result.recovered) : undefined

  return (
    <section className="form" aria-label="verify a message">
      <h3 className="sec-title">verify a signature</h3>
      <Field label="signed message json (paste to fill the fields)">
        <textarea className="mono tx-json" rows={4} value={paste} onChange={(e) => onPaste(e.target.value)} placeholder='{"address": "T...", "message": "...", "signature": "0x...", "standard": "TIP-191"}' />
      </Field>
      {pasteNote && <div className={pasteNote.ok ? 'ok small' : 'warn small'}>{pasteNote.text}</div>}
      <Field label="address that signed (optional)">
        <AddressInput value={address} onChange={setAddress} keys={keys} />
      </Field>
      <Field label="message">
        <textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
      </Field>
      <Field label="signature (65 bytes hex)">
        <input value={signature} onChange={(e) => setSignature(e.target.value.trim())} placeholder="0x..." />
      </Field>
      {signature && !sigOk && <div className="warn small">a signature is 130 hex characters (65 bytes)</div>}
      <div className="row">
        <button className="primary" disabled={!ready || working} onClick={verify}>
          {working ? 'verifying…' : 'Verify'}
        </button>
      </div>
      {result && (
        <div role="status" className={result.verdict === 'match' ? 'ok' : result.verdict === 'unchecked' ? 'muted' : 'warn'}>
          <div>{VERDICT_TEXT[result.verdict]}</div>
          {result.error && <div className="small">{result.error}</div>}
          {result.recovered && (
            <div className="small mono-wrap">
              recovered {result.recovered}
              {own && ` · ${own.canSign ? `own key #${own.id}` : `watch-only #${own.id} (no key in this wallet)`}`}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

/** a wallet key (or a held permission) can sign for this account */
function useCanSign(from: PublicKey, keys: PublicKey[]) {
  const { perms } = useContext(TxContext)
  return walletCanSign(from, keys, perms)
}

function useAccountInfo(address: string | undefined, reload: unknown) {
  const [info, setInfo] = useState<AccountInfo>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    setInfo(undefined)
    setError(undefined)
    if (!address || address.length < 34) return
    let stale = false
    window.api.accountInfo(address).then((i) => !stale && setInfo(i), (e) => !stale && setError(e.message))
    return () => {
      stale = true
    }
  }, [address, reload])
  return { info, error }
}

function AccountName({ from, runTx, busy }: { from: PublicKey; runTx: RunTx; busy: boolean }) {
  const { keys } = useContext(TxContext)
  const canSign = useCanSign(from, keys)
  const [name, setName] = useState('')
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  const [reload, setReload] = useState(0)
  const { info, error } = useAccountInfo(from.address, reload)
  const problem = name ? checkAccountName(name) : undefined
  const named = !!info?.name
  const ready = !!info && info.activated && !named && !!name && !problem && canSign

  return (
    <section className="form" aria-label="account name">
      <h3 className="sec-title">account name</h3>
      <div className="muted small">
        A public name stored on chain for #{from.id}. TRON accepts it once per account: it cannot be changed or removed later.
      </div>
      {error && <div className="warn small">could not read the account: {error}</div>}
      {info && !info.activated && <div className="warn small">this account is not activated yet</div>}
      {named && (
        <div className="small">
          current name: <b>{info!.name}</b> (already set, it cannot be changed)
        </div>
      )}
      {info && info.activated && !named && <div className="muted small">no name set</div>}
      {!canSign && <div className="warn small">this wallet holds no key that can sign for this account (watch-only)</div>}
      <Field label="name">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. treasury" disabled={named} />
      </Field>
      {problem && <div className="warn small">{problem}</div>}
      <TxOptionsInput value={opts} onChange={setOpts} />
      <FeeEstimate action="setAccountName" args={[name]} opts={toOpts(opts)} enabled={ready} />
      <div className="row">
        <button
          className="primary"
          disabled={!ready || busy}
          onClick={async () => {
            const r = await runTx(
              `Set account name "${name}" #${from.id}`,
              () => window.api.setAccountName(from.id, name, toOpts(opts)),
              {
                action: 'setAccountName',
                args: [name],
                opts: toOpts(opts),
                rows: [{ label: 'name', value: name }, { label: 'on chain', value: 'public and permanent (one name per account)' }],
                findings: assessAccountName(info?.name || null)
              }
            )
            if (r?.ok) {
              setName('')
              setTimeout(() => setReload((n) => n + 1), 4000)
            }
          }}
        >
          Set name
        </button>
      </div>
    </section>
  )
}

function Activate({ from, keys, runTx, busy }: { from: PublicKey; keys: PublicKey[]; runTx: RunTx; busy: boolean }) {
  const canSign = useCanSign(from, keys)
  const [to, setTo] = useState('')
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  const guard = useRecipientGuard(from.address, to, 'call')
  const validTo = to.startsWith('T') && to.length === 34
  const { info, error } = useAccountInfo(validTo ? to : undefined, 0)
  const findings = validTo && (info || error) ? assessActivate(info ? info.activated : null, to === from.address) : []
  const ready = validTo && !!info && !info.activated && to !== from.address && guard.ok && canSign

  return (
    <section className="form" aria-label="activate an account">
      <h3 className="sec-title">activate an account</h3>
      <div className="muted small">
        Creates a new empty account for an address that has never been used. #{from.id} pays the fee (1 trx plus bandwidth);
        no funds are sent. Sending any trx to the address would activate it as well.
      </div>
      {!canSign && <div className="warn small">this wallet holds no key that can sign for this account (watch-only)</div>}
      <Field label="address to activate">
        <AddressInput value={to} onChange={setTo} keys={keys} exclude={from.address} />
      </Field>
      {guard.node}
      {findings.map((f) => (
        <div key={f.message} className={f.severity === 'high' ? 'warn small' : 'muted small'}>{f.message}</div>
      ))}
      {info && !info.activated && validTo && <div className="muted small">the address does not exist on chain yet</div>}
      <TxOptionsInput value={opts} onChange={setOpts} />
      <FeeEstimate action="activateAccount" args={[to]} opts={toOpts(opts)} enabled={ready} />
      <div className="row">
        <button
          className="primary"
          disabled={!ready || busy}
          onClick={() =>
            runTx(`Activate ${short(to)} from #${from.id}`, () => window.api.activateAccount(from.id, to, toOpts(opts)), {
              action: 'activateAccount',
              kind: 'call',
              to,
              args: [to],
              opts: toOpts(opts),
              rows: [{ label: 'effect', value: 'creates an empty account; no trx is sent' }],
              findings: assessActivate(info ? info.activated : null, to === from.address)
            })
          }
        >
          Activate
        </button>
      </div>
    </section>
  )
}
