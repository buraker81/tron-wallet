import { LIVE_ALERT_RULES, type LiveAlertSettings } from '../../../shared/liveAlerts'

/**
 * Live alert settings: which rules raise an alert and quiet mode (log only, no desktop notification).
 * Alerts only run while live mode is on. Stored in localStorage by the caller and sent to the main process.
 * Shown in the settings modal (W18).
 */
export function AlertRules({
  settings,
  liveOn,
  onChange
}: {
  settings: LiveAlertSettings
  liveOn: boolean
  onChange: (s: LiveAlertSettings) => void
}) {
  const toggle = (rule: (typeof LIVE_ALERT_RULES)[number]['rule']) =>
    onChange({ ...settings, rules: { ...settings.rules, [rule]: settings.rules[rule] === false } })
  return (
    <>
      <p className="muted small">
        Checked on every new tx that touches one of your addresses while live mode is on
        {liveOn ? '' : ' (live mode is off now)'}. Alerts go to the log and, unless quiet, to desktop notifications
        (while this window is focused only high severity notifies).
      </p>
      <label className="check">
        <input type="checkbox" checked={settings.quiet} onChange={(e) => onChange({ ...settings, quiet: e.target.checked })} />
        <span>quiet mode: log only, no desktop notification</span>
      </label>
      <div className="alert-rules">
        {LIVE_ALERT_RULES.map((r) => (
          <label key={r.rule} className="alert-rule">
            <input type="checkbox" checked={settings.rules[r.rule] !== false} onChange={() => toggle(r.rule)} />
            <span>
              {r.label}
              <span className="muted small block">{r.hint}</span>
            </span>
          </label>
        ))}
      </div>
    </>
  )
}
