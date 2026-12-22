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
