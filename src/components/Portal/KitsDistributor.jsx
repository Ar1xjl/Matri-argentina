import { useState, useEffect, Fragment } from 'react'
import { supabase } from '../../lib/supabaseClient'
import { fetchAllRows } from '../../lib/fetchAll'
import { generateSequence } from '../../lib/sequence'
import { normalizeKitCode } from '../../lib/kitCode'
import KitQrScanner from './KitQrScanner'
import KitHistory, { KitNumberButton } from './KitHistory'

// Fase K-1c (2026-08-11) — the Distribuidor's side of MatriSure Kit
// stewardship: stock that Global released shows up here directly (no
// separate "confirm receipt" step, DOMAIN_MODEL.md Rule 49), and Manager
// assigns specific units to one of their own Aplicadores, gated by the same
// 5-item QA checklist as the Treatment Dispatch Checklist. See project
// memory "matri-kit-stewardship-integration" for the full design.
//
// Rule 60 (2026-12-10): released kits now arrive "En tránsito" and the
// Manager receives a box by scanning the first card + typing how many
// arrived (correlative codes). Fewer than released = partial receipt, the
// rest stays in transit. Applies to QR and old cards alike in this screen
// (old cards: type the first tracking number in the scanner's manual box).
//
// Rule 61 (2026-12-14): the same checklist form also delivers kits to a
// Customer that applies on its own. The kit moves to that Customer's org as
// company stock (no person assigned) and keeps showing here, since this
// screen reads the whole subtree.

const CHECKLIST_ITEMS = [
  { key: 'training_completed',         label: 'Protocolo y capacitación en manejo de calidad de MatriSure realizada.' },
  { key: 'kept_vacuum_sealed',         label: 'El kit se mantuvo en su envoltorio plástico sellado al vacío hasta el momento de uso.' },
  { key: 'refrigerated_2_6c',          label: 'Almacenamiento refrigerado in situ a 2–6°C.' },
  { key: 'lot_age_verified',           label: 'Verifiqué que el lote no supera los 30 días de antigüedad.' },
  { key: 'followed_card_instructions', label: 'Se siguieron las instrucciones de la tarjeta MatriSure.' },
]
const EMPTY_CHECKLIST = Object.fromEntries(CHECKLIST_ITEMS.map(i => [i.key, false]))

const STATUS_LABEL = { assigned: 'Asignado', used: 'Usado', destroyed: 'Destruido' }

function rolesOf(m) { return (m?.user_roles || []).map(r => r.role) }

