import { useState } from 'react'
import type { ContractReadResult, PublicKey, TokenConfig } from '../../../shared/types'
import { paramError, parseSignature, parseTypeList, prepareCall, type ContractCallInput } from '../../../shared/abi'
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
const placeholder = (type: string) =>
  type.endsWith(']')
    ? type.startsWith('string')
      ? '["a","b"]'
      : 'comma-separated or JSON array'
    : (PLACEHOLDER[type] ?? (/^bytes\d+$/.test(type) ? `0x + ${Number(type.slice(5)) * 2} hex digits` : 'integer (decimal or 0x hex)'))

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

  const sigError = signature.trim() ? err(() => parseSignature(signature)) : undefined
  const types = signature.trim() && !sigError ? parseSignature(signature).types : []
  const vals = types.map((_, i) => values[i] ?? '')
  const contractError = contract && !/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(contract) ? 'not a TRON address (T…, 34 chars)' : undefined
  const outputsError = mode === 'read' && outputs.trim() ? err(() => parseTypeList(outputs)) : undefined
  const call: ContractCallInput = { contract, signature, values: vals, callValue: callValue.trim(), feeLimit: feeLimit.trim() }
  const callError = err(() => prepareCall(call))
  // send mode: the contract itself and the receiver / spender argument of transfer-like calls go through the guard
  const sendMode = mode === 'send'
  const sigName = signature.trim().split('(')[0]
  const recvIndex = /^transferFrom$/i.test(sigName) ? 1 : /^(transfer|approve|safeTransfer|increaseAllowance)$/i.test(sigName) ? 0 : -1
  const recvAddr = recvIndex >= 0 && types[recvIndex] === 'address' ? (vals[recvIndex] ?? '').trim() : ''
  const contractGuard = useRecipientGuard(from.address, sendMode ? contract : '', 'call')
  const recvGuard = useRecipientGuard(from.address, sendMode ? recvAddr : '', /^transfer/i.test(sigName) ? 'token' : 'call')
  const valid = !!contract && !!signature.trim() && !callError && !outputsError
  const sendOk = valid && contractGuard.ok && recvGuard.ok

  const setValue = (i: number, v: string) => setValues((list) => vals.map((x, j) => (j === i ? v : (list[j] ?? x))))
  const preset = (sig: string) => {
    const p = PRESETS.find((x) => x.sig === sig)
    if (!p) return
    setSignature(p.sig)
    setOutputs(p.out)
    setMode(p.mode)
    setValues(p.sig === 'balanceOf(address)' ? [from.address] : [])
  }

  const read = async () => {
    setReading(true)
    setReadError(undefined)
    try {
      const r = await window.api.contractRead(call, from.address, outputs.trim() || undefined)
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
            <select value="" onChange={(e) => e.target.value && setContract(e.target.value)}>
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
        <Field label="Function signature">
          <input
            value={signature}
            onChange={(e) => setSignature(e.target.value)}
            placeholder="transfer(address,uint256)"
            style={{ minWidth: 340 }}
          />
        </Field>
        <Field label="Examples">
          <select value="" onChange={(e) => preset(e.target.value)}>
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
              const e = vals[i] !== '' || type === 'string' ? paramError(type, vals[i]) : undefined
              return (
                <div key={i} className="param-row">
                  <span className="muted">
                    {i + 1}. {type}
                  </span>
                  <input value={vals[i]} onChange={(ev) => setValue(i, ev.target.value)} placeholder={placeholder(type)} />
                  {type === 'address' && (
                    <select value="" onChange={(ev) => ev.target.value && setValue(i, ev.target.value)}>
                      <option value="">Keys…</option>
                      {keys.map((k) => (
                        <option key={k.id} value={k.address}>
                          #{k.id} {short(k.address)}
                        </option>
                      ))}
                    </select>
                  )}
                  {e && <span className="warn small">! {e.replace(/^[^:]+: /, '')}</span>}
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
