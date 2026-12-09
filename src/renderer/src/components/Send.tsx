import { useEffect, useState } from 'react'
import type { Balances, PublicKey, TokenConfig } from '../../../shared/types'
import { validAmount } from '../../../shared/units'
import type { RunTx } from '../App'
import type { TxReview } from './Review'
import { Status, AddressInput, Field, TxOptionsInput, EMPTY_TX_OPTS, fmt, short, toOpts } from '../ui'
import { FeeEstimate } from './FeeEstimate'
import { useRecipientGuard } from './RecipientGuard'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  runTx: RunTx
  busy: boolean
  balances?: Balances
}

/** decimal string without exponent or grouping (for the amount field) */
const plain = (n: number, d: number) => n.toLocaleString('en-US', { maximumFractionDigits: Math.min(d, 20), useGrouping: false })

const validTo = (to: string) => to.startsWith('T') && to.length === 34

export function SendTrx({ from, keys, runTx, busy, balances }: Props) {
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  const guard = useRecipientGuard(from.address, to, 'trx')
  const valid = validTo(to) && Number(amount) > 0 && guard.ok

  const submit = () =>
    runTx(`Send ${amount} TRX #${from.id} → ${short(to)}`, () =>
      window.api.sendTrx(from.id, to, Number(amount), toOpts(opts)),
      { action: 'sendTrx', kind: 'trx', to, amount, asset: 'TRX', balance: balances?.trx ?? null, args: [to, Number(amount)], opts: toOpts(opts) } satisfies TxReview
    )

  return (
    <div className="form">
      <Field label="To">
        <AddressInput value={to} onChange={setTo} keys={keys} exclude={from.address} />
      </Field>
      {guard.node}
      <Field label="Amount (TRX)">
        <input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
      </Field>
      <TxOptionsInput value={opts} onChange={setOpts} />
      <FeeEstimate action="sendTrx" args={[to, Number(amount)]} opts={toOpts(opts)} enabled={valid} />
      <button className="primary" disabled={!valid || busy} onClick={submit}>
        {busy ? 'Sending…' : 'Send TRX'}
      </button>
    </div>
  )
}

/** TRC20 / TRC10 transfer of any listed token. */
export function SendToken({
  from,
  keys,
  runTx,
  busy,
  tokens,
  balances,
  onManage
}: Props & { tokens: TokenConfig[]; balances?: Balances; onManage: () => void }) {
  const [tokenId, setTokenId] = useState(tokens[0]?.id ?? '')
  const [to, setTo] = useState('')
  const [amount, setAmount] = useState('')
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  // keep a valid selection when the list changes (network switch, token removed)
  useEffect(() => {
    if (!tokens.some((t) => t.id === tokenId)) setTokenId(tokens[0]?.id ?? '')
  }, [tokens, tokenId])

  const token = tokens.find((t) => t.id === tokenId)
  const balance = balances?.tokens.find((t) => t.id === tokenId)?.balance ?? null
  const amountOk = !!token && validAmount(amount, token.decimals)
  const tooManyDecimals = !!token && amount.includes('.') && amount.split('.')[1].replace(/0+$/, '').length > token.decimals
  const overBalance = amountOk && balance !== null && Number(amount) > balance
  const guard = useRecipientGuard(from.address, to, 'token')
  const valid = !!token && validTo(to) && amountOk && guard.ok

  if (!token) {
    return (
      <div className="form">
        <Status kind="empty">no tokens listed for this network.</Status>
        <button onClick={onManage}>manage tokens</button>
      </div>
    )
  }

  const submit = () =>
    runTx(`Send ${amount} ${token.symbol} #${from.id} → ${short(to)}`, () =>
      window.api.sendToken(from.id, token.id, to, amount.trim(), toOpts(opts)),
      { action: 'sendToken', kind: 'token', to, amount: amount.trim(), asset: token.symbol, balance, args: [token.id, to, amount.trim()], opts: toOpts(opts) } satisfies TxReview
    )

  return (
    <div className="form">
      <div className="row">
        <Field label="Token">
          <select value={tokenId} onChange={(e) => setTokenId(e.target.value)}>
            {tokens.map((t) => (
              <option key={t.id} value={t.id}>
                {t.symbol} · {t.type} {t.type === 'trc10' ? `#${t.address}` : short(t.address)}
              </option>
            ))}
          </select>
        </Field>
        <button className="link" style={{ alignSelf: 'flex-end' }} onClick={onManage}>
          manage tokens
        </button>
      </div>
      <Field label="To">
        <AddressInput value={to} onChange={setTo} keys={keys} exclude={from.address} />
      </Field>
      {guard.node}
      <Field label={`Amount (${token.symbol})`}>
        <div className="row">
          <input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />
          {balance !== null && (
            <button className="link" onClick={() => setAmount(plain(balance, token.decimals))} title="Send the whole balance">
              max {fmt(balance, Math.min(token.decimals, 20))}
            </button>
          )}
        </div>
      </Field>
      {tooManyDecimals && <div className="warn small">! {token.symbol} has {token.decimals} decimals</div>}
      {overBalance && <div className="warn small">! amount is above the balance ({fmt(balance!, Math.min(token.decimals, 20))})</div>}
      <TxOptionsInput value={opts} onChange={setOpts} />
      <div className="muted small">
        {token.type === 'trc20'
          ? `TRC20 transfer(address,uint256) on ${token.address}, ${token.decimals} decimals, fee limit 100 TRX.`
          : `TRC10 transfer of token #${token.address}, ${token.decimals} decimals (bandwidth only, no energy).`}
      </div>
      <FeeEstimate action="sendToken" args={[token.id, to, amount.trim()]} opts={toOpts(opts)} enabled={valid} />
      <button className="primary" disabled={!valid || busy} onClick={submit}>
        {busy ? 'Sending…' : `Send ${token.symbol}`}
      </button>
    </div>
  )
}
