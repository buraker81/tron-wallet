import { useEffect, useMemo, useState } from 'react'
import type { AccountPermissions, NetworkId, Permission, PublicKey } from '../../../shared/types'
import type { RunTx } from '../App'
import { AddressInput, Field, TxOptionsInput, EMPTY_TX_OPTS, toOpts, fmt } from '../ui'
import {
  TEMPLATES,
  buildTemplate,
  diffPermissions,
  validateProposal,
  type TemplateId
} from '../../../shared/permissionTemplates'
import { OperationsEditor } from './OperationsEditor'
import { FeeEstimate } from './FeeEstimate'

const WIZARD_TEMPLATES = TEMPLATES.filter((t) => t.id !== 'custom')
const FEE_TRX = 100

interface Props {
  from: PublicKey
  keys: PublicKey[]
  network: NetworkId
  runTx: RunTx
  busy: boolean
  current?: AccountPermissions
}

const slotsFor = (t: TemplateId) => (t === 'multisig' ? 3 : t === 'hotcold' ? 2 : 3)

/** Template-based permission setup: pick keys, see the diff and the lock-out checks, then send updatePermissions. */
export function PermissionWizard({ from, keys, network, runTx, busy, current }: Props) {
  const [template, setTemplate] = useState<TemplateId>('multisig')
  const [slots, setSlots] = useState<string[]>([])
  const [hot, setHot] = useState('')
  const [threshold, setThreshold] = useState(2)
  const [opsOverride, setOpsOverride] = useState<Record<number, string>>({})
  const [trx, setTrx] = useState<number>()
  const [confirmOwner, setConfirmOwner] = useState(false)
  const [txOpts, setTxOpts] = useState(EMPTY_TX_OPTS)

  const signable = keys.filter((k) => k.canSign)
  // prefill: the account's own key first, then other keys of this wallet
  const defaults = (n: number) => {
    const have = [from.address, ...signable.map((k) => k.address).filter((a) => a !== from.address)].slice(0, n)
    return [...have, ...Array(n - have.length).fill('')]
  }

  useEffect(() => {
    setSlots(defaults(slotsFor(template)))
    setHot(signable.find((k) => k.address !== from.address)?.address ?? '')
    setThreshold(template === 'hotcold' ? 1 : 2)
    setOpsOverride({})
    setConfirmOwner(false)
  }, [template, from.address])

  useEffect(() => {
    setTrx(undefined)
    window.api.balances(from.address).then((b) => setTrx(b.trx), () => setTrx(undefined))
  }, [from.address, network])

  const resize = (n: number) => setSlots((s) => (n <= s.length ? s.slice(0, n) : [...s, ...Array(n - s.length).fill('')]))

  const proposal = useMemo(() => {
    const p = buildTemplate(template, { keys: slots, hot, threshold })
    return { owner: p.owner, actives: p.actives.map((a, i) => (opsOverride[i] ? { ...a, operations: opsOverride[i] } : a)) }
  }, [template, slots, hot, threshold, opsOverride])

  const check = validateProposal(proposal, { address: from.address, held: keys, trx: trx ?? 0, feeTrx: FEE_TRX, current })
  const filled = slots.filter((a) => a.trim()).length
  const own: string[] = []
  if (template === 'multisig' && filled !== 3) own.push('2-of-3 needs exactly 3 keys')
  if (template === 'team' && filled < 2) own.push('a team needs at least 2 members')
  if (template === 'hotcold' && !hot.trim()) own.push('pick a hot key')
  if (template === 'hotcold' && filled < 1) own.push('pick at least one cold key')
  const errors = [...own, ...(trx === undefined ? check.errors.filter((e) => !e.startsWith('not enough trx')) : check.errors)]
  const diff = diffPermissions(current, proposal)
  const clean = (p: Permission): Permission => ({
    ...p,
    threshold: Number(p.threshold),
    keys: p.keys.map((k) => ({ address: k.address, weight: Number(k.weight) }))
  })
  const args = [clean(proposal.owner), proposal.actives.map(clean)]
  const canSend = !busy && !errors.length && (!check.needsOwnerConfirm || confirmOwner)

  const submit = () =>
    runTx(
      `Update permissions #${from.id} (${template})`,
      () => window.api.updatePermissions(from.id, args[0] as Permission, args[1] as Permission[], toOpts(txOpts)),
      { action: 'updatePermissions', args, opts: toOpts(txOpts) }
    )

  const setSlot = (i: number, v: string) => setSlots((s) => s.map((x, j) => (j === i ? v : x)))
  const tpl = WIZARD_TEMPLATES.find((t) => t.id === template)!
  const slotLabel = template === 'hotcold' ? 'cold keys' : template === 'team' ? 'members' : 'keys'

  return (
    <div className="form">
      <div className="row">
        {WIZARD_TEMPLATES.map((t) => (
          <button key={t.id} className={template === t.id ? 'primary' : ''} onClick={() => setTemplate(t.id)}>
            {t.name}
          </button>
        ))}
      </div>
      <div className="muted small">{tpl.help}</div>

      <div className="card perm">
        <b>{slotLabel}</b>
        {template !== 'multisig' && (
          <div className="row">
            <Field label={template === 'hotcold' ? 'cold keys (1-3)' : 'members (2-5)'}>
              <input
                value={slots.length}
                style={{ width: 70 }}
                onChange={(e) => {
                  const n = Number(e.target.value.replace(/[^0-9]/g, ''))
                  if (n) resize(Math.min(template === 'hotcold' ? 3 : 5, n))
                }}
              />
            </Field>
            <Field label={template === 'hotcold' ? 'owner threshold' : 'required signatures (active)'}>
              <input
                value={threshold}
                style={{ width: 70 }}
                className={threshold > slots.length || threshold < 1 ? 'invalid' : ''}
                onChange={(e) => setThreshold(Number(e.target.value.replace(/[^0-9]/g, '')))}
              />
            </Field>
          </div>
        )}
        {slots.map((a, i) => (
          <AddressInput key={i} value={a} onChange={(v) => setSlot(i, v)} keys={keys} />
        ))}
        {template === 'hotcold' && (
          <Field label="hot key (transfers only by default)">
            <AddressInput value={hot} onChange={setHot} keys={keys} />
          </Field>
        )}
      </div>

      {proposal.actives.map((a, i) => (
        <div key={i} className="card perm">
          <b>
            active "{a.permission_name}" · threshold {a.threshold} · {a.keys.length} key(s)
          </b>
          <OperationsEditor value={a.operations!} onChange={(v) => setOpsOverride((o) => ({ ...o, [i]: v }))} />
        </div>
      ))}

      <div className="card">
        <b>changes vs on-chain</b>
        {diff.map((l, i) => (
          <div key={i} className={`small mono-wrap ${l.kind === 'added' ? 'ok' : l.kind === 'removed' ? 'error' : l.kind === 'changed' ? 'warn' : 'muted'}`}>
            {l.kind === 'added' ? '+ ' : l.kind === 'removed' ? '- ' : l.kind === 'changed' ? '~ ' : '  '}
            {l.text}
          </div>
        ))}
      </div>

      {errors.map((e, i) => (
        <div key={i} className="error small">{e}</div>
      ))}
      {!errors.length && check.warnings.map((w, i) => (
        <div key={i} className="warn small">{w}</div>
      ))}
      {check.needsOwnerConfirm && (
        <label className="row small">
          <input type="checkbox" checked={confirmOwner} onChange={(e) => setConfirmOwner(e.target.checked)} />
          <span>i control the owner keys outside this app; the account can be locked if i do not</span>
        </label>
      )}

      <TxOptionsInput value={txOpts} onChange={setTxOpts} />
      <FeeEstimate action="updatePermissions" args={args} opts={toOpts(txOpts)} enabled={!errors.length} />
      <div className="muted small">update fee {FEE_TRX} trx{trx !== undefined && ` · balance ${fmt(trx, 2)} trx`}</div>
      <button className="primary danger" disabled={!canSend} onClick={submit}>
        apply {tpl.name}
      </button>
    </div>
  )
}
