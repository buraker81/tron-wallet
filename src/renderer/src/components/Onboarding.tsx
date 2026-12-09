import type { NetworkId, PublicKey, VaultStatus } from '../../../shared/types'
import { NETWORK_LABELS } from './NodesModal'

export const ONBOARDING_KEY = 'onboarding'

/** One checklist step; `done` is derived from real app state, never stored. */
export interface OnboardingStep {
  id: 'vault' | 'key' | 'network' | 'apikey'
  title: string
  done: boolean
  optional?: boolean
  text: string
  action?: { label: string; run: () => void }
}

/** The steps for the current state. */
export function onboardingSteps(p: {
  vault?: VaultStatus
  keys: PublicKey[]
  network: NetworkId
  mainnetKey: boolean
  openVault: (m: 'create' | 'unlock' | 'manage') => void
  openNodes: () => void
}): OnboardingStep[] {
  const v = p.vault
  const hasFileKeys = p.keys.some((k) => k.source === 'file')
  const vaultReady = !!v && v.exists && v.unlocked
  const vaultStep: OnboardingStep = !v
    ? { id: 'vault', title: 'vault', done: false, text: 'checking the vault…' }
    : !v.exists
      ? {
          id: 'vault',
          title: 'create a vault',
          done: hasFileKeys,
          text: 'An encrypted file that holds your keys and seed phrases. Or put a keys.json in the data folder (file > open data folder).',
          action: { label: 'create vault', run: () => p.openVault('create') }
        }
      : !v.unlocked
        ? {
            id: 'vault',
            title: 'unlock the vault',
            done: hasFileKeys,
            text: 'The vault exists but is locked, so its addresses are not listed.',
            action: { label: 'unlock', run: () => p.openVault('unlock') }
          }
        : { id: 'vault', title: 'vault ready', done: true, text: 'The vault is unlocked.' }
  return [
    vaultStep,
    {
      id: 'key',
      title: 'add a key',
      done: p.keys.length > 0,
      text: `Generate a seed, import a private key, add a Ledger or a watch-only address.${vaultReady ? '' : ' Needs a vault first.'}`,
      action: vaultReady ? { label: 'add addresses', run: () => p.openVault('manage') } : undefined
    },
    {
      id: 'network',
      title: 'choose a network',
      done: true,
      text: `Active: ${NETWORK_LABELS[p.network]}. Start on a testnet; mainnet moves real funds.`
    },
    {
      id: 'apikey',
      title: 'trongrid api key',
      done: p.mainnetKey,
      optional: true,
      text: 'For mainnet: without a key public TronGrid allows ~3 requests/s and loading is slow.',
      action: { label: 'open nodes', run: p.openNodes }
    }
  ]
}

/** First-run checklist (ADR 0024). Shown while there are no keys, or when re-opened from settings. */
export function Onboarding({
  steps,
  network,
  onNetwork,
  onDismiss
}: {
  steps: OnboardingStep[]
  network: NetworkId
  onNetwork: (n: NetworkId) => void
  onDismiss: () => void
}) {
  const left = steps.filter((s) => !s.optional && !s.done).length
  return (
    <section className="onboarding" aria-labelledby="onboarding-title">
      <div className="row">
        <h2 id="onboarding-title">get started</h2>
        <span className="muted small">
          {left === 0 ? 'all required steps done' : `${left} required step${left === 1 ? '' : 's'} left`}
        </span>
        <div className="spacer" />
        <button className="ghost" onClick={onDismiss}>
          dismiss
        </button>
      </div>
      <ol className="onboarding-steps">
        {steps.map((s) => (
          <li key={s.id} className={s.done ? 'done' : ''}>
            <span className="step-mark" aria-label={s.done ? 'done' : s.optional ? 'optional' : 'to do'}>
              {s.done ? '[x]' : s.optional ? '[-]' : '[ ]'}
            </span>
            <div className="step-body">
              <b>
                {s.title}
                {s.optional && <span className="muted"> (optional)</span>}
              </b>
              <span className="muted small">{s.text}</span>
              {s.id === 'network' && (
                <div className="seg small-seg" role="group" aria-label="network">
                  {(Object.keys(NETWORK_LABELS) as NetworkId[]).map((n) => (
                    <button key={n} className={n === network ? 'on' : ''} aria-pressed={n === network} onClick={() => onNetwork(n)}>
                      {n}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {s.action && !s.done && (
              <button className={s.optional ? '' : 'primary'} onClick={s.action.run}>
                {s.action.label}
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  )
}
