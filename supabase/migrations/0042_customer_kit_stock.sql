-- Kits MatriSure para Clientes que aplican solos (2026-12-14). DOMAIN_MODEL.md
-- Rule 61.
--
-- Hasta ahora un Distribuidor solo podia asignar kits a un Aplicador propio
-- (Rule 49/50); un Cliente que aplica por su cuenta no tenia kits registrados
-- y no podia escanear nada. Decisiones de Juan (2026-12-14):
--   1. El kit se entrega a la EMPRESA del Cliente, no a una persona: lo usa
--      cualquiera de ese Cliente que pueda iniciar una aplicacion.
--   2. El Cliente no confirma recepcion.
--   3. Mismo checklist de 5 puntos que al asignar a un Aplicador.
--   4. Escanear antes de aplicar es opcional.
--
-- Como se modela: sin estado nuevo. Un kit entregado a un Cliente es
-- status = 'assigned', org_id = el Cliente, assigned_to_profile_id = null. Asi
-- reusa el constraint del checklist (0030) y la RLS de lectura (por subarbol):
-- el Cliente ve sus kits y el Distribuidor los sigue viendo. El movimiento es 'forwarded' (ya existia en
-- 0030, nunca usado).
--
-- A proposito NO incluido: devolver un kit del Cliente al Distribuidor, y
-- entrega desde un Sub-distribuidor (hoy no maneja kits).
--
-- delete_customer_organization() se vuelve a crear porque, sin este cambio,
-- borrar un Cliente con kits entregados fallaria por las foreign keys.

-- Movimiento nuevo: 'returned' (hoy, solo al eliminar un Cliente con kits).
alter table kit_unit_movements drop constraint if exists kit_unit_movements_action_check;
alter table kit_unit_movements add constraint kit_unit_movements_action_check
  check (action in ('registered','released','forwarded','received','assigned','used','destroyed','returned'));

-- ============================================================================
-- Direct browser writes, narrowed (RLS review). A Customer's Owner/Aprobador
-- now has kits in their subtree, so the 0030/0041 policies would let them turn
-- a USED kit into a discarded one, or invent history rows. The app only ever
-- writes directly to discard stock nobody holds yet; all else goes by RPC.
-- ============================================================================
drop policy if exists kit_units_update on kit_units;
create policy kit_units_update on kit_units
  for update
  using (is_in_subtree(org_id, current_org_id()) and can_manage_kit_units()
         and status in ('registered','released'))
  with check (is_in_subtree(org_id, current_org_id()) and can_manage_kit_units()
              and status = 'destroyed' and destroyed_by = auth.uid());

drop policy if exists kit_unit_movements_insert on kit_unit_movements;
create policy kit_unit_movements_insert on kit_unit_movements
  for insert with check (
    is_in_subtree(to_org_id, current_org_id()) and can_manage_kit_units()
    and action = 'destroyed' and moved_by = auth.uid()
    and exists (select 1 from kit_units k
                where k.id = kit_unit_id and k.status = 'destroyed' and k.destroyed_by = auth.uid())
  );

-- "Quitar acceso" deletes the profile; having discarded a kit must not block it.
alter table kit_units drop constraint if exists kit_units_destroyed_by_fkey;
alter table kit_units add constraint kit_units_destroyed_by_fkey
  foreign key (destroyed_by) references profiles(id) on delete set null;
alter table kit_unit_movements drop constraint if exists kit_unit_movements_moved_by_fkey;
alter table kit_unit_movements add constraint kit_unit_movements_moved_by_fkey
  foreign key (moved_by) references profiles(id) on delete set null;

-- ============================================================================
-- Is this kit company stock of the CALLER'S own Customer organization?
-- The org_type check matters: retire_organization() can leave an 'assigned'
-- kit without a profile at a Distributor, and that one is nobody's to use.
-- ============================================================================
create or replace function is_own_customer_kit(p_kit_org_id uuid, p_assigned_to uuid) returns boolean
language sql stable security definer set search_path = public
as $$
  select p_assigned_to is null and exists (
    select 1 from profiles p join organizations o on o.id = p.org_id
    where p.id = auth.uid() and o.id = p_kit_org_id and o.org_type = 'customer'
  );
$$;

-- ============================================================================
-- A Distributor's Manager delivers received stock to one Customer below them.
-- All-or-nothing; rows are locked first so a simultaneous delivery or
-- assignment of the same kit can't slip in between.
-- ============================================================================
create or replace function deliver_kit_units_to_customer(
  p_unit_ids uuid[],
  p_customer_org_id uuid,
  p_checklist_training_completed boolean,
  p_checklist_kept_vacuum_sealed boolean,
  p_checklist_refrigerated_2_6c boolean,
  p_checklist_lot_age_verified boolean,
  p_checklist_followed_card_instructions boolean
)
returns int
language plpgsql
security definer set search_path = public
as $$
declare
  v_org_id   uuid;
  v_org_type text;
  v_ids      uuid[];
  v_count    int;
