import { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'

// "Hay una versión nueva del Portal" (Juan, 2026-12-14). A tab left open keeps
// running the code it loaded, so after a deploy people didn't see new screens
// until they happened to reload. Every build gives the entry script a new
// name (/assets/index-<hash>.js), so comparing the one this tab runs against
// the one in a fresh index.html is enough — no version file to maintain.
//
// It only offers the reload, never forces it: someone may be halfway through
// an application or a form. In local dev there is no /assets/ script, so the
// check never runs.

const ENTRY = /\/assets\/index-[\w-]+\.js/
const CHECK_EVERY_MS = 10 * 60 * 1000
const MIN_GAP_MS = 60 * 1000 // switching tabs back and forth shouldn't re-check each time

const runningEntry = () =>
  [...document.querySelectorAll('script[type="module"][src]')].map(s => s.src.match(ENTRY)?.[0]).find(Boolean)

async function fetchPublishedEntry() {
  try {
    const res = await fetch('/', { cache: 'no-store' })
    return res.ok ? (await res.text()).match(ENTRY)?.[0] : null
  } catch {
    return null // offline — try again on the next round
  }
}

export default function UpdateNotice() {
  const { t } = useTranslation()
  const [published, setPublished] = useState(null)
  const [dismissed, setDismissed] = useState(null) // "Más tarde" hides only that version

  useEffect(() => {
    const running = runningEntry()
    if (!running) return
    let lastCheck = Date.now()
    const check = async () => {
      if (document.hidden || Date.now() - lastCheck < MIN_GAP_MS) return
      lastCheck = Date.now()
      const entry = await fetchPublishedEntry()
      // Also clears the notice if a deploy was rolled back to this version.
      if (entry) setPublished(entry === running ? null : entry)
    }
    const timer = setInterval(check, CHECK_EVERY_MS)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
    }
  }, [])

  if (!published || published === dismissed) return null

  return (
    <div role="status" style={{
      position:'fixed', bottom:'16px', left:'50%', transform:'translateX(-50%)', zIndex:190, // under modals (200+)
      width:'max-content', maxWidth:'calc(100vw - 32px)', boxSizing:'border-box',
      background:'#fff', border:'0.5px solid #ddddd5', borderRadius:'12px', boxShadow:'var(--shadow-md)',
      padding:'12px 16px', display:'flex', flexWrap:'wrap', alignItems:'center', gap:'10px 16px',
    }}>
      <div style={{flex:'1 1 220px'}}>
        <div style={{fontSize:'14px', fontWeight:700, color:'var(--navy)'}}>{t('updateNotice.title')}</div>
        <div style={{fontSize:'12px', color:'var(--gray)'}}>{t('updateNotice.hint')}</div>
      </div>
      <div style={{display:'flex', gap:'8px'}}>
        <button className="btn-lime btn-sm" onClick={() => window.location.reload()}>{t('updateNotice.reload')}</button>
        <button className="btn-secondary btn-sm" onClick={() => setDismissed(published)}>{t('updateNotice.later')}</button>
      </div>
    </div>
  )
}
