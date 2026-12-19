-- Replace the public provider directory's SECURITY DEFINER bypass with
-- explicit, narrowly-scoped RLS visibility for approved provider profiles/categories.
grant select (id, type, status, business_name, full_name, phone, location, description, rating, is_verified)
on public.partners to anon;

drop policy if exists "Public view approved service providers" on public.partners;
create policy "Public view approved service providers"
on public.partners for select to anon, authenticated
using (status = 'approved' and type = 'service_provider');

drop policy if exists "Public view approved provider subservices" on public.partner_subservices;
create policy "Public view approved provider subservices"
on public.partner_subservices for select to anon, authenticated
using (
  status = 'approved'
  and exists (
    select 1
    from public.partners p
    where p.id = partner_subservices.partner_id
      and p.status = 'approved'
      and p.type = 'service_provider'
  )
);

drop policy if exists "Provider subservices owner read" on public.partner_subservices;
create policy "Provider subservices owner read"
on public.partner_subservices for select to authenticated
using (
  exists (
    select 1 from public.partners p
    where p.id = partner_subservices.partner_id
      and p.user_id = (select auth.uid())
  )
  or public.is_mei_admin()
);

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
security invoker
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
    on ss.id = ps.subservice_id and ss.provider_registration_enabled = true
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

revoke all on function public.list_public_providers(text,text,text) from public;
grant execute on function public.list_public_providers(text,text,text) to anon, authenticated;