import { useEffect, useState } from 'react'
import type { ContractAbiResult, ContractReadResult, PublicKey, TokenConfig } from '../../../shared/types'
import {
  entrySignature, exampleValue, groupMethods, normalizeAbi, paramError, paramType, parseSignature, parseTypeList,
  parseTypeNode, prepareCall, type AbiEntry, type AbiParam, type ContractCallInput
} from '../../../shared/abi'
import type { RunTx } from '../App'
import { Field, TxOptionsInput, EMPTY_TX_OPTS, fmt, short, toOpts } from '../ui'
import { FeeEstimate } from './FeeEstimate'
import type { TxReview } from './Review'
import { assessCall } from '../../../shared/reviewRules'
import { useRecipientGuard } from './RecipientGuard'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  runTx: RunTx
  busy: boolean
  tokens: TokenConfig[]
}

type Mode = 'read' | 'send'

/** common token functions: signature, return types, mode */
const PRESETS: { sig: string; out: string; mode: Mode }[] = [
  { sig: 'balanceOf(address)', out: 'uint256', mode: 'read' },
  { sig: 'name()', out: 'string', mode: 'read' },
  { sig: 'symbol()', out: 'string', mode: 'read' },
  { sig: 'decimals()', out: 'uint8', mode: 'read' },
  { sig: 'totalSupply()', out: 'uint256', mode: 'read' },
  { sig: 'allowance(address,address)', out: 'uint256', mode: 'read' },
  { sig: 'transfer(address,uint256)', out: 'bool', mode: 'send' },
  { sig: 'approve(address,uint256)', out: 'bool', mode: 'send' },
  { sig: 'transferFrom(address,address,uint256)', out: 'bool', mode: 'send' }
]

const PLACEHOLDER: Record<string, string> = {
  address: 'T...',
  bool: 'true / false',
  string: 'text',
  bytes: '0x...'
}
const placeholder = (type: string) => {
  const n = parseTypeNode(type)
  if (n && (n.components || n.dims.length > 1)) return `JSON, e.g. ${exampleValue(type)}`
  if (type.endsWith(']')) return type.startsWith('string') ? '["a","b"]' : 'comma-separated or JSON array'
  return PLACEHOLDER[type] ?? (/^bytes\d+$/.test(type) ? `0x + ${Number(type.slice(5)) * 2} hex digits` : 'integer (decimal or 0x hex)')
}

/** tuples / nested arrays are typed as JSON: use a multi-line box */
const isJsonType = (type: string) => {
  const n = parseTypeNode(type)
  return !!n && (!!n.components || n.dims.length > 1)
}

/** "(address to, uint256 amount)[]": the type with component names, for the hint under a parameter */
const describeParam = (p: AbiParam): string => {
  if (!p.type.startsWith('tuple')) return p.name ? `${p.type} ${p.name}` : p.type
  const inner = (p.components ?? []).map(describeParam).join(', ')
  return `(${inner})${p.type.slice(5)}${p.name ? ' ' + p.name : ''}`
}

const safe = <T,>(f: () => T, fallback: T): T => {
  try {
    return f()
  } catch {
    return fallback
  }
}

const err = (f: () => unknown): string | undefined => {
  try {
    f()
    return undefined
  } catch (e: any) {
    return e.message
  }
}