export default function KitsDistributor({ profile }) {
  const [historyId, setHistoryId] = useState(null) // kit open in the history card (Rule 60)
  const [units, setUnits] = useState([])
  const [members, setMembers] = useState([])
  const [customers, setCustomers] = useState([])
  const [loading, setLoading] = useState(true)

  const [selected, setSelected] = useState(new Set())
  const [assignQty, setAssignQty] = useState('')
  const [assignKind, setAssignKind] = useState(null) // null (closed) | 'applicator' | 'customer'
  const [targetId, setTargetId] = useState('')
  const [assignOk, setAssignOk] = useState('')
  const [checklist, setChecklist] = useState(EMPTY_CHECKLIST)
  const [assignError, setAssignError] = useState('')
  const [assignSaving, setAssignSaving] = useState(false)

  // Fase K-2e (2026-08-11) — Juan asked for a quality-control/destroy path
  // at receipt: a kit that arrives damaged shouldn't just sit in "Sin
  // asignar" forever with no way out. Doesn't reinstate the separate
  // "confirm receipt" step Juan deliberately dropped in K-1 — units still
  // show up as stock automatically, this only adds an escape hatch for a
  // bad one.
  const [destroyingId, setDestroyingId] = useState(null)
  const [destroyReason, setDestroyReason] = useState('')
  const [destroySaving, setDestroySaving] = useState(false)
  const [destroyError, setDestroyError] = useState('')
  const [bulkDestroyOpen, setBulkDestroyOpen] = useState(false)

  const [customerFilter, setCustomerFilter] = useState('')
  const [returnSelected, setReturnSelected] = useState(new Set())
  const [returnConfirm, setReturnConfirm] = useState(false)
  const [returnSaving, setReturnSaving] = useState(false)
  const [returnError, setReturnError] = useState('')
  const [returnOk, setReturnOk] = useState('')

  const [receiveScanning, setReceiveScanning] = useState(false)
  const [receiveFirst, setReceiveFirst] = useState('')   // normalized first code
  const [receiveRaw, setReceiveRaw] = useState('')       // what the camera/keyboard gave
  const [receiveQty, setReceiveQty] = useState('')
  const [receiveError, setReceiveError] = useState('')
  const [receiveOk, setReceiveOk] = useState('')
  const [receiveSaving, setReceiveSaving] = useState(false)

  const orgId = profile?.org_id

  // kit_units goes through fetchAllRows, not a bare .select() — scoped to
  // one Distributor's own org here, so lower risk than Global's system-wide
  // read, but a real Distributor accumulates one row per physical kit over
  // time too. See src/lib/fetchAll.js.
  const reload = async () => {
    const [{ data: unitsData }, { data: membersData }, { data: customersData }] = await Promise.all([
      fetchAllRows(() => supabase.from('kit_units').select('*').order('created_at', { ascending: true })),
      supabase.from('profiles').select('*, user_roles(role)').eq('org_id', orgId),
      supabase.from('organizations').select('id, name').eq('org_type', 'customer').order('name'),
    ])
    setUnits(unitsData || [])
    setMembers(membersData || [])
    setCustomers(customersData || [])
    setLoading(false)
  }

  // Inlined (not calling reload()) to avoid react-hooks/set-state-in-effect
  // — reload() itself stays standalone for the assign handler to call after.
  useEffect(() => {
    if (!orgId) return
    Promise.all([
      fetchAllRows(() => supabase.from('kit_units').select('*').order('created_at', { ascending: true })),
      supabase.from('profiles').select('*, user_roles(role)').eq('org_id', orgId),
      supabase.from('organizations').select('id, name').eq('org_type', 'customer').order('name'),
    ]).then(([{ data: unitsData }, { data: membersData }, { data: customersData }]) => {
      setUnits(unitsData || [])
      setMembers(membersData || [])
      setCustomers(customersData || [])
      setLoading(false)
    })
  }, [orgId])

  const applicators = members.filter(m => rolesOf(m).includes('operator')).sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''))
  const applicatorById = new Map(members.map(m => [m.id, m]))
  // Oldest-received first — same FIFO principle as Global's release screen.
  const inTransit = units.filter(u => u.org_id === orgId && u.status === 'released' && !u.received_at)
  const unassigned = units.filter(u => u.org_id === orgId && u.status === 'released' && u.received_at)
    .sort((a, b) => new Date(a.received_at) - new Date(b.received_at))
  const customerById = new Map(customers.map(c => [c.id, c]))
  const atCustomer = (u) => u.status === 'assigned' && customerById.has(u.org_id)
  const inCustomers = units.filter(atCustomer)
  const shownInCustomers = customerFilter ? inCustomers.filter(u => u.org_id === customerFilter) : inCustomers
  const allReturnSelected = shownInCustomers.length > 0 && shownInCustomers.every(u => returnSelected.has(u.id))
  const assignedOrBeyond = units.filter(u => u.status !== 'released' && !atCustomer(u))
  const holderName = (u) => customerById.get(u.org_id)?.name || applicatorById.get(u.assigned_to_profile_id)?.full_name || '—'

  const toggleSelect = (id) => {
    setSelected(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }
  const allUnassignedSelected = unassigned.length > 0 && unassigned.every(u => selected.has(u.id))
  const toggleSelectAll = () => setSelected(allUnassignedSelected ? new Set() : new Set(unassigned.map(u => u.id)))
  const selectFifo = () => {
    const n = Number(assignQty)
    if (!n || n < 1) return
    setSelected(new Set(unassigned.slice(0, n).map(u => u.id)))
  }

  const checklistComplete = CHECKLIST_ITEMS.every(i => checklist[i.key])
  const toggleChecklistItem = (key) => setChecklist(prev => ({ ...prev, [key]: !prev[key] }))

  const openAssignForm = (kind) => {
    setBulkDestroyOpen(false)
    setChecklist(EMPTY_CHECKLIST)
    setTargetId('')
    setAssignError('')
    setAssignOk('')
    setAssignKind(kind)
  }

  const handleAssign = async () => {
    setAssignError('')
    const toCustomer = assignKind === 'customer'
    if (selected.size === 0) { setAssignError('Elegí al menos un kit.'); return }
    if (!targetId) { setAssignError(toCustomer ? 'Elegí a qué Cliente se los entregás.' : 'Elegí a qué Aplicador se lo asignás.'); return }
    if (!checklistComplete) { setAssignError('Completá el checklist antes de confirmar.'); return }
    setAssignSaving(true)

    const { error } = await supabase.rpc(toCustomer ? 'deliver_kit_units_to_customer' : 'assign_kit_units', {
      p_unit_ids: [...selected],
      ...(toCustomer ? { p_customer_org_id: targetId } : { p_applicator_profile_id: targetId }),
      p_checklist_training_completed: checklist.training_completed,
      p_checklist_kept_vacuum_sealed: checklist.kept_vacuum_sealed,
      p_checklist_refrigerated_2_6c: checklist.refrigerated_2_6c,
      p_checklist_lot_age_verified: checklist.lot_age_verified,
      p_checklist_followed_card_instructions: checklist.followed_card_instructions,
    })

    setAssignSaving(false)
    if (error) { setAssignError(error.message); return }
    const targetName = toCustomer ? customerById.get(targetId)?.name : applicatorById.get(targetId)?.full_name
    setAssignOk(`${toCustomer ? 'Entregaste' : 'Asignaste'} ${selected.size} kit${selected.size === 1 ? '' : 's'} a ${targetName}.`)
    setSelected(new Set())
    setAssignQty('')
    setAssignKind(null)
    await reload()
  }

  // Receipt by range: the codes this box should contain, and how many of
  // them are actually waiting here in transit (preview before confirming).
  const receiveQtyNum = Number(receiveQty)
  const receiveCodes = receiveFirst && receiveQtyNum > 0 && receiveQtyNum <= 5000
    ? generateSequence(receiveFirst, receiveQtyNum) : []
  const inTransitCodes = new Set(inTransit.map(u => u.tracking_number.toUpperCase()))
  const receiveMatches = receiveCodes.filter(c => inTransitCodes.has(c)).length

  const handleReceiveScanned = (raw) => {
    setReceiveScanning(false)
    setReceiveOk('')
    const code = normalizeKitCode(raw) || String(raw).trim().toUpperCase()
    if (!inTransitCodes.has(code)) {
      setReceiveError(`El código ${code} no figura en tránsito hacia tu organización.`)
      setReceiveFirst(''); setReceiveRaw('')
      return
    }
    setReceiveError('')
    setReceiveFirst(code)
    setReceiveRaw(raw)
    // Default quantity: how many consecutive codes from here are in transit.
    const run = generateSequence(code, Math.min(5000, inTransit.length))
    let n = 0
    while (n < run.length && inTransitCodes.has(run[n])) n++
    setReceiveQty(String(n || 1))
  }

  const handleReceive = async () => {
    setReceiveError('')
    if (!receiveFirst) { setReceiveError('Escaneá la primera tarjeta de la caja.'); return }
    if (!receiveQtyNum || receiveQtyNum < 1) { setReceiveError('Indicá cuántos kits llegaron.'); return }
    setReceiveSaving(true)
    const { data, error } = await supabase.rpc('receive_kit_units', {
      p_tracking_numbers: receiveCodes, p_scanned_raw: receiveRaw || receiveFirst,
    })
    setReceiveSaving(false)
    if (error) { setReceiveError(error.message); return }
    const left = inTransit.length - data
    setReceiveOk(`Recibiste ${data} kit${data === 1 ? '' : 's'}.` + (left > 0 ? ` Quedan ${left} en tránsito.` : ''))
    setReceiveFirst(''); setReceiveRaw(''); setReceiveQty('')
    await reload()
  }

  const toggleReturn = (id) => {
    setReturnSelected(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const handleReturn = async () => {
    setReturnError('')
    setReturnSaving(true)
    const { data, error } = await supabase.rpc('return_kit_units_from_customer', { p_unit_ids: [...returnSelected] })
    setReturnSaving(false)
    setReturnConfirm(false)
    setReturnSelected(new Set())
    if (error) setReturnError(error.message)
    else {
      setReturnOk(`${data} kit${data === 1 ? ' volvió' : 's volvieron'} a tu stock.`)
      setCustomerFilter('')
    }
    await reload()
  }

  const openDestroy = (unitId) => { setBulkDestroyOpen(false); setDestroyingId(unitId); setDestroyReason(''); setDestroyError('') }
  const openBulkDestroy = () => { setDestroyingId(null); setAssignKind(null); setBulkDestroyOpen(true); setDestroyReason(''); setDestroyError('') }

  // Single and bulk discard share this; chunked, and logged as a movement
  // so the discard shows up in each kit's history.
  const confirmDestroy = async () => {
    if (!destroyReason.trim()) { setDestroyError('Contá brevemente qué encontraste mal con el kit.'); return }
    const ids = bulkDestroyOpen ? [...selected] : [destroyingId]
    if (ids.length === 0) { setDestroyError('No hay kits seleccionados.'); return }
    setDestroySaving(true)
    setDestroyError('')
    const reason = destroyReason.trim()
    const now = new Date().toISOString()
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200)
      const { data: done, error } = await supabase.from('kit_units').update({
        status: 'destroyed', destroyed_at: now, destroyed_by: profile.id, destroyed_reason: reason,
      }).in('id', chunk).select('id')
      if (error) { setDestroySaving(false); setDestroyError(error.message); await reload(); return }
      // RLS silently skips kits that are no longer stock (0042).
      if (done.length > 0) await supabase.from('kit_unit_movements').insert(done.map(({ id }) => ({
        kit_unit_id: id, action: 'destroyed', from_org_id: orgId, to_org_id: orgId, moved_by: profile.id, notes: reason,
      })))
      if (done.length < chunk.length) {
        setDestroySaving(false); setSelected(new Set())
        setDestroyError('Algunos kits ya no estaban disponibles para descartar. La lista se actualizó: revisala.'); await reload(); return
      }
    }
    setDestroySaving(false)
    setDestroyingId(null)
    setBulkDestroyOpen(false)
    setSelected(prev => { const next = new Set(prev); ids.forEach(id => next.delete(id)); return next })
    await reload()
  }

  if (loading) return <div style={{padding:'40px', textAlign:'center', color:'#888'}}>Cargando…</div>

  return (
    <div>
      <div className="alert info" style={{marginBottom:'16px'}}>
        <span>🧪 Los kits que FreshInset te envía aparecen primero <strong>En tránsito</strong>. Cuando llega la caja, escaneá la primera tarjeta e indicá cuántas llegaron: pasan a tu stock. Después asignalos a un Aplicador, entregalos a un Cliente que aplica por su cuenta, o descartalos si llegaron en mal estado.</span>
      </div>

      <KitHistory unitId={historyId} onSelect={setHistoryId}/>

      {/* In transit + receipt (Rule 60) */}
      {(inTransit.length > 0 || receiveOk) && (
        <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)', marginBottom:'16px'}}>
          <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5', display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'center', justifyContent:'space-between'}}>
            <span style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>🚚 En tránsito — {inTransit.length} kit{inTransit.length === 1 ? '' : 's'}</span>
            {inTransit.length > 0 && !receiveScanning && (
              <button className="btn-lime btn-sm" onClick={() => { setReceiveOk(''); setReceiveError(''); setReceiveScanning(true) }}>📷 Recibir caja</button>
            )}
          </div>
          {receiveError && <div style={{margin:'12px 20px 0', padding:'10px 12px', borderRadius:'8px', color:'#8b2020', fontSize:'12px', background:'#fdeaea'}}>⚠️ {receiveError}</div>}
          {receiveOk && <div style={{margin:'12px 20px 0', padding:'10px 12px', borderRadius:'8px', color:'#1f6b35', fontSize:'12px', background:'#eaf7ee'}}>✅ {receiveOk}</div>}

          {receiveScanning && (
            <div style={{padding:'16px 20px'}}>
              <KitQrScanner title="Escaneá la primera tarjeta de la caja" onScan={handleReceiveScanned} onCancel={() => setReceiveScanning(false)}/>
            </div>
          )}

          {receiveFirst && !receiveScanning && (
            <div style={{padding:'16px 20px', borderBottom:'0.5px solid #ddddd5', background:'#f0f7ff'}}>
              <div style={{display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'flex-end'}}>
                <div>
                  <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>Primera tarjeta</label>
                  <span style={{display:'inline-block', padding:'8px 10px', borderRadius:'7px', background:'#fff', fontFamily:'monospace', fontSize:'13px', fontWeight:700}}>{receiveFirst}</span>
                </div>
                <div>
                  <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>¿Cuántos llegaron?</label>
                  <input type="number" min="1" max="5000" value={receiveQty} onChange={e => setReceiveQty(e.target.value)}
                    style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'14px', width:'90px'}}/>
                </div>
                <button className="btn-primary btn-sm" disabled={receiveSaving || receiveCodes.length === 0} onClick={handleReceive}>
                  {receiveSaving ? 'Guardando…' : 'Confirmar recepción'}
                </button>
                <button className="btn-secondary btn-sm" onClick={() => { setReceiveFirst(''); setReceiveRaw(''); setReceiveQty('') }}>Cancelar</button>
              </div>
              {receiveCodes.length > 0 && (
                <div style={{marginTop:'10px', fontSize:'12px', color: receiveMatches === receiveCodes.length ? '#0b4358' : '#8b2020'}}>
                  Se reciben {receiveCodes.length} kit{receiveCodes.length === 1 ? '' : 's'}: <strong>{receiveCodes[0]}</strong> a <strong>{receiveCodes[receiveCodes.length - 1]}</strong>.
                  {receiveMatches === receiveCodes.length
                    ? ' Revisá que la última tarjeta de la caja tenga ese número.'
                    : ` ⚠️ Solo ${receiveMatches} de esos están en tránsito hacia vos — revisá la cantidad.`}
                </div>
              )}
            </div>
          )}

          {inTransit.length > 0 && (
            <div className="table-scroll" style={{maxHeight:'260px', overflowY:'auto'}}><table style={{width:'100%', borderCollapse:'collapse', fontSize:'13px'}}>
              <thead>
                <tr>
                  {['Tracking', 'Lote'].map(h => (
                    <th key={h} style={{fontSize:'11px', fontWeight:700, color:'#6b6b6b', textTransform:'uppercase', letterSpacing:'.06em', padding:'10px 16px', textAlign:'left', borderBottom:'0.5px solid #ddddd5', background:'#f5f5ee'}}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[...inTransit].sort((a, b) => a.tracking_number.localeCompare(b.tracking_number)).map(u => (
                  <tr key={u.id} style={{borderBottom:'0.5px solid #ddddd5'}}>
                    <td style={{padding:'8px 16px', fontFamily:'monospace'}}><KitNumberButton unit={u} onOpen={setHistoryId}/></td>
                    <td style={{padding:'8px 16px', color:'#6b6b6b'}}>{u.lot_number}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          )}
        </div>
      )}

      {/* Fase K-2e (2026-08-11) — same stat-card style as the rest of the portal's dashboards */}
      <div className="responsive-grid" style={{display:'grid', gridTemplateColumns:'repeat(6,1fr)', gap:'14px', marginBottom:'16px'}}>
        {[
          { icon:'🚚', label:'En tránsito', value: inTransit.length, bg:'#fff4e0' },
          { icon:'📦', label:'Sin asignar', value: unassigned.length, bg:'#e8f4fc' },
          { icon:'👷', label:'Con Aplicadores', value: units.filter(u => u.status === 'assigned' && !atCustomer(u)).length, bg:'#eaf7ee' },
          { icon:'🏭', label:'En Clientes', value: inCustomers.length, bg:'#e8f4fc' },
          { icon:'📸', label:'Usados',      value: units.filter(u => u.status === 'used').length,      bg:'#f0f7e0' },
          { icon:'🗑️', label:'Descartados', value: units.filter(u => u.status === 'destroyed').length, bg:'#fdeaea' },
        ].map((s,i) => (
          <div key={i} style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', padding:'18px', position:'relative', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)'}}>
            <div style={{position:'absolute', top:0, left:0, right:0, height:'3px', background:'#b5cc2e'}}/>
            <div style={{position:'absolute', right:'14px', top:'16px', width:'36px', height:'36px', borderRadius:'8px', background:s.bg, display:'flex', alignItems:'center', justifyContent:'center', fontSize:'18px'}}>{s.icon}</div>
            <div style={{fontSize:'11px', fontWeight:700, color:'#6b6b6b', textTransform:'uppercase', letterSpacing:'.06em', marginBottom:'6px'}}>{s.label}</div>
            <div style={{fontSize:'26px', fontWeight:800, color:'#0b4358', lineHeight:1}}>{s.value}</div>
          </div>
        ))}
      </div>

      {/* Unassigned stock */}
      <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)', marginBottom:'16px'}}>
        <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5'}}>
          <span style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>Sin asignar — {unassigned.length} kit{unassigned.length === 1 ? '' : 's'}</span>
        </div>
        {assignOk && <div style={{margin:'12px 20px', padding:'10px 12px', borderRadius:'8px', color:'#1f6b35', fontSize:'12px', background:'#eaf7ee'}}>✅ {assignOk}</div>}

        {unassigned.length === 0 ? (
          <div style={{padding:'30px', textAlign:'center', color:'#888', fontSize:'13px'}}>
            No tenés kits sin asignar — van a aparecer acá cuando recibas una caja que esté en tránsito.
          </div>
        ) : (
          <>
            <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5', display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'center'}}>
              <input type="number" min="1" max={unassigned.length} value={assignQty} onChange={e => setAssignQty(e.target.value)}
                placeholder="Cantidad" style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'13px', width:'90px'}}/>
              <button className="btn-secondary btn-sm" disabled={!assignQty} onClick={selectFifo}>
                Seleccionar los más antiguos
              </button>
              <button className="btn-lime btn-sm" disabled={selected.size === 0} onClick={() => openAssignForm('applicator')}>
                Asignar a Aplicador ({selected.size})
              </button>
              <button className="btn-lime btn-sm" disabled={selected.size === 0 || customers.length === 0} onClick={() => openAssignForm('customer')}
                title="Para Clientes que aplican por su cuenta">
                Entregar a Cliente ({selected.size})
              </button>
              <button className="btn-secondary btn-sm" disabled={selected.size === 0} onClick={openBulkDestroy}>
                🗑️ Descartar seleccionados ({selected.size})
              </button>
              {applicators.length === 0 && <span style={{fontSize:'11px', color:'#b06a00'}}>Todavía no tenés ningún Aplicador dado de alta en Usuarios.</span>}
            </div>

            {bulkDestroyOpen && (
              <div style={{padding:'12px 20px', background:'#fdeaea', borderBottom:'0.5px solid #ddddd5', display:'flex', flexWrap:'wrap', gap:'8px', alignItems:'center'}}>
                <span style={{fontSize:'12px', fontWeight:700, color:'#8b2020'}}>
                  ¿Por qué se descartan estos {selected.size} kit{selected.size === 1 ? '' : 's'}? (el mismo motivo para todos)
                </span>
                <input value={destroyReason} onChange={e => setDestroyReason(e.target.value)} placeholder="Ej: la caja llegó rota"
                  style={{flex:1, minWidth:'200px', padding:'7px 10px', borderRadius:'6px', border:'0.5px solid #ccc', fontSize:'13px'}}/>
                <button className="btn-primary btn-sm" style={{background:'#8b2020'}} disabled={destroySaving || selected.size === 0} onClick={confirmDestroy}>
                  {destroySaving ? 'Descartando…' : `Confirmar descarte (${selected.size})`}
                </button>
                <button className="btn-secondary btn-sm" onClick={() => setBulkDestroyOpen(false)}>Cancelar</button>
                {destroyError && <span style={{fontSize:'11px', color:'#8b2020'}}>⚠️ {destroyError}</span>}
              </div>
            )}

            {/* Assign form — right under the toolbar so it's never hidden below a long table */}
            {assignKind && (
              <div style={{borderBottom:'0.5px solid #ddddd5', background:'#f0f7ff'}}>
                <div style={{padding:'14px 20px 0'}}>
                  <span style={{fontSize:'14px', fontWeight:700, color:'#0b4358'}}>{assignKind === 'customer' ? 'Entregar' : 'Asignar'} {selected.size} kit{selected.size === 1 ? '' : 's'} a un {assignKind === 'customer' ? 'Cliente' : 'Aplicador'}</span>
                  {assignKind === 'customer' && <div style={{fontSize:'12px', color:'#6b6b6b', marginTop:'2px'}}>Los va a poder usar cualquier persona de ese Cliente. No hace falta que confirme la recepción.</div>}
                </div>

                {assignError && <div style={{margin:'10px 20px 0', padding:'8px 12px', color:'#8b2020', fontSize:'12px', background:'#fdeaea', borderRadius:'6px'}}>⚠️ {assignError}</div>}

                <div style={{padding:'14px 20px 0'}}>
                  <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>{assignKind === 'customer' ? 'Cliente' : 'Aplicador'}</label>
                  <select value={targetId} onChange={e => setTargetId(e.target.value)}
                    style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'13px', minWidth:'240px'}}>
                    <option value="">Elegir…</option>
                    {assignKind === 'customer'
                      ? customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)
                      : applicators.map(a => <option key={a.id} value={a.id}>{a.full_name || a.id}</option>)}
                  </select>
                </div>

                <div style={{padding:'14px 20px'}}>
                  <div style={{fontSize:'11px', fontWeight:700, color:'#0b4358', marginBottom:'10px', textTransform:'uppercase'}}>
                    Checklist previo a la entrega
                  </div>
                  {CHECKLIST_ITEMS.map(i => (
                    <label key={i.key} style={{display:'flex', alignItems:'center', gap:'8px', fontSize:'13px', color:'#0b4358', marginBottom:'8px', cursor:'pointer'}}>
                      <input type="checkbox" checked={checklist[i.key]} onChange={() => toggleChecklistItem(i.key)}/>
                      {i.label}
                    </label>
                  ))}
                  <div style={{display:'flex', gap:'8px', marginTop:'6px'}}>
                    <button className="btn-primary btn-sm" disabled={assignSaving || !checklistComplete || !targetId} onClick={handleAssign} style={{opacity: (!checklistComplete || !targetId) ? .5 : 1}}>
                      {assignSaving ? 'Guardando…' : assignKind === 'customer' ? 'Confirmar entrega' : 'Confirmar asignación'}
                    </button>
                    <button className="btn-secondary btn-sm" onClick={() => setAssignKind(null)}>Cancelar</button>
                  </div>
                </div>
              </div>
            )}

            <div className="table-scroll"><table style={{width:'100%', borderCollapse:'collapse', fontSize:'13px'}}>
              <thead>
                <tr>
                  <th style={{padding:'10px 16px', background:'#f5f5ee', borderBottom:'0.5px solid #ddddd5'}}>
                    <input type="checkbox" checked={allUnassignedSelected} onChange={toggleSelectAll}/>
                  </th>
                  {['Tracking', 'Lote', 'Recibido', ''].map(h => (
                    <th key={h} style={{fontSize:'11px', fontWeight:700, color:'#6b6b6b', textTransform:'uppercase', letterSpacing:'.06em', padding:'10px 16px', textAlign:'left', borderBottom:'0.5px solid #ddddd5', background:'#f5f5ee'}}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {unassigned.map(u => (
                  <Fragment key={u.id}>
                  <tr style={{borderBottom:'0.5px solid #ddddd5'}}>
                    <td style={{padding:'10px 16px'}}>
                      <input type="checkbox" checked={selected.has(u.id)} onChange={() => toggleSelect(u.id)}/>
                    </td>
                    <td style={{padding:'10px 16px', fontWeight:700, fontFamily:'monospace'}}><KitNumberButton unit={u} onOpen={setHistoryId}/></td>
                    <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{u.lot_number}</td>
                    <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{new Date(u.received_at).toLocaleDateString('es-AR')}</td>
                    <td style={{padding:'10px 16px'}}>
                      <button className="btn-secondary btn-sm" onClick={() => openDestroy(u.id)} title="Descartar por mal estado">🗑️ Descartar</button>
                    </td>
                  </tr>
                  {destroyingId === u.id && (
                    <tr style={{background:'#fdeaea', borderBottom:'0.5px solid #ddddd5'}}>
                      <td colSpan={5} style={{padding:'12px 16px'}}>
                        <div style={{display:'flex', flexWrap:'wrap', gap:'8px', alignItems:'center'}}>
                          <span style={{fontSize:'12px', fontWeight:700, color:'#8b2020'}}>¿Por qué se descarta {u.tracking_number}?</span>
                          <input value={destroyReason} onChange={e => setDestroyReason(e.target.value)} placeholder="Ej: llegó sin sellar al vacío"
                            style={{flex:1, minWidth:'200px', padding:'7px 10px', borderRadius:'6px', border:'0.5px solid #ccc', fontSize:'13px'}}/>
                          <button className="btn-primary btn-sm" style={{background:'#8b2020'}} disabled={destroySaving} onClick={confirmDestroy}>
                            {destroySaving ? 'Descartando…' : 'Confirmar descarte'}
                          </button>
                          <button className="btn-secondary btn-sm" onClick={() => setDestroyingId(null)}>Cancelar</button>
                          {destroyError && <span style={{fontSize:'11px', color:'#8b2020'}}>⚠️ {destroyError}</span>}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                ))}
              </tbody>
            </table></div>
          </>
        )}
      </div>

      {/* Delivered to Customers, still unused — can be taken back (Rule 61) */}
      {(inCustomers.length > 0 || returnOk) && (
        <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)', marginBottom:'16px'}}>
          <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5'}}>
            <span style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>En Clientes, sin usar — {inCustomers.length} kit{inCustomers.length === 1 ? '' : 's'}</span>
            <div style={{fontSize:'12px', color:'#6b6b6b', marginTop:'2px'}}>Si entregaste kits por error, seleccionalos para devolverlos a tu stock.</div>
          </div>
          {returnOk && <div style={{margin:'12px 20px', padding:'10px 12px', borderRadius:'8px', color:'#1f6b35', fontSize:'12px', background:'#eaf7ee'}}>✅ {returnOk}</div>}
          {returnError && <div style={{margin:'12px 20px', padding:'10px 12px', borderRadius:'8px', color:'#8b2020', fontSize:'12px', background:'#fdeaea'}}>⚠️ {returnError}</div>}
          {inCustomers.length > 0 && (
            <>
              <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5', display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'center'}}>
                <select aria-label="Filtrar por Cliente" value={customerFilter} onChange={e => { setCustomerFilter(e.target.value); setReturnSelected(new Set()); setReturnConfirm(false) }}
                  style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'13px'}}>
                  <option value="">Todos los Clientes</option>
                  {customers.filter(c => inCustomers.some(u => u.org_id === c.id)).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <button className="btn-secondary btn-sm" disabled={returnSelected.size === 0} onClick={() => { setReturnOk(''); setReturnError(''); setReturnConfirm(true) }}>
                  ↩️ Devolver a mi stock ({returnSelected.size})
                </button>
              </div>
              {returnConfirm && returnSelected.size > 0 && (
                <div style={{padding:'12px 20px', background:'#fff4e0', borderBottom:'0.5px solid #ddddd5', display:'flex', flexWrap:'wrap', gap:'8px', alignItems:'center'}}>
                  <span style={{flex:'1 1 260px', fontSize:'13px', color:'#0b4358'}}>
                    {returnSelected.size === 1 ? 'Este kit deja' : `Estos ${returnSelected.size} kits dejan`} de estar disponible{returnSelected.size === 1 ? '' : 's'} para el Cliente. Confirmá solo si {returnSelected.size === 1 ? 'lo' : 'los'} tenés con vos.
                  </span>
                  <button className="btn-primary btn-sm" disabled={returnSaving} onClick={handleReturn}>{returnSaving ? 'Guardando…' : 'Confirmar devolución'}</button>
                  <button className="btn-secondary btn-sm" onClick={() => setReturnConfirm(false)}>Cancelar</button>
                </div>
              )}
              <div className="table-scroll"><table style={{width:'100%', borderCollapse:'collapse', fontSize:'13px'}}>
                <thead>
                  <tr>
                    <th style={{padding:'10px 16px', background:'#f5f5ee', borderBottom:'0.5px solid #ddddd5', textAlign:'left'}}>
                      <input type="checkbox" aria-label="Seleccionar todos" checked={allReturnSelected} onChange={() => setReturnSelected(allReturnSelected ? new Set() : new Set(shownInCustomers.map(u => u.id)))}/>
                    </th>
                    {['Tracking', 'Lote', 'Cliente', 'Entregado'].map(h => (
                      <th key={h} style={{fontSize:'11px', fontWeight:700, color:'#6b6b6b', textTransform:'uppercase', letterSpacing:'.06em', padding:'10px 16px', textAlign:'left', borderBottom:'0.5px solid #ddddd5', background:'#f5f5ee'}}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {shownInCustomers.map(u => (
                    <tr key={u.id} style={{borderBottom:'0.5px solid #ddddd5'}}>
                      <td style={{padding:'10px 16px'}}>
                        <input type="checkbox" aria-label={u.tracking_number} checked={returnSelected.has(u.id)} onChange={() => toggleReturn(u.id)}/>
                      </td>
                      <td style={{padding:'10px 16px', fontWeight:700, fontFamily:'monospace'}}><KitNumberButton unit={u} onOpen={setHistoryId}/></td>
                      <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{u.lot_number}</td>
                      <td style={{padding:'10px 16px'}}>{holderName(u)}</td>
                      <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{u.assigned_at ? new Date(u.assigned_at).toLocaleDateString('es-AR') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            </>
          )}
        </div>
      )}

      {/* Already assigned/used/destroyed — oversight */}
      {assignedOrBeyond.length > 0 && (
        <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)'}}>
          <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5'}}>
            <span style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>Asignados / usados / descartados — {assignedOrBeyond.length} kit{assignedOrBeyond.length === 1 ? '' : 's'}</span>
          </div>
          <div className="table-scroll"><table style={{width:'100%', borderCollapse:'collapse', fontSize:'13px'}}>
            <thead>
              <tr>
                {['Tracking', 'Lote', 'Aplicador / Cliente', 'Estado'].map(h => (
                  <th key={h} style={{fontSize:'11px', fontWeight:700, color:'#6b6b6b', textTransform:'uppercase', letterSpacing:'.06em', padding:'10px 16px', textAlign:'left', borderBottom:'0.5px solid #ddddd5', background:'#f5f5ee'}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {assignedOrBeyond.map(u => (
                <tr key={u.id} style={{borderBottom:'0.5px solid #ddddd5'}}>
                  <td style={{padding:'10px 16px', fontWeight:700, fontFamily:'monospace'}}><KitNumberButton unit={u} onOpen={setHistoryId}/></td>
                  <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{u.lot_number}</td>
                  <td style={{padding:'10px 16px'}}>{holderName(u)}</td>
                  <td style={{padding:'10px 16px'}}>{STATUS_LABEL[u.status] || u.status}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
    </div>
  )
}
