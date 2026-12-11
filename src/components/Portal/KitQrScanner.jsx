import { useState, useRef, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import jsQR from 'jsqr'

// Reusable MatriSure-card QR reader (Rule 60). Opens the rear camera and
// decodes continuously — no photo button, it fires onScan(text) as soon as a
// QR is in view. jsQR does the decoding in plain JavaScript because iPhone
// Safari has no built-in BarcodeDetector. A manual-entry box is always
// available underneath: for a damaged QR, a denied camera, or old cards
// without QR (typed by their tracking number). The caller decides what the
// text means (normalizeKitCode in src/lib/kitCode.js) — this only reads.
export default function KitQrScanner({ onScan, onCancel, title }) {
  const { t } = useTranslation()
  const videoRef = useRef(null)
  const canvasRef = useRef(null)
  const onScanRef = useRef(onScan)
  const [cameraError, setCameraError] = useState(false)
  const [manual, setManual] = useState('')

  useEffect(() => { onScanRef.current = onScan }, [onScan])

  useEffect(() => {
    let stream = null
    let frame = null
    let stopped = false

    const tick = () => {
      if (stopped) return
      const video = videoRef.current
      const canvas = canvasRef.current
      if (video && canvas && video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth) {
        // Downscale to ~640px wide: plenty for a card-sized QR, and keeps
        // decoding fast on older phones.
        const scale = Math.min(1, 640 / video.videoWidth)
        const w = Math.round(video.videoWidth * scale)
        const h = Math.round(video.videoHeight * scale)
        canvas.width = w
        canvas.height = h
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        ctx.drawImage(video, 0, 0, w, h)
        const result = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })
        if (result?.data) {
          stopped = true
          stream?.getTracks().forEach(tr => tr.stop())
          navigator.vibrate?.(80)
          onScanRef.current(result.data)
          return
        }
      }
      frame = requestAnimationFrame(tick)
    }

    ;(async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
        if (stopped) { stream.getTracks().forEach(tr => tr.stop()); return }
        if (videoRef.current) videoRef.current.srcObject = stream
        frame = requestAnimationFrame(tick)
      } catch {
        setCameraError(true)
      }
    })()

    return () => {
      stopped = true
      if (frame) cancelAnimationFrame(frame)
      stream?.getTracks().forEach(tr => tr.stop())
    }
  }, [])

  const submitManual = () => {
    if (manual.trim()) onScan(manual.trim())
  }

  return (
    <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', padding:'16px', maxWidth:'480px'}}>
      <div style={{fontSize:'15px', fontWeight:700, color:'var(--navy)', marginBottom:'4px'}}>{title || t('kitScanner.title')}</div>

      {cameraError ? (
        <div style={{color:'#8b2020', fontSize:'13px', margin:'8px 0 12px'}}>{t('kitScanner.cameraError')}</div>
      ) : (
        <>
          <div style={{fontSize:'12px', color:'#6b6b6b', marginBottom:'10px'}}>{t('kitScanner.hint')}</div>
          <div style={{position:'relative', marginBottom:'12px'}}>
            <video ref={videoRef} autoPlay playsInline muted
              style={{width:'100%', borderRadius:'8px', background:'#000', display:'block'}}/>
            {/* Aiming square — purely visual */}
            <div style={{position:'absolute', inset:'18%', border:'3px solid var(--lime)', borderRadius:'12px', pointerEvents:'none'}}/>
          </div>
        </>
      )}
      <canvas ref={canvasRef} style={{display:'none'}}/>

      <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>{t('kitScanner.manualLabel')}</label>
      <div style={{display:'flex', gap:'8px', flexWrap:'wrap'}}>
        <input value={manual} onChange={e => setManual(e.target.value)} placeholder={t('kitScanner.manualPlaceholder')}
          onKeyDown={e => { if (e.key === 'Enter') submitManual() }}
          style={{flex:1, minWidth:'200px', padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'13px', fontFamily:'monospace'}}/>
        <button className="btn-secondary btn-sm" disabled={!manual.trim()} onClick={submitManual}>{t('kitScanner.useManual')}</button>
      </div>

      {onCancel && (
        <button className="btn-secondary btn-sm" style={{marginTop:'12px'}} onClick={onCancel}>{t('kitScanner.cancel')}</button>
      )}
    </div>
  )
}
