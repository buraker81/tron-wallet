/**
 * Camera permission policy (ADR 0011, section 6). Pure so it can be tested.
 * Allowed: `media` that asks for video only (never audio), from the app's own renderer page.
 * Everything else is denied. The window code installs this as the permission handlers.
 */

export interface PermissionDetails {
  mediaTypes?: string[]
  requestingUrl?: string
  securityOrigin?: string
}

/** `rendererUrl` is ELECTRON_RENDERER_URL in dev (http://localhost:5173), undefined when the packaged file is loaded. */
export function isOwnPage(url: string | undefined, rendererUrl: string | undefined): boolean {
  if (!url) return false
  try {
    const u = new URL(url)
    if (rendererUrl) return u.origin === new URL(rendererUrl).origin
    return u.protocol === 'file:' && /\/renderer\/index\.html$/.test(u.pathname)
  } catch {
    return false
  }
}

export function allowPermission(
  permission: string,
  details: PermissionDetails,
  rendererUrl: string | undefined
): boolean {
  if (permission !== 'media') return false
  const types = details.mediaTypes
  if (!types || types.length === 0 || types.some((t) => t !== 'video')) return false
  return isOwnPage(details.requestingUrl, rendererUrl)
}
