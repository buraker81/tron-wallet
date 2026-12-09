import { useMemo } from 'react'
import type { AccountPermissions, PublicKey } from '../../../shared/types'
import { permissionHealth, type HealthSeverity } from '../../../shared/permissionHealth'

const CLS: Record<HealthSeverity, string> = { high: 'error', medium: 'warn', low: 'muted', info: 'muted' }

/** Health findings for the permissions on chain (pure rules in src/shared/permissionHealth.ts). */
export function PermissionHealth({ address, perms, keys }: { address: string; perms?: AccountPermissions; keys: PublicKey[] }) {
  const findings = useMemo(() => permissionHealth(perms, address, keys), [perms, address, keys])
  if (!perms) return null
  return (
    <div className="card">
      <h3 className="sec-title">permission health</h3>
      {!findings.length && <div className="ok small">no findings</div>}
      {findings.map((f) => (
        <div key={f.id} className="small">
          <span className={`tag ${CLS[f.severity]}`}>{f.severity}</span> <b>{f.title}</b>
          <div className="muted mono-wrap">{f.detail}</div>
        </div>
      ))}
    </div>
  )
}
