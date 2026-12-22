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
