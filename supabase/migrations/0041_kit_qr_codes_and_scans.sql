-- MatriSure kit QR codes, scan history, range registration and range
-- receipt (2026-12-10, Juan) — first step of making 100% of the kit
-- lifecycle (production → QC → release → receipt → assignment → use) go
-- through this portal. DOMAIN_MODEL Rule 60.
--
-- What Juan asked for: the new card design carries a QR with the text
-- FRESH-INSET-S-A-MATRI-SURE-XXXXXX ("S A" = sociedad anónima, part of the
-- company name, not a product variant). The first scan of a new code
-- registers the kit; every later scan must never create a duplicate, only
-- add to that kit's route/usage history.
--
-- Decided with Juan:
--   - Only FreshInset Global (its Operador = the Quality Manager in Toruń,
--     or Owner/Aprobador) can register a NEW code. Anybody else scanning a
--     code that doesn't exist gets a rejection, and the scan is still logged
--     (result 'unknown') so Global can spot counterfeit/unregistered cards.
--   - Codes are printed correlatively, so Global registers a whole run at
--     once: scan the first card + type how many. Same for the Distributor's
--     receipt: scan the first card of the box + type how many arrived.
--     Fewer than released is fine (partial receipt) — the rest stay "en
--     tránsito" until a later receipt.
--   - The QR may later carry a URL (https://<portal>/k/FRESH-INSET-...) —
--     pending answer from manufacturing. normalize_kit_code() already
--     extracts the code from either form, so nothing here changes if so.
--   - Old cards (no QR) keep working with their manual tracking number until
--     stock runs out (label_version = 'legacy'). Juan estimates ~1.000 left.
--
-- Deliberately NOT here (later steps, own migrations):
--   - Requiring receipt before assigning applies ONLY to QR kits for now, so
--     legacy kits already sitting in a Distributor's stock (and any legacy
--     release made before the new receipt screen ships) keep working
--     exactly as today. Existing released/assigned/used kits are backfilled
--     as received.
--   - Customer-level kit stock (self-applying Customers scanning before
--     applying, Juan's answer #8) needs kits to flow Distributor → Customer,
--     which doesn't exist yet — separate step.
--   - The standalone US MatriSure app stays untouched (Juan: later, when
--     relevant; AR/BR work through one Distributor, no Regional Managers).

-- ============================================================================
-- Columns on kit_units
-- ============================================================================
alter table kit_units add column if not exists label_version text not null default 'legacy';
alter table kit_units drop constraint if exists kit_units_label_version_check;
alter table kit_units add constraint kit_units_label_version_check
  check (label_version in ('legacy','qr'));

alter table kit_units add column if not exists received_at timestamptz;
alter table kit_units add column if not exists received_by uuid references profiles(id) on delete set null;

-- Backfill: everything already out of Global's hands counts as received, so
-- nothing in today's stock suddenly shows up as "en tránsito".
update kit_units k
set received_at = coalesce(
  (select max(m.moved_at) from kit_unit_movements m where m.kit_unit_id = k.id and m.action = 'released'),
  k.created_at)
where k.received_at is null
  and k.status in ('released','assigned','used')
  and k.label_version = 'legacy'  -- re-run safe: never marks an in-transit QR kit as received
  and not exists (select 1 from organizations o where o.id = k.org_id and o.org_type = 'global');

-- Direct browser UPDATEs on kit_units are limited to the "Descartar" action
-- (KitsGlobal.jsx / KitsDistributor.jsx): only those four columns, and only
-- to status 'destroyed'. Everything else (receipt, tracking_number,
-- label_version, assignment) goes through the security-definer RPCs —
-- otherwise a Manager could hand-edit received_at to skip receipt, or
-- rewrite a tracking_number to squat an unregistered QR code (RLS review).
revoke update on kit_units from authenticated, anon;
grant update (status, destroyed_at, destroyed_by, destroyed_reason) on kit_units to authenticated;

drop policy if exists kit_units_update on kit_units;
create policy kit_units_update on kit_units
  for update
  using (is_in_subtree(org_id, current_org_id()) and can_manage_kit_units())
  with check (is_in_subtree(org_id, current_org_id()) and can_manage_kit_units() and status = 'destroyed');

-- New movement kind: 'received'.
alter table kit_unit_movements drop constraint if exists kit_unit_movements_action_check;
alter table kit_unit_movements add constraint kit_unit_movements_action_check
  check (action in ('registered','released','forwarded','received','assigned','used','destroyed'));


-- ============================================================================
-- Code normalization — accepts the bare code or any text/URL containing it.
-- Returns the canonical FRESH-INSET-S-A-MATRI-SURE-NNNNNN, or NULL when the
-- input holds no valid MatriSure QR code.
-- ============================================================================
create or replace function normalize_kit_code(p_raw text) returns text
language sql immutable set search_path = public
as $$
  select case when r.m is null then null
              else 'FRESH-INSET-S-A-MATRI-SURE-' || r.m[1] end
  from regexp_match(upper(coalesce(p_raw, '')),
                    'FRESH-INSET-S-A-MATRI-SURE-([0-9]{6})(?![0-9])') as r(m);
$$;

-- ============================================================================
-- kit_scans — one row per physical scan, kept forever (the kit's route /
-- usage history Juan's manufacturing team asked for). Written only through
-- the security-definer RPCs below; no insert/update/delete policies.
-- Every FK is "on delete set null"/cascade on purpose: the org/user deletion
-- RPCs (0035-0037) clean references by hand and don't know this table.
-- ============================================================================
create table if not exists kit_scans (
  id              uuid primary key default gen_random_uuid(),
  kit_unit_id     uuid references kit_units(id) on delete cascade, -- null when the code was unknown
  code            text not null,          -- normalized code (or the typed legacy number)
  raw_value       text,                   -- exactly what the camera/keyboard gave, capped at 500 chars
  context         text not null check (context in ('register','lookup','receive','assign','use')),
  result          text not null check (result in ('registered','ok','unknown','not_yours')),
  treatment_id    uuid references treatments(id) on delete set null,
  scanned_by      uuid references profiles(id) on delete set null,
  scanned_org_id  uuid references organizations(id) on delete set null,
  scanned_at      timestamptz not null default now()
);
create index if not exists kit_scans_kit_unit_id_idx on kit_scans(kit_unit_id);
create index if not exists kit_scans_scanned_org_id_idx on kit_scans(scanned_org_id);
create index if not exists kit_scans_scanned_at_idx on kit_scans(scanned_at);

alter table kit_scans enable row level security;

drop policy if exists kit_scans_select on kit_scans;
create policy kit_scans_select on kit_scans
  for select using (is_global_member() or is_in_subtree(scanned_org_id, current_org_id()));

-- ============================================================================
-- Global registers a correlative run of QR kits: scan the first card, say
-- how many. All-or-nothing; refuses if any code in the run already exists.
-- ============================================================================
create or replace function register_qr_kit_units(p_first_code text, p_quantity int, p_lot_number text)
returns int
language plpgsql
security definer set search_path = public
as $$
declare
  v_code      text;
  v_start     int;
  v_global    uuid;
  v_conflicts text;
begin
  if not (is_global_member() and can_manage_kit_units()) then
    raise exception 'Solo FreshInset Global puede dar de alta códigos nuevos.';
  end if;

  v_code := normalize_kit_code(p_first_code);
  if v_code is null then
    raise exception 'Ese no es un código QR de MatriSure válido.';
  end if;
  if p_quantity is null or p_quantity < 1 or p_quantity > 5000 then
    raise exception 'La cantidad tiene que estar entre 1 y 5000.';
  end if;
  if nullif(trim(coalesce(p_lot_number, '')), '') is null then
    raise exception 'Completá el número de lote.';
  end if;

  v_start := right(v_code, 6)::int;
  if v_start + p_quantity - 1 > 999999 then
    raise exception 'La serie se pasa del último código posible (999999).';
  end if;

  select org_id into v_global from profiles where id = auth.uid();

  select string_agg(tracking_number, ', ') into v_conflicts
  from (
    select tracking_number from kit_units
    where tracking_number in (
      select 'FRESH-INSET-S-A-MATRI-SURE-' || lpad((v_start + g)::text, 6, '0')
      from generate_series(0, p_quantity - 1) g)
    order by tracking_number limit 10
  ) x;
  if v_conflicts is not null then
    raise exception 'Estos códigos ya estaban dados de alta: %', v_conflicts;
  end if;

  with inserted as (
    insert into kit_units (tracking_number, lot_number, org_id, created_by, label_version)
    select 'FRESH-INSET-S-A-MATRI-SURE-' || lpad((v_start + g)::text, 6, '0'),
           trim(p_lot_number), v_global, auth.uid(), 'qr'
    from generate_series(0, p_quantity - 1) g
    returning id
  )
  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by)
  select id, 'registered', null, v_global, auth.uid() from inserted;

  insert into kit_scans (kit_unit_id, code, raw_value, context, result, scanned_by, scanned_org_id)
  select id, v_code, left(p_first_code, 500), 'register', 'registered', auth.uid(), v_global
  from kit_units where tracking_number = v_code;

  return p_quantity;
end;
$$;

-- ============================================================================
-- Any scan outside registration: looks the code up, logs the scan, never
-- creates a kit. Unknown codes are logged as 'unknown' (alert for Global);
-- a kit outside the caller's subtree is logged as 'not_yours' and no details
-- are returned. Legacy cards can be typed in by their tracking number.
-- ============================================================================
create or replace function scan_kit_code(p_raw text, p_context text default 'lookup', p_treatment_id uuid default null)
returns jsonb
language plpgsql
security definer set search_path = public
as $$
declare
  v_caller_org uuid;
  v_code       text;
  v_unit       kit_units%rowtype;
  v_treatment  uuid;
  v_result     text;
begin
  if auth.uid() is null then
    raise exception 'Tenés que iniciar sesión.';
  end if;
  if p_context not in ('lookup','receive','assign','use') then
    raise exception 'Contexto de escaneo inválido.';
  end if;

  select org_id into v_caller_org from profiles where id = auth.uid();
  if v_caller_org is null then
    raise exception 'Tu usuario no tiene organización.';
  end if;

  if p_context in ('receive','assign') and not can_manage_kit_units() then
    raise exception 'Solo un Manager puede escanear para recibir o asignar kits.';
  end if;

  -- Basic flood guard, so fake 'unknown' scans can't drown real alerts.
  if (select count(*) from kit_scans
      where scanned_by = auth.uid() and scanned_at > now() - interval '1 minute') >= 60 then
    raise exception 'Demasiados escaneos seguidos. Esperá un minuto.';
  end if;

  v_code := coalesce(normalize_kit_code(p_raw), nullif(upper(trim(coalesce(p_raw, ''))), ''));
  if v_code is null then
    raise exception 'No se leyó ningún código.';
  end if;
  v_code := left(v_code, 200);

  select * into v_unit from kit_units where tracking_number = v_code;
  if v_unit.id is null then
    select * into v_unit from kit_units
    where label_version = 'legacy' and upper(tracking_number) = v_code
    limit 1;
  end if;

  if p_treatment_id is not null then
    select id into v_treatment from treatments
    where id = p_treatment_id and is_in_subtree(org_id, v_caller_org);
  end if;

  v_result := case
    when v_unit.id is null then 'unknown'
    when not (is_in_subtree(v_unit.org_id, v_caller_org)
              or v_unit.assigned_to_profile_id = auth.uid()) then 'not_yours'
    when p_context = 'use' and v_unit.assigned_to_profile_id is distinct from auth.uid() then 'not_yours'
    else 'ok'
  end;

  insert into kit_scans (kit_unit_id, code, raw_value, context, result, treatment_id, scanned_by, scanned_org_id)
  values (case when v_result = 'ok' then v_unit.id end, v_code, left(p_raw, 500), p_context,
          v_result, v_treatment, auth.uid(), v_caller_org);

  if v_result <> 'ok' then
    -- The real result stays in kit_scans; non-Global callers just see
    -- 'unknown', so the endpoint can't be used to map registered serials.
    return jsonb_build_object(
      'result', case when is_global_member() then v_result else 'unknown' end,
      'code', v_code);
  end if;

  return jsonb_build_object(
    'result', 'ok',
    'code', v_code,
    'kit_unit_id', v_unit.id,
    'tracking_number', v_unit.tracking_number,
    'status', v_unit.status,
    'label_version', v_unit.label_version,
    'received', v_unit.received_at is not null
  );
end;
$$;

-- ============================================================================
-- A Distributor (Manager) receives a box: the client turns "first code +
-- how many arrived" into the list of tracking numbers (generateSequence,
-- works for QR and legacy numbering alike). All-or-nothing: any code that
-- wasn't released to this org, or was already received, stops the whole
-- receipt and is listed so the user can fix the first code / quantity.
-- Fewer than released = partial receipt; the rest stay "en tránsito".
-- ============================================================================
create or replace function receive_kit_units(p_tracking_numbers text[], p_scanned_raw text default null)
returns int
language plpgsql
security definer set search_path = public
as $$
declare
  v_org     uuid;
  v_codes   text[];
  v_missing text;
  v_count   int;