/** Custom smart contract call: constant read (decoded) or signed send through the usual pipeline. */
export function Contract({ from, keys, runTx, busy, tokens }: Props) {
  const [contract, setContract] = useState('')
  const [signature, setSignature] = useState('')
  const [values, setValues] = useState<string[]>([])
  const [callValue, setCallValue] = useState('')
  const [feeLimit, setFeeLimit] = useState('100')
  const [outputs, setOutputs] = useState('')
  const [mode, setMode] = useState<Mode>('read')
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  const [reading, setReading] = useState(false)
  const [result, setResult] = useState<ContractReadResult & { label: string }>()
  const [readError, setReadError] = useState<string>()
  // W10: ABI loaded from chain or pasted, and the picked method
  const [abi, setAbi] = useState<{ entries: AbiEntry[]; source: string; proxy?: ContractAbiResult['proxy'] }>()
  const [abiLoading, setAbiLoading] = useState(false)
  const [abiError, setAbiError] = useState<string>()
  const [pasteOpen, setPasteOpen] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [impl, setImpl] = useState('')
  const [picked, setPicked] = useState<AbiEntry>()

  const sigError = signature.trim() ? err(() => parseSignature(signature)) : undefined
  const types = signature.trim() && !sigError ? parseSignature(signature).types : []
  // the picked method only counts while the signature field still matches it (manual edits unlink it)
  const entry = picked && safe(() => entrySignature(picked) === parseSignature(signature).signature, false) ? picked : undefined
  const specOf = (i: number): AbiParam | undefined => entry?.inputs[i]
  const vals = types.map((_, i) => values[i] ?? '')
  const contractError = contract && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(contract) ? 'not a TRON address (T…, 34 chars)' : undefined
  const outputsError = mode === 'read' && outputs.trim() ? err(() => parseTypeList(outputs)) : undefined
  const call: ContractCallInput = { contract, signature, values: vals, callValue: callValue.trim(), feeLimit: feeLimit.trim(), ...(entry ? { inputs: entry.inputs } : {}) }
  const callError = err(() => prepareCall(call))
  // send mode: the contract itself and the receiver / spender argument of transfer-like calls go through the guard
  const sendMode = mode === 'send'
  const sigName = signature.trim().split('(')[0]
  const recvIndex = /^transferFrom$/i.test(sigName) ? 1 : /^(transfer|approve|safeTransfer|increaseAllowance)$/i.test(sigName) ? 0 : -1
  const recvAddr = recvIndex >= 0 && types[recvIndex] === 'address' ? (vals[recvIndex] ?? '').trim() : ''
  const contractGuard = useRecipientGuard(from.address, sendMode ? contract : '', 'call')
  const recvGuard = useRecipientGuard(from.address, sendMode ? recvAddr : '', /^transfer/i.test(sigName) ? 'token' : 'call', contract)
  const valid = !!contract && !!signature.trim() && !callError && !outputsError
  const sendOk = valid && contractGuard.ok && recvGuard.ok

  const setValue = (i: number, v: string) => setValues((list) => vals.map((x, j) => (j === i ? v : (list[j] ?? x))))
  const preset = (sig: string) => {
    const p = PRESETS.find((x) => x.sig === sig)
    if (!p) return
    setPicked(undefined)
    setSignature(p.sig)
    setOutputs(p.out)
    setMode(p.mode)
    setValues(p.sig === 'balanceOf(address)' ? [from.address] : [])
  }

  const contractOk = /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(contract)
  const loadAbi = async (address: string, fresh = false, note = 'chain') => {
    setAbiLoading(true)
    setAbiError(undefined)
    try {
      const r = await window.api.contractAbi(address, fresh)
      setAbi({ entries: r.entries, source: `${note}${r.name ? ` · ${r.name}` : ''} · ${short(r.address)}${r.cached ? ' · cached' : ''}`, proxy: r.proxy })
      setPicked(undefined)
      if (r.proxy?.implementation) setImpl(r.proxy.implementation)
    } catch (e: any) {
      setAbi(undefined)
      setAbiError(e.message)
    } finally {
      setAbiLoading(false)
    }
  }
  const usePasted = () => {
    try {
      setAbi({ entries: normalizeAbi(pasteText.trim()), source: 'pasted' })
      setAbiError(undefined)
      setPicked(undefined)
      setPasteOpen(false)
    } catch (e: any) {
      setAbiError(e.message)
    }
  }
  // a new contract address means a new ABI
  useEffect(() => {
    setAbi(undefined)
    setPicked(undefined)
    setAbiError(undefined)
  }, [contract])
  const methods = abi ? groupMethods(abi.entries) : undefined
  const pick = (sig: string) => {
    const e = abi?.entries.find((x) => x.type === 'function' && entrySignature(x) === sig)
    if (!e) return
    const isRead = e.stateMutability === 'view' || e.stateMutability === 'pure'
    setPicked(e)
    setSignature(sig)
    setOutputs(safe(() => e.outputs.map(paramType).join(','), ''))
    setMode(isRead ? 'read' : 'send')
    setValues(isRead && e.inputs[0]?.type === 'address' ? [from.address] : [])
    if (e.stateMutability !== 'payable') setCallValue('')
  }
  const autoOutputs = entry ? safe(() => entry.outputs.map(paramType).join(','), '') : ''
  const outputAbi = entry && entry.outputs.length && outputs.trim() === autoOutputs ? entry.outputs : undefined

  const read = async () => {
    setReading(true)
    setReadError(undefined)
    try {
      const r = await window.api.contractRead(call, from.address, outputs.trim() || undefined, outputAbi)
      setResult({ ...r, label: `${parseSignature(signature).signature} on ${short(contract)}` })
    } catch (e: any) {
      setResult(undefined)
      setReadError(e.message)
    } finally {
      setReading(false)
    }
  }

  const callValuePrepared = () => {
    try {
      return prepareCall(call).callValueSun
    } catch {
      return 0
    }
  }

  const send = () =>
    runTx(`Call ${parseSignature(signature).signature} on ${short(contract)} from #${from.id}`, () =>
      window.api.contractCall(from.id, call, toOpts(opts)),
      {
        action: 'contractCall', kind: 'call', to: contract, args: [call], opts: toOpts(opts),
        rows: [
          { label: 'function', value: <span className="mono-wrap">{parseSignature(signature).signature}</span> },
          ...types.map((t, i) => ({ label: `arg ${i + 1}`, value: <><span className="muted">{t}</span> <span className="mono-wrap">{vals[i] || '(empty)'}</span></> })),
          { label: 'call value', value: `${callValue.trim() || '0'} trx` },
          { label: 'fee limit', value: `${feeLimit.trim() || '100'} trx` }
        ],
        findings: assessCall(signature, vals, callValuePrepared())
      } satisfies TxReview
    )

  return (
    <div className="form">
      <div className="row">
        <Field label="Contract">
          <div className="addr-input">
            <input value={contract} onChange={(e) => setContract(e.target.value.trim())} placeholder="T..." />
            <select aria-label="pick a saved contract" value="" onChange={(e) => e.target.value && setContract(e.target.value)}>
              <option value="">Pick a token…</option>
              {tokens
                .filter((t) => t.type === 'trc20')
                .map((t) => (
                  <option key={t.id} value={t.address}>
                    {t.symbol} {short(t.address)}
                  </option>
                ))}
            </select>
          </div>
        </Field>
      </div>
      {contractError && <div className="warn small">! contract: {contractError}</div>}
      {sendMode && contractGuard.node}
      <div className="row">
        <button disabled={!contractOk || abiLoading} onClick={() => loadAbi(contract)}>
          {abiLoading ? 'loading abi…' : 'load abi'}
        </button>
        {abi && abi.source !== 'pasted' && (
          <button disabled={abiLoading} onClick={() => loadAbi(contract, true)}>
            reload
          </button>
        )}
        <button onClick={() => setPasteOpen((o) => !o)}>{pasteOpen ? 'Hide paste' : 'Paste abi json'}</button>
        {methods && (
          <Field label={`Method (${abi!.source})`}>
            <select value={entry ? entrySignature(entry) : ''} onChange={(e) => pick(e.target.value)} style={{ minWidth: 320 }}>
              <option value="">Pick a method…</option>
              {methods.read.length > 0 && (
                <optgroup label={`read (${methods.read.length})`}>
                  {methods.read.map((m) => (
                    <option key={entrySignature(m)} value={entrySignature(m)}>
                      {entrySignature(m)}
                    </option>
                  ))}
                </optgroup>
              )}
              {methods.write.length > 0 && (
                <optgroup label={`write (${methods.write.length})`}>
                  {methods.write.map((m) => (
                    <option key={entrySignature(m)} value={entrySignature(m)}>
                      {entrySignature(m)}
                      {m.stateMutability === 'payable' ? ' · payable' : ''}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </Field>
        )}
      </div>
      {abiError && <div className="warn small">! abi: {abiError}</div>}
      {pasteOpen && (
        <div className="field">
          <span className="field-label">ABI JSON (array, or an object with "abi")</span>
          <textarea className="tx-json" rows={6} value={pasteText} onChange={(e) => setPasteText(e.target.value)} placeholder='[{"type":"function","name":"balanceOf","stateMutability":"view","inputs":[{"name":"a","type":"address"}],"outputs":[{"type":"uint256"}]}]' />
          <div className="row">
            <button disabled={!pasteText.trim()} onClick={usePasted}>
              Use this abi
            </button>
          </div>
        </div>
      )}
      {abi?.proxy && (
        <div className="warn small">
          ! this looks like a proxy ({abi.proxy.reason}): the methods above are the proxy's own, not the implementation's.
          <div className="row">
            <input value={impl} onChange={(e) => setImpl(e.target.value.trim())} placeholder="implementation address T…" style={{ minWidth: 300 }} />
            <button disabled={!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(impl) || abiLoading} onClick={() => loadAbi(impl, false, 'implementation')}>
              Load abi of implementation
            </button>
            <span className="muted">calls still go to {short(contract)}</span>
          </div>
        </div>
      )}
      {methods && methods.other > 0 && <div className="muted small">{methods.other} other abi entries (events, errors, constructor, fallback) are not callable here.</div>}
      <div className="row">
        <Field label="Function signature">
          <input
            value={signature}
            onChange={(e) => setSignature(e.target.value)}
            placeholder="transfer(address,uint256)"
            style={{ minWidth: 340 }}
          />
        </Field>
        <Field label="Examples">
          <select aria-label="argument preset" value="" onChange={(e) => preset(e.target.value)}>
            <option value="">Pick…</option>
            {PRESETS.map((p) => (
              <option key={p.sig} value={p.sig}>
                {p.mode} · {p.sig}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {sigError && <div className="warn small">! {sigError}</div>}

      {types.length > 0 && (
        <div className="field">
          <span className="field-label">Parameters</span>
          <div className="params">
            {types.map((type, i) => {
              const e = vals[i] !== '' || type === 'string' ? paramError(type, vals[i], specOf(i)) : undefined
              return (
                <div key={i} className="param-row">
                  <span className="muted" title={specOf(i) ? describeParam(specOf(i)!) : type}>
                    {i + 1}. {specOf(i)?.name ? `${specOf(i)!.name} ` : ''}
                    {type.length > 18 ? type.slice(0, 16) + '…' : type}
                  </span>
                  {isJsonType(type) ? (
                    <textarea className="tx-json" rows={3} value={vals[i]} onChange={(ev) => setValue(i, ev.target.value)} placeholder={placeholder(type)} />
                  ) : (
                    <input value={vals[i]} onChange={(ev) => setValue(i, ev.target.value)} placeholder={placeholder(type)} />
                  )}
                  {type === 'address' && (
                    <select aria-label={`pick a value for argument ${i + 1}`} value="" onChange={(ev) => ev.target.value && setValue(i, ev.target.value)}>
                      <option value="">Keys…</option>
                      {keys.map((k) => (
                        <option key={k.id} value={k.address}>
                          #{k.id} {short(k.address)}
                        </option>
                      ))}
                    </select>
                  )}
                  {specOf(i) && type.includes('(') && <span className="muted small" style={{ gridColumn: '2 / -1' }}>{describeParam(specOf(i)!)}</span>}
                  {e && <span className="warn small">! {isJsonType(type) ? e : e.replace(/^[^:]+: /, '')}</span>}
                </div>
              )
            })}
          </div>
        </div>
      )}

      <div className="row">
        <Field label="Mode">
          <div className="seg">
            {(['read', 'send'] as const).map((m) => (
              <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>
                {m}
              </button>
            ))}
          </div>
        </Field>
        <Field label="Call value (TRX)">
          <input value={callValue} onChange={(e) => setCallValue(e.target.value)} placeholder="0" style={{ width: 120 }} />
        </Field>
        {mode === 'send' ? (
          <Field label="Fee limit (TRX)">
            <input value={feeLimit} onChange={(e) => setFeeLimit(e.target.value)} placeholder="100" style={{ width: 120 }} />
          </Field>
        ) : (
          <Field label="Output types (optional)">
            <input value={outputs} onChange={(e) => setOutputs(e.target.value)} placeholder="uint256,string" style={{ minWidth: 220 }} />
          </Field>
        )}
      </div>
      {outputsError && <div className="warn small">! output types: {outputsError}</div>}
      {callError && contract && !contractError && signature.trim() && !sigError && !/^parameter \d/.test(callError) && (
        <div className="warn small">! {callError}</div>
      )}

      {mode === 'read' ? (
        <>
          <div className="muted small">
            Constant call (triggerconstantcontract) as {short(from.address)}: nothing is signed or broadcast.
          </div>
          <button className="primary" disabled={!valid || reading} onClick={read}>
            {reading ? 'Calling…' : 'Call (read)'}
          </button>
          {readError && <div className="warn">! {readError}</div>}
          {result && (
            <div className="estimate">
              <div className="estimate-total">
                <span className="muted">{result.label}</span>
                <b>{result.ok ? 'ok' : 'reverted'}</b>
                <span className="muted">energy used {fmt(result.energyUsed, 0)}</span>
              </div>
              <div className="estimate-lines">
                {result.error && <span className="warn">! {result.error}</span>}
                {result.decoded?.map((d, i) => (
                  <span key={i} className="mono-wrap">
                    {d.name && <b>{d.name} </b>}
                    <span className="muted">{d.type}</span> {d.value}
                  </span>
                ))}
                {result.decodeError && <span className="warn">! could not decode as {outputs.trim()}: {result.decodeError}</span>}
                {(!result.decoded || result.decodeError) && (
                  <span className="mono-wrap">
                    <span className="muted">raw</span> {result.raw ? '0x' + result.raw : '(empty)'}
                  </span>
                )}
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <TxOptionsInput value={opts} onChange={setOpts} />
          <div className="muted small">
            TriggerSmartContract {signature.trim() && !sigError ? parseSignature(signature).signature : ''}, fee limit{' '}
            {feeLimit || '100'} TRX{Number(callValue) > 0 ? `, sends ${callValue} TRX` : ''}.
          </div>
          {recvAddr && <div className="muted small">receiver / spender argument {short(recvAddr)}:</div>}
          {recvGuard.node}
          <FeeEstimate action="contractCall" args={[call]} opts={toOpts(opts)} enabled={sendOk} />
          <button className="primary" disabled={!sendOk || busy} onClick={send}>
            {busy ? 'Sending…' : 'Send call'}
          </button>
        </>
      )}
    </div>
  )
}
