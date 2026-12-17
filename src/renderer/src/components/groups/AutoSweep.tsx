import { useEffect, useMemo, useState } from 'react'
import type { NetworkId, PublicKey, TokenConfig } from '../../../../shared/types'
import { TRX } from '../../../../shared/fleet'
import {
  defaultProfile,
  profileError,
  profileId,
  type AutoMemberRow,
  type AutoProfile,
  type AutoProfileView,
  type AutoSweepState
} from '../../../../shared/autoSweep'
import { Actions, AddressInput, Addr, Field, Section, fmt, short } from '../../ui'

interface Props {
  from: PublicKey
  group: string
  members: PublicKey[]
  keys: PublicKey[]
  tokens: TokenConfig[]
  network: NetworkId
  busy: boolean
}

/** relative time: `in 3 min`, `5 min ago` */
function rel(ms: number | undefined, now: number): string {
  if (!ms) return ''
  const d = Math.round((ms - now) / 60_000)
  if (Math.abs(d) < 1) return ms > now ? 'in < 1 min' : 'just now'
  const t = Math.abs(d) < 120 ? `${Math.abs(d)} min` : `${Math.round(Math.abs(d) / 60)} h`
  return d > 0 ? `in ${t}` : `${t} ago`
}

const STATE_CLASS: Partial<Record<AutoMemberRow['state'], string>> = {
  swept: 'ok', failed: 'error', stuck: 'error', sweeping: 'warn', activating: 'warn', wait: 'warn', settle: 'muted', idle: 'muted', skip: 'muted'
}

