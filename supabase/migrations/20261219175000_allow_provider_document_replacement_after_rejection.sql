
create or replace function public.provider_document_replacement_allowed(
  p_application_id uuid,
  p_subservice_id uuid,
  p_document_type text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select exists (
    select 1
      from public.partner_applications a
     where a.id = p_application_id
       and a.user_id = auth.uid()
       and (
         a.status in ('new','docs_requested')
         or exists (
           select 1
             from public.provider_application_documents d
            where d.application_id = p_application_id
              and d.subservice_id is not distinct from p_subservice_id
              and d.document_type = p_document_type
              and d.review_status = 'rejected'
         )
       )
  );
$function$;

revoke all on function public.provider_document_replacement_allowed(uuid,uuid,text) from public, anon;
grant execute on function public.provider_document_replacement_allowed(uuid,uuid,text) to authenticated;

drop policy if exists "provider documents insert own" on public.provider_application_documents;
create policy "provider documents insert own"
on public.provider_application_documents
for insert
to authenticated
with check (
  public.provider_document_replacement_allowed(application_id,subservice_id,document_type)
  and storage_bucket = 'provider-verification'
  and storage_path like ((select auth.uid())::text || '/' || application_id::text || '/%')
  and review_status = 'pending'
  and reviewed_by is null
  and reviewed_at is null
  and (
    subservice_id is null
    or exists (
      select 1
        from public.partner_application_subservices pas
       where pas.application_id = provider_application_documents.application_id
         and pas.subservice_id = provider_application_documents.subservice_id
    )
  )
  and exists (
    select 1
      from storage.objects o
     where o.bucket_id = 'provider-verification'
       and o.name = provider_application_documents.storage_path
  )
);
