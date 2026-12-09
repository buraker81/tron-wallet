import { useEffect, useState } from 'react'

/**
 * `publicLabels` (docs/decisions/0015-recipient-intel.md): third-party label lookups (tronscan) for recipients.
 * Default off. Kept in localStorage and mirrored to the main process, like the live alert settings.
 */
const KEY = 'publicLabels'
const EVENT = 'public-labels-changed'

export const getPublicLabels = (): boolean => localStorage.getItem(KEY) === 'on'

/** push the stored value to main (app start) */
export function syncPublicLabels(): void {
  window.api.intelConfigure({ publicLabels: getPublicLabels() }).catch(() => {})
}

export async function setPublicLabels(on: boolean): Promise<void> {
  localStorage.setItem(KEY, on ? 'on' : 'off')
  await window.api.intelConfigure({ publicLabels: on }).catch(() => {})
  window.dispatchEvent(new Event(EVENT))
}

export function usePublicLabels(): boolean {
  const [on, setOn] = useState(getPublicLabels)
  useEffect(() => {
    const h = () => setOn(getPublicLabels())
    window.addEventListener(EVENT, h)
    return () => window.removeEventListener(EVENT, h)
  }, [])
  return on
}
