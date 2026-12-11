import { useEffect, useState } from 'react'
import type { Balances, PublicKey } from '../../../shared/types'
import type { RunTx } from '../App'
import { fmt, short } from '../ui'
import { Modal, PasswordModal, SecretModal } from './Vault'

const SOURCE_LABEL: Record<PublicKey['source'], string> = {
  file: 'keys.json',
  hd: 'hd',
  random: 'random',
  imported: 'imported',
  watch: 'watch-only',
  ledger: 'ledger'
}

export function AccountActions({ k, keys, balances, allBalances, runTx, busy, onDistribute }: {
  k: PublicKey
  keys: PublicKey[]
  balances?: Balances
  allBalances: Record<string, Balances>
  runTx: RunTx
  busy: boolean
  /** open the groups tab's distribute panel with this account as the funder (ADR 0049) */
  onDistribute?: () => void
}) {
  const inVault = k.source !== 'file'
  const [editing, setEditing] = useState(false)
  const [label, setLabel] = useState(k.label ?? '')
  const [reveal, setReveal] = useState(false)
  const [secret, setSecret] = useState<string>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [err, setErr] = useState<string>()
  const [editingGroup, setEditingGroup] = useState(false)
  const [group, setGroup] = useState(k.group ?? '')
  const groupNames = [...new Set(keys.map((x) => x.group).filter((g): g is string => !!g))].sort()

  // activation funding
  const funders = keys.filter((x) => x.canSign && x.id !== k.id && (allBalances[x.address]?.trx ?? 0) > 1.1)
  const [fundFrom, setFundFrom] = useState<number>()
  const [fundAmount, setFundAmount] = useState('1')
  useEffect(() => {
    setLabel(k.label ?? '')
    setEditing(false)
    setErr(undefined)
  }, [k.id, k.label])
  useEffect(() => {
    setGroup(k.group ?? '')
    setEditingGroup(false)
  }, [k.id, k.group])
  useEffect(() => {
    if (!funders.some((f) => f.id === fundFrom)) setFundFrom(funders[0]?.id)
  }, [funders.map((f) => f.id).join(), fundFrom])

  const saveLabel = async () => {
    try {
      await window.api.renameKey(k.id, label)
      setEditing(false)
    } catch (e: any) {
      setErr(e.message)
    }
  }

  const saveGroup = async () => {
    try {
      await window.api.setKeyGroup(k.id, group)
      setEditingGroup(false)
    } catch (e: any) {
      setErr(e.message)
    }
  }

  return (
    <div className="account-actions">
      <div className="meta">
        <span className="tag">{SOURCE_LABEL[k.source]}</span>
        {k.hd && <span className="mono muted">{k.hd.path}</span>}
        {k.ledger && <span className="mono muted">{k.ledger.path}</span>}
        {inVault &&
          (editing ? (
            <form className="inline-edit" onSubmit={(e) => (e.preventDefault(), saveLabel())}>
              <input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} />
              <button className="link">save</button>
              <button type="button" className="link" onClick={() => setEditing(false)}>cancel</button>
            </form>
          ) : (
            <>
              <span>{k.label || <span className="muted">no label</span>}</span>
              <button className="link" onClick={() => setEditing(true)}>rename</button>
            </>
          ))}
        {editingGroup ? (
          <form className="inline-edit" onSubmit={(e) => (e.preventDefault(), saveGroup())}>
            <input autoFocus aria-label="group" list="group-names" maxLength={40} value={group} onChange={(e) => setGroup(e.target.value)} />
            <datalist id="group-names">{groupNames.map((g) => <option key={g} value={g} />)}</datalist>
            <button className="link">save</button>
            <button type="button" className="link" onClick={() => setEditingGroup(false)}>cancel</button>
          </form>
        ) : (
          <>
            <span>{k.group ? <><span className="muted">group</span> {k.group}</> : <span className="muted">no group</span>}</span>
            <button className="link" onClick={() => setEditingGroup(true)}>group</button>
          </>
        )}
        <span className="spacer" />
        {k.canSign && onDistribute && (
          <button className="link" title="Spread random TRX / token amounts from this account over an address group" onClick={onDistribute}>
            distribute to group…
          </button>
        )}
        {inVault && k.canSign && k.source !== 'ledger' && <button className="link" onClick={() => setReveal(true)}>show private key</button>}
        {inVault && <button className="link danger-link" onClick={() => setConfirmDelete(true)}>remove</button>}
      </div>
      {err && <div className="error">{err}</div>}

      {balances && !balances.activated && (
        <div className="activate">
          <span>Not activated yet. Fund it to create the account on chain:</span>
          {funders.length === 0 ? (
            <span className="muted">no funded key available</span>
          ) : (
            <span className="row">
              <span className="muted">send</span>
              <input className="count" value={fundAmount} onChange={(e) => setFundAmount(e.target.value)} />
              <span className="muted">trx from</span>
              <select value={fundFrom} onChange={(e) => setFundFrom(Number(e.target.value))}>
                {funders.map((f) => (
                  <option key={f.id} value={f.id}>
                    #{f.id} {f.label ? `${f.label} ` : ''}{short(f.address)} ({fmt(allBalances[f.address].trx, 1)} trx)
                  </option>
                ))}
              </select>
              <button
                className="primary"
                disabled={busy || !fundFrom || !(Number(fundAmount) > 0)}
                onClick={() =>
                  runTx(`Activate #${k.id}: send ${fundAmount} TRX #${fundFrom} → ${short(k.address)}`, () =>
                    window.api.sendTrx(fundFrom!, k.address, Number(fundAmount))
                  )
                }
              >
                fund
              </button>
            </span>
          )}
        </div>
      )}

      {reveal && (
        <PasswordModal
          title={`show private key #${k.id}`}
          confirmLabel="show"
          onClose={() => setReveal(false)}
          action={async (pw) => {
            setSecret(await window.api.revealPrivateKey(k.id, pw))
            setReveal(false)
          }}
        />
      )}
      {secret && (
        <SecretModal
          title={`private key #${k.id}`}
          secret={secret}
          note="Anyone with this key controls the address."
          onClose={() => setSecret(undefined)}
        />
      )}
      {confirmDelete && (
        <Modal title={`remove #${k.id} from vault`} onClose={() => setConfirmDelete(false)} danger>
          <div className="form">
            <p>
              <span className="mono">{k.address}</span> will be removed from the vault.
              {k.source === 'hd'
                ? ' Its seed stays in the vault, so the key itself is not lost.'
                : k.source === 'watch'
                  ? ''
                  : k.source === 'ledger'
                    ? ' The key stays on the device; you can add it again later.'
                  : ' Its private key is lost unless you have a copy.'}
            </p>
            <div className="actions">
              <button className="ghost" onClick={() => setConfirmDelete(false)}>cancel</button>
              <button
                className="danger"
                onClick={async () => {
                  try {
                    await window.api.deleteKey(k.id)
                  } catch (e: any) {
                    setErr(e.message)
                  }
                  setConfirmDelete(false)
                }}
              >
                remove
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