begin
  select p.org_id, o.org_type into v_org_id, v_org_type
  from profiles p join organizations o on o.id = p.org_id
  where p.id = auth.uid();

  if v_org_type is distinct from 'distributor' or not can_manage_kit_units() then
    raise exception 'Solo un Manager del Distribuidor puede entregar kits a un Cliente.';
  end if;

  if not coalesce(
    p_checklist_training_completed and p_checklist_kept_vacuum_sealed
    and p_checklist_refrigerated_2_6c and p_checklist_lot_age_verified
    and p_checklist_followed_card_instructions, false
  ) then
    raise exception 'El checklist tiene que estar completo antes de entregar los kits.';
  end if;

  if not exists (select 1 from organizations where id = p_customer_org_id and org_type = 'customer')
     or not is_in_subtree(p_customer_org_id, v_org_id) then
    raise exception 'Ese Cliente no pertenece a tu organización.';
  end if;

  select array_agg(distinct x) into v_ids from unnest(p_unit_ids) as x;
  if v_ids is null then
    raise exception 'Elegí al menos un kit para entregar.';
  end if;

  perform 1 from kit_units where id = any(v_ids) order by id for update;

  update kit_units
  set org_id = p_customer_org_id,
      status = 'assigned',
      assigned_to_profile_id = null,
      assigned_at = now(),
      checklist_training_completed = true,
      checklist_kept_vacuum_sealed = true,
      checklist_refrigerated_2_6c = true,
      checklist_lot_age_verified = true,
      checklist_followed_card_instructions = true
  where id = any(v_ids) and org_id = v_org_id and status = 'released' and received_at is not null;
  get diagnostics v_count = row_count;

  if v_count <> cardinality(v_ids) then
    raise exception 'Uno o más kits ya no están disponibles para entregar. Recargá la página e intentá de nuevo.';
  end if;

  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by, notes)
  select x, 'forwarded', v_org_id, p_customer_org_id, auth.uid(), 'Entregado a Cliente'
  from unnest(v_ids) as x;

  return v_count;
end;
$$;

-- ============================================================================
-- assign_kit_units — copy of 0041; the only change is the row lock, so it
-- can't overlap with a delivery to a Customer of the same kit.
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

  perform 1 from kit_units where id = any(p_unit_ids) order by id for update;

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

-- ============================================================================
-- use_kit_unit (0031) — also accepts the caller's own Customer stock, only for
-- a Treatment of that same Customer. Row lock so two people can't use one kit.
-- ============================================================================
create or replace function use_kit_unit(p_unit_id uuid, p_treatment_id uuid)
returns void
language plpgsql
security definer set search_path = public
as $$
declare
  v_org_id uuid;
  v_assigned_to uuid;
begin
  select org_id, assigned_to_profile_id into v_org_id, v_assigned_to from kit_units
  where id = p_unit_id and status = 'assigned'
    and (assigned_to_profile_id = auth.uid() or is_own_customer_kit(org_id, assigned_to_profile_id))
  for update;

  if v_org_id is null then
    raise exception 'Ese kit no está asignado a vos, o ya fue usado.';
  end if;

  if v_assigned_to is null
     and not exists (select 1 from treatments where id = p_treatment_id and org_id = v_org_id) then
    raise exception 'Ese tratamiento no pertenece a tu organización.';
  end if;

  update kit_units
  set status = 'used', used_at = now(), used_treatment_id = p_treatment_id
  where id = p_unit_id;

  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by, notes)
  values (p_unit_id, 'used', v_org_id, v_org_id, auth.uid(), 'Usado en tratamiento ' || p_treatment_id);
end;
$$;

-- ============================================================================
-- discard_kit_unit (0034) — same extension to the caller's own Customer stock.
-- ============================================================================
create or replace function discard_kit_unit(p_unit_id uuid, p_reason text)
returns void
language plpgsql
security definer set search_path = public
as $$
declare
  v_org_id uuid;
begin
  if p_reason is null or btrim(p_reason) = '' then
    raise exception 'Contá brevemente qué encontraste mal con el kit.';
  end if;

  select org_id into v_org_id from kit_units
  where id = p_unit_id and status = 'assigned'
    and (assigned_to_profile_id = auth.uid() or is_own_customer_kit(org_id, assigned_to_profile_id))
  for update;

  if v_org_id is null then
    raise exception 'Ese kit no está asignado a vos, o ya fue usado o descartado.';
  end if;

  update kit_units
  set status = 'destroyed', destroyed_at = now(), destroyed_by = auth.uid(), destroyed_reason = btrim(p_reason)
  where id = p_unit_id;

  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by, notes)
  values (p_unit_id, 'destroyed', v_org_id, v_org_id, auth.uid(), btrim(p_reason));
end;
$$;

