
-- A unified provider account needs a matching location/availability row for the
-- provider dashboard. Keep that row synchronised without exposing a public insert.
create unique index if not exists provider_profiles_user_id_uidx
  on public.provider_profiles(user_id);

create or replace function public.sync_provider_location_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid;
  v_partner_id uuid;
begin
  if tg_table_name = 'partners' then
    if tg_op = 'DELETE' then
      update public.provider_profiles
         set is_active = false, is_online = false
       where user_id = old.user_id;
      return old;
    end if;

    if new.type = 'service_provider' then
      insert into public.provider_profiles
        (user_id, display_name, phone, service_codes, is_online, is_active)
      values
        (new.user_id, coalesce(new.business_name, new.full_name), new.phone,
         '{}'::text[], false, new.status = 'approved')
      on conflict (user_id) do update set
        display_name = excluded.display_name,
        phone = excluded.phone,
        is_active = excluded.is_active,
        is_online = case when excluded.is_active then public.provider_profiles.is_online else false end;
    else
      update public.provider_profiles
         set is_active = false, is_online = false
       where user_id = new.user_id;
    end if;
    return new;
  end if;

  if tg_table_name = 'partner_subservices' then
    if tg_op = 'DELETE' then
      v_partner_id := old.partner_id;
    else
      v_partner_id := new.partner_id;
    end if;

    select p.user_id into v_user_id
      from public.partners p
     where p.id = v_partner_id and p.type = 'service_provider';

    if v_user_id is not null then
      update public.provider_profiles pp
         set service_codes = coalesce((
           select array_agg(distinct ss.subservice_code order by ss.subservice_code)
             from public.partner_subservices ps
             join public.service_subservices ss on ss.id = ps.subservice_id
            where ps.partner_id = v_partner_id and ps.status = 'approved'
         ), '{}'::text[])
       where pp.user_id = v_user_id;
    end if;

    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$function$;

drop trigger if exists trg_sync_provider_location_profile on public.partners;
create trigger trg_sync_provider_location_profile
after insert or update of type, status, business_name, full_name, phone or delete
on public.partners
for each row execute function public.sync_provider_location_profile();

drop trigger if exists trg_sync_provider_location_services on public.partner_subservices;
create trigger trg_sync_provider_location_services
after insert or update of status, subservice_id or delete
on public.partner_subservices
for each row execute function public.sync_provider_location_profile();

revoke all on function public.sync_provider_location_profile() from public, anon, authenticated;
