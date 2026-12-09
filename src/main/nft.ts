/**
 * TRC721 NFTs (docs/decisions/0027-nft.md): collection list (nfts.json), holdings per address, metadata, images and
 * the call parameters of the send builder. Constant reads go through the node; Tronscan (token ids) and metadata /
 * image hosts are third parties, used only as the settings allow.
 */
import { existsSync, readFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { dirname, join } from 'node:path'
import { TronWeb } from 'tronweb'
import { writePrivate } from './files'
import { keysPath } from './key'
import { NETWORKS } from './networks'
import { getNetwork, toBase58, tw } from './client'
import { decodeString } from './tokens'
import { checkedFetch, throttled, type Policy } from './ratelimit'
import {
  isPublicHost,
  DEFAULT_IPFS_GATEWAY, ERC721_ENUMERABLE_ID, ERC721_ID, FETCH_TIMEOUT_MS, IMAGE_MAX_BYTES, IMAGE_TYPES, METADATA_MAX_BYTES,
  fillTokenId, isTokenId, normalizeGateway, parseIndexerPage, parseNftMetadata, readLimited, resolveNftUri
} from '../shared/nft'
import type {
  NetworkId, NftCollection, NftCollectionHoldings, NftCollectionState, NftHoldings, NftMetadataResult, NftSettings
} from '../shared/types'

export const nftsPath = (): string => process.env.NFTS_FILE || join(dirname(keysPath()), 'nfts.json')

/** fee limit (max TRX burned for energy) of an NFT transfer */
export const NFT_FEE_LIMIT_TRX = 100
export const NFT_TRANSFER_SIGNATURE = 'safeTransferFrom(address,address,uint256)'

/** safeTransferFrom parameters, shared by the builder and the energy estimate */
export const nftTransferParams = (from: string, to: string, tokenId: string) => [
  { type: 'address', value: from },
  { type: 'address', value: to },
  { type: 'uint256', value: String(tokenId) }
]

const ENUMERABLE_CAP = 100
const INDEXER_CAP = 60
const INDEXER_PAGE = 30
const HOLDINGS_TTL_MS = 60_000
const INDEXER_POLICY: Policy = { concurrency: 1, minIntervalMs: 700 }

// ---------- settings (mirrored from the renderer, enforced here) ----------

let settings: NftSettings = { loadImages: false, indexer: false, ipfsGateway: DEFAULT_IPFS_GATEWAY }

export function configureNft(s: NftSettings): void {
  const gateway = normalizeGateway(s?.ipfsGateway) // throws on an unusable gateway, settings stay as they were
  settings = { loadImages: s?.loadImages === true, indexer: s?.indexer === true, ipfsGateway: gateway }
}
export const nftSettings = (): NftSettings => settings

// ---------- collections ----------

let saved: NftCollection[] | null = null

function load(): NftCollection[] {
  if (saved) return saved
  let list: NftCollection[] = []
  if (existsSync(nftsPath())) {
    try {
      list = JSON.parse(readFileSync(nftsPath(), 'utf8')).collections ?? []
    } catch (e: any) {
      throw new Error(`nfts.json is not valid JSON: ${e.message}`)
    }
  }
  saved = list.filter((c) => c && c.network && c.address && NETWORKS[c.network as NetworkId])
  return saved
}

function persist(): NftCollectionState {
  writePrivate(nftsPath(), JSON.stringify({ collections: saved }, null, 2))
  return listCollections()
}

/** Collections of the current network. */
export function listCollections(): NftCollectionState {
  const net = getNetwork()
  return { collections: load().filter((c) => c.network === net), path: nftsPath() }
}

// ---------- constant calls ----------

async function call(contract: string, fn: string, params: { type: string; value: string }[] = []): Promise<string | undefined> {
  const res: any = await tw().transactionBuilder.triggerConstantContract(contract, fn, {}, params, contract)
  if (res?.result?.result === false || !res?.constant_result?.[0]) return undefined
  return res.constant_result[0]
}

/** a call that may revert (ownerOf of a missing token, a method the contract does not have): undefined then */
const tryCall = (contract: string, fn: string, params: { type: string; value: string }[] = []) =>
  call(contract, fn, params).catch(() => undefined)

const wordToAddress = (hex: string) => toBase58('41' + hex.slice(-40))
const wordToNumber = (hex: string) => Number(BigInt('0x' + hex.slice(0, 64)))

async function supports(contract: string, id: string): Promise<boolean | undefined> {
  const r = await tryCall(contract, 'supportsInterface(bytes4)', [{ type: 'bytes4', value: '0x' + id }])
  if (r === undefined) return undefined
  return BigInt('0x' + r.slice(0, 64)) === 1n
}

export async function ownerOf(contract: string, tokenId: string): Promise<string | null> {
  const r = await tryCall(contract, 'ownerOf(uint256)', [{ type: 'uint256', value: tokenId }])
  return r && r.length >= 64 ? wordToAddress(r.slice(0, 64)) : null
}

/** Throws unless `from` owns the token (used by the send builder and so by the fee estimate). */
export async function assertOwner(contract: string, tokenId: string, from: string): Promise<void> {
  if (!isTokenId(tokenId)) throw new Error('Token id must be a whole number')
  if (!TronWeb.isAddress(contract)) throw new Error(`Invalid collection address: ${contract}`)
  const owner = await ownerOf(contract, tokenId)
  if (!owner) throw new Error(`Token #${tokenId} does not exist in this collection (ownerOf reverted)`)
  if (owner !== from) throw new Error(`Token #${tokenId} is owned by ${owner}, not by ${from}`)
}

export async function addCollection(addressInput: string): Promise<NftCollectionState> {
  const input = String(addressInput ?? '').trim()
  if (!TronWeb.isAddress(input)) throw new Error('Not a TRON address (T…)')
  const address = toBase58(input.startsWith('T') ? input : TronWeb.address.fromHex(input))
  const network = getNetwork()
  if (load().some((c) => c.network === network && c.address === address)) throw new Error('Collection is already listed')
  const t = tw()
  const contract: any = await t.trx.getContract(address).catch(() => null)
  if (!contract || (!contract.bytecode && !contract.contract_address)) {
    throw new Error(`${address} is not a contract on ${NETWORKS[network].label}`)
  }
  const erc721 = await supports(address, ERC721_ID)
  if (erc721 === false) throw new Error(`${address} says it is not an ERC721 / TRC721 contract (supportsInterface)`)
  if (erc721 === undefined) {
    // no ERC165 (old contracts): a TRC20 answers decimals(), an NFT does not; it must still answer balanceOf / name
    const [dec, bal, nm] = await Promise.all([
      tryCall(address, 'decimals()'),
      tryCall(address, 'balanceOf(address)', [{ type: 'address', value: address }]),
      tryCall(address, 'name()')
    ])
    if (dec !== undefined || bal === undefined || nm === undefined) {
      throw new Error(`${address} does not look like a TRC721 contract (no ERC165, and it ${dec !== undefined ? 'has decimals()' : 'misses balanceOf / name'})`)
    }
  }
  const [symbol, name] = await Promise.all([
    tryCall(address, 'symbol()').then((h) => decodeString(h ?? '')),
    tryCall(address, 'name()').then((h) => decodeString(h ?? ''))
  ])
  load().push({
    network,
    address,
    symbol: symbol.trim().slice(0, 20) || address.slice(0, 6),
    name: name.trim().slice(0, 60) || symbol.trim() || address
  })
  holdingsCache.clear()
  return persist()
}

/** Backup (ADR 0023 W41): every collection, as stored. */
export const exportCollections = (): NftCollection[] => load().map((c) => ({ ...c, ...(c.ids ? { ids: [...c.ids] } : {}) }))

/** Backup: validated import. An invalid item rejects the whole section; an existing network + address is skipped. */
export function importCollections(incoming: unknown[], apply: boolean): { total: number; existing: number } {
  const list = load()
  const seen = new Set(list.map((c) => `${c.network}:${c.address}`))
  const add: NftCollection[] = []
  let existing = 0
  for (const raw of incoming as any[]) {
    const address = String(raw?.address ?? '')
    const ids = raw?.ids === undefined ? [] : raw.ids
    if (!raw || !NETWORKS[raw.network as NetworkId] || !TronWeb.isAddress(address) || !address.startsWith('T') || !Array.isArray(ids) || ids.length > 200 || !ids.every((i: unknown) => typeof i === 'string' && isTokenId(i)))
      throw new Error('Backup contains an invalid NFT collection')
    const key = `${raw.network}:${address}`
    if (seen.has(key)) existing++
    else {
      seen.add(key)
      add.push({
        network: raw.network, address, name: String(raw.name ?? '').slice(0, 60), symbol: String(raw.symbol ?? '').slice(0, 30),
        ...(ids.length ? { ids: [...new Set<string>(ids)] } : {})
      })
    }
  }
  if (apply && add.length) {
    list.push(...add)
    holdingsCache.clear()
    persist()
  }
  return { total: incoming.length, existing }
}

export function removeCollection(network: NetworkId, address: string): NftCollectionState {
  const list = load()
  if (!list.some((c) => c.network === network && c.address === address)) throw new Error('Unknown collection')
  saved = list.filter((c) => !(c.network === network && c.address === address))
  holdingsCache.clear()
  return persist()
}

export function setManualIds(address: string, ids: string[]): NftCollectionState {
  const network = getNetwork()
  const c = load().find((x) => x.network === network && x.address === address)
  if (!c) throw new Error('Unknown collection')
  const clean = [...new Set(ids.map((i) => String(i).trim()).filter(Boolean))]
  const bad = clean.find((i) => !isTokenId(i))
  if (bad) throw new Error(`Not a token id: ${bad}`)
  if (clean.length > 200) throw new Error('At most 200 ids per collection')
  if (clean.length) c.ids = clean
  else delete c.ids
  holdingsCache.clear()
  return persist()
}

// ---------- holdings ----------

const holdingsCache = new Map<string, { at: number; value: NftHoldings }>()

async function indexerIds(network: NetworkId, contract: string, owner: string, want: number): Promise<string[]> {
  const ids: string[] = []
  for (let start = 0; ids.length < want; start += INDEXER_PAGE) {
    const url = `${NETWORKS[network].tronscanApi}/api/trc721/token?contract=${contract}&ownerAddress=${owner}&start=${start}&limit=${INDEXER_PAGE}`
    const json = await throttled(`nft:tronscan:${network}`, INDEXER_POLICY, async () => {
      const res = await checkedFetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`tronscan answered HTTP ${res.status}`)
      return res.json()
    })
    const page = parseIndexerPage(json)
    ids.push(...page.ids)
    if (page.ids.length < INDEXER_PAGE || start + INDEXER_PAGE >= page.total) break
  }
  return ids.slice(0, want)
}