-- ============================================================================
-- scan_kit_code — copy of 0041; the only change is that a 'use' scan also
-- accepts the caller's own Customer stock.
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
    when p_context = 'use'
         and v_unit.assigned_to_profile_id is distinct from auth.uid()
         and not is_own_customer_kit(v_unit.org_id, v_unit.assigned_to_profile_id) then 'not_yours'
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
-- delete_customer_organization — copy of 0037 plus step 1b (kits). Without it
-- the foreign keys would block deleting any Customer that ever got a kit.
-- ============================================================================
create or replace function delete_customer_organization(p_org_id uuid)
returns void
language plpgsql
security definer set search_path = public
as $$
declare
  v_profile_ids uuid[];
  v_stock_org_id uuid;
  v_stock_type text;
  v_caller_org_id uuid;
  v_org_type text;
begin
  if not has_role(array['owner','approver']::business_role[]) then
    raise exception 'Solo un Manager (Owner/Aprobador) puede eliminar una organización.';
  end if;

  select org_id into v_caller_org_id from profiles where id = auth.uid();

  select org_type into v_org_type from organizations where id = p_org_id;
  if v_org_type is null then
    raise exception 'Esa organización no existe.';
  end if;
  if v_org_type <> 'customer' then
    raise exception 'Solo se pueden eliminar organizaciones tipo Cliente.';
  end if;
  if not is_in_subtree(p_org_id, v_caller_org_id) then
    raise exception 'Esa organización no pertenece a tu organización ni a las que tenés debajo.';
  end if;

  alter table user_roles disable trigger trg_prevent_last_owner_delete;
  alter table profiles disable trigger trg_prevent_last_owner_delete_on_profile;

  delete from matrisure_verifications where treatment_id in (select id from treatments where org_id = p_org_id);
  delete from firmness_evaluations where treatment_id in (select id from treatments where org_id = p_org_id);
  delete from treatment_dispatch_checklists where treatment_id in (select id from treatments where org_id = p_org_id);
  update kit_units set used_treatment_id = null where used_treatment_id in (select id from treatments where org_id = p_org_id);

  -- 1b) Kits delivered to this Customer (0042). kit_units is a kept record, so
  -- units go back to the nearest Distributor above: unused ones as available
  -- stock, used/destroyed ones keep their status (history stays intact).
  select coalesce(array_agg(id), array[]::uuid[]) into v_profile_ids from profiles where org_id = p_org_id;

  with recursive up as (
    select o.id, o.parent_id, o.org_type, 0 as depth from organizations o where o.id = p_org_id
    union all
    select o.id, o.parent_id, o.org_type, up.depth + 1 from organizations o join up on o.id = up.parent_id
  )
  select id, org_type into v_stock_org_id, v_stock_type
  from up where org_type in ('distributor','global') order by depth limit 1;

  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by, notes)
  select id, 'returned', null, v_stock_org_id, auth.uid(), 'Cliente eliminado'
  from kit_units
  where status = 'assigned' and (org_id = p_org_id or assigned_to_profile_id = any(v_profile_ids));

  update kit_units
  set status = case when v_stock_type = 'global' then 'registered' else 'released' end,
      org_id = v_stock_org_id, assigned_to_profile_id = null, assigned_at = null
  where status = 'assigned' and (org_id = p_org_id or assigned_to_profile_id = any(v_profile_ids));

  update kit_units set org_id = v_stock_org_id where org_id = p_org_id;
  update kit_units set assigned_to_profile_id = null where assigned_to_profile_id = any(v_profile_ids);
  update kit_units set destroyed_by = null where destroyed_by = any(v_profile_ids);
  update kit_unit_movements set moved_by = null where moved_by = any(v_profile_ids);
  -- used/destroyed rows have this org on both sides: nulling both would hide
  -- them from everybody (RLS), so those move to the Distributor instead.
  update kit_unit_movements set from_org_id = v_stock_org_id, to_org_id = v_stock_org_id
  where from_org_id = p_org_id and to_org_id = p_org_id;
  update kit_unit_movements set from_org_id = null where from_org_id = p_org_id;
  update kit_unit_movements set to_org_id = null where to_org_id = p_org_id;

  delete from treatments where org_id = p_org_id;
  delete from season_plans where org_id = p_org_id;
  delete from season_plan_drafts where customer_org_id = p_org_id;
  delete from cold_rooms where org_id = p_org_id;

  delete from customer_pricing_overrides where customer_org_id = p_org_id;
  delete from user_invites where org_id = p_org_id;
  delete from organization_access_requests where resulting_org_id = p_org_id;
  delete from generator_dispatches where dispatched_to_org_id = p_org_id;
  delete from generators where org_id = p_org_id;
  delete from documents where org_id = p_org_id;
  delete from volume_brackets where org_id = p_org_id;
  delete from pricing_product where org_id = p_org_id;
  delete from pricing_service_fee where org_id = p_org_id;
  delete from pricing_generator where org_id = p_org_id;

  delete from auth.users where id in (select id from profiles where org_id = p_org_id);

  delete from organizations where id = p_org_id;

  alter table user_roles enable trigger trg_prevent_last_owner_delete;
  alter table profiles enable trigger trg_prevent_last_owner_delete_on_profile;
end;
$$;
