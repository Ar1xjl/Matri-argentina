import { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import Sidebar from '../Shared/Sidebar'
import TableColumnResizer from '../Shared/TableColumnResizer'
import Dashboard from './Dashboard'
import Rooms from './Rooms'
import Treatments from './Treatments'
import Calculator from './Calculator'
import Generators from './Generators'
import Documents from './Documents'
import AppLog from './AppLog'
import Profile from './Profile'
import Users from './Users'
import Wassington from './Wassington'
import SeasonPlan from './SeasonPlan'
import SeasonPlanRollup from './SeasonPlanRollup'
import AboutPortal from './AboutPortal'
import { ABOUT_PAGES } from '../../lib/aboutPages'
import NotificationBell from '../Shared/NotificationBell'
import { supabase } from '../../lib/supabaseClient'
import { fetchAllRows } from '../../lib/fetchAll'
import { applyOrganizationLanguage } from '../../i18n'
import { parsePlanFile, checkCampaignMismatch } from '../../lib/excelImport'
import { DOSE_BASE, greedyCeiling, tabletCombo } from '../../lib/dosing'
import { fetchPouchCatalog } from '../../lib/orgPricing'

const PANEL_TITLES = {
  dashboard:   'Dashboard',
  rooms:       'Frigoríficos y Cámaras',
  treatments:  'Tratamientos',
  calculator:  'Calculadora de dosis',
  seasonplan:  'Planificación de temporada',
  generators:  'Generadores',
  documents:   'Documentos',
  applog:      'Registro de aplicaciones',
  users:       'Usuarios',
  profile:     'Mi perfil',
}

// A Customer never sees these in the Sidebar (see Sidebar.jsx's aboutItems
// filter), but guard the content too — same defensive pattern already used
// for "wassington"/"applog" below — in case a stale link/notification points
// at one directly.
const CUSTOMER_RESTRICTED_ABOUT = new Set(
  ABOUT_PAGES.filter(p => !p.customerVisible).map(p => `about-${p.id}`)
)

// "+ Nuevo tratamiento" only makes sense on screens actually related to
// creating/tracking Treatments — hidden elsewhere (Usuarios, Generadores,
// Documentos, Mi perfil, Panel Wassington).
const SHOW_NEW_TREATMENT_BUTTON = new Set(['dashboard', 'rooms', 'seasonplan', 'calculator', 'treatments', 'applog'])

export default function Portal({ onSignOut }) {
  const { t } = useTranslation()
  const [activePanel, setActivePanel] = useState('dashboard')
  const [sidebarOpen, setSidebarOpen] = useState(false) // mobile drawer only — desktop sidebar is always visible
  const [seconds,     setSeconds]     = useState(600)
  const [showWarning, setShowWarning] = useState(false)
  const [profile,     setProfile]     = useState(null)   // { id, org_id, full_name, organizations: {...} }
  const [coldRooms,   setColdRooms]   = useState([])
  const [allRooms,    setAllRooms]    = useState([]) // subtree-wide — Cámaras screen only
  const [treatments,  setTreatments]  = useState([])
  const [seasonPlans,     setSeasonPlans]     = useState([])   // every campaign for this org, for the picker
  const [seasonPlan,      setSeasonPlan]      = useState(null) // whichever campaign the Season Plan screen is currently showing — not necessarily the active one
  const [seasonPlanLines, setSeasonPlanLines] = useState([])
  const [activePlanLines, setActivePlanLines] = useState([])   // always the ACTIVE campaign's lines — Generators' projection must never shift just because the Season Plan screen is browsing an archived one
  const [conversionQueue, setConversionQueue] = useState([]) // Plan Lines still to convert, in order
  const [loading,     setLoading]     = useState(true)
  const [notAssigned, setNotAssigned] = useState(false)
  const [myKitUnits,  setMyKitUnits]  = useState([]) // Fase K-2d — kit_units assigned to the viewer, ever

  // fetchAllRows (not a bare .select()) — this table has no per-org bound on
  // who can load it (RLS decides visibility, not row count) and is the most
  // central, highest-volume table in the app; past PostgREST's per-project
  // row cap a plain .select() silently returns fewer rows than exist. See
  // src/lib/fetchAll.js.
  const loadTreatments = useCallback(async () => {
    const { data, error } = await fetchAllRows(() => supabase
      .from('treatments')
      .select('*, cold_rooms(name, volume_m3), organizations(name), matrisure_verifications(photo_url, result, reviewed_at, assistance_requested), firmness_evaluations(*)')
      .order('created_at', { ascending: false }))
    if (error) { console.error(error); return }
    setTreatments(data)
  }, [])

  // A Customer reads its company's kits (Rule 61 — delivered to the org, not to
  // a person); everyone else reads the ones assigned to them. Empty = AppLog's
  // kit step stays invisible.
  // fetchAllRows here too: bounded to one profile so lower risk in practice,
  // but cheap to make consistent with every other kit_units read.
  const loadMyKitUnits = useCallback(async (p) => {
    const [column, value] = p.organizations?.org_type === 'customer' ? ['org_id', p.org_id] : ['assigned_to_profile_id', p.id]
    const { data, error } = await fetchAllRows(() => supabase.from('kit_units').select('*').eq(column, value))
    if (error) { console.error(error); return }
    setMyKitUnits(data || [])
  }, [])

  // Every campaign this org has, active or archived — auto-creates the first
  // active one on an org's very first visit, same fallback as before this
  // became multi-campaign. Defaults the Season Plan screen to showing the
  // active campaign; switching to an archived one for comparison is a
  // separate, explicit action (selectSeasonPlan, from the picker).
  const loadSeasonPlans = useCallback(async (orgId, profileId) => {
    let { data: plans } = await supabase
      .from('season_plans')
      .select('*')
      .eq('org_id', orgId)
      .order('created_at', { ascending: false })
    plans = plans || []

    let active = plans.find(p => p.status === 'active')
    if (!active) {
      const { data: created, error } = await supabase
        .from('season_plans')
        .insert({ org_id: orgId, season_label: `Temporada ${new Date().getFullYear()}`, created_by: profileId })
        .select()
        .single()
      if (error) {
        // 23505 = season_plans_one_active_per_org — another concurrent call
        // (React StrictMode's intentional double effect-fire in dev, or two
        // tabs open on this org's very first visit in prod) already created
        // the first active plan a moment earlier. Re-fetch it instead of
        // failing outright.
        if (error.code === '23505') {
          const { data: refetched } = await supabase.from('season_plans').select('*').eq('org_id', orgId).eq('status', 'active').maybeSingle()
          if (!refetched) { console.error(error); return }
          active = refetched
          plans = [refetched, ...plans]
        } else {
          console.error(error); return
        }
      } else {
        active = created
        plans = [created, ...plans]
      }
    }
    setSeasonPlans(plans)
    setSeasonPlan(active)

    const { data: lines } = await supabase
      .from('season_plan_lines')
      .select('*')
      .eq('season_plan_id', active.id)
      .order('planned_date', { ascending: true, nullsFirst: false })
    setSeasonPlanLines(lines || [])
    setActivePlanLines(lines || [])
  }, [])

  // The picker on the Season Plan screen switching to a different campaign
  // (active or archived) to look at — never touches which one is active.
  // Fetches the plan row directly rather than looking it up in the
  // `seasonPlans` state: called right after createSeasonPlan's own
  // setSeasonPlans(), `seasonPlans` here would still be the stale
  // pre-update value from the render that created this closure — the state
  // update hasn't been committed/re-rendered yet at that point.
  const selectSeasonPlan = async (planId) => {
    const { data: plan } = await supabase.from('season_plans').select('*').eq('id', planId).maybeSingle()
    if (!plan) return
    setSeasonPlan(plan)
    const { data: lines } = await supabase
      .from('season_plan_lines')
      .select('*')
      .eq('season_plan_id', planId)
      .order('planned_date', { ascending: true, nullsFirst: false })
    setSeasonPlanLines(lines || [])
  }

  // "Nueva campaña en blanco" and "Nueva campaña basada en..." both go
  // through here — see create_season_plan (migration 0036) for why this is
  // one atomic RPC rather than a client-side demote-then-insert. Cloning an
  // archived campaign (`cloneFromPlanId`) always lands active+editable,
  // regardless of the source's own status. `makeActive: false` is the other
  // path this covers: creating an empty archived shell to upload a
  // historical Excel "tal cual" into, without disturbing the real campaign
  // in progress.
  const createSeasonPlan = async ({ label, makeActive = true, cloneFromPlanId = null }) => {
    const { data: newPlanId, error } = await supabase.rpc('create_season_plan', {
      p_org_id: profile.org_id, p_label: label, p_make_active: makeActive, p_clone_from_plan_id: cloneFromPlanId,
    })
    if (error) { console.error('[createSeasonPlan]', error); return { error: error.message } }
    await loadSeasonPlans(profile.org_id, profile.id)
    // loadSeasonPlans already lands the view on the new campaign when it's
    // the new active one — only an archived shell needs this extra hop.
    if (!makeActive) await selectSeasonPlan(newPlanId)
    return { error: null }
  }

  useEffect(() => {
    (async () => {
      const { data: { user } } = await supabase.auth.getUser()
      if (!user) return

      const { data: profileData, error: profileError } = await supabase
        .from('profiles')
        .select('*, organizations(*), user_roles(role)')
        .eq('id', user.id)
        .single()
      if (profileError) {
        // PGRST116 = no profile row yet — a self-registered account (see
        // AuthModal's "Crear cuenta") waiting for an Owner to assign it to
        // an Organization, not a real error.
        if (profileError.code === 'PGRST116') setNotAssigned(true)
        else console.error(profileError)
        setLoading(false)
        return
      }
      setProfile(profileData)
      applyOrganizationLanguage(profileData.organizations?.language)

      const { data: rooms } = await supabase
        .from('cold_rooms')
        .select('*')
        .eq('org_id', profileData.org_id)
      setColdRooms(rooms || [])

      // Whatever the whole subtree can see — for a Customer this is identical
      // to the query above (their subtree is just themselves); for a
      // Distributor/Sub-distributor/Global it's every descendant Customer's
      // rooms too, which is what the Cámaras screen needs to show them.
      const { data: subtreeRooms } = await supabase
        .from('cold_rooms')
        .select('*, organizations(name)')
      setAllRooms(subtreeRooms || [])

      await loadTreatments()
      await loadSeasonPlans(profileData.org_id, profileData.id)
      await loadMyKitUnits(profileData)
      setLoading(false)
    })()
  }, [loadTreatments, loadSeasonPlans, loadMyKitUnits])

  // Reloads whichever campaign the Season Plan screen currently has open.
  // Also refreshes activePlanLines when that happens to BE the active
  // campaign — Generators reads activePlanLines separately precisely so
  // browsing an archived campaign here never changes what it sees.
  const reloadSeasonPlanLines = async () => {
    if (!seasonPlan) return
    const { data: lines } = await supabase
      .from('season_plan_lines')
      .select('*')
      .eq('season_plan_id', seasonPlan.id)
      .order('planned_date', { ascending: true, nullsFirst: false })
    setSeasonPlanLines(lines || [])
    if (seasonPlan.status === 'active') setActivePlanLines(lines || [])
  }

  const addSeasonPlanLine = async () => {
    const defaultRoom = coldRooms[0]
    const { error } = await supabase.from('season_plan_lines').insert({
      season_plan_id: seasonPlan.id,
      cold_room_id: defaultRoom?.id || null,
      planned_dose_ppb: 1000,
      product_preference: 'undecided',
      crop: defaultRoom?.primary_crop || null,
    })
    if (error) { console.error(error); return }
    await reloadSeasonPlanLines()
  }

  const updateSeasonPlanLine = async (id, patch) => {
    const { error } = await supabase.from('season_plan_lines').update(patch).eq('id', id)
    if (error) { console.error(error); return }
    await reloadSeasonPlanLines()
  }

  const deleteSeasonPlanLine = async (id) => {
    const { error } = await supabase.from('season_plan_lines').delete().eq('id', id)
    if (error) { console.error(error); return }
    await reloadSeasonPlanLines()
  }

  // Selected Plan Lines get converted one at a time, in sequence, through the
  // existing Calculator — the customer reviews/adjusts each before sending it.
  const startConversion = (selectedLines) => {
    setConversionQueue(selectedLines.map(l => ({ ...l, origin: 'plan_line' })))
    setActivePanel('calculator')
  }

  // "Repetir" on an existing Treatment — same room/dose prefilled into the
  // Calculator, customer still has to review and confirm before it sends.
  // Reuses the same prefill queue as Season Plan conversion (Calculator only
  // needs cold_room_id/planned_dose_ppb), tagged so it doesn't get mistaken
  // for a Plan Line and doesn't set plan_line_id on the new Treatment.
  const repeatTreatment = (treatment) => {
    setConversionQueue([{
      origin: 'repeat',
      id: treatment.id,
      cold_room_id: treatment.cold_room_id,
      planned_dose_ppb: treatment.target_dose_ppb,
    }])
    setActivePanel('calculator')
  }

  // Excel import (Season Plan Phase 1.5) — one consolidated template
  // (Frigorífico/Cámara/Cultivo/Variedad/Volumen/Dosis/Fecha/Campaña).
  // Invalid rows are reported, not fatal to the whole file. Product is never
  // set from the file — that's a deliberate bulk action in the table after
  // upload (see bulkSetProduct).
  //
  // Works against whichever campaign is currently open (`seasonPlan`) — this
  // is deliberately allowed even when that campaign is archived: uploading a
  // historical Excel "tal cual" into an archived campaign is the intended way
  // to populate it (DOMAIN_MODEL.md Season Plan campaigns note, 2026-08-26).
  // Manual editing of an archived campaign's rows, by contrast, is blocked in
  // the UI (SeasonPlan.jsx) — Excel is its only intended write path.
  const importPlanExcel = async (file) => {
    const { valid, errors } = await parsePlanFile(file)
    const rowErrors = [...errors]
    const duplicates = []
    if (valid.length === 0) return { imported: 0, errors: rowErrors, duplicates, campaignMismatch: [] }

    const campaignMismatch = checkCampaignMismatch(valid, seasonPlan.season_label)
    const isActivePlan = seasonPlan.status === 'active'

    // Read current rooms/lines fresh from the database rather than trusting
    // React state — if the caller just cleared planned lines (see
    // clearPlannedLines) moments earlier, stale in-memory state here would
    // make every re-uploaded row look like a duplicate of rows that no
    // longer exist, silently dropping the whole import.
    const [{ data: currentRooms }, { data: currentLines }] = await Promise.all([
      supabase.from('cold_rooms').select('*').eq('org_id', profile.org_id),
      supabase.from('season_plan_lines').select('cold_room_id, planned_date').eq('season_plan_id', seasonPlan.id),
    ])

    // Resolve/auto-create rooms by name (case-insensitive), de-duplicated
    // within this batch so the same new room isn't created twice.
    const roomsByName = new Map((currentRooms || []).map(r => [r.name.trim().toLowerCase(), r]))
    const linesToInsert = []

    // Same Cámara + same Fecha (including "no date") = likely the same file
    // re-uploaded — skip it. Same Cámara with a *different* Fecha is a real,
    // separate application (different batch of fruit), not a duplicate.
    const existingSignatures = new Set(
      (currentLines || []).map(l => `${l.cold_room_id}|${l.planned_date || ''}`)
    )

    for (const row of valid) {
      const key = row.roomName.toLowerCase()
      let room = roomsByName.get(key)
      if (!room) {
        if (!row.roomVolume) {
          rowErrors.push({ row: '-', reason: `Cámara nueva "${row.roomName}" sin volumen — no se pudo crear` })
          continue
        }
        const { data: created, error } = await supabase
          .from('cold_rooms')
          .insert({ org_id: profile.org_id, name: row.roomName, volume_m3: row.roomVolume, location: row.location, primary_crop: row.primaryCrop })
          .select()
          .single()
        if (error) { rowErrors.push({ row: '-', reason: error.message }); continue }
        room = created
        roomsByName.set(key, room)
      } else if (isActivePlan && row.primaryCrop && row.primaryCrop !== room.primary_crop) {
        // Convenience write-through, active campaign only — an archived
        // upload must never retroactively rewrite what a room is growing
        // *today* just because an old file mentions a different crop.
        const { error } = await supabase.from('cold_rooms').update({ primary_crop: row.primaryCrop }).eq('id', room.id)
        if (!error) { room.primary_crop = row.primaryCrop; roomsByName.set(key, room) }
      }

      const signature = `${room.id}|${row.planned_date || ''}`
      if (existingSignatures.has(signature)) {
        duplicates.push({ room: row.roomName, date: row.planned_date })
        continue
      }
      existingSignatures.add(signature) // also catches repeats within this same file

      linesToInsert.push({
        season_plan_id: seasonPlan.id,
        cold_room_id: room.id,
        planned_date: row.planned_date,
        planned_dose_ppb: row.planned_dose_ppb,
        crop: row.primaryCrop || room.primary_crop || null,
        variety: row.variety,
      })
    }

    if (linesToInsert.length > 0) {
      const { error } = await supabase.from('season_plan_lines').insert(linesToInsert)
      if (error) rowErrors.push({ row: '-', reason: error.message })
    }

    await reloadRooms()
    await reloadSeasonPlanLines()

    return { imported: linesToInsert.length, errors: rowErrors, duplicates, campaignMismatch }
  }

  // Bulk-edit several selected Plan Lines at once — only the fields the
  // customer actually filled in the toolbar get applied, so leaving one
  // blank doesn't wipe it out on every selected row. Cultivo/Variedad are
  // Plan Line fields now (migration 0036), so they update the lines
  // directly; Cultivo additionally write-throughs to the Cold Room as a
  // convenience "current default" for next time — active campaign only,
  // same reasoning as the Excel import above.
  const bulkApplyToLines = async (lineIds, { planned_date, planned_dose_ppb, product_preference, crop, variety }) => {
    const linePatch = {}
    if (planned_date !== undefined)      linePatch.planned_date = planned_date
    if (planned_dose_ppb !== undefined)  linePatch.planned_dose_ppb = planned_dose_ppb
    if (product_preference !== undefined) linePatch.product_preference = product_preference
    if (crop !== undefined)              linePatch.crop = crop
    if (variety !== undefined)           linePatch.variety = variety

    if (Object.keys(linePatch).length > 0) {
      const { error } = await supabase.from('season_plan_lines').update(linePatch).in('id', lineIds)
      if (error) { console.error(error); return }
    }

    if (crop && seasonPlan.status === 'active') {
      const roomIds = [...new Set(
        seasonPlanLines.filter(l => lineIds.includes(l.id)).map(l => l.cold_room_id)
      )]
      if (roomIds.length > 0) {
        const { error } = await supabase.from('cold_rooms').update({ primary_crop: crop }).in('id', roomIds)
        if (error) { console.error(error); return }
        await reloadRooms()
      }
    }

    await reloadSeasonPlanLines()
  }

  // "Start fresh" option before an Excel import — only clears `planned`
  // lines. Never touches `converted` ones: those are the historical record
  // of what actually became a real Treatment (see DOMAIN_MODEL.md Rule 22).
  const clearPlannedLines = async () => {
    const { error } = await supabase
      .from('season_plan_lines')
      .delete()
      .eq('season_plan_id', seasonPlan.id)
      .eq('status', 'planned')
    if (error) { console.error(error); return }
    await reloadSeasonPlanLines()
  }

  // Deliberately runs once on mount, not on every onSignOut identity change —
  // App.jsx passes a fresh inline function each render, so including it here
  // would tear down and restart the 10-minute inactivity timer on every
  // unrelated App re-render. onSignOut's actual behavior (supabase.auth.signOut())
  // never varies across renders, so capturing it once at mount is safe.
  useEffect(() => {
    const timer = setInterval(() => {
      setSeconds(s => {
        if (s <= 1)   { clearInterval(timer); onSignOut(); return 0 }
        if (s === 121) setShowWarning(true)
        return s - 1
      })
    }, 1000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const resetSession = () => { setSeconds(600); setShowWarning(false) }
  const navigate     = (panel) => { setActivePanel(panel); resetSession(); setSidebarOpen(false) }

  const m = Math.floor(seconds / 60)
  const s = String(seconds % 60).padStart(2, '0')

  const reloadRooms = async () => {
    const { data: rooms } = await supabase.from('cold_rooms').select('*').eq('org_id', profile.org_id)
    setColdRooms(rooms || [])
    const { data: subtreeRooms } = await supabase.from('cold_rooms').select('*, organizations(name)')
    setAllRooms(subtreeRooms || [])
  }

  // Rooms are otherwise only refetched right after *this* session's own
  // add/delete actions — a room created in a different session (e.g. a
  // Customer uploading their Season Plan Excel while a Distributor already
  // has the Calculator open) would stay invisible here until a hard reload.
  // Refetch whenever the user navigates into a rooms-dependent screen.
  useEffect(() => {
    if (!profile) return
    if (['rooms', 'calculator', 'seasonplan'].includes(activePanel)) reloadRooms()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePanel, profile])

  // ── Treatment actions — shared across Calculator, Treatments, Wassington ──
  // targetOrgId lets a Distributor/Sub-distributor add a room on behalf of
  // one of its Customers (Cámaras screen); defaults to the caller's own org.
  const addColdRoom = async (newRoom, targetOrgId) => {
    const { data, error } = await supabase
      .from('cold_rooms')
      .insert({ ...newRoom, org_id: targetOrgId || profile.org_id })
      .select()
      .single()
    if (error) { console.error(error); return { error: error.message } }
    await reloadRooms()
    return { error: null, data }
  }

  // Postgres blocks this with a foreign-key violation if the room still has
  // Treatments or Season Plan Lines referencing it — surfaced as an error,
  // not silently swallowed, same as every other mutation in this file.
  const deleteColdRoom = async (id) => {
    const { error } = await supabase.from('cold_rooms').delete().eq('id', id)
    if (error) {
      console.error('[deleteColdRoom]', error)
      const friendly = error.code === '23503'
        ? 'No se puede eliminar: esta cámara tiene Tratamientos o líneas de Plan de Temporada asociadas.'
        : error.message
      return { error: friendly }
    }
    await reloadRooms()
    return { error: null }
  }

  const addTreatment = async (newTreatment) => {
    // A Treatment belongs to whoever's Cold Room it's for — normally that's
    // the caller's own org, but a Distributor/Sub-distributor can create one
    // on behalf of a Customer (e.g. a phone order), picking that Customer's
    // room from the subtree-wide list. Resolve the real owner from the room
    // rather than assuming it's always the person creating it.
    const room = allRooms.find(r => r.id === newTreatment.cold_room_id)
    const ownerOrgId = room?.org_id || profile.org_id
    const { data, error } = await supabase
      .from('treatments')
      .insert({ ...newTreatment, org_id: ownerOrgId, status: 'submitted', created_by: profile.id })
      .select()
      .single()
    if (error) { console.error(error); return null }
    await loadTreatments()

    // If this came from converting a Season Plan Line, mark it converted.
    if (newTreatment.plan_line_id) {
      await supabase.from('season_plan_lines').update({ status: 'converted' }).eq('id', newTreatment.plan_line_id)
      await reloadSeasonPlanLines()
    }

    // Advance whatever prefill queue triggered this Treatment (Season Plan
    // conversion, or a single "Repetir" item) so the next one shows up, or
    // we return to the screen that started it once the queue is empty.
    if (conversionQueue.length > 0) {
      const wasRepeat = conversionQueue[0]?.origin === 'repeat'
      setConversionQueue(prev => {
        const rest = prev.slice(1)
        if (rest.length === 0) setActivePanel(wasRepeat ? 'treatments' : 'seasonplan')
        return rest
      })
    }
    return data.id
  }

  // Freezes the sachet breakdown the same way price gets frozen (Rule 37) —
  // computed once, here, from whatever the catalog looks like right now;
  // never recomputed again even if the catalog changes later. Only
  // meaningful for MatriPowder — MatriTablets dosing doesn't depend on the
  // editable catalog at all.
  // Approving now requires a completed pre-shipment QA checklist (Treatment
  // Dispatch Checklist, DOMAIN_MODEL.md) — inserted first, before the status
  // flips to 'approved'. The require_dispatch_checklist() DB trigger
  // (0025_treatment_dispatch_checklist.sql) blocks the update if this row
  // doesn't exist, so this insert order isn't just cosmetic.
  // finalDosePpb (2026-08-25, Juan): the Distributor/Sub-distributor's own
  // Owner/Aprobador can adjust the actual dose at approval time, not just
  // the price — Wassington.jsx's approve modal now has an editable "Dosis
  // objetivo" field, defaulting to (and falling back here to) the
  // originally-submitted target_dose_ppb. The pouch/tablet combo — and,
  // for Powder, the frozen pouch_breakdown snapshot — are computed from
  // whichever dose actually gets approved, never the original if it changed.
  const approveTreatment = async (id, finalPrice, checklist, finalDosePpb) => {
    const t = treatments.find(tr => tr.id === id)
    const doseToUse = finalDosePpb != null && finalDosePpb !== '' ? Number(finalDosePpb) : t?.target_dose_ppb
    let pouchBreakdown = null
    if (t?.product === 'powder' && t.cold_rooms?.volume_m3) {
      const pouchSizes = await fetchPouchCatalog()
      const grams = t.cold_rooms.volume_m3 * DOSE_BASE * (doseToUse / 1000)
      pouchBreakdown = greedyCeiling(grams, pouchSizes.length > 0 ? pouchSizes : undefined)
    }

    const { error: checklistError } = await supabase.from('treatment_dispatch_checklists').insert({
      treatment_id: id,
      training_completed: checklist.training_completed,
      kept_vacuum_sealed: checklist.kept_vacuum_sealed,
      refrigerated_2_6c: checklist.refrigerated_2_6c,
      lot_age_verified: checklist.lot_age_verified,
      followed_card_instructions: checklist.followed_card_instructions,
      completed_by: profile.id,
    })
    if (checklistError) { console.error('[approveTreatment checklist]', checklistError); return { error: checklistError.message } }

    const { error } = await supabase
      .from('treatments')
      .update({ status: 'approved', price_local: finalPrice, target_dose_ppb: doseToUse, pouch_breakdown: pouchBreakdown, approved_by: profile.id, approved_at: new Date().toISOString() })
      .eq('id', id)
    if (error) { console.error(error); return { error: error.message } }
    await loadTreatments()
    return { error: null }
  }

  // Any active MatriSure kit lot for this org+SKU past the 30-day aging
  // threshold — used to warn the Approver at the "lote no supera 30 días"
  // checklist item, without auto-ticking it (they still have to attest it).
  const fetchExpiredLots = async (orgId, sku) => {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    const { data, error } = await supabase
      .from('matrisure_kit_lots')
      .select('*')
      .eq('org_id', orgId)
      .eq('sku', sku)
      .eq('status', 'active')
      .lte('received_at', cutoff)
    if (error) { console.error('[fetchExpiredLots]', error); return [] }
    return data || []
  }

  const rejectTreatment = async (id, reason) => {
    const { error } = await supabase
      .from('treatments')
      .update({ status: 'rejected', rejection_reason: reason })
      .eq('id', id)
    if (error) { console.error(error); return }
    await loadTreatments()
  }

  // Approved → Applied: Operator records execution details
  // Best-effort — mirrors the same pouch/tablet breakdown already computed
  // for display (dosing.js) to decrement the owning Distributor's stock.
  // Never blocks the Apply action: inventory is an internal tracking aid,
  // not a gate on recording that a treatment was physically applied.
  const decrementInventoryForTreatment = async (treatmentId) => {
    const t = treatments.find(tr => tr.id === treatmentId)
    if (!t?.cold_rooms?.volume_m3) return
    try {
      if (t.product === 'powder') {
        const grams = t.cold_rooms.volume_m3 * DOSE_BASE * (t.target_dose_ppb / 1000)
        const pouchSizes = await fetchPouchCatalog()
        for (const { size, qty } of greedyCeiling(grams, pouchSizes.length > 0 ? pouchSizes : undefined)) {
          if (qty > 0) await supabase.rpc('decrement_inventory', { p_sku: 'MatriPowder', p_variant: `${size}g`, p_qty: qty })
        }
      } else if (t.product === 'tablets') {
        // Consumes from the loose-tablet pools (opened envelopes), not the
        // unopened envelope counts — opening a sobre is a separate, manual
        // Inventory action (see Inventory.jsx). Grande and chica are
        // tracked as two independent pools.
        const { large, small } = tabletCombo(t.target_dose_ppb, t.cold_rooms.volume_m3)
        if (large > 0) await supabase.rpc('decrement_inventory', { p_sku: 'MatriTablets', p_variant: 'suelta_grande', p_qty: large })
        if (small > 0) await supabase.rpc('decrement_inventory', { p_sku: 'MatriTablets', p_variant: 'suelta_chica', p_qty: small })
      }
    } catch (err) {
      console.error('[decrementInventoryForTreatment]', err)
    }
  }

  // Returns { error: string|null } instead of swallowing failures — the UI
  // must be able to tell the user something went wrong instead of silently
  // acting as if it succeeded.
  //
  // Split into two separate saves (Juan, 2026-07-31): a real application can
  // run 12-30h between Inicio and Fin, so it can't be one atomic form/save
  // like the original single-step design assumed. Approved → "en curso" is
  // deliberately NOT a stored status — see the derived label in AppLog.jsx —
  // the Treatment just sits at 'approved' with start_photo_url set until
  // finishApplication closes it out. startBlob/endBlob are the two
  // chain-of-custody photos, live camera only (same anti-fraud requirement
  // as the MatriSure photo), uploaded to the same matrisure-photos bucket
  // MatriSure verification already uses. The DB-level
  // treatment_applied_requires_photos CHECK constraint
  // (0024_treatment_application_photos.sql) still backs up the final
  // Applied transition server-side.
  // Fase K-2c (2026-08-11): storage paths must key off the Treatment's OWN
  // org_id (the Customer), never the uploader's — the matrisure-photos
  // bucket's RLS (0004) grants read access to whoever is an ancestor of the
  // path's org segment. Every caller used to BE that Customer (only
  // Customers could reach this flow), so profile.org_id and the Treatment's
  // org_id were always identical and this bug was invisible. Now that a
  // Distributor-side Aplicador can call these too, using their own org_id
  // would upload the photo somewhere the Customer (a descendant, never an
  // ancestor, of the Distributor) could never see it again.
  const startApplication = async (id, { startTime, startBlob }) => {
    const treatmentOrgId = treatments.find(t => t.id === id)?.org_id || profile.org_id
    const startPath = `${treatmentOrgId}/${id}/start-${Date.now()}.jpg`
    const { error: uploadError } = await supabase.storage
      .from('matrisure-photos')
      .upload(startPath, startBlob, { contentType: 'image/jpeg' })
    if (uploadError) { console.error('[startApplication upload]', uploadError); return { error: uploadError.message } }

    const { error } = await supabase
      .from('treatments')
      .update({
        operator_id: profile.id,
        application_start_time: startTime || null,
        start_photo_url: startPath,
      })
      .eq('id', id)
    if (error) { console.error('[startApplication]', error); return { error: error.message } }
    await loadTreatments()
    return { error: null }
  }

  const finishApplication = async (id, { endTime, endBlob }) => {
    const treatmentOrgId = treatments.find(t => t.id === id)?.org_id || profile.org_id
    const endPath = `${treatmentOrgId}/${id}/end-${Date.now()}.jpg`
    const { error: uploadError } = await supabase.storage
      .from('matrisure-photos')
      .upload(endPath, endBlob, { contentType: 'image/jpeg' })
    if (uploadError) { console.error('[finishApplication upload]', uploadError); return { error: uploadError.message } }

    const { error } = await supabase
      .from('treatments')
      .update({
        status: 'applied',
        applied_at: new Date().toISOString(),
        application_end_time: endTime || null,
        end_photo_url: endPath,
      })
      .eq('id', id)
    if (error) { console.error('[finishApplication]', error); return { error: error.message } }
    await decrementInventoryForTreatment(id)
    await loadTreatments()
    return { error: null }
  }

  // Applied → Completed: upload MatriSure photo, self-confirm or escalate for assistance
  const submitMatriSure = async (treatmentId, photoBlob, { result, assistanceRequested }) => {
    const treatmentOrgId = treatments.find(t => t.id === treatmentId)?.org_id || profile.org_id
    const path = `${treatmentOrgId}/${treatmentId}/${Date.now()}.jpg`
    const { error: uploadError } = await supabase.storage
      .from('matrisure-photos')
      .upload(path, photoBlob, { contentType: 'image/jpeg' })
    if (uploadError) { console.error('[submitMatriSure upload]', uploadError); return { error: uploadError.message } }

    const isReviewed = result !== 'pending_review'
    const { error: insertError } = await supabase.from('matrisure_verifications').insert({
      treatment_id: treatmentId,
      photo_url: path,
      result,
      assistance_requested: assistanceRequested,
      reviewed_by: isReviewed ? profile.id : null,
      reviewed_at: isReviewed ? new Date().toISOString() : null,
    })
    if (insertError) { console.error('[submitMatriSure insert]', insertError); return { error: insertError.message } }

    if (isReviewed) {
      const { error: updateError } = await supabase.from('treatments').update({ status: 'completed' }).eq('id', treatmentId)
      if (updateError) { console.error('[submitMatriSure update]', updateError); return { error: updateError.message } }
    }
    await loadTreatments()
    return { error: null }
  }

  // Distributor/Global resolving a Customer's "not sure, please help" MatriSure
  // request — the Customer already uploaded the photo; this just settles the
  // result and completes the Treatment (Rule 32).
  const resolveMatriSureReview = async (treatmentId, result) => {
    const { error: reviewError } = await supabase
      .from('matrisure_verifications')
      .update({ result, reviewed_by: profile.id, reviewed_at: new Date().toISOString() })
      .eq('treatment_id', treatmentId)
    if (reviewError) { console.error('[resolveMatriSureReview]', reviewError); return { error: reviewError.message } }

    const { error: statusError } = await supabase.from('treatments').update({ status: 'completed' }).eq('id', treatmentId)
    if (statusError) { console.error('[resolveMatriSureReview]', statusError); return { error: statusError.message } }

    await loadTreatments()
    return { error: null }
  }

  // Fase K-2d (2026-08-11) — the Aplicador marks which of their own assigned
  // kits they used. Validation (kit really assigned to the caller, still
  // unused) lives in the RPC itself. Moved from the MatriSure-verification
  // step to Inicio (2026-08-25, backport from DECCO-MatriSure's own Fase 7)
  // — AppLog.jsx now calls this right after startApplication succeeds,
  // not at submitMatriSure time; see AppLog.jsx's handleStartPhoto.
  const useKitUnit = async (unitId, treatmentId) => {
    const { error } = await supabase.rpc('use_kit_unit', { p_unit_id: unitId, p_treatment_id: treatmentId })
    if (error) { console.error('[useKitUnit]', error); return { error: error.message } }
    await loadMyKitUnits(profile)
    return { error: null }
  }

  // Rule 60 (2026-12-11) — the Aplicador scans the physical kit at Inicio.
  // scan_kit_code only looks the code up and logs the scan (kit route
  // history); it never registers or consumes anything — use_kit_unit still
  // locks the kit once the Start photo saves.
  const scanKitCode = async (raw, treatmentId) => {
    const { data, error } = await supabase.rpc('scan_kit_code', { p_raw: raw, p_context: 'use', p_treatment_id: treatmentId })
    if (error) { console.error('[scanKitCode]', error); return { error: error.message } }
    return { data, error: null }
  }

  // Backport from DECCO-MatriSure's own Fase 7 (2026-08-25) — the Aplicador
  // can discard a kit already assigned to them if it turns out damaged.
  // Validation (kit really assigned to the caller, still unused) lives in
  // the RPC itself, same shape as useKitUnit.
  const discardKitUnit = async (unitId, reason) => {
    const { error } = await supabase.rpc('discard_kit_unit', { p_unit_id: unitId, p_reason: reason })
    if (error) { console.error('[discardKitUnit]', error); return { error: error.message } }
    await loadMyKitUnits(profile)
    return { error: null }
  }

  // Fase K-2b (2026-08-11) — Manager dispatches an approved, managed-service
  // Treatment to one of their own org's Aplicadores. Validation (role,
  // subtree, Aplicador actually holds 'operator') lives in the RPC itself.
  const assignTreatmentApplicator = async (treatmentId, applicatorProfileId) => {
    const { error } = await supabase.rpc('assign_treatment_applicator', {
      p_treatment_id: treatmentId, p_applicator_profile_id: applicatorProfileId,
    })
    if (error) { console.error('[assignTreatmentApplicator]', error); return { error: error.message } }
    await loadTreatments()
    return { error: null }
  }

  // Bucket is private — every view needs a fresh signed URL, not a stored public link.
  const getMatriSurePhotoUrl = async (path) => {
    const { data, error } = await supabase.storage
      .from('matrisure-photos')
      .createSignedUrl(path, 60 * 5)
    if (error) { console.error(error); return null }
    return data.signedUrl
  }

  // Firmness Evaluation — Wassington-side quality control, separate from
  // MatriSure. Creates or updates the one evaluation per Treatment, and
  // optionally uploads a signed PDF alongside it.
  const submitFirmnessEvaluation = async (treatmentId, fields, pdfFile) => {
    let pdf_url = fields.pdf_url || null
    if (pdfFile) {
      const path = `${profile.org_id}/${treatmentId}/${Date.now()}_${pdfFile.name}`
      const { error: uploadError } = await supabase.storage
        .from('firmness-evaluations')
        .upload(path, pdfFile, { contentType: 'application/pdf' })
      if (uploadError) { console.error('[submitFirmnessEvaluation upload]', uploadError); return { error: uploadError.message } }
      pdf_url = path
    }

    const payload = {
      treatment_id: treatmentId,
      declaration_number: fields.declaration_number || null,
      variety: fields.variety || null,
      lot_number: fields.lot_number || null,
      cold_type: fields.cold_type || null,
      harvest_date: fields.harvest_date || null,
      room_fill_start: fields.room_fill_start || null,
      room_fill_end: fields.room_fill_end || null,
      room_exit_date: fields.room_exit_date || null,
      evaluator_name: fields.evaluator_name || null,
      samples: fields.samples || [],
      pdf_url,
      created_by: profile.id,
      updated_at: new Date().toISOString(),
    }
    const { error } = await supabase.from('firmness_evaluations').upsert(payload, { onConflict: 'treatment_id' })
    if (error) { console.error('[submitFirmnessEvaluation]', error); return { error: error.message } }
    await loadTreatments()
    return { error: null }
  }

  const getFirmnessEvaluationPdfUrl = async (path) => {
    const { data, error } = await supabase.storage
      .from('firmness-evaluations')
      .createSignedUrl(path, 60 * 5)
    if (error) { console.error(error); return null }
    return data.signedUrl
  }

  if (loading) {
    return <div style={{padding:'40px', textAlign:'center', color:'#888'}}>Cargando...</div>
  }

  if (notAssigned) {
    return (
      <div style={{minHeight:'100vh', display:'flex', alignItems:'center', justifyContent:'center', background:'#f5f5ee', padding:'20px'}}>
        <div style={{background:'#fff', borderRadius:'14px', padding:'32px', maxWidth:'420px', textAlign:'center', boxShadow:'0 4px 16px rgba(0,0,0,.08)'}}>
          <div style={{fontSize:'32px', marginBottom:'12px'}}>⏳</div>
          <div style={{fontSize:'17px', fontWeight:800, color:'#0b4358', marginBottom:'10px'}}>Tu cuenta todavía no está asignada</div>
          <div style={{fontSize:'13px', color:'#6b7280', lineHeight:1.6, marginBottom:'20px'}}>
            Tu login se creó correctamente, pero todavía nadie te asignó a una organización. Pedile a quien administre tu cuenta (por ejemplo, el dueño de la cuenta de tu distribuidor) que te agregue desde "Usuarios" en el portal.
          </div>
          <button className="btn-secondary" onClick={onSignOut}>Cerrar sesión</button>
        </div>
      </div>
    )
  }

  const currentUser = { name: profile?.organizations?.name || '', orgId: profile?.org_id }
  // "Panel Wassington" is a Distributor/Global admin view — Customers never see it,
  // regardless of which Business Roles they hold within their own Organization
  // (a demo Customer profile may hold Owner+Approver for convenience, but that
  // approver role only means anything for descendants, and Customers have none).
  const canSeeWassingtonPanel = profile?.organizations?.org_type !== 'customer'
  // Only Customers physically hold Cold Rooms and apply Treatments — a
  // Distributor/Sub-distributor/Global login should review MatriSure results
  // (see "wassington" panel), not record the application itself.
  const canApplyTreatments = profile?.organizations?.org_type === 'customer'
  const myRoles = (profile?.user_roles || []).map(r => r.role)
  // Fase K-2c (2026-08-11): a Distributor/Sub-distributor-side Aplicador
  // (business role 'operator', outside a Customer org) sees only the
  // Treatments a Manager specifically dispatched to them — never their
  // whole org's subtree — reusing AppLog.jsx unmodified with a differently
  // filtered list (see DOMAIN_MODEL.md Rule 50).
  const canSeeMyApplications = !canApplyTreatments && myRoles.includes('operator')
  const myAssignedApplications = treatments.filter(t => t.assigned_applicator_id === profile?.id)

  const panels = {
    dashboard:  <Dashboard  onNavigate={navigate} treatments={treatments} myRoles={myRoles} />,
    rooms:      <Rooms coldRooms={allRooms} treatments={treatments} onAddRoom={addColdRoom} onDeleteRoom={deleteColdRoom} profile={profile} />,
    treatments: <Treatments onNavigate={navigate} treatments={treatments} onGetPhotoUrl={getMatriSurePhotoUrl} onRepeat={repeatTreatment} onGetFirmnessPdfUrl={getFirmnessEvaluationPdfUrl} />,
    calculator: <Calculator onTreatmentConfirmed={addTreatment} onNavigate={navigate} coldRooms={canSeeWassingtonPanel ? allRooms : coldRooms} orgId={profile?.org_id}
                  prefill={conversionQueue[0] || null} queueLength={conversionQueue.length} profile={profile} onAddRoom={addColdRoom} />,
    seasonplan: canSeeWassingtonPanel
                  ? <SeasonPlanRollup onNavigate={navigate} myRoles={myRoles} />
                  : <SeasonPlan plan={seasonPlan} plans={seasonPlans} lines={seasonPlanLines} coldRooms={coldRooms} orgId={profile?.org_id}
                      onAddLine={addSeasonPlanLine} onUpdateLine={updateSeasonPlanLine}
                      onDeleteLine={deleteSeasonPlanLine} onConvert={startConversion}
                      onImportPlan={importPlanExcel} onBulkApply={bulkApplyToLines}
                      onClearPlannedLines={clearPlannedLines} onNavigate={navigate} myRoles={myRoles}
                      onSelectPlan={selectSeasonPlan} onCreatePlan={createSeasonPlan} />,
    generators: <Generators orgId={profile?.org_id} seasonPlanLines={activePlanLines} coldRooms={coldRooms} profile={profile} />,
    documents:  <Documents profile={profile} myRoles={myRoles} />,
    applog:     <AppLog kitOptional treatments={treatments} operatorName={profile?.full_name} onStartApplication={startApplication} onFinishApplication={finishApplication} onSubmitMatriSure={submitMatriSure} onGetPhotoUrl={getMatriSurePhotoUrl} myKitUnits={myKitUnits} onUseKit={useKitUnit} onDiscardKit={discardKitUnit} onScanKit={scanKitCode} />,
    myapplications: <AppLog treatments={myAssignedApplications} operatorName={profile?.full_name} onStartApplication={startApplication} onFinishApplication={finishApplication} onSubmitMatriSure={submitMatriSure} onGetPhotoUrl={getMatriSurePhotoUrl} myKitUnits={myKitUnits} onUseKit={useKitUnit} onDiscardKit={discardKitUnit} onScanKit={scanKitCode} />,
    wassington: <Wassington treatments={treatments} onApprove={approveTreatment} onReject={rejectTreatment} onGetPhotoUrl={getMatriSurePhotoUrl} onResolveMatriSure={resolveMatriSureReview} profile={profile} myRoles={myRoles} onSaveFirmnessEvaluation={submitFirmnessEvaluation} onGetFirmnessPdfUrl={getFirmnessEvaluationPdfUrl} onFetchExpiredLots={fetchExpiredLots} onAssignApplicator={assignTreatmentApplicator} />,
    users:      <Users profile={profile} />,
    profile:    <Profile profile={profile} />,
    ...Object.fromEntries(ABOUT_PAGES.map(p => [`about-${p.id}`, <AboutPortal section={p.id} onNavigate={navigate} isCustomer={!canSeeWassingtonPanel} />])),
  }

  return (
    <div style={{display:'flex', minHeight:'100vh', background:'#f5f5ee'}}>
      <TableColumnResizer />
      <Sidebar
        activePanel={activePanel}
        onNavigate={navigate}
        onSignOut={onSignOut}
        orgName={currentUser.name}
        canSeeWassingtonPanel={canSeeWassingtonPanel}
        canApplyTreatments={canApplyTreatments}
        canSeeMyApplications={canSeeMyApplications}
        mobileOpen={sidebarOpen}
      />
      {sidebarOpen && (
        <div className="sidebar-backdrop open" onClick={() => setSidebarOpen(false)} />
      )}

      <main className="main-content" style={{marginLeft:'230px', flex:1, display:'flex', flexDirection:'column', minHeight:'100vh'}}>
        <div style={{
          background:'white', borderBottom:'0.5px solid #ddddd5',
          padding:'12px 28px', display:'flex', alignItems:'center',
          justifyContent:'space-between', position:'sticky', top:0, zIndex:40,
          boxShadow:'0 1px 3px rgba(0,0,0,.06)', gap:'12px'
        }}>
          <div style={{display:'flex', alignItems:'center', gap:'12px', minWidth:0}}>
            <button
              className="sidebar-hamburger"
              onClick={() => setSidebarOpen(v => !v)}
              aria-label="Abrir menú"
              style={{background:'none', border:'none', fontSize:'22px', color:'#0b4358', cursor:'pointer', flexShrink:0}}
            >☰</button>
            <h1 style={{fontSize:'17px', fontWeight:700, color:'#0b4358', whiteSpace:'nowrap', overflow:'hidden', textOverflow:'ellipsis'}}>
              {activePanel === 'wassington' ? `Panel ${currentUser.name}` : activePanel.startsWith('about-') ? t(`about.pages.${activePanel.slice(6)}`) : PANEL_TITLES[activePanel]}
            </h1>
          </div>
          <div style={{display:'flex', alignItems:'center', gap:'14px', flexShrink:0}}>
            <NotificationBell profileId={profile?.id} onNavigate={navigate} />
            <div className="header-season-badge" style={{
              background:'#f0f7e0', color:'#3b6d11',
              fontSize:'11px', fontWeight:700, padding:'4px 12px',
              borderRadius:'100px', letterSpacing:'.04em'
            }}>Temporada 2026</div>
            <div className="header-season-badge" style={{
              fontSize:'11px', color:'#6b6b6b',
              alignItems:'center', gap:'5px'
            }}>
              <div style={{width:'7px', height:'7px', background:'#b5cc2e', borderRadius:'50%'}}/>
              {m}:{s}
            </div>
            {SHOW_NEW_TREATMENT_BUTTON.has(activePanel) && (
              <button className="btn-primary btn-sm" onClick={() => navigate('calculator')}>
                + Nuevo tratamiento
              </button>
            )}
          </div>
        </div>

        <div style={{padding:'24px', flex:1}}>
          {activePanel === 'wassington' && !canSeeWassingtonPanel
            ? <Dashboard onNavigate={navigate} treatments={treatments} />
            : activePanel === 'applog' && !canApplyTreatments
            ? <Dashboard onNavigate={navigate} treatments={treatments} />
            : CUSTOMER_RESTRICTED_ABOUT.has(activePanel) && !canSeeWassingtonPanel
            ? <Dashboard onNavigate={navigate} treatments={treatments} />
            : panels[activePanel]}
        </div>
      </main>

      {showWarning && (
        <div style={{
          position:'fixed', bottom:'20px', right:'20px',
          background:'#0b4358', color:'white',
          padding:'16px 20px', borderRadius:'12px',
          boxShadow:'0 4px 16px rgba(0,0,0,.15)',
          fontSize:'13px', zIndex:999, maxWidth:'300px',
          borderLeft:'4px solid #e8736a'
        }}>
          <div style={{fontWeight:700, color:'#e8736a', marginBottom:'6px'}}>
            ⚠️ Sesión por expirar
          </div>
          Tu sesión se cerrará en <strong>2 minutos</strong> por inactividad.
          <div style={{display:'flex', gap:'8px', marginTop:'10px'}}>
            <button onClick={resetSession} style={{
              background:'#b5cc2e', color:'#0b4358', border:'none',
              padding:'7px 14px', borderRadius:'6px',
              fontSize:'12px', fontWeight:700, cursor:'pointer'
            }}>Seguir conectado</button>
            <button onClick={onSignOut} style={{
              background:'transparent', color:'#90b8c8',
              border:'1px solid #607080', padding:'7px 14px',
              borderRadius:'6px', fontSize:'12px', cursor:'pointer'
            }}>Cerrar sesión</button>
          </div>
        </div>
      )}
    </div>
  )
}
