-- Devolver kits de un Cliente al stock del Distribuidor (2026-12-14).
-- DOMAIN_MODEL.md Rule 61.
--
-- Juan pidió poder deshacer una entrega equivocada (0042 no lo incluía). Solo
-- kits que el Cliente todavía no usó ni descartó. Lo hace el Manager del
-- Distribuidor, no el Cliente. El kit vuelve a 'released' conservando
-- received_at, o sea "Sin asignar", y el checklist se borra: la próxima
-- entrega o asignación lo vuelve a pedir. El movimiento 'returned' ya existe
-- desde 0042. No cambia tablas ni policies.
create or replace function return_kit_units_from_customer(p_unit_ids uuid[])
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
    raise exception 'Solo un Manager del Distribuidor puede devolver kits a su stock.';
  end if;

  select array_agg(distinct x) into v_ids from unnest(p_unit_ids) as x;
  if v_ids is null then
    raise exception 'Elegí al menos un kit para devolver.';
  end if;

  -- Locked before checking, so a kit being used right now can't be returned.
  perform 1 from kit_units where id = any(v_ids) order by id for update;

  select count(*) into v_count
  from kit_units k join organizations o on o.id = k.org_id
  where k.id = any(v_ids) and k.status = 'assigned' and k.assigned_to_profile_id is null
    and o.org_type = 'customer' and is_in_subtree(k.org_id, v_org_id);

  if v_count <> cardinality(v_ids) then
    raise exception 'Uno o más kits ya no se pueden devolver (el Cliente los usó o descartó). Recargá la página e intentá de nuevo.';
  end if;

  -- Logged first, while org_id still says which Customer had it.
  insert into kit_unit_movements (kit_unit_id, action, from_org_id, to_org_id, moved_by, notes)
  select id, 'returned', org_id, v_org_id, auth.uid(), 'Devuelto por el Cliente'
  from kit_units where id = any(v_ids);

  update kit_units
  set org_id = v_org_id,
      status = 'released',
      assigned_at = null,
      checklist_training_completed = false,
      checklist_kept_vacuum_sealed = false,
      checklist_refrigerated_2_6c = false,
      checklist_lot_age_verified = false,
      checklist_followed_card_instructions = false
  where id = any(v_ids);

  return v_count;
end;
$$;