begin
  if not can_manage_kit_units() or is_global_member() then
    raise exception 'Solo el Manager de un Distribuidor puede recibir kits.';
  end if;

  select org_id into v_org from profiles where id = auth.uid();

  select array_agg(distinct coalesce(normalize_kit_code(t), upper(trim(t)))) into v_codes
  from unnest(p_tracking_numbers) t
  where nullif(trim(coalesce(t, '')), '') is not null;

  if v_codes is null or cardinality(v_codes) > 5000 then
    raise exception 'Indicá entre 1 y 5000 kits.';
  end if;

  select string_agg(c, ', ') into v_missing
  from (
    select c from unnest(v_codes) c
    where not exists (
      select 1 from kit_units k
      where upper(k.tracking_number) = c and k.org_id = v_org
        and k.status = 'released' and k.received_at is null)
    order by c limit 10
  ) x;
  if v_missing is not null then
    raise exception 'Estos kits no figuran como enviados a tu organización, o ya fueron recibidos: %. Revisá el primer código y la cantidad.', v_missing;
  end if;

  update kit_units
  set received_at = now(), received_by = auth.uid()
  where upper(tracking_number) = any(v_codes) and org_id = v_org
    and status = 'released' and received_at is null;
  get diagnostics v_count = row_count;

  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by, notes)
  select id, 'received', v_org, v_org, auth.uid(), 'Recepción por rango'
  from kit_units where upper(tracking_number) = any(v_codes) and org_id = v_org;

  if p_scanned_raw is not null then
    insert into kit_scans (kit_unit_id, code, raw_value, context, result, scanned_by, scanned_org_id)
    select k.id, k.tracking_number, left(p_scanned_raw, 500), 'receive', 'ok', auth.uid(), v_org
    from kit_units k
    where upper(k.tracking_number) = coalesce(normalize_kit_code(p_scanned_raw), upper(trim(p_scanned_raw)))
      and upper(k.tracking_number) = any(v_codes)
      and k.org_id = v_org;
  end if;

  return v_count;
