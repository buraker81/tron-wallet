import { useState } from 'react'
import type { LiveAlertSettings } from '../../../shared/liveAlerts'
import { DEFAULT_ANOMALY_PARAMS } from '../../../shared/anomaly'
import type { NetworkId, NftSettings } from '../../../shared/types'
import { DEFAULT_IPFS_GATEWAY } from '../../../shared/nft'
import { setNftSettings, useNftSettings } from '../nftSettings'
import { loadAnomalyParams, saveAnomalyParams } from '../anomalyParams'
import { setPublicLabels, setShowPrices, usePublicLabels, useShowPrices } from '../intelSettings'
import { AlertRules } from './AlertsModal'
import { Diagnostics } from './Diagnostics'

/**
 * Settings center (W18, docs/decisions/0018-settings.md): one place for the toggles that used to crowd the header.
 * A view over the existing storage: every control calls the same setter the old button used.
 */
export function Settings({
  network,
  reviewOn,
  onReview,
  alertSettings,
  onAlerts,
  liveOn,
  theme,
  onTheme,
  offline,
  onOffline,
  onInsights,
  onOnboarding,
  onClose
}: {
  network: NetworkId
  reviewOn: boolean
  onReview: (on: boolean) => void
  alertSettings: LiveAlertSettings
  onAlerts: (s: LiveAlertSettings) => void
  liveOn: boolean
  theme: 'light' | 'dark'
  onTheme: (t: 'light' | 'dark') => void
  offline: boolean | undefined
  onOffline: () => void
  onInsights: () => void
  onOnboarding: () => void
  onClose: () => void
}) {
  const publicLabels = usePublicLabels()
  const showPrices = useShowPrices()
  const [, setVersion] = useState(0) // re-read the anomaly params after a reset
  const params = loadAnomalyParams()
  const keys = Object.keys(DEFAULT_ANOMALY_PARAMS) as (keyof typeof DEFAULT_ANOMALY_PARAMS)[]
  const changed = keys.filter((k) => params[k] !== DEFAULT_ANOMALY_PARAMS[k]).length
  const mainnet = network === 'mainnet'
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal settings" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          settings
          <button className="ghost" onClick={onClose}>
            close
          </button>
        </div>
        <div className="modal-body">
          <section className="set-sec">
            <h3>review</h3>
            <label className="check">
              <input type="checkbox" checked={mainnet || reviewOn} disabled={mainnet} onChange={(e) => onReview(e.target.checked)} />
              <span>
                review before sign (decoded tx, signers, fee, risks)
                <span className="muted small block">Always on for mainnet; optional on testnets.</span>
              </span>
            </label>
          </section>

          <section className="set-sec">
            <h3>alerts</h3>
            <AlertRules settings={alertSettings} liveOn={liveOn} onChange={onAlerts} />
          </section>

          <section className="set-sec">
            <h3>privacy</h3>
            <label className="check">
              <input type="checkbox" checked={publicLabels} onChange={(e) => void setPublicLabels(e.target.checked)} />
              <span>
                public labels (tronscan)
                <span className="muted small block">
                  Look up tags of recipients and history counterparties on tronscan (mainnet only). Sends those
                  addresses and your IP to a third party. Off by default.
                </span>
              </span>
            </label>
            <NftPrivacy />
            <label className="check">
              <input type="checkbox" checked={showPrices} onChange={(e) => setShowPrices(e.target.checked)} />
              <span>
                usd prices
                <span className="muted small block">Portfolio values from the tronscan price list (mainnet only). Off = no price request.</span>
              </span>
            </label>
          </section>

          <section className="set-sec">
            <h3>anomaly thresholds</h3>
            <p className="muted small">
              {changed ? `${changed} of ${keys.length} thresholds differ from the defaults.` : 'Defaults in use.'}
            </p>
            <div className="actions">
              <button onClick={onInsights}>edit in insights</button>
              <button
                disabled={!changed}
                onClick={() => {
                  saveAnomalyParams(undefined)
                  setVersion((v) => v + 1)
                }}
              >
                reset to defaults
              </button>
            </div>
          </section>

          <section className="set-sec">
            <h3>appearance</h3>
            <div className="seg small-seg" role="group" aria-label="theme">
              {(['light', 'dark'] as const).map((t) => (
                <button key={t} className={theme === t ? 'on' : ''} aria-pressed={theme === t} onClick={() => onTheme(t)}>
                  {t}
                </button>
              ))}
            </div>
          </section>

          <section className="set-sec">
            <h3>onboarding</h3>
            <p className="muted small">The get started checklist: vault, key, network, optional TronGrid key.</p>
            <div className="actions">
              <button onClick={onOnboarding}>show get started</button>
            </div>
          </section>

          <section className="set-sec">
            <h3>offline mode</h3>
            <label className="check">
              <input type="checkbox" checked={!!offline} disabled={offline === undefined} onChange={onOffline} />
              <span>
                offline: block every network request
                <span className="muted small block">For signing on an air-gapped machine. Use sign-tx to review and sign from a file or QR.</span>
              </span>
            </label>
          </section>

          <Diagnostics />
        </div>
      </div>
    </div>
  )
}

/** nft privacy settings (docs/decisions/0027-nft.md) */
function NftPrivacy() {
  const nft = useNftSettings()
  const [gateway, setGateway] = useState(nft.ipfsGateway)
  const [error, setError] = useState<string>()
  const apply = async (patch: Partial<NftSettings>) => setError(await setNftSettings(patch))
  return (
    <>
      <label className="check">
        <input type="checkbox" checked={nft.loadImages} onChange={(e) => void apply({ loadImages: e.target.checked })} />
        <span>
          load nft images
          <span className="muted small block">
            The app downloads the image of an nft you open and shows it. That tells the image host (and the ipfs
            gateway) your IP. Off by default.
          </span>
        </span>
      </label>
      <label className="check">
        <input type="checkbox" checked={nft.indexer} onChange={(e) => void apply({ indexer: e.target.checked })} />
        <span>
          nft indexer (tronscan)
          <span className="muted small block">
            List the token ids you hold in a collection through tronscan when the contract cannot list them itself. Sends
            the collection and your address there. Off = on-chain listing and manual ids only.
          </span>
        </span>
      </label>
      <label className="field">
        <span>ipfs gateway</span>
        <input
          value={gateway}
          spellCheck={false}
          onChange={(e) => setGateway(e.target.value)}
          onBlur={() => void apply({ ipfsGateway: gateway })}
          placeholder={DEFAULT_IPFS_GATEWAY}
        />
      </label>
      {error && <div className="warn small">! {error}</div>}
    </>
  )
}