async function collectionHoldings(c: NftCollection, owner: string): Promise<NftCollectionHoldings> {
  const out: NftCollectionHoldings = { collection: c, balance: null, ids: [], source: 'none', missing: 0 }
  try {
    const bal = await tryCall(c.address, 'balanceOf(address)', [{ type: 'address', value: owner }])
    out.balance = bal ? wordToNumber(bal) : null
    if (out.balance === 0) return out
    // 1. on chain: ERC721Enumerable
    if (out.balance !== null && (await supports(c.address, ERC721_ENUMERABLE_ID)) === true) {
      const n = Math.min(out.balance, ENUMERABLE_CAP)
      const ids = await Promise.all(
        Array.from({ length: n }, (_, i) =>
          tryCall(c.address, 'tokenOfOwnerByIndex(address,uint256)', [
            { type: 'address', value: owner },
            { type: 'uint256', value: String(i) }
          ]).then((h) => (h ? BigInt('0x' + h.slice(0, 64)).toString() : undefined))
        )
      )
      out.ids = ids.filter((x): x is string => !!x)
      out.source = 'enumerable'
    } else {
      // 2. indexer, 3. manual ids; both verified with ownerOf
      let candidates: string[] = []
      if (settings.indexer) {
        try {
          candidates = (await indexerIds(c.network, c.address, owner, INDEXER_CAP))
          out.source = 'indexer'
        } catch (e: any) {
          out.error = `indexer: ${e.message}`
        }
      }
      const manual = (c.ids ?? []).filter((i) => !candidates.includes(i))
      if (manual.length && !candidates.length) out.source = 'manual'
      candidates = [...candidates, ...manual]
      const owners = await Promise.all(candidates.map((id) => ownerOf(c.address, id)))
      out.ids = candidates.filter((_, i) => owners[i] === owner)
      if (!out.ids.length) out.source = 'none'
    }
    if (out.balance !== null) out.missing = Math.max(0, out.balance - out.ids.length)
  } catch (e: any) {
    out.error = String(e?.message ?? e).split('\n')[0]
  }
  return out
}

