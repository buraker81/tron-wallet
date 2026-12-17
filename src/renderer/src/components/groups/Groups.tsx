import { useEffect, useMemo, useState } from 'react'
import type { Balances, MnemonicInfo, NetworkId, PublicKey, TokenConfig } from '../../../../shared/types'
import { MAX_GROUP_CREATE, nextLabelNumber, numberedLabels } from '../../../../shared/fleet'
import type { RunTx } from '../../App'
import { Actions, EmptyState, Field, Status } from '../../ui'
import { collapseGroup } from '../AccountList'
import { Count } from './parts'
import { Distribute } from './Distribute'
import { Members } from './Members'
import { Sweep } from './Sweep'
import { AutoSweep } from './AutoSweep'

export type GroupsPanel = 'members' | 'distribute' | 'sweep' | 'auto' | 'new'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  tokens: TokenConfig[]
  balances: Record<string, Balances>
  network: NetworkId
  runTx: RunTx
  busy: boolean
  vaultUnlocked: boolean
  /** open a panel from outside (account header, palette); a new `seq` applies it again */
  request?: { panel: GroupsPanel; seq: number }
  onSelect: (id: number) => void
  onRefresh: (addresses: string[]) => void
}

const LS_GROUP = 'fleet-group'
const NEW_SEED = '__new__'

/** ADR 0049: create many HD addresses into a group, fund them with random amounts, sweep them back. */
export function Groups({ from, keys, tokens, balances, network, runTx, busy, vaultUnlocked, request, onSelect, onRefresh }: Props) {
  const groups = useMemo(() => {
    const m = new Map<string, number>()
    for (const k of keys) if (k.group) m.set(k.group, (m.get(k.group) ?? 0) + 1)
    return [...m].sort((a, b) => a[0].localeCompare(b[0]))
  }, [keys])
  const names = groups.map(([g]) => g)
  const [group, setGroup] = useState(() => localStorage.getItem(LS_GROUP) ?? '')
  const [panel, setPanel] = useState<GroupsPanel>('members')
  const current = names.includes(group) ? group : from.group && names.includes(from.group) ? from.group : (names[0] ?? '')
  useEffect(() => {
    if (current) localStorage.setItem(LS_GROUP, current)
  }, [current])
  useEffect(() => {
    if (request) setPanel(request.panel)
  }, [request?.seq]) // eslint-disable-line react-hooks/exhaustive-deps
  const members = useMemo(() => keys.filter((k) => k.group === current), [keys, current])
  const allGrouped = useMemo(() => keys.filter((k) => k.group), [keys])
  const showNew = panel === 'new' || !names.length
  const [notice, setNotice] = useState<string>()

  return (
    <div className="fleet-wrap">
      <div className="row center fleet-bar">
        {names.length > 0 && (
          <Field label="group">
            <select value={current} onChange={(e) => (setGroup(e.target.value), panel === 'new' && setPanel('members'))}>
              {groups.map(([g, n]) => (
                <option key={g} value={g}>{g} ({n})</option>
              ))}
            </select>
          </Field>
        )}
        {names.length > 0 && (
          <div className="seg" role="group" aria-label="group panel">
            {(['members', 'distribute', 'sweep', 'auto'] as const).map((p) => (
              <button key={p} className={panel === p ? 'on' : ''} aria-pressed={panel === p} onClick={() => setPanel(p)}>{p}</button>
            ))}
          </div>
        )}
        <span className="spacer" />
        <button className={showNew ? 'on' : ''} onClick={() => setPanel('new')}>new group</button>
      </div>

      {notice && !showNew && (
        <div className="ok small fleet-notice" role="status">
          {notice}{' '}
          <button className="link" onClick={() => setNotice(undefined)}>dismiss</button>
        </div>
      )}
      {showNew ? (
        <NewGroup
          keys={keys}
          names={names}
          vaultUnlocked={vaultUnlocked}
          first={!names.length}
          onCancel={names.length ? () => setPanel('members') : undefined}
          onCreated={(g, n, newSeed) => {
            collapseGroup(g) // many addresses: the sidebar shows one row for the group
            setGroup(g)
            setPanel('distribute')
            setNotice(`created ${n} addresses in ${g}.${newSeed ? ` Back up the new seed “${g}” (vault → show phrase, or an encrypted backup).` : ''}`)
          }}
        />
      ) : !members.length ? (
        <Status kind="empty">this group is empty</Status>
      ) : panel === 'members' ? (
        <Members
          key={current}
          group={current}
          members={members}
          groupNames={names}
          tokens={tokens}
          balances={balances}
          onSelect={onSelect}
          onRefresh={onRefresh}
          onMoved={(g) => g && setGroup(g)}
          allGrouped={allGrouped}
          network={network}
        />
      ) : panel === 'distribute' ? (
        <Distribute key={`${current}|${from.id}|${network}`} from={from} group={current} members={members} tokens={tokens} balances={balances} network={network} runTx={runTx} busy={busy} onRefresh={onRefresh} />
      ) : panel === 'auto' ? (
        <AutoSweep key={`${current}|${network}`} from={from} group={current} members={members} keys={keys} tokens={tokens} network={network} busy={busy} />
      ) : (
        <Sweep key={`${current}|${network}`} from={from} group={current} members={members} keys={keys} tokens={tokens} balances={balances} network={network} runTx={runTx} busy={busy} onRefresh={onRefresh} />
      )}
    </div>
  )
}

