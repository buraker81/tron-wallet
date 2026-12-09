import { useEffect, useMemo, useRef, useState } from 'react'
import { encode } from 'uqr'
import jsQR from 'jsqr'
import { isPayUri } from '../../../shared/payUri'
import { addChunk, emptyAssembly, encodeChunks, type Assembly } from '../../../shared/qrChunks'

/** One QR drawn as a single SVG path, always black on white so it scans. */
function QrSvg({ text, size }: { text: string; size: number }) {
  const qr = useMemo(() => encode(text, { ecc: 'L', border: 2 }), [text])
  const d = useMemo(() => {
    let path = ''
    qr.data.forEach((row, y) =>
      row.forEach((on, x) => {
        if (on) path += `M${x} ${y}h1v1h-1z`
      })
    )
    return path
  }, [qr])
  return (
    <svg className="qr" width={size} height={size} viewBox={`0 0 ${qr.size} ${qr.size}`} shapeRendering="crispEdges" role="img" aria-label="transaction QR frame">
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  )
}

const FRAME_MS = 350

/** Animated QR of `payload`: frames loop until closed, with pause / step so a phone can catch every frame. */
export function QrPlayer({ payload, onClose }: { payload: string; onClose: () => void }) {
  const frames = useMemo(() => encodeChunks(payload), [payload])
  const [i, setI] = useState(0)
  const [paused, setPaused] = useState(false)
  useEffect(() => {
    if (paused || frames.length < 2) return
    const t = setInterval(() => setI((x) => (x + 1) % frames.length), FRAME_MS)
    return () => clearInterval(t)
  }, [paused, frames.length])
  const n = frames.length
  return (
    <div className="qr-box">
      <div className="qr-wrap">
        <QrSvg text={frames[i]} size={300} />
      </div>
      <div className="qr-addr">
        frame {i + 1} / {n}
        {n > 1 ? ' · looping, keep the camera on it until the scanner shows 100%' : ''}
      </div>
      <div className="row">
        {n > 1 && (
          <>
            <button className="ghost" onClick={() => setPaused((p) => !p)}>
              {paused ? 'play' : 'pause'}
            </button>
            <button className="ghost" onClick={() => (setPaused(true), setI((x) => (x + n - 1) % n))}>
              prev
            </button>
            <button className="ghost" onClick={() => (setPaused(true), setI((x) => (x + 1) % n))}>
              next
            </button>
          </>
        )}
        <button className="ghost" onClick={onClose}>
          close
        </button>
      </div>
    </div>
  )
}

/**
 * Camera scanner for tw1 frames. The camera opens only when this component mounts (the user pressed
 * "scan with camera") and is stopped on done, cancel or unmount. Frames are decoded locally with jsQR.
 */
export function QrScanner({ onPayload, onClose }: { onPayload: (payload: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const [status, setStatus] = useState('starting camera…')
  const [progress, setProgress] = useState<{ have: number; n: number }>()
  const [error, setError] = useState<string>()

  useEffect(() => {
    let alive = true
    let stream: MediaStream | undefined
    let raf = 0
    let asm: Assembly = emptyAssembly()
    let lastText = ''
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!
    let lastScan = 0

    const stop = () => {
      alive = false
      cancelAnimationFrame(raf)
      stream?.getTracks().forEach((t) => t.stop())
    }

    const tick = (now: number) => {
      if (!alive) return
      raf = requestAnimationFrame(tick)
      const v = video.current
      if (!v || v.readyState < 2 || now - lastScan < 80) return
      lastScan = now
      // downscale big frames: jsQR cost grows with pixels, a QR stays readable at ~800 px
      const scale = Math.min(1, 800 / Math.max(v.videoWidth, v.videoHeight))
      canvas.width = Math.round(v.videoWidth * scale)
      canvas.height = Math.round(v.videoHeight * scale)
      ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const code = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })
      if (!code || !code.data || code.data === lastText) return
      lastText = code.data
      // a tron: payment request (W17) is a single plain frame
      if (isPayUri(code.data)) {
        stop()
        onPayload(code.data)
        return
      }
      // a transaction that fits in one QR may also be plain JSON
      if (code.data.trimStart().startsWith('{')) {
        stop()
        onPayload(code.data)
        return
      }
      const r = addChunk(asm, code.data)
      asm = r.state
      if (r.status === 'progress') {
        setProgress({ have: r.have, n: r.n })
        setStatus(`scanning: ${r.have} / ${r.n} frames`)
      } else if (r.status === 'done') {
        stop()
        onPayload(r.payload)
      } else if (r.status === 'error') {
        setProgress(undefined)
        setError(r.message)
        lastText = ''
      } else if (r.reason === 'other transfer') {
        setStatus('a QR of another transfer is in view, ignored')
      }
    }

    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: 'environment' }, audio: false })
      .then(async (s) => {
        if (!alive) return s.getTracks().forEach((t) => t.stop())
        stream = s
        const v = video.current!
        v.srcObject = s
        await v.play()
        setStatus('point the camera at the animated QR')
        raf = requestAnimationFrame(tick)
      })
      .catch((e) => alive && setError(`Camera unavailable: ${e?.message ?? e}`))
    return stop
  }, [])

  return (
    <div className="qr-box">
      <video ref={video} className="qr-video" muted playsInline />
      <div className="qr-addr">{status}</div>
      {progress && (
        <div className="progress" role="progressbar" aria-valuenow={progress.have} aria-valuemax={progress.n}>
          <div style={{ width: `${(100 * progress.have) / progress.n}%` }} />
        </div>
      )}
      {error && <div className="error">{error}</div>}
      <div className="row">
        <button className="ghost" onClick={onClose}>
          cancel
        </button>
      </div>
    </div>
  )
}