/** Holdings of `owner` in every listed collection of the current network (cached 60 s). */
export async function holdings(owner: string, fresh = false): Promise<NftHoldings> {
  if (!TronWeb.isAddress(owner)) throw new Error('Not a TRON address')
  const network = getNetwork()
  const key = `${network}:${owner}`
  const hit = holdingsCache.get(key)
  if (hit && !fresh && Date.now() - hit.at < HOLDINGS_TTL_MS) return hit.value
  const list = listCollections().collections
  // sequential per collection: each one is several node requests, the node queue paces them anyway
  const collections: NftCollectionHoldings[] = []
  for (const c of list) collections.push(await collectionHoldings(c, owner))
  const value: NftHoldings = { address: owner, network, collections }
  holdingsCache.set(key, { at: Date.now(), value })
  return value
}

// ---------- metadata and images ----------

/** "fetch failed" says nothing: add the network error code (ENOTFOUND, ECONNREFUSED, timeout) */
const fetchError = (e: any): string => {
  const msg = String(e?.message ?? e).split('\n')[0]
  const why = e?.cause?.code ?? (e?.name === 'TimeoutError' ? 'timeout' : '')
  return why && !msg.includes(why) ? `${msg} (${why})` : msg
}

/**
 * DNS rebinding guard: a public-looking name may resolve to a private / loopback address. Every resolved address
 * must pass the same rules as a literal. (The fetch resolves again; a name flipping between the two lookups is not
 * covered, but a host that always points inside the network is.)
 */
