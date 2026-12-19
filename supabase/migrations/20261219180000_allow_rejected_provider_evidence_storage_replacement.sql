-- Permit an applicant to replace only the exact rejected provider evidence item.
-- The verification bucket remains private; ownership, application, subservice and
-- document type are all checked against the existing rejected metadata row.
drop policy if exists "provider evidence upload own application" on storage.objects;

create policy "provider evidence upload own application"
on storage.objects
for insert
to authenticated
with check (
  bucket_id = 'provider-verification'
  and cardinality(storage.foldername(name)) = 3
  and (storage.foldername(name))[1] = (select auth.uid())::text
  and exists (
    select 1
      from public.partner_applications a
     where a.id::text = (storage.foldername(name))[2]
       and a.user_id = (select auth.uid())
       and (
         a.status in ('new', 'docs_requested')
         or exists (
           select 1
             from public.provider_application_documents d
            where d.application_id = a.id
              and d.subservice_id::text = (storage.foldername(name))[3]
              and d.document_type = split_part(split_part(name, '/', 4), '-', 1)
              and d.review_status = 'rejected'
         )
       )
  )
);
