import { useCallback, useContext, useEffect, useState } from 'react'
import type {
  NetworkId, NftCollection, NftCollectionHoldings, NftHoldings, NftMetadataResult, PublicKey
} from '../../../shared/types'
import { isTokenId } from '../../../shared/nft'
import { walletCanSign } from '../../../shared/signers'
import type { RunTx } from '../App'
import { useNftSettings } from '../nftSettings'
import { AddressInput, EMPTY_TX_OPTS, EmptyState, Field, Status, TxContext, TxOptionsInput, short, toOpts } from '../ui'
import { FeeEstimate } from './FeeEstimate'
import { useRecipientGuard } from './RecipientGuard'

interface Props {
  from: PublicKey
  keys: PublicKey[]
  network: NetworkId
  runTx: RunTx
  busy: boolean
}

const SOURCE_TEXT: Record<NftCollectionHoldings['source'], string> = {
  enumerable: 'listed on chain',
  indexer: 'listed by tronscan, verified on chain',
  manual: 'ids typed by hand, verified on chain',
  none: ''
}

/** TRC721 holdings, metadata and send (docs/decisions/0027-nft.md) */
export function Nfts({ from, keys, network, runTx, busy }: Props) {
  const { perms } = useContext(TxContext)
  const [collections, setCollections] = useState<NftCollection[]>()
  const [held, setHeld] = useState<NftHoldings>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [picked, setPicked] = useState<{ contract: string; tokenId: string }>()
  const [manage, setManage] = useState(false)

  const reload = useCallback(
    async (fresh = false) => {
      setLoading(true)
      setError(undefined)
      try {
        const st = await window.api.nftCollections()
        setCollections(st.collections)
        setHeld(st.collections.length ? await window.api.nftHoldings(from.address, fresh) : { address: from.address, network, collections: [] })
      } catch (e: any) {
        setError(e.message)
      } finally {
        setLoading(false)
      }
    },
    [from.address, network]
  )
  useEffect(() => {
    setPicked(undefined)
    setHeld(undefined)
    void reload()
  }, [reload])

  const total = held?.collections.reduce((n, c) => n + c.ids.length, 0) ?? 0

  return (
    <div className="form">
      <div className="row">
        <span className="muted small">
          {collections === undefined ? '' : `${collections.length} collection${collections.length === 1 ? '' : 's'} listed on ${network}`}
          {held && collections?.length ? ` · ${total} item${total === 1 ? '' : 's'} for ${short(from.address)}` : ''}
        </span>
        <button className="link" onClick={() => setManage((m) => !m)}>
          {manage ? 'hide collections' : 'manage collections'}
        </button>
        <button className="link" disabled={loading} onClick={() => void reload(true)}>
          refresh
        </button>
      </div>
      {manage && <Collections collections={collections ?? []} onChange={(c) => { setCollections(c); void reload(true) }} />}
      {error && <Status kind="error">{error}</Status>}
      {loading && !held && <Status kind="loading">reading nft holdings…</Status>}
      {collections?.length === 0 && !loading && (
        <EmptyState
          title="no nft collections listed"
          actions={[{ label: 'add a collection', onClick: () => setManage(true), primary: true }]}
        >
          TRON has no key-free way to ask “which nfts does this address hold”. Add the collections you care about by
          contract address; the wallet then finds your ids in each.
        </EmptyState>
      )}
      {held?.collections.map((h) => (
        <div key={h.collection.address} className="card">
          <strong>
            {h.collection.name} ({h.collection.symbol})
          </strong>{' '}
          <span className="muted small">
            {short(h.collection.address)} · balance {h.balance ?? '?'}
            {h.source !== 'none' && h.ids.length ? ` · ${SOURCE_TEXT[h.source]}` : ''}
          </span>
          {h.error && <div className="warn small">! {h.error}</div>}
          {h.ids.length === 0 && !h.error && (
            <div className="muted small">{h.balance === 0 ? 'none held' : 'no ids found'}</div>
          )}
          <div className="row" style={{ flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
            {h.ids.map((id) => (
              <button
                key={id}
                className={`nft-item${picked?.contract === h.collection.address && picked.tokenId === id ? ' primary' : ''}`}
                onClick={() => setPicked({ contract: h.collection.address, tokenId: id })}
              >
                {h.collection.symbol} #{id.length > 12 ? short(id) : id}
              </button>
            ))}
          </div>
          {h.missing > 0 && (
            <div className="muted small">
              {h.missing} more held but not listed: this contract cannot list ids{h.source === 'none' || h.source === 'indexer' ? ' (turn on the nft indexer in settings, or type ids in manage collections)' : ''}.
            </div>
          )}
        </div>
      ))}
      {picked && held && (
        <Detail
          key={`${picked.contract}:${picked.tokenId}`}
          from={from}
          keys={keys}
          perms={perms}
          collection={held.collections.find((h) => h.collection.address === picked.contract)?.collection}
          tokenId={picked.tokenId}
          runTx={runTx}
          busy={busy}
          onSent={() => {
            setPicked(undefined)
            void reload(true)
          }}
        />
      )}
    </div>
  )
}

function Collections({ collections, onChange }: { collections: NftCollection[]; onChange: (c: NftCollection[]) => void }) {
  const [address, setAddress] = useState('')
  const [ids, setIds] = useState<Record<string, string>>({})
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string>()
  const run = async (fn: () => Promise<{ collections: NftCollection[] }>) => {
    setWorking(true)
    setError(undefined)
    try {
      onChange((await fn()).collections)
      setAddress('')
    } catch (e: any) {
      setError(e.message)
    } finally {
      setWorking(false)
    }
  }
  return (
    <div className="card">
      <Field label="Collection contract (TRC721)">
        <div className="row">
          <input value={address} spellCheck={false} onChange={(e) => setAddress(e.target.value.trim())} placeholder="T…" />
          <button disabled={working || address.length < 34} onClick={() => void run(() => window.api.nftAddCollection(address))}>
            {working ? 'checking…' : 'add'}
          </button>
        </div>
      </Field>
      {error && <div className="warn small">! {error}</div>}
      {collections.map((c) => (
        <div key={c.address} style={{ marginTop: 8 }}>
          <div className="row">
            <span>
              {c.name} ({c.symbol}) <span className="muted small">{c.address}</span>
            </span>
            <button className="link" onClick={() => void run(() => window.api.nftRemoveCollection(c.network, c.address))}>
              remove
            </button>
          </div>
          <div className="row">
            <input
              value={ids[c.address] ?? (c.ids ?? []).join(', ')}
              onChange={(e) => setIds({ ...ids, [c.address]: e.target.value })}
              placeholder="token ids you hold, comma separated (optional)"
            />
            <button
              disabled={working}
              onClick={() =>
                void run(() => window.api.nftSetIds(c.address, (ids[c.address] ?? '').split(/[,\s]+/).filter(Boolean)))
              }
            >
              save ids
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

function Detail({
  from, keys, perms, collection, tokenId, runTx, busy, onSent
}: {
  from: PublicKey
  keys: PublicKey[]
  perms: Parameters<typeof walletCanSign>[2]
  collection?: NftCollection
  tokenId: string
  runTx: RunTx
  busy: boolean
  onSent: () => void
}) {
  const settings = useNftSettings()
  const contract = collection?.address ?? ''
  const [meta, setMeta] = useState<NftMetadataResult>()
  const [metaError, setMetaError] = useState<string>()
  const [fetching, setFetching] = useState(false)
  const [image, setImage] = useState<string>()
  const [imageError, setImageError] = useState<string>()
  const [to, setTo] = useState('')
  const [opts, setOpts] = useState(EMPTY_TX_OPTS)
  const guard = useRecipientGuard(from.address, to, 'nft')
  const canSend = walletCanSign(from, keys, perms)
  const valid = canSend && isTokenId(tokenId) && to.startsWith('T') && to.length === 34 && guard.ok && meta?.owner !== null

  // uri + owner come with the first read; the metadata host is only contacted by the button
  useEffect(() => {
    let stale = false
    window.api.nftMetadata(contract, tokenId, false).then(
      (m) => !stale && setMeta(m),
      (e) => !stale && setMetaError(e.message)
    )
    return () => {
      stale = true
    }
  }, [contract, tokenId])

  // the image is read only when the setting allows it (main enforces the same)
  useEffect(() => {
    const ref = meta?.metadata?.image
    setImage(undefined)
    setImageError(undefined)
    if (!ref || !settings.loadImages) return
    let stale = false
    window.api.nftImage(ref).then(
      (u) => !stale && setImage(u),
      (e) => !stale && setImageError(e.message)
    )
    return () => {
      stale = true
    }
  }, [meta?.metadata?.image, settings.loadImages])

  const loadMeta = async () => {
    setFetching(true)
    setMetaError(undefined)
    try {
      setMeta(await window.api.nftMetadata(contract, tokenId, true))
    } catch (e: any) {
      setMetaError(e.message)
    } finally {
      setFetching(false)
    }
  }

  const label = `${collection?.symbol ?? 'nft'} #${tokenId}`
  const submit = async () => {
    const r = await runTx(
      `Send ${label} #${from.id} → ${short(to)}`,
      () => window.api.sendNft(from.id, contract, to, tokenId, toOpts(opts)),
      {
        action: 'sendNft',
        kind: 'nft',
        to,
        args: [contract, to, tokenId],
        opts: toOpts(opts),
        rows: [
          { label: 'collection', value: `${collection?.name ?? ''} ${contract}` },
          { label: 'token id', value: tokenId }
        ]
      }
    )
    if (r) onSent()
  }

  const m = meta?.metadata
  return (
    <div className="card">
      <strong>{m?.name ?? label}</strong> <span className="muted small">{collection?.name} · token id {tokenId}</span>
      <div className="muted small">owner on chain: {meta ? (meta.owner ?? 'none (token does not exist)') : '…'}{meta?.owner && meta.owner !== from.address ? ' (not this account)' : ''}</div>
      {meta && <div className="muted small" style={{ wordBreak: 'break-all' }}>token uri: {meta.uri || 'none'}</div>}
      {metaError && <div className="warn small">! {metaError}</div>}
      {meta?.error && <div className="warn small">! {meta.error}</div>}
      {meta && !m && !meta.error && (
        <div className="row">
          <button disabled={fetching} onClick={() => void loadMeta()}>
            {fetching ? 'loading…' : 'load metadata'}
          </button>
          <span className="muted small">contacts the host above and shows it your ip</span>
        </div>
      )}
      {m && (
        <div style={{ marginTop: 6 }}>
          {m.description && <p className="small">{m.description}</p>}
          {m.attributes.length > 0 && (
            <table className="nodes">
              <tbody>
                {m.attributes.map((a, i) => (
                  <tr key={i}>
                    <td className="muted">{a.trait}</td>
                    <td>{a.value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {m.image &&
            (image ? (
              <img src={image} alt={m.name ?? label} referrerPolicy="no-referrer" style={{ maxWidth: 260, maxHeight: 260, marginTop: 8, display: 'block' }} />
            ) : (
              <div className="muted small" style={{ wordBreak: 'break-all' }}>
                image not loaded{settings.loadImages ? (imageError ? `: ${imageError}` : '…') : ' (settings → privacy → load nft images)'}: {m.image.slice(0, 200)}
              </div>
            ))}
        </div>
      )}
      <hr className="rule" />
      {!canSend ? (
        <div className="muted small">
          {from.canSign ? 'this account cannot sign here' : 'watch-only account: nfts can be viewed, but sending needs a key in this wallet'}.
        </div>
      ) : (
        <div className="form">
          <Field label="To">
            <AddressInput value={to} onChange={setTo} keys={keys} exclude={from.address} />
          </Field>
          {guard.node}
          <TxOptionsInput value={opts} onChange={setOpts} />
          <div className="muted small">
            TRC721 {`safeTransferFrom(address,address,uint256)`} on {contract}, fee limit 100 TRX. The owner is checked on chain first.
          </div>
          <FeeEstimate action="sendNft" args={[contract, to, tokenId]} opts={toOpts(opts)} enabled={valid} />
          <button className="primary" disabled={!valid || busy} onClick={() => void submit()}>
            {busy ? 'Sending…' : `Send ${label}`}
          </button>
        </div>
      )}
    </div>
  )
}
