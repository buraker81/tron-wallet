import { describe, expect, it } from 'vitest'
import { allowPermission } from '../src/main/cameraPermission'

const dev = 'http://localhost:5173'
const own = 'http://localhost:5173/'
const packaged = 'file:///Applications/Tron%20Wallet.app/Contents/Resources/app.asar/out/renderer/index.html'

describe('camera permission policy', () => {
  it('allows video from the own page only', () => {
    expect(allowPermission('media', { mediaTypes: ['video'], requestingUrl: own }, dev)).toBe(true)
    expect(allowPermission('media', { mediaTypes: ['video'], requestingUrl: packaged }, undefined)).toBe(true)
  })
  it('denies audio, mixed and unspecified media', () => {
    expect(allowPermission('media', { mediaTypes: ['audio'], requestingUrl: own }, dev)).toBe(false)
    expect(allowPermission('media', { mediaTypes: ['video', 'audio'], requestingUrl: own }, dev)).toBe(false)
    expect(allowPermission('media', { requestingUrl: own }, dev)).toBe(false)
    expect(allowPermission('media', { mediaTypes: [], requestingUrl: own }, dev)).toBe(false)
  })
  it('denies other origins and other permissions', () => {
    expect(allowPermission('media', { mediaTypes: ['video'], requestingUrl: 'https://evil.example/' }, dev)).toBe(false)
    expect(allowPermission('media', { mediaTypes: ['video'], requestingUrl: 'file:///tmp/x.html' }, undefined)).toBe(false)
    expect(allowPermission('media', { mediaTypes: ['video'], requestingUrl: own }, undefined)).toBe(false)
    expect(allowPermission('geolocation', { requestingUrl: own }, dev)).toBe(false)
    expect(allowPermission('notifications', { requestingUrl: own }, dev)).toBe(false)
  })
})
