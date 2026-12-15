import { useState, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { supabase } from '../../lib/supabaseClient'
import { formatDate, formatDateTime } from '../../lib/formatters'
import KitQrScanner from './KitQrScanner'

// Rule 60 (2026-12-14) — "Historial de un kit": scan (or type) a card, or
// click its number in any kit table, and see its whole route. Read-only,
// merged from the two append-only logs: kit_unit_movements (what happened to
// it) and kit_scans (who read the card). RLS already trims both to the
// viewer's own subtree, so a Distributor sees the kit from its release on,
// while Global sees everything.
//
// Scanning here logs a 'lookup' scan on purpose (it IS part of the card's
// route); clicking a number in a table logs nothing.

const ICON = {
  registered: '🆕', released: '📤', forwarded: '➡️', received: '📥',
  assigned: '👤', used: '✅', destroyed: '🗑️', returned: '↩️', scanUse: '📷', scanLookup: '🔍',
}

const unique = (ids) => [...new Set(ids.filter(Boolean))]

async function loadHistory(unitId) {
  const [kitRes, movRes, scanRes] = await Promise.all([
    supabase.from('kit_units').select('*').eq('id', unitId).maybeSingle(),
    supabase.from('kit_unit_movements').select('*').eq('kit_unit_id', unitId),
    // register/receive scans are skipped: the matching movement already
    // tells that part of the story.
    supabase.from('kit_scans').select('*').eq('kit_unit_id', unitId).in('context', ['use', 'lookup', 'assign'])
      .order('scanned_at', { ascending: false }).limit(200),
  ])
  const error = kitRes.error || movRes.error || scanRes.error
  if (error) return { error: error.message }
  const kit = kitRes.data
  if (!kit) return { error: null, kit: null }
  const movements = movRes.data || []
  const scans = scanRes.data || []

  const treatmentIds = unique([kit.used_treatment_id, ...scans.map(s => s.treatment_id)])
  const { data: treatments } = treatmentIds.length
    ? await supabase.from('treatments').select('id, org_id, cold_room_id').in('id', treatmentIds)
    : { data: [] }

  const orgIds = unique([kit.org_id, ...movements.flatMap(m => [m.from_org_id, m.to_org_id]),
    ...scans.map(s => s.scanned_org_id), ...(treatments || []).map(tr => tr.org_id)])
  const profileIds = unique([kit.assigned_to_profile_id, kit.destroyed_by,
    ...movements.map(m => m.moved_by), ...scans.map(s => s.scanned_by)])
  const roomIds = unique((treatments || []).map(tr => tr.cold_room_id))

  const byIds = (table, cols, ids) => ids.length
    ? supabase.from(table).select(cols).in('id', ids) : Promise.resolve({ data: [] })
  const [orgs, people, rooms] = await Promise.all([
    byIds('organizations', 'id, name', orgIds),
    byIds('profiles', 'id, full_name', profileIds),
    byIds('cold_rooms', 'id, name', roomIds),
  ])
  const nameMap = (res, field) => new Map((res.data || []).map(r => [r.id, r[field]]))
  return {
    error: null, kit, movements, scans,
    treatments: new Map((treatments || []).map(tr => [tr.id, tr])),
    orgs: nameMap(orgs, 'name'), people: nameMap(people, 'full_name'), rooms: nameMap(rooms, 'name'),
  }
}

function Timeline({ unitId, onClose }) {
  const { t } = useTranslation()
  const [data, setData] = useState(null)
  const boxRef = useRef(null)

  useEffect(() => {
    let cancelled = false
    loadHistory(unitId).then(res => {
      if (cancelled) return
      setData(res)
      // Opened from a table further down the page — bring it into view.
      boxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    })
    return () => { cancelled = true }
  }, [unitId])

  if (!data) return <div style={{padding:'16px 20px', color:'#888', fontSize:'13px'}}>{t('kitHistory.loading')}</div>
  if (data.error) return <div style={{padding:'16px 20px', color:'#8b2020', fontSize:'13px'}}>⚠️ {data.error}</div>
  if (!data.kit) return <div style={{padding:'16px 20px', color:'#8b2020', fontSize:'13px'}}>⚠️ {t('kitHistory.notVisible')}</div>

  const { kit, movements, scans, treatments, orgs, people, rooms } = data
  // FreshInset's own name may be hidden from lower levels by RLS.
  const orgName = (id) => orgs.get(id) || 'FreshInset'
  const place = (treatmentId) => {
    const tr = treatments.get(treatmentId)
    return tr ? [rooms.get(tr.cold_room_id), orgs.get(tr.org_id)].filter(Boolean).join(' · ') : ''
  }
  const holder = people.get(kit.assigned_to_profile_id)

  const movementDetail = (m) => {
    if (m.action === 'released' || m.action === 'forwarded') return `${orgName(m.from_org_id)} → ${orgName(m.to_org_id)}`
    // from is empty when the Customer was deleted afterwards.
    if (m.action === 'returned') return m.from_org_id ? `${orgName(m.from_org_id)} → ${orgName(m.to_org_id)}` : orgName(m.to_org_id)
    if (m.action === 'assigned') return holder ? t('kitHistory.assignedTo', { name: holder }) : ''
    if (m.action === 'used') return place(kit.used_treatment_id)
    if (m.action === 'destroyed') return m.notes ? t('kitHistory.reason', { reason: m.notes }) : ''
    return m.to_org_id ? orgName(m.to_org_id) : ''
  }

  const events = [
    ...movements.map(m => ({ id: m.id, kind: m.action, at: m.moved_at, who: people.get(m.moved_by), detail: movementDetail(m) })),
    ...scans.map(s => ({
      id: s.id, kind: s.context === 'use' ? 'scanUse' : 'scanLookup', at: s.scanned_at, who: people.get(s.scanned_by),
      detail: s.context === 'use' ? place(s.treatment_id) : (orgs.get(s.scanned_org_id) || ''),
    })),
  ]
  // Discards made before 2026-12-10 left no movement row.
  if (kit.status === 'destroyed' && !movements.some(m => m.action === 'destroyed')) {
    events.push({ id: 'destroyed', kind: 'destroyed', at: kit.destroyed_at, who: people.get(kit.destroyed_by),
      detail: kit.destroyed_reason ? t('kitHistory.reason', { reason: kit.destroyed_reason }) : '' })
  }
  events.sort((a, b) => new Date(b.at) - new Date(a.at))

  const inTransit = kit.status === 'released' && !kit.received_at
  const facts = [
    [t('kitHistory.lot'), kit.lot_number],
    [t('kitHistory.status'), t(`kitHistory.statuses.${inTransit ? 'inTransit' : kit.status === 'assigned' && !holder ? 'atCustomer' : kit.status}`)],
    [t('kitHistory.where'), orgName(kit.org_id)],
    [t('kitHistory.registeredOn'), formatDate(kit.created_at)],
    [t('kitHistory.card'), t(kit.label_version === 'qr' ? 'kitHistory.cardQr' : 'kitHistory.cardLegacy')],
  ]
  if (holder) facts.push([t('kitHistory.applicator'), holder])

  return (
    <div ref={boxRef} style={{padding:'16px 20px', scrollMarginTop:'80px'}}>
      <div style={{display:'flex', flexWrap:'wrap', gap:'10px', justifyContent:'space-between', alignItems:'flex-start', marginBottom:'12px'}}>
        <span style={{fontFamily:'monospace', fontWeight:700, fontSize:'15px', color:'var(--navy)', overflowWrap:'anywhere'}}>{kit.tracking_number}</span>
        <button className="btn-secondary btn-sm" onClick={onClose}>{t('kitHistory.close')}</button>
      </div>

      <div style={{display:'flex', flexWrap:'wrap', gap:'10px 28px', padding:'12px 14px', borderRadius:'8px', background:'#f5f5ee', marginBottom:'16px'}}>
        {facts.map(([label, value]) => (
          <div key={label}>
            <div style={{fontSize:'11px', color:'#6b6b6b'}}>{label}</div>
            <div style={{fontSize:'13px', fontWeight:700, color:'var(--navy)'}}>{value || '—'}</div>
          </div>
        ))}
      </div>

      {events.length === 0 && <div style={{fontSize:'13px', color:'#888'}}>{t('kitHistory.empty')}</div>}
      <ol style={{listStyle:'none', margin:0, padding:0}}>
        {events.map((e, i) => (
          <li key={e.id} style={{display:'flex', gap:'12px', paddingBottom:'14px', position:'relative'}}>
            {i < events.length - 1 && <span aria-hidden style={{position:'absolute', left:'13px', top:'28px', bottom:0, width:'2px', background:'#ddddd5'}}/>}
            <span aria-hidden style={{width:'28px', height:'28px', flexShrink:0, display:'flex', alignItems:'center', justifyContent:'center', fontSize:'15px'}}>{ICON[e.kind]}</span>
            <div style={{minWidth:0}}>
              <div style={{fontSize:'13px', fontWeight: e.kind === 'scanLookup' ? 400 : 700, color:'var(--navy)'}}>{t(`kitHistory.events.${e.kind}`)}</div>
              {e.detail && <div style={{fontSize:'13px', color:'#333', overflowWrap:'anywhere'}}>{e.detail}</div>}
              <div style={{fontSize:'12px', color:'#6b6b6b'}}>
                {formatDateTime(e.at, { dateStyle: 'short', timeStyle: 'short' })}{e.who ? ` · ${e.who}` : ''}
              </div>
            </div>
          </li>
        ))}
      </ol>
    </div>
  )
}

// A kit number inside a table that opens its history.
export function KitNumberButton({ unit, onOpen }) {
  const { t } = useTranslation()
  return (
    <button type="button" onClick={() => onOpen(unit.id)} title={t('kitHistory.open')}
      style={{background:'none', border:'none', padding:0, font:'inherit', color:'var(--navy)', textDecoration:'underline', textUnderlineOffset:'3px', cursor:'pointer', textAlign:'left'}}>
      {unit.tracking_number}
    </button>
  )
}

// unitId/onSelect live in the parent screen so its tables can open a kit too.
export default function KitHistory({ unitId, onSelect }) {
  const { t } = useTranslation()
  const [scanning, setScanning] = useState(false)
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState('')

  const handleScan = async (raw) => {
    setScanning(false)
    setError('')
    setSearching(true)
    const { data, error: rpcError } = await supabase.rpc('scan_kit_code', { p_raw: raw, p_context: 'lookup' })
    setSearching(false)
    if (rpcError) { setError(rpcError.message); return }
    if (data?.result !== 'ok') { setError(t('kitHistory.notFound', { code: data?.code || raw })); return }
    onSelect(data.kit_unit_id)
  }

  return (
    <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)', marginBottom:'16px'}}>
      <div style={{padding:'14px 20px', display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'center', justifyContent:'space-between', borderBottom: (unitId || scanning || error) ? '0.5px solid #ddddd5' : 'none'}}>
        <div>
          <div style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>{t('kitHistory.title')}</div>
          <div style={{fontSize:'12px', color:'#6b6b6b', marginTop:'2px'}}>{t('kitHistory.subtitle')}</div>
        </div>
        {!scanning && (
          <button className="btn-secondary btn-sm" disabled={searching} onClick={() => { setError(''); onSelect(null); setScanning(true) }}>
            {searching ? t('kitHistory.loading') : `📷 ${t('kitHistory.scanButton')}`}
          </button>
        )}
      </div>
      {error && <div style={{margin:'12px 20px', padding:'10px 12px', borderRadius:'8px', color:'#8b2020', fontSize:'12px', background:'#fdeaea', overflowWrap:'anywhere'}}>⚠️ {error}</div>}
      {scanning && (
        <div style={{padding:'16px 20px'}}>
          <KitQrScanner title={t('kitHistory.scanTitle')} onScan={handleScan} onCancel={() => setScanning(false)}/>
        </div>
      )}
      {unitId && !scanning && <Timeline key={unitId} unitId={unitId} onClose={() => onSelect(null)}/>}
    </div>
  )
}