end;
$$;

-- ============================================================================
-- assign_kit_units — same as 0030, plus: a QR kit must be received first.
-- Legacy kits keep today's behavior (see header).
-- ============================================================================
create or replace function assign_kit_units(
  p_unit_ids uuid[],
  p_applicator_profile_id uuid,
  p_checklist_training_completed boolean,
  p_checklist_kept_vacuum_sealed boolean,
  p_checklist_refrigerated_2_6c boolean,
  p_checklist_lot_age_verified boolean,
  p_checklist_followed_card_instructions boolean
)
returns void
language plpgsql
security definer set search_path = public
as $$
declare
  v_caller_org_id uuid;
  v_applicator_org_id uuid;
begin
  if not can_manage_kit_units() then
    raise exception 'No tenés permiso para asignar kits.';
  end if;

  if not (
    p_checklist_training_completed and p_checklist_kept_vacuum_sealed
    and p_checklist_refrigerated_2_6c and p_checklist_lot_age_verified
    and p_checklist_followed_card_instructions
  ) then
    raise exception 'El checklist tiene que estar completo antes de asignar el kit.';
  end if;

  select org_id into v_caller_org_id from profiles where id = auth.uid();

  select org_id into v_applicator_org_id from profiles where id = p_applicator_profile_id;
  if v_applicator_org_id is null or not is_in_subtree(v_applicator_org_id, v_caller_org_id) then
    raise exception 'Ese Aplicador no pertenece a tu organización ni a las que tenés debajo.';
  end if;

  if exists (
    select 1 from kit_units
    where id = any(p_unit_ids)
      and (not is_in_subtree(org_id, v_caller_org_id) or status not in ('released','registered'))
  ) then
    raise exception 'Una o más unidades no están disponibles para asignar.';
  end if;

  if exists (
    select 1 from kit_units
    where id = any(p_unit_ids)
      and label_version = 'qr' and status = 'released' and received_at is null
  ) then
    raise exception 'Uno o más kits todavía están en tránsito: registrá la recepción antes de asignarlos.';
  end if;

  update kit_units
  set status = 'assigned',
      assigned_to_profile_id = p_applicator_profile_id,
      assigned_at = now(),
      checklist_training_completed = true,
      checklist_kept_vacuum_sealed = true,
      checklist_refrigerated_2_6c = true,
      checklist_lot_age_verified = true,
      checklist_followed_card_instructions = true
  where id = any(p_unit_ids);

  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by, notes)
  select id, 'assigned', org_id, org_id, auth.uid(), 'Asignado a Aplicador'
  from kit_units where id = any(p_unit_ids);
end;
$$;