function NewGroup({ keys, names, vaultUnlocked, first, onCancel, onCreated }: {
  keys: PublicKey[]
  names: string[]
  vaultUnlocked: boolean
  first: boolean
  onCancel?: () => void
  onCreated: (group: string, count: number, newSeed: boolean) => void
}) {
  const [name, setName] = useState('')
  const [prefix, setPrefix] = useState('')
  const [count, setCount] = useState(20)
  const [seeds, setSeeds] = useState<MnemonicInfo[]>()
  const [seed, setSeed] = useState(NEW_SEED)
  const [err, setErr] = useState<string>()
  const [working, setWorking] = useState(false)

  useEffect(() => {
    if (!vaultUnlocked) return setSeeds(undefined)
    window.api.listMnemonics().then((list) => {
      setSeeds(list)
      if (list.length) setSeed((s) => (s === NEW_SEED ? list[0].id : s))
    }, (e: Error) => setErr(e.message))
  }, [vaultUnlocked])

  const g = name.trim().replace(/ +/g, ' ')
  const p = (prefix.trim() || g).replace(/\s+/g, ' ')
  const start = p ? nextLabelNumber(keys.map((k) => k.label), p) : 1
  const sample = p && count > 0 ? numberedLabels(p, count, start) : []
  const exists = names.includes(g)
  const valid = g.length > 0 && g.length <= 40 && count >= 1 && count <= MAX_GROUP_CREATE && !!p

  const create = async () => {
    setErr(undefined)
    setWorking(true)
    try {
      let id = seed
      if (seed === NEW_SEED) id = (await window.api.createMnemonic(g, 12)).id
      const made = await window.api.createGroupKeys(id, count, g, p)
      onCreated(g, made.length, seed === NEW_SEED)
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setWorking(false)
    }
  }

  if (!vaultUnlocked) {
    return (
      <EmptyState title="unlock the vault">
        Address groups are HD keys kept in the encrypted vault. Create or unlock the vault (vault button at the top),
        then come back here.
      </EmptyState>
    )
  }
  return (
    <form className="form fleet" onSubmit={(e) => (e.preventDefault(), valid && create())}>
      {first && (
        <div className="muted">
          Create many addresses at once, name them and keep them in a group. Then fund them from one account with
          random amounts (distribute) and later move everything back to one address (sweep). The group shows as one
          collapsed row in the sidebar.
        </div>
      )}
      <div className="row">
        <Field label="group name">
          <input autoFocus maxLength={40} value={name} onChange={(e) => setName(e.target.value)} placeholder="airdrop-a" />
        </Field>
        <Field label="address names">
          <input maxLength={150} value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder={g || 'same as the group'} />
        </Field>
        <Count label="how many" value={count} onChange={setCount} max={MAX_GROUP_CREATE} />
      </div>
      <Field label="hd seed">
        <select value={seed} onChange={(e) => setSeed(e.target.value)}>
          {(seeds ?? []).map((m) => (
            <option key={m.id} value={m.id}>{m.name} ({m.words} words, next index {m.nextIndex})</option>
          ))}
          <option value={NEW_SEED}>new 12-word seed named after the group</option>
        </select>
      </Field>
      <div className="muted small">
        {sample.length > 0 && (
          <>
            names {sample[0]}{sample.length > 1 && ` … ${sample[sample.length - 1]}`}
            {start > 1 && ` (numbering continues after ${p} ${start - 1})`}
            {exists && ` · adds to the existing group ${g}`}
          </>
        )}
      </div>
      {seed === NEW_SEED && (
        <div className="muted small">A new seed is stored in the vault. Back it up (vault → show phrase, or settings → encrypted backup): it restores every address of the group.</div>
      )}
      {err && <div className="error small" role="alert">{err}</div>}
      <Actions align="start">
        {onCancel && <button type="button" className="ghost" onClick={onCancel}>cancel</button>}
        <button className="primary" disabled={!valid || working}>{working ? 'creating…' : `create ${count} addresses`}</button>
      </Actions>
    </form>
  )
}
