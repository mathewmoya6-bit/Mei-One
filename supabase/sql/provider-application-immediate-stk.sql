-- MEI One provider application: initiate setup payment immediately on submission.
-- The browser still inserts only the package code; the trigger snapshots the
-- active server-side package fee and makes the application eligible for STK.
-- The Render /api/providers/setup-payment endpoint sends the Daraja STK push.
-- A verified callback finalizes payment through finalize_provider_setup_payment.

create or replace function public.snapshot_provider_setup_package()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_package public.provider_setup_packages%rowtype;
begin
  if new.partner_type <> 'service_provider' then
    return new;
  end if;

  if new.provider_package_code is null then
    raise exception 'Choose a provider setup package before submitting the application';
  end if;

  if tg_op = 'INSERT' then
    select * into v_package
    from public.provider_setup_packages
    where code = new.provider_package_code and is_active = true;
    if not found then
      raise exception 'Selected provider setup package is unavailable';
    end if;

    new.provider_setup_fee_amount := v_package.amount_kes;
    new.provider_setup_fee_currency := 'KES';
    new.provider_setup_payment_status := 'awaiting_payment';
    new.status := 'awaiting_setup_payment';
  elsif new.provider_package_code is distinct from old.provider_package_code then
    select * into v_package
    from public.provider_setup_packages
    where code = new.provider_package_code and is_active = true;
    if not found then
      raise exception 'Selected provider setup package is unavailable';
    end if;

    if v_package.code = 'BASIC' and (
      select count(*) from public.partner_application_subservices s
      where s.application_id = new.id
    ) > 1 then
      raise exception 'The Basic setup package allows one service category only. Choose Professional or Business for multiple categories.';
    end if;

    new.provider_setup_fee_amount := v_package.amount_kes;
    new.provider_setup_fee_currency := 'KES';
    new.provider_setup_payment_status := 'awaiting_payment';
    new.status := 'awaiting_setup_payment';
  end if;

  return new;
end;
$function$;

-- Allow the applicant to complete or replace evidence while the immediate
-- setup payment is pending; category verification remains a separate review.
create or replace function public.provider_document_replacement_allowed(
  p_application_id uuid,
  p_subservice_id uuid,
  p_document_type text
) returns boolean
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
        a.status in ('new','docs_requested','awaiting_setup_payment')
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

-- The private Storage bucket must also permit the initial evidence upload while
-- the application is awaiting its immediate setup payment.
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
    where a.id::text = (storage.foldername(objects.name))[2]
      and a.user_id = (select auth.uid())
      and a.status in ('new','docs_requested','awaiting_setup_payment')
  )
);

-- The insert trigger moves provider applications directly to
-- awaiting_setup_payment, so applicant RLS must allow that trigger-produced
-- state while still preventing applicants from inserting arbitrary approvals.
drop policy if exists "partner_applications: signed-in applicant insert" on public.partner_applications;
create policy "partner_applications: signed-in applicant insert"
on public.partner_applications
for insert
to authenticated
with check (
  user_id = (select auth.uid())
  and (
    status = 'new'
    or (partner_type = 'service_provider' and status = 'awaiting_setup_payment')
  )
);

-- Applicants may attach their selected categories to the newly submitted
-- application while it is awaiting its immediate STK payment.
drop policy if exists "provider application categories insert own" on public.partner_application_subservices;
create policy "provider application categories insert own"
on public.partner_application_subservices
for insert
to authenticated
with check (
  exists (
    select 1 from public.partner_applications a
    where a.id = partner_application_subservices.application_id
      and a.user_id = (select auth.uid())
      and a.status in ('new','awaiting_setup_payment')
  )
  and exists (
    select 1 from public.service_subservices ss
    where ss.id = partner_application_subservices.subservice_id
      and ss.provider_registration_enabled = true
      and ss.is_active = true
  )
);

-- Existing applications submitted under the former preliminary-review flow may
-- still be in status='new' with provider_setup_payment_status='awaiting_payment'.
-- Permit these already fee-snapshotted applications to use the same verified
-- callback finalizer; the payment row, amount, currency, package and owner are
-- still checked before approval.
do $migration$
declare
  v_definition text;
  v_updated text;
begin
  v_definition := pg_get_functiondef(
    'public.finalize_provider_setup_payment(text,text,numeric,text)'::regprocedure
  );
  v_updated := replace(
    v_definition,
    'v_app.status not in (''awaiting_setup_payment'',''approved'')',
    'v_app.status not in (''new'',''awaiting_setup_payment'',''approved'')'
  );
  if v_updated = v_definition then
    raise exception 'Expected provider finalization status guard was not found';
  end if;
  execute v_updated;
end;
$migration$;
