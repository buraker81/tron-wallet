import { DEFAULT_ANOMALY_PARAMS, type AnomalyParams } from '../../shared/anomaly'

const KEY = 'anomalyParams'

/** Anomaly thresholds edited in the insights tab (localStorage), merged over the defaults. */
export function loadAnomalyParams(): AnomalyParams {
  try {
    return { ...DEFAULT_ANOMALY_PARAMS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }
  } catch {
    return { ...DEFAULT_ANOMALY_PARAMS }
  }
}

export function saveAnomalyParams(p: AnomalyParams | undefined): void {
  if (p) localStorage.setItem(KEY, JSON.stringify(p))
  else localStorage.removeItem(KEY)
}