/** ADR 0052: the group sweeps itself to one address while armed. */
export function AutoSweep({ from, group, members, keys, tokens, network, busy }: Props) {
  const [st, setSt] = useState<AutoSweepState>()
  const [err, setErr] = useState<string>()
  const [working, setWorking] = useState(false)
  const [now, setNow] = useState(Date.now())
  const id = profileId({ network, group })
  const view: AutoProfileView | undefined = st?.profiles.find((p) => p.id === id)
  const inGroup = useMemo(() => new Set(members.map((m) => m.address)), [members])
  const payers = keys.filter((k) => k.canSign && !k.ledger && !inGroup.has(k.address))
  const outside = keys.filter((k) => k.canSign && !inGroup.has(k.address))
  const [draft, setDraft] = useState<AutoProfile>(() =>
    defaultProfile(network, group, inGroup.has(from.address) ? (outside[0]?.address ?? '') : from.address, (payers.find((k) => k.id === from.id) ?? payers[0])?.id ?? 0, tokens.slice(0, 1).map((t) => t.id))
  )
  const [dirty, setDirty] = useState(false)

  useEffect(() => {
    window.api.autoSweepState().then(setSt, (e: Error) => setErr(e.message))
    const off = window.api.onAutoSweep(setSt)
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => (off(), clearInterval(t))
  }, [])
  // the saved profile is the form until it is edited
  useEffect(() => {
    if (view && !dirty) setDraft(view.profile)
  }, [view?.profile]) // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<AutoProfile>) => (setDraft((d) => ({ ...d, ...patch })), setDirty(true))
  const toggleAsset = (a: string) => {
    const has = draft.assets.includes(a)
    set({ assets: has ? draft.assets.filter((x) => x !== a) : [...draft.assets, a], min: has ? draft.min : { ...draft.min, [a]: draft.min[a] ?? '1' } })
  }
  const shapeErr = profileError(draft) ?? (inGroup.has(draft.destination) ? 'The destination is in the group: pick an address outside it' : undefined)
  const armed = !!view && view.status !== 'off'

  const call = async (fn: () => Promise<AutoSweepState>) => {
    setErr(undefined)
    setWorking(true)
    try {
      setSt(await fn())
    } catch (e: any) {
      setErr(e.message)
    } finally {
      setWorking(false)
    }
  }
  const saveProfile = () => call(async () => {
    const r = await window.api.autoSweepSave(draft)
    setDirty(false)
    return r
  })

  const sym = (a: string) => (a === TRX ? 'trx' : tokens.find((t) => t.id === a)?.symbol ?? a)
  const usage = view?.usage
  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const m of view?.members ?? []) c[m.state] = (c[m.state] ?? 0) + 1
    return c
  }, [view?.members])
  const rows = (view?.members ?? []).filter((m) => m.state !== 'idle' || m.lastAt)
  const logRows = (st?.log ?? []).filter((l) => l.profile === id).slice(-40).reverse()

  return (
    <div className="form fleet">
      <div className="muted small">
        While armed, the app sweeps what members of <b>{group}</b> receive to one address: on a live-mode hit (turn live
        mode on for instant sweeps) and on a periodic scan. It runs only while the app is open and the vault is unlocked.
        {network === 'mainnet' && ' Arming asks once in a system dialog; matching transactions are then signed without asking until you disarm.'}
      </div>

      {view && (
        <div className="row center">
          <span>
            status:{' '}
            <b className={view.status === 'paused' ? 'warn' : view.status === 'off' ? 'muted' : 'ok'}>{view.status === 'off' ? 'not armed' : view.status}</b>
            {view.reason && <span className="muted"> · {view.reason}</span>}
            {armed && view.nextScan && <span className="muted"> · next scan {rel(view.nextScan, now)}</span>}
          </span>
          <span className="spacer" />
          {armed ? (
            <>
              <button disabled={working} onClick={() => call(() => window.api.autoSweepScan(id))}>scan now</button>
              <button className="danger" disabled={working} onClick={() => call(() => window.api.autoSweepDisarm(id))}>disarm</button>
            </>
          ) : (
            <button className={network === 'mainnet' ? 'danger' : 'primary'} disabled={working || busy || dirty} title={dirty ? 'Save the profile first' : undefined} onClick={() => call(() => window.api.autoSweepArm(id))}>
              arm auto sweep
            </button>
          )}
        </div>
      )}

      <fieldset className="plain" disabled={working}>
        <Field label="sweep to (your key or a contact)">
          <AddressInput value={draft.destination} onChange={(v) => set({ destination: v })} keys={outside} />
        </Field>
        <div className="row center">
          <span className="muted small">assets · minimum</span>
          {[TRX, ...tokens.map((t) => t.id)].map((a) => (
            <span key={a} className="row center">
              <label className="check">
                <input type="checkbox" checked={draft.assets.includes(a)} onChange={() => toggleAsset(a)} />
                <span>{sym(a)}</span>
              </label>
              {draft.assets.includes(a) && (
                <input className="w-xs" inputMode="decimal" aria-label={`minimum ${sym(a)}`} value={draft.min[a] ?? ''} onChange={(e) => set({ min: { ...draft.min, [a]: e.target.value.replace(/[^0-9.]/g, '') } })} />
              )}
            </span>
          ))}
        </div>
        <div className="row center">
          <span className="muted small">gas</span>
          <div className="seg" role="group" aria-label="gas mode">
            <button type="button" className={draft.gas === 'trx' ? 'on' : ''} aria-pressed={draft.gas === 'trx'} onClick={() => set({ gas: 'trx' })} title="Members short of resources get a TRX top-up from the payer">trx top-up</button>
            <button type="button" className={draft.gas === 'zero-trx' ? 'on' : ''} aria-pressed={draft.gas === 'zero-trx'} onClick={() => set({ gas: 'zero-trx' })} title="Never send TRX to members: use their resources, lend the payer's stake, or wait">0 trx (resources)</button>
          </div>
          <Field label="gas payer">
            <select value={draft.payerId} onChange={(e) => set({ payerId: Number(e.target.value) })}>
              {payers.length === 0 && <option value="">no signable key outside the group</option>}
              {payers.map((k) => (
                <option key={k.id} value={k.id}>#{k.id} {k.label ?? short(k.address)}</option>
              ))}
            </select>
          </Field>
        </div>
        {draft.gas === 'zero-trx' && (
          <div className="row center">
            <label className="check">
              <input type="checkbox" checked={draft.lend} onChange={(e) => set({ lend: e.target.checked })} />
              <span>lend the payer's staked energy (activates members if needed, reclaimed after each member)</span>
            </label>
            <Field label="wait for energy (min)">
              <input className="w-xs" inputMode="numeric" value={draft.waitTimeoutMin} onChange={(e) => set({ waitTimeoutMin: Number(e.target.value.replace(/\D/g, '')) || 0 })} />
            </Field>
            <Field label="then">
              <select value={draft.onTimeout} onChange={(e) => set({ onTimeout: e.target.value as AutoProfile['onTimeout'] })}>
                <option value="alert">flag as stuck, keep waiting</option>
                <option value="topup">top up with trx</option>
              </select>
            </Field>
          </div>
        )}
        {draft.gas === 'zero-trx' && !draft.lend && (
          <div className="muted small">
            Nothing is sent, activated or delegated to members and none of their TRX is burned: a member is swept once its
            own energy and bandwidth cover the transfers (its stake, an outside delegation; a TRX deposit activates it).
            Its TRX goes only when bandwidth covers that transfer too.
          </div>
        )}
        <div className="row">
          {(draft.gas === 'trx' || draft.onTimeout === 'topup') && (
            <Field label="top-ups per day (trx)">
              <input className="w-xs" inputMode="decimal" value={draft.caps.topupTrx} onChange={(e) => set({ caps: { ...draft.caps, topupTrx: Number(e.target.value.replace(/[^0-9.]/g, '')) || 0 } })} />
            </Field>
          )}
          {(draft.gas === 'trx' || draft.lend || draft.onTimeout === 'topup') && (
            <Field label="activations per day">
              <input className="w-xs" inputMode="numeric" value={draft.caps.activations} onChange={(e) => set({ caps: { ...draft.caps, activations: Number(e.target.value.replace(/\D/g, '')) || 0 } })} />
            </Field>
          )}
          {draft.gas === 'zero-trx' && draft.lend && (
            <Field label="max stake per delegation (trx)">
              <input className="w-s" inputMode="numeric" value={draft.caps.lendTrx} onChange={(e) => set({ caps: { ...draft.caps, lendTrx: Number(e.target.value.replace(/\D/g, '')) || 0 } })} />
            </Field>
          )}
          <Field label="settle (s)">
            <input className="w-xs" inputMode="numeric" value={draft.settleSec} onChange={(e) => set({ settleSec: Number(e.target.value.replace(/\D/g, '')) || 0 })} />
          </Field>
          <Field label="scan every (min)">
            <input className="w-xs" inputMode="numeric" value={draft.scanMin} onChange={(e) => set({ scanMin: Number(e.target.value.replace(/\D/g, '')) || 0 })} />
          </Field>
        </div>
      </fieldset>

      {(shapeErr || err) && <div className={err ? 'error small' : 'warn small'} role={err ? 'alert' : undefined}>{err ?? `! ${shapeErr}`}</div>}
      {armed && dirty && <div className="warn small">Saving a change to what the approval covers disarms the profile: arm it again after saving.</div>}
      <Actions align="start">
        <button className={view ? '' : 'primary'} disabled={working || !!shapeErr || (!!view && !dirty)} onClick={saveProfile}>{view ? 'save changes' : 'save profile'}</button>
        {dirty && view && <button className="ghost" onClick={() => (setDraft(view.profile), setDirty(false))}>revert</button>}
        {view && <button disabled={working || busy} title="Reclaim delegations from the payer to this group that are still out" onClick={() => call(() => window.api.autoSweepReclaim(id))}>reclaim delegations</button>}
        {view && !armed && <button className="ghost" disabled={working} onClick={() => call(() => window.api.autoSweepDelete(id))}>delete profile</button>}
      </Actions>

      {armed && usage && (
        <div className="estimate">
          <div className="estimate-lines">
            <span>
              today: swept <b>{Object.entries(usage.swept).map(([a, n]) => `${fmt(n, 6)} ${sym(a)}`).join(' · ') || 'nothing yet'}</b>
            </span>
            <span className="muted">
              top-ups {fmt(usage.topupTrx, 2)} / {fmt(view!.profile.caps.topupTrx, 0)} trx · activations {usage.activations} / {view!.profile.caps.activations} · payer fees ≈ {fmt(usage.feesTrx, 2)} trx
            </span>
            <span className="muted">
              {view!.members.length} addresses
              {(['swept', 'settle', 'wait', 'stuck', 'failed', 'skip'] as const).filter((k) => counts[k]).map((k) => ` · ${counts[k]} ${k}`).join('')}
            </span>
          </div>
        </div>
      )}

      {armed && rows.length > 0 && (
        <Section title="addresses">
          <div className="table-scroll fleet-table">
            <table className="nodes hist">
              <thead>
                <tr>
                  <th>address</th>
                  <th>state</th>
                  <th>detail</th>
                  <th>next</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((m) => (
                  <tr key={m.address}>
                    <td>
                      {m.label && <span>{m.label} </span>}
                      <Addr address={m.address} />
                    </td>
                    <td className={STATE_CLASS[m.state]}>{m.state}</td>
                    <td className="muted">{m.reason ?? m.lastText}{m.lastAt && !m.reason ? ` · ${rel(m.lastAt, now)}` : ''}</td>
                    <td className="muted">{rel(m.nextCheck, now)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      {logRows.length > 0 && (
        <details className="small">
          <summary className="muted">log ({logRows.length})</summary>
          {logRows.map((l, i) => (
            <div key={i} className={l.level === 'error' ? 'error' : 'muted'}>
              {new Date(l.at).toLocaleTimeString('en-GB')} {l.text}{l.txid ? ` · ${short(l.txid)}` : ''}
            </div>
          ))}
        </details>
      )}
    </div>
  )
}
