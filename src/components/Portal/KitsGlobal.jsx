import { useState, useEffect, Fragment } from 'react'
import { supabase } from '../../lib/supabaseClient'
import { generateSequence } from '../../lib/sequence'
import { fetchAllRows } from '../../lib/fetchAll'
import { normalizeKitCode, kitCodeNumber, KIT_CODE_PREFIX } from '../../lib/kitCode'
import KitQrScanner from './KitQrScanner'
import KitHistory, { KitNumberButton } from './KitHistory'

// Fase K-1 (2026-08-11) — FreshInset Global's side of MatriSure Kit
// stewardship: register brand-new serialized kit units, then release a lot
// to one specific Distributor. See DOMAIN_MODEL.md Rule 49 and the
// "matri-kit-stewardship-integration" project memory for the full design —
// this is the first of several screens (Distribuidor's receive/assign
// screen comes next).

const STATUS_LABEL = {
  registered: 'En stock (FreshInset)',
  released:   'Liberado',
  assigned:   'Asignado a Aplicador',
  used:       'Usado',
  destroyed:  'Destruido',
}

// A QR kit released to a Distributor but not yet received there (Rule 60).
const statusLabel = (u) =>
  u.status === 'assigned' && !u.assigned_to_profile_id ? 'Entregado al Cliente' :
  u.status === 'released' && u.label_version === 'qr' && !u.received_at ? 'En tránsito' : (STATUS_LABEL[u.status] || u.status)

