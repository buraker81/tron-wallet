/** Replace every secret (API keys) that appears in `text`, plain or URL-encoded, with ***. Pure. */
export function redactSecrets(text: string, secrets: Iterable<string | undefined>): string {
  let out = text
  for (const s of secrets) {
    if (!s || s.length < 4) continue
    for (const v of new Set([s, encodeURIComponent(s)])) out = out.split(v).join('***')
  }
  return out
}

/** true for http: URLs whose host is not loopback (traffic, and the API key, cross the network in clear text) */
export function insecureHttp(fullHost: string): boolean {
  try {
    const u = new URL(fullHost.replace('{key}', 'k'))
    if (u.protocol !== 'http:') return false
    return !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) && !u.hostname.endsWith('.localhost')
  } catch {
    return false
  }
}
