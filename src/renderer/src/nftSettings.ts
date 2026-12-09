import { useEffect, useState } from 'react'
import { DEFAULT_IPFS_GATEWAY, normalizeGateway } from '../../shared/nft'
import type { NftSettings } from '../../shared/types'

/**
 * NFT settings (docs/decisions/0027-nft.md): kept in localStorage and mirrored to the main process, which enforces
 * them (images are fetched there). Images default off: fetching one tells the image host your IP.
 */
const KEY = 'nftSettings'
const EVENT = 'nft-settings-changed'

export const DEFAULT_NFT_SETTINGS: NftSettings = { loadImages: false, indexer: true, ipfsGateway: DEFAULT_IPFS_GATEWAY }

export function getNftSettings(): NftSettings {
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return {
      loadImages: j.loadImages === true,
      indexer: j.indexer !== false,
      ipfsGateway: typeof j.ipfsGateway === 'string' && j.ipfsGateway ? j.ipfsGateway : DEFAULT_IPFS_GATEWAY
    }
  } catch {
    return DEFAULT_NFT_SETTINGS
  }
}

/** push the stored values to main (app start) */
export function syncNftSettings(): void {
  window.api.nftConfigure(getNftSettings()).catch(() => {})
}

/** Validates (gateway) and stores; resolves to an error text or undefined. */
export async function setNftSettings(patch: Partial<NftSettings>): Promise<string | undefined> {
  const next = { ...getNftSettings(), ...patch }
  try {
    next.ipfsGateway = normalizeGateway(next.ipfsGateway)
    await window.api.nftConfigure(next)
  } catch (e: any) {
    return e.message
  }
  localStorage.setItem(KEY, JSON.stringify(next))
  window.dispatchEvent(new Event(EVENT))
  return undefined
}

export function useNftSettings(): NftSettings {
  const [s, setS] = useState(getNftSettings)
  useEffect(() => {
    const h = () => setS(getNftSettings())
    window.addEventListener(EVENT, h)
    return () => window.removeEventListener(EVENT, h)
  }, [])
  return s
}
