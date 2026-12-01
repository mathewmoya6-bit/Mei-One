-- MEI One provider workflow compatibility and security corrections
-- Project: tsvejnzxrxrrecgquxbq
-- This script records the compatibility fixes applied after the unified provider
-- schema was created. It is safe to re-run.

begin;

-- The existing legacy partner tables had restrictive CHECK constraints which
-- did not yet recognise the new unified service_provider workflow.
alter table public.partner_applications
  drop constraint if exists partner_applications_partner_type_check;
alter table public.partner_applications
  add constraint partner_applications_partner_type_check
  check (partner_type = any (
    array['driver','towing','roadside','garage','seller','home','service_provider']::text[]
  ));

alter table public.partners
  drop constraint if exists partners_type_check;
alter table public.partners
  add constraint partners_type_check
  check (type = any (
    array['driver','towing','roadside','garage','marketplace','home','valuation_officer','service_provider']::text[]
  ));

alter table public.partners
  drop constraint if exists partners_status_check;
alter table public.partners
  add constraint partners_status_check
  check (status = any (
    array['pending','approved','rejected','suspended']::text[]
  ));

-- Applicant evidence may be added while an application is new or when an
-- administrator has explicitly requested additional documents.
drop policy if exists "provider documents insert own"
  on public.provider_application_documents;
create policy "provider documents insert own"
on public.provider_application_documents
for insert to authenticated
with check (
  exists (
    select 1 from public.partner_applications a
    where a.id = provider_application_documents.application_id
      and a.user_id = (select auth.uid())
      and a.status in ('new','docs_requested')
  )
  and storage_bucket = 'provider-verification'
  and storage_path like ((select auth.uid())::text || '/' || application_id::text || '/%')
  and review_status = 'pending'
  and reviewed_by is null
  and reviewed_at is null
  and (
    subservice_id is null
    or exists (
      select 1 from public.partner_application_subservices pas
      where pas.application_id = provider_application_documents.application_id
        and pas.subservice_id = provider_application_documents.subservice_id
    )
  )
  and exists (
    select 1 from storage.objects o
    where o.bucket_id = 'provider-verification'
      and o.name = provider_application_documents.storage_path
  )
);

drop policy if exists "provider evidence upload own application"
  on storage.objects;
create policy "provider evidence upload own application"
on storage.objects
for insert to authenticated
with check (
  bucket_id = 'provider-verification'
  and (storage.foldername(name))[1] = (select auth.uid())::text
  and exists (
    select 1 from public.partner_applications a
    where a.id::text = (storage.foldername(objects.name))[2]
      and a.user_id = (select auth.uid())
      and a.status in ('new','docs_requested')
  )
);

-- Approval creates a service-provider profile and pending category assignments.
-- Individual categories remain private until their own evidence is approved.
create or replace function public.admin_review_provider_application(
  p_application_id uuid,
  p_decision text,
  p_review_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_app public.partner_applications%rowtype;
  v_partner_id uuid;
  v_category_count integer;
begin
  if auth.uid() is null or not exists (
    select 1 from public.admin_users a
    where a.user_id = auth.uid()
      and a.is_active = true
      and upper(a.role) in ('ADMIN','SUPERADMIN','SUPER_ADMIN')
  ) then
    raise exception 'Administrator access required';
  end if;

  if p_decision not in ('approved','rejected','docs_requested','reviewing') then
    raise exception 'Invalid provider application decision';
  end if;

  select * into v_app
  from public.partner_applications
  where id = p_application_id
  for update;

  if not found then raise exception 'Provider application not found'; end if;
  if v_app.partner_type <> 'service_provider' then
    raise exception 'This RPC only reviews the unified service-provider application';
  end if;
  if v_app.status in ('approved','rejected') then
    raise exception 'This provider application has already received a final decision';
  end if;

  select count(*) into v_category_count
  from public.partner_application_subservices
  where application_id = v_app.id;
  if v_category_count = 0 then
    raise exception 'The application has no selected service categories';
  end if;

  if p_decision = 'approved' then
    if v_app.user_id is null then
      raise exception 'Applicant must have a signed-in MEI One account';
    end if;

    if exists (
      select 1 from public.partners p
      where p.user_id = v_app.user_id
        and p.type <> 'service_provider'
    ) then
      raise exception 'This MEI One account already has a different provider profile. Contact MEI One support before approval.';
    end if;

    insert into public.partners
      (user_id,type,business_name,full_name,email,phone,status,location,description,is_verified,is_online)
    values
      (v_app.user_id,'service_provider',v_app.business_name,v_app.full_name,v_app.email,
       v_app.phone,'approved',v_app.location,v_app.details,false,false)
    on conflict (user_id) do update set
      type = 'service_provider',
      business_name = excluded.business_name,
      full_name = excluded.full_name,
      email = excluded.email,
      phone = excluded.phone,
      status = 'approved',
      location = excluded.location,
      description = excluded.description,
      status_reason = null,
      updated_at = now()
    returning id into v_partner_id;

    insert into public.partner_subservices (partner_id,application_id,subservice_id,status)
    select v_partner_id, v_app.id, pas.subservice_id, 'pending'
    from public.partner_application_subservices pas
    where pas.application_id = v_app.id
    on conflict (partner_id,subservice_id) do update set
      application_id = excluded.application_id,
      status = case when public.partner_subservices.status = 'approved'
                    then public.partner_subservices.status else 'pending' end;

    update public.partner_applications
    set status = 'approved',
        review_notes = nullif(left(coalesce(p_review_notes,''),2000),''),
        reviewed_by = auth.uid(),
        reviewed_at = now(),
        updated_at = now()
    where id = v_app.id;

    return jsonb_build_object(
      'success',true,
      'application_status','approved',
      'partner_id',v_partner_id,
      'categories_submitted',v_category_count,
      'category_approval_required',true
    );
  end if;

  update public.partner_applications
  set status = p_decision,
      review_notes = nullif(left(coalesce(p_review_notes,''),2000),''),
      reviewed_by = auth.uid(),
      reviewed_at = now(),
      updated_at = now()
  where id = v_app.id;

  return jsonb_build_object('success',true,'application_status',p_decision);
end;
$function$;

revoke execute on function public.admin_review_provider_application(uuid,text,text)
  from public, anon;
grant execute on function public.admin_review_provider_application(uuid,text,text)
  to authenticated;

commit;

-- Verify the final allowed values and the key applicant evidence policies.
select conrelid::regclass as table_name, conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid in ('public.partner_applications'::regclass,'public.partners'::regclass)
  and conname in ('partner_applications_partner_type_check','partners_type_check','partners_status_check')
order by table_name, conname;

select schemaname, tablename, policyname, cmd
from pg_policies
where (schemaname='public' and tablename='provider_application_documents'
       and policyname='provider documents insert own')
   or (schemaname='storage' and tablename='objects'
       and policyname='provider evidence upload own application')
order by schemaname, tablename, policyname;
