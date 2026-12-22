-- MEI One Home Services activation and provider matching compatibility.
-- Applied to the MEI One Supabase project on 2026-12-22.
-- Clinical and care categories remain inactive until their regulated-provider
-- onboarding and evidence review are completed.

create or replace function public.my_approved_services()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $function$
  select distinct approved.service_id
  from (
    -- Preserve compatibility with legacy provider/service assignments.
    select ps.service_id
    from public.partner_services ps
    join public.services s on s.id = ps.service_id
    where ps.partner_id = public.my_partner_id()
      and ps.status = 'approved'
      and s.is_active = true

    union

    -- New unified provider workflow: an approved subservice grants access
    -- to customer requests under its parent service.
    select ss.service_id
    from public.partner_subservices pss
    join public.service_subservices ss on ss.id = pss.subservice_id
    join public.services s on s.id = ss.service_id
    where pss.partner_id = public.my_partner_id()
      and pss.status = 'approved'
      and ss.is_active = true
      and s.is_active = true
  ) approved;
$function$;

-- Keep provider dispatch codes aligned with active, approved categories only.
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
        is_online = case when excluded.is_active
                         then public.provider_profiles.is_online else false end;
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
             join public.services s on s.id = ss.service_id
            where ps.partner_id = v_partner_id
              and ps.status = 'approved'
              and ss.is_active = true
              and s.is_active = true
         ), '{}'::text[])
       where pp.user_id = v_user_id;
    end if;

    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$function$;

-- Public provider directory: exclude inactive categories and inactive parent services.
create or replace function public.list_public_providers(
  p_service_code text default null,
  p_search text default null,
  p_location text default null
)
returns table(
  partner_id uuid,
  name text,
  business_name text,
  full_name text,
  phone text,
  location text,
  description text,
  rating numeric,
  verified boolean,
  service_codes text[],
  service_names text[]
)
language sql
stable
set search_path = ''
as $function$
  select
    p.id,
    coalesce(nullif(p.business_name,''), nullif(p.full_name,''), 'MEI One provider'),
    p.business_name,
    p.full_name,
    p.phone,
    p.location,
    p.description,
    p.rating,
    p.is_verified,
    array_agg(distinct ss.subservice_code order by ss.subservice_code),
    array_agg(distinct ss.subservice_name order by ss.subservice_name)
  from public.partners p
  join public.partner_subservices ps
    on ps.partner_id = p.id and ps.status = 'approved'
  join public.service_subservices ss
    on ss.id = ps.subservice_id
   and ss.provider_registration_enabled = true
   and ss.is_active = true
  join public.services s
    on s.id = ss.service_id and s.is_active = true
  where p.status = 'approved'
    and p.type = 'service_provider'
    and (p_service_code is null or ss.subservice_code = p_service_code)
    and (p_location is null or p.location ilike '%' || p_location || '%')
    and (
      p_search is null
      or coalesce(p.business_name,p.full_name,'') ilike '%' || p_search || '%'
      or ss.subservice_name ilike '%' || p_search || '%'
    )
  group by p.id,p.business_name,p.full_name,p.phone,p.location,p.description,p.rating,p.is_verified
  order by coalesce(p.business_name,p.full_name,'');
$function$;

-- Publish Home Services and the 25 non-clinical customer request categories.
-- Keep nursing, elderly/disability care, maternal care, physiotherapy and
-- childcare closed pending the relevant regulated-provider checks.
update public.services
set is_active = true, updated_at = now()
where service_code = 'home';

update public.service_subservices
set is_active = true,
    provider_registration_enabled = true,
    updated_at = now()
where service_id = (
  select id from public.services where service_code = 'home'
)
and subservice_code not in (
  'home_nursing',
  'elderly_care',
  'maternal_care',
  'physiotherapy',
  'childcare'
);

-- Verification:
select
  s.service_code,
  s.is_active,
  count(ss.id) filter (where ss.is_active) as active_customer_categories,
  count(ss.id) filter (where ss.provider_registration_enabled) as provider_registration_categories
from public.services s
left join public.service_subservices ss on ss.service_id = s.id
where s.service_code = 'home'
group by s.service_code, s.is_active;


-- Home requests carry the selected subservice code in request_type while
-- service remains 'home'. dispatch_request_offers matches request_type against
-- provider_profiles.service_codes, which the sync trigger maintains from
-- approved provider category assignments.

-- Prevent a provider approved for one Home Services category from reading or
-- claiming requests in a different category.
drop policy if exists mei_provider_read_requests on public.service_requests;
create policy mei_provider_read_requests
on public.service_requests
for select
to authenticated
using (
  provider_id = (select auth.uid())
  or (
    provider_id is null
    and status <> all (array['proposed'::text,'cancelled'::text])
    and service_id in (select public.my_approved_services())
    and ((requested_provider_id is null) or (requested_provider_id = public.my_partner_id()))
    and (
      service is distinct from 'home'
      or exists (
        select 1
        from public.partners p
        join public.partner_subservices ps on ps.partner_id = p.id
        join public.service_subservices ss on ss.id = ps.subservice_id
        join public.services s on s.id = ss.service_id
        where p.user_id = (select auth.uid())
          and p.type = 'service_provider'
          and ps.status = 'approved'
          and ss.is_active = true
          and ss.provider_registration_enabled = true
          and s.is_active = true
          and lower(ss.subservice_code) = lower(service_requests.request_type)
      )
    )
  )
);

drop policy if exists mei_provider_claim_update_request on public.service_requests;
create policy mei_provider_claim_update_request
on public.service_requests
for update
to authenticated
using (
  provider_id = (select auth.uid())
  or (
    provider_id is null
    and status <> all (array['proposed'::text,'cancelled'::text])
    and service_id in (select public.my_approved_services())
    and ((requested_provider_id is null) or (requested_provider_id = public.my_partner_id()))
    and (
      service is distinct from 'home'
      or exists (
        select 1
        from public.partners p
        join public.partner_subservices ps on ps.partner_id = p.id
        join public.service_subservices ss on ss.id = ps.subservice_id
        join public.services s on s.id = ss.service_id
        where p.user_id = (select auth.uid())
          and p.type = 'service_provider'
          and ps.status = 'approved'
          and ss.is_active = true
          and ss.provider_registration_enabled = true
          and s.is_active = true
          and lower(ss.subservice_code) = lower(service_requests.request_type)
      )
    )
  )
)
with check (provider_id = (select auth.uid()));