async function assertResolvesPublic(hostname: string): Promise<void> {
  const h = hostname.replace(/^\[|\]$/g, '')
  const addrs = await lookup(h, { all: true, verbatim: true })
  if (!addrs.length || addrs.some((a) => !isPublicHost(a.address))) throw new Error('host resolves to a local / private address')
}

/** GET with the size / time limits; redirects are followed by hand so every hop passes the host rules. */
async function safeFetch(url: string, max: number, accept: string): Promise<{ body: Uint8Array; type: string }> {
  let current = url
  for (let hop = 0; hop < 4; hop++) {
    await assertResolvesPublic(new URL(current).hostname)
    const res = await checkedFetch(current, { headers: { accept }, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) throw new Error(`redirect without location (HTTP ${res.status})`)
      const next = resolveNftUri(new URL(loc, current).toString(), settings.ipfsGateway)
      if (next.kind !== 'http') throw new Error('redirected to an address that is not allowed')
      current = next.url
      continue
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const declared = Number(res.headers.get('content-length') ?? 0)
    if (declared > max) throw new Error(`response is larger than ${Math.round(max / 1024)} KiB`)
    const body = await readLimited(res.body, max)
    return { body, type: (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase() }
  }
  throw new Error('too many redirects')
}

const b64 = (s: string) => Buffer.from(s, 'base64')

/** tokenURI + ownerOf always; the metadata JSON only when `fetch` (or it is a data: URI, which is local). */
export async function metadata(contract: string, tokenId: string, fetch: boolean): Promise<NftMetadataResult> {
  if (!isTokenId(tokenId)) throw new Error('Token id must be a whole number')
  if (!TronWeb.isAddress(contract)) throw new Error('Invalid collection address')
  const [uriHex, owner] = await Promise.all([
    tryCall(contract, 'tokenURI(uint256)', [{ type: 'uint256', value: tokenId }]),
    ownerOf(contract, tokenId)
  ])
  const uri = fillTokenId(decodeString(uriHex ?? '').slice(0, 100_000), tokenId)
  const out: NftMetadataResult = { contract, tokenId, uri: uri.length > 2000 ? uri.slice(0, 2000) + '…' : uri, owner }
  if (!uriHex) {
    out.error = 'the contract has no tokenURI for this token'
    return out
  }
  const r = resolveNftUri(uri, settings.ipfsGateway)
  if (r.kind === 'invalid') {
    out.error = `metadata not fetched: ${r.reason}`
    return out
  }
  try {
    if (r.kind === 'data') {
      const text = r.text ?? b64(r.base64 ?? '').toString('utf8')
      if (text.length > METADATA_MAX_BYTES) throw new Error('inline metadata is too large')
      out.metadata = parseNftMetadata(text)
    } else if (fetch) {
      const { body } = await safeFetch(r.url, METADATA_MAX_BYTES, 'application/json, text/plain;q=0.8')
      out.metadata = parseNftMetadata(Buffer.from(body).toString('utf8'))
    }
  } catch (e: any) {
    out.error = fetchError(e)
  }
  return out
}

/** Image reference (from metadata) → data: URL; refused unless the setting is on. */
export async function image(ref: string): Promise<string> {
  if (!settings.loadImages) throw new Error('Loading nft images is off (settings → privacy)')
  const r = resolveNftUri(ref, settings.ipfsGateway)
  if (r.kind === 'invalid') throw new Error(`image not loaded: ${r.reason}`)
  let bytes: Buffer
  let type: string
  if (r.kind === 'data') {
    type = r.mime
    bytes = r.base64 !== undefined ? b64(r.base64) : Buffer.from(r.text ?? '', 'utf8')
    if (bytes.length > IMAGE_MAX_BYTES) throw new Error('image is larger than 2 MiB')
  } else {
    const got = await safeFetch(r.url, IMAGE_MAX_BYTES, 'image/*')
    bytes = Buffer.from(got.body)
    type = got.type
  }
  if (!IMAGE_TYPES.includes(type)) throw new Error(`not a supported image type (${type || 'unknown'})`)
  return `data:${type};base64,${bytes.toString('base64')}`
}