export default function KitsGlobal({ profile }) {
  const [historyId, setHistoryId] = useState(null) // kit open in the history card (Rule 60)
  const [units, setUnits] = useState([])
  const [orgs, setOrgs] = useState([])
  const [loading, setLoading] = useState(true)

  const [lotNumber, setLotNumber] = useState('')
  const [baseTracking, setBaseTracking] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [registerError, setRegisterError] = useState('')
  const [registerSaving, setRegisterSaving] = useState(false)

  // Alta con QR (Rule 60, 2026-12-10): tarjetas nuevas, códigos correlativos
  // impresos por fábrica — se escanea la primera y se indica cuántas.
  // 'legacy' = tarjetas viejas sin QR, flujo de siempre con tracking manual.
  const [registerMode, setRegisterMode] = useState('qr')
  const [scanning, setScanning] = useState(false)
  const [firstQrCode, setFirstQrCode] = useState('')
  const [firstQrRaw, setFirstQrRaw] = useState('')
  const [registerOk, setRegisterOk] = useState('')

  const [selected, setSelected] = useState(new Set())
  const [targetDistributorId, setTargetDistributorId] = useState('')
  const [releaseQty, setReleaseQty] = useState('')
  const [releaseError, setReleaseError] = useState('')
  const [releaseSaving, setReleaseSaving] = useState(false)
  const [qcConfirmed, setQcConfirmed] = useState(false)

  // Gate de QC (Juan, 2026-09-17): antes de liberar un lote a un Distribuidor,
  // Global tiene que poder sacar unidades en mal estado y confirmar
  // explícitamente el control de calidad — mismo patrón de descarte que
  // KitsDistributor.jsx (Fase K-2e), plain update sin RPC nueva porque
  // kit_units_update ya permite a Global tocar sus propias unidades 'registered'.
  const [destroyingId, setDestroyingId] = useState(null)
  const [destroyReason, setDestroyReason] = useState('')
  const [destroySaving, setDestroySaving] = useState(false)
  const [destroyError, setDestroyError] = useState('')
  // Descarte en lote (Juan, 2026-12-10): mismo motivo para todos los
  // seleccionados, en vez de ir uno por uno.
  const [bulkDestroyOpen, setBulkDestroyOpen] = useState(false)

  const orgId = profile?.org_id

  // kit_units goes through fetchAllRows, not a bare .select() — this is the
  // system-wide, unscoped read (every kit at every stage) and the table most
  // likely to cross PostgREST's per-project row cap first, since kits are
  // registered one row per physical unit. See src/lib/fetchAll.js.
  const reload = async () => {
    const [{ data: unitsData }, { data: orgsData }] = await Promise.all([
      fetchAllRows(() => supabase.from('kit_units').select('*').order('created_at', { ascending: false })),
      supabase.from('organizations').select('*'),
    ])
    setUnits(unitsData || [])
    setOrgs(orgsData || [])
    setLoading(false)
  }

  // Inlined directly (rather than calling reload()) to avoid
  // react-hooks/set-state-in-effect — reload() itself stays a standalone
  // function for the register/release handlers to call afterward.
  useEffect(() => {
    Promise.all([
      fetchAllRows(() => supabase.from('kit_units').select('*').order('created_at', { ascending: false })),
      supabase.from('organizations').select('*'),
    ]).then(([{ data: unitsData }, { data: orgsData }]) => {
      setUnits(unitsData || [])
      setOrgs(orgsData || [])
      setLoading(false)
    })
  }, [])

  const orgById = new Map(orgs.map(o => [o.id, o]))
  const distributors = orgs.filter(o => o.org_type === 'distributor').sort((a, b) => a.name.localeCompare(b.name))
  // Oldest first — matches FIFO release order, so the table reads top-to-bottom
  // the same way "Seleccionar los más antiguos" picks.
  const inStock = units
    .filter(u => u.org_id === orgId && u.status === 'registered')
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
  const inCirculation = units.filter(u => !(u.org_id === orgId && u.status === 'registered'))

  const quantityNum = Number(quantity)
  const previewSequence = baseTracking.trim() && quantityNum > 0 ? generateSequence(baseTracking.trim(), quantityNum) : []

  const qrStart = kitCodeNumber(firstQrCode)
  const qrLastCode = firstQrCode && quantityNum > 0 && qrStart + quantityNum - 1 <= 999999
    ? KIT_CODE_PREFIX + String(qrStart + quantityNum - 1).padStart(6, '0') : ''

  const handleQrScanned = (raw) => {
    setScanning(false)
    setRegisterOk('')
    const code = normalizeKitCode(raw)
    if (!code) {
      setRegisterError(`Eso no es un código QR de MatriSure: "${String(raw).slice(0, 60)}"`)
      return
    }
    setRegisterError('')
    setFirstQrCode(code)
    setFirstQrRaw(raw)
  }

  const handleRegisterQr = async () => {
    setRegisterError('')
    setRegisterOk('')
    if (!lotNumber.trim()) { setRegisterError('Completá el número de lote.'); return }
    if (!firstQrCode) { setRegisterError('Escaneá la primera tarjeta de la serie.'); return }
    if (!quantityNum || quantityNum < 1) { setRegisterError('La cantidad tiene que ser al menos 1.'); return }
    if (!qrLastCode) { setRegisterError('La serie se pasa del último código posible (999999).'); return }
    setRegisterSaving(true)
    const { data, error } = await supabase.rpc('register_qr_kit_units', {
      p_first_code: firstQrRaw || firstQrCode, p_quantity: quantityNum, p_lot_number: lotNumber.trim(),
    })
    setRegisterSaving(false)
    if (error) { setRegisterError(error.message); return }
    setRegisterOk(`Se dieron de alta ${data} kit${data === 1 ? '' : 's'}: ${firstQrCode.slice(-6)} a ${qrLastCode.slice(-6)}.`)
    setLotNumber(''); setFirstQrCode(''); setFirstQrRaw(''); setQuantity('1')
    await reload()
  }

  const handleRegister = async () => {
    setRegisterError('')
    if (!lotNumber.trim()) { setRegisterError('Completá el número de lote.'); return }
    if (!baseTracking.trim()) { setRegisterError('Completá el número de tracking inicial.'); return }
    if (!quantityNum || quantityNum < 1) { setRegisterError('La cantidad tiene que ser al menos 1.'); return }
    setRegisterSaving(true)

    const payload = previewSequence.map(tn => ({ tracking_number: tn, lot_number: lotNumber.trim() }))
    const { error } = await supabase.rpc('register_kit_units', { p_units: payload })

    setRegisterSaving(false)
    if (error) {
      setRegisterError(error.code === '23505' ? 'Uno de los números de tracking generados ya existe — probá con otro número inicial.' : error.message)
      return
    }
    setLotNumber(''); setBaseTracking(''); setQuantity('1')
    await reload()
  }

  const toggleSelect = (id) => {
    setSelected(prev => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }
  const allInStockSelected = inStock.length > 0 && inStock.every(u => selected.has(u.id))
  const toggleSelectAll = () => setSelected(allInStockSelected ? new Set() : new Set(inStock.map(u => u.id)))

  // FIFO: registered longest ago goes out first — same principle DECCO's
  // Warehouse dispatch uses (project memory, Fase 7). inStock is already
  // sorted oldest-first, so this is just a slice.
  const selectFifo = () => {
    const n = Number(releaseQty)
    if (!n || n < 1) return
    setSelected(new Set(inStock.slice(0, n).map(u => u.id)))
  }

  const handleRelease = async () => {
    setReleaseError('')
    if (selected.size === 0) { setReleaseError('Elegí al menos un kit para liberar.'); return }
    if (!targetDistributorId) { setReleaseError('Elegí a qué Distribuidor liberás este lote.'); return }
    if (!qcConfirmed) { setReleaseError('Confirmá el control de calidad antes de liberar.'); return }
    setReleaseSaving(true)

    const { error } = await supabase.rpc('release_kit_units', {
      p_unit_ids: [...selected], p_target_org_id: targetDistributorId,
    })

    setReleaseSaving(false)
    if (error) { setReleaseError(error.message); return }
    setSelected(new Set())
    setTargetDistributorId('')
    setReleaseQty('')
    setQcConfirmed(false)
    await reload()
  }

  const openDestroy = (unitId) => { setBulkDestroyOpen(false); setDestroyingId(unitId); setDestroyReason(''); setDestroyError('') }
  const openBulkDestroy = () => { setDestroyingId(null); setBulkDestroyOpen(true); setDestroyReason(''); setDestroyError('') }

  // Shared by single and bulk discard. Chunked so a large selection doesn't
  // overflow the request URL; also logs a 'destroyed' movement per kit so
  // the discard shows up in each kit's history.
  const destroyUnits = async (ids) => {
    const reason = destroyReason.trim()
    const now = new Date().toISOString()
    for (let i = 0; i < ids.length; i += 200) {
      const chunk = ids.slice(i, i + 200)
      const { data: done, error } = await supabase.from('kit_units').update({
        status: 'destroyed', destroyed_at: now, destroyed_by: profile.id, destroyed_reason: reason,
      }).in('id', chunk).select('id')
      if (error) return error
      // RLS silently skips kits that are no longer stock (0042).
      if (done.length > 0) await supabase.from('kit_unit_movements').insert(done.map(({ id }) => ({
        kit_unit_id: id, action: 'destroyed', from_org_id: orgId, to_org_id: orgId, moved_by: profile.id, notes: reason,
      })))
      if (done.length < chunk.length) return { message: 'Algunos kits ya no estaban disponibles para descartar. La lista se actualizó: revisala.' }
    }
    return null
  }

  const confirmDestroy = async () => {
    if (!destroyReason.trim()) { setDestroyError('Contá brevemente qué encontraste mal con el kit.'); return }
    const ids = bulkDestroyOpen ? [...selected] : [destroyingId]
    if (ids.length === 0) { setDestroyError('No hay kits seleccionados.'); return }
    setDestroySaving(true)
    setDestroyError('')
    const error = await destroyUnits(ids)
    setDestroySaving(false)
    if (error) { setDestroyError(error.message); await reload(); return }
    setDestroyingId(null)
    setBulkDestroyOpen(false)
    setSelected(prev => { const next = new Set(prev); ids.forEach(id => next.delete(id)); return next })
    await reload()
  }

  if (loading) return <div style={{padding:'40px', textAlign:'center', color:'#888'}}>Cargando…</div>

  return (
    <div>
      <div className="alert info" style={{marginBottom:'16px'}}>
        🧪 Registrá kits MatriSure nuevos: las tarjetas con QR se dan de alta escaneando la primera de la serie; las viejas sin QR, con su número de tracking. Antes de liberar un lote a un Distribuidor, descartá las unidades que no pasen el control de calidad y confirmá el chequeo — recién ahí se habilita la liberación.
      </div>

      <KitHistory unitId={historyId} onSelect={setHistoryId}/>

      {/* Register new units */}
      <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)', marginBottom:'16px'}}>
        <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5'}}>
          <span style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>Registrar kits nuevos</span>
        </div>
        <div style={{padding:'12px 20px 0', display:'flex', gap:'8px', flexWrap:'wrap'}}>
          {[['qr', '📱 Tarjetas con QR'], ['legacy', 'Tarjetas viejas (sin QR)']].map(([mode, label]) => (
            <button key={mode} className={registerMode === mode ? 'btn-primary btn-sm' : 'btn-secondary btn-sm'}
              onClick={() => { setRegisterMode(mode); setRegisterError(''); setRegisterOk(''); setScanning(false) }}>{label}</button>
          ))}
        </div>
        {registerError && <div style={{margin:'12px 20px 0', padding:'10px 12px', borderRadius:'8px', color:'#8b2020', fontSize:'12px', background:'#fdeaea'}}>⚠️ {registerError}</div>}
        {registerOk && <div style={{margin:'12px 20px 0', padding:'10px 12px', borderRadius:'8px', color:'#1f6b35', fontSize:'12px', background:'#eaf7ee'}}>✅ {registerOk}</div>}

        {registerMode === 'qr' ? (
          <div style={{padding:'16px 20px'}}>
            <div style={{fontSize:'12px', color:'#6b6b6b', marginBottom:'12px'}}>
              Los códigos vienen correlativos de fábrica: escaneá la <strong>primera</strong> tarjeta de la serie e indicá cuántas son. Solo FreshInset Global puede dar de alta códigos nuevos.
            </div>
            {scanning ? (
              <KitQrScanner title="Escaneá la primera tarjeta de la serie" onScan={handleQrScanned} onCancel={() => setScanning(false)}/>
            ) : (
              <div style={{display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'flex-end'}}>
                <div>
                  <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>Número de lote</label>
                  <input value={lotNumber} onChange={e => setLotNumber(e.target.value)} placeholder="Ej: 2026.12.10"
                    style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'14px', width:'140px'}}/>
                </div>
                <div>
                  <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>Primera tarjeta</label>
                  {firstQrCode ? (
                    <div style={{display:'flex', gap:'6px', alignItems:'center'}}>
                      <span style={{padding:'8px 10px', borderRadius:'7px', background:'#f5f5ee', fontFamily:'monospace', fontSize:'13px', fontWeight:700}}>{firstQrCode}</span>
                      <button className="btn-secondary btn-sm" onClick={() => setScanning(true)}>Cambiar</button>
                    </div>
                  ) : (
                    <button className="btn-secondary btn-sm" onClick={() => { setRegisterOk(''); setScanning(true) }}>📷 Escanear primera tarjeta</button>
                  )}
                </div>
                <div>
                  <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>Cantidad</label>
                  <input type="number" min="1" max="5000" value={quantity} onChange={e => setQuantity(e.target.value)}
                    style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'14px', width:'90px'}}/>
                </div>
                <button className="btn-primary btn-sm" disabled={registerSaving || !firstQrCode} onClick={handleRegisterQr}>
                  {registerSaving ? 'Guardando…' : 'Dar de alta'}
                </button>
              </div>
            )}
            {!scanning && firstQrCode && qrLastCode && (
              <div style={{marginTop:'12px', fontSize:'12px', color:'#0b4358'}}>
                Se van a dar de alta {quantityNum} kit{quantityNum === 1 ? '' : 's'}: <strong>{firstQrCode.slice(-6)}</strong> a <strong>{qrLastCode.slice(-6)}</strong>. Revisá que la última tarjeta de la serie tenga el número <strong>{qrLastCode.slice(-6)}</strong>.
              </div>
            )}
          </div>
        ) : (
        <>
        <div style={{padding:'16px 20px', display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'flex-end'}}>
          <div>
            <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>Número de lote</label>
            <input value={lotNumber} onChange={e => setLotNumber(e.target.value)} placeholder="Ej: 2026.08.11"
              style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'14px', width:'140px'}}/>
          </div>
          <div>
            <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>Tracking inicial {quantityNum > 1 ? '(primero de la tanda)' : ''}</label>
            <input value={baseTracking} onChange={e => setBaseTracking(e.target.value)} placeholder="Ej: MSK-0001"
              style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'14px', width:'160px'}}/>
          </div>
          <div>
            <label style={{display:'block', fontSize:'11px', color:'#888', marginBottom:'4px'}}>Cantidad</label>
            <input type="number" min="1" value={quantity} onChange={e => setQuantity(e.target.value)}
              style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'14px', width:'90px'}}/>
          </div>
          <button className="btn-primary btn-sm" disabled={registerSaving} onClick={handleRegister}>
            {registerSaving ? 'Guardando…' : 'Registrar'}
          </button>
        </div>
        {previewSequence.length > 1 && (
          <div style={{padding:'0 20px 16px', fontSize:'12px', color:'#0b4358'}}>
            Se van a crear {previewSequence.length} unidades: <strong>{previewSequence[0]}</strong> a <strong>{previewSequence[previewSequence.length - 1]}</strong>
          </div>
        )}
        </>
        )}
      </div>

      {/* In-stock at Global, releasable */}
      <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)', marginBottom:'16px'}}>
        <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5'}}>
          <span style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>Stock en FreshInset — {inStock.length} kit{inStock.length === 1 ? '' : 's'}</span>
        </div>

        {releaseError && <div style={{padding:'10px 20px', color:'#8b2020', fontSize:'12px', background:'#fdeaea'}}>⚠️ {releaseError}</div>}

        {inStock.length === 0 ? (
          <div style={{padding:'30px', textAlign:'center', color:'#888', fontSize:'13px'}}>
            No hay kits sin liberar todavía. Registrá algunos arriba.
          </div>
        ) : (
          <>
            <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5', display:'flex', flexWrap:'wrap', gap:'10px', alignItems:'center'}}>
              <input type="number" min="1" max={inStock.length} value={releaseQty} onChange={e => setReleaseQty(e.target.value)}
                placeholder="Cantidad" style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'13px', width:'90px'}}/>
              <button className="btn-secondary btn-sm" disabled={!releaseQty} onClick={selectFifo}>
                Seleccionar los más antiguos
              </button>
              <select value={targetDistributorId} onChange={e => setTargetDistributorId(e.target.value)}
                style={{padding:'8px 10px', borderRadius:'7px', border:'1.5px solid #dde0d5', fontSize:'13px'}}>
                <option value="">Liberar seleccionados a…</option>
                {distributors.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <label style={{display:'flex', alignItems:'center', gap:'6px', fontSize:'12px', color:'#0b4358', cursor:'pointer'}}>
                <input type="checkbox" checked={qcConfirmed} onChange={e => setQcConfirmed(e.target.checked)}/>
                Confirmo el control de calidad de estas unidades
              </label>
              <button className="btn-lime btn-sm" disabled={releaseSaving || selected.size === 0 || !qcConfirmed} onClick={handleRelease}
                title={!qcConfirmed ? 'Tildá la confirmación de control de calidad primero' : undefined}>
                {releaseSaving ? 'Liberando…' : `Liberar (${selected.size})`}
              </button>
              <button className="btn-secondary btn-sm" disabled={selected.size === 0} onClick={openBulkDestroy}
                title="Descartar todos los kits seleccionados con un mismo motivo">
                🗑️ Descartar seleccionados ({selected.size})
              </button>
              {distributors.length === 0 && <span style={{fontSize:'11px', color:'#b06a00'}}>No hay Distribuidores dados de alta todavía.</span>}
            </div>
            {bulkDestroyOpen && (
              <div style={{padding:'12px 20px', background:'#fdeaea', borderBottom:'0.5px solid #ddddd5', display:'flex', flexWrap:'wrap', gap:'8px', alignItems:'center'}}>
                <span style={{fontSize:'12px', fontWeight:700, color:'#8b2020'}}>
                  ¿Por qué se descartan estos {selected.size} kit{selected.size === 1 ? '' : 's'}? (el mismo motivo para todos)
                </span>
                <input value={destroyReason} onChange={e => setDestroyReason(e.target.value)} placeholder="Ej: prueba del sistema / lote dañado"
                  style={{flex:1, minWidth:'200px', padding:'7px 10px', borderRadius:'6px', border:'0.5px solid #ccc', fontSize:'13px'}}/>
                <button className="btn-primary btn-sm" style={{background:'#8b2020'}} disabled={destroySaving || selected.size === 0} onClick={confirmDestroy}>
                  {destroySaving ? 'Descartando…' : `Confirmar descarte (${selected.size})`}
                </button>
                <button className="btn-secondary btn-sm" onClick={() => setBulkDestroyOpen(false)}>Cancelar</button>
                {destroyError && <span style={{fontSize:'11px', color:'#8b2020'}}>⚠️ {destroyError}</span>}
              </div>
            )}
            <div className="table-scroll"><table style={{width:'100%', borderCollapse:'collapse', fontSize:'13px'}}>
              <thead>
                <tr>
                  <th style={{padding:'10px 16px', background:'#f5f5ee', borderBottom:'0.5px solid #ddddd5'}}>
                    <input type="checkbox" checked={allInStockSelected} onChange={toggleSelectAll}/>
                  </th>
                  {['Tracking', 'Lote', 'Registrado', ''].map(h => (
                    <th key={h} style={{fontSize:'11px', fontWeight:700, color:'#6b6b6b', textTransform:'uppercase', letterSpacing:'.06em', padding:'10px 16px', textAlign:'left', borderBottom:'0.5px solid #ddddd5', background:'#f5f5ee'}}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {inStock.map(u => (
                  <Fragment key={u.id}>
                  <tr style={{borderBottom:'0.5px solid #ddddd5'}}>
                    <td style={{padding:'10px 16px'}}>
                      <input type="checkbox" checked={selected.has(u.id)} onChange={() => toggleSelect(u.id)}/>
                    </td>
                    <td style={{padding:'10px 16px', fontWeight:700, fontFamily:'monospace'}}><KitNumberButton unit={u} onOpen={setHistoryId}/></td>
                    <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{u.lot_number}</td>
                    <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{new Date(u.created_at).toLocaleDateString('es-AR')}</td>
                    <td style={{padding:'10px 16px'}}>
                      <button className="btn-secondary btn-sm" onClick={() => openDestroy(u.id)} title="Descartar por control de calidad">🗑️ Descartar</button>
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

      {/* Everything already released/further downstream — oversight only, read-only here */}
      {inCirculation.length > 0 && (
        <div style={{background:'#fff', borderRadius:'12px', border:'0.5px solid #ddddd5', overflow:'hidden', boxShadow:'0 1px 3px rgba(0,0,0,.06)'}}>
          <div style={{padding:'14px 20px', borderBottom:'0.5px solid #ddddd5'}}>
            <span style={{fontSize:'15px', fontWeight:700, color:'#0b4358'}}>En circulación — {inCirculation.length} kit{inCirculation.length === 1 ? '' : 's'}</span>
            <div style={{fontSize:'11px', color:'#888', marginTop:'2px'}}>Solo lectura — la gestión de cada uno pasa a estar del lado del Distribuidor que lo recibió.</div>
          </div>
          <div className="table-scroll"><table style={{width:'100%', borderCollapse:'collapse', fontSize:'13px'}}>
            <thead>
              <tr>
                {['Tracking', 'Lote', 'Dónde está', 'Estado'].map(h => (
                  <th key={h} style={{fontSize:'11px', fontWeight:700, color:'#6b6b6b', textTransform:'uppercase', letterSpacing:'.06em', padding:'10px 16px', textAlign:'left', borderBottom:'0.5px solid #ddddd5', background:'#f5f5ee'}}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {inCirculation.map(u => (
                <tr key={u.id} style={{borderBottom:'0.5px solid #ddddd5'}}>
                  <td style={{padding:'10px 16px', fontWeight:700, fontFamily:'monospace'}}><KitNumberButton unit={u} onOpen={setHistoryId}/></td>
                  <td style={{padding:'10px 16px', color:'#6b6b6b'}}>{u.lot_number}</td>
                  <td style={{padding:'10px 16px'}}>{orgById.get(u.org_id)?.name || '—'}</td>
                  <td style={{padding:'10px 16px'}}>{statusLabel(u)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
    </div>
  )
}
