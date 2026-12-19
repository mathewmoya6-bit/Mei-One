-- Home Services can be enabled through the service catalogue once provider
-- coverage is ready. Keep retired ride/delivery and vehicle-response services blocked.
create or replace function public.enforce_active_service_catalogue()
returns trigger
language plpgsql
set search_path = ''
as $function$
declare
  v_code text;
  v_active boolean;
begin
  v_code := lower(regexp_replace(
    btrim(coalesce(nullif(new.service, ''), nullif(new.request_type, ''), '')),
    '[^a-zA-Z0-9]+', '_', 'g'
  ));
  v_code := trim(both '_' from v_code);

  if v_code = any(array[
    'rides','ride','mei_rides','driver',
    'delivery','courier','parcel',
    'towing','tow','roadside','roadside_assistance',
    'accident_scene','accident_scene_management',
    'garage','garage_services'
  ]) then
    raise exception 'This MEI One service is no longer available';
  end if;

  if new.service_id is not null then
    select s.is_active into v_active
      from public.services s
     where s.id = new.service_id;

    if not found then
      raise exception 'The selected MEI One service does not exist';
    end if;

    if v_active is distinct from true then
      raise exception 'This MEI One service is no longer available';
    end if;
  elsif v_code not in (
    'auto','valuation','vehicle_valuation','valuation_inspection',
    'marketplace','learn','learning_driver_training'
  ) then
    raise exception 'Select one of the currently available MEI One services';
  end if;

  return new;
end;
$function$;

comment on function public.enforce_active_service_catalogue() is
'Blocks retired MEI One service types and requires an active catalogue row for database-backed requests. Home Services is permitted only when its service catalogue record is active.';
