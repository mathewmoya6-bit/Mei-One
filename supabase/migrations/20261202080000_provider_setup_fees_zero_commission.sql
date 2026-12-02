-- MEI One: provider one-off setup fees and zero service commission.
-- Staged migration: do not apply to production until payment Edge Functions and tests are ready.

begin;

create table if not exists public.provider_setup_packages (
  code text primary key,
  name text not null,
  amount_kes numeric(12,2) not null check (amount_kes >= 0),
  description text not null,
  is_active boolean not null default true,
  display_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint provider_setup_packages_code_check check (code in ('BASIC','PROFESSIONAL','BUSINESS'))
);

insert into public.provider_setup_packages (code,name,amount_kes,description,display_order)
values
 ('BASIC','Basic',100,'Profile setup, one category listing and standard directory visibility.',1),
 ('PROFESSIONAL','Professional',1500,'Profile setup, verification processing, document assistance and directory listing.',2),
 ('BUSINESS','Business',2500,'Business profile, multiple service categories, team details and assisted onboarding.',3)
on conflict (code) do update set
 name=excluded.name,
 amount_kes=excluded.amount_kes,
 description=excluded.description,
 display_order=excluded.display_order,
 updated_at=now();

alter table public.provider_setup_packages enable row level security;
revoke all on public.provider_setup_packages from anon, authenticated;
grant select on public.provider_setup_packages to anon, authenticated;
drop policy if exists provider_setup_packages_public_read on public.provider_setup_packages;
create policy provider_setup_packages_public_read
 on public.provider_setup_packages for select
 to anon, authenticated using (is_active = true);

alter table public.partner_applications
 add column if not exists provider_package_code text,
 add column if not exists provider_setup_fee_amount numeric(12,2),
 add column if not exists provider_setup_fee_currency text,
 add column if not exists provider_setup_payment_status text not null default 'not_required';

alter table public.partner_applications
 drop constraint if exists partner_applications_status_check;
alter table public.partner_applications
 add constraint partner_applications_status_check
 check (status in ('new','reviewing','docs_requested','awaiting_setup_payment','approved','rejected'));

alter table public.partner_applications
 drop constraint if exists partner_applications_provider_package_code_fkey;
alter table public.partner_applications
 add constraint partner_applications_provider_package_code_fkey
 foreign key (provider_package_code) references public.provider_setup_packages(code);
alter table public.partner_applications
 drop constraint if exists partner_applications_setup_payment_status_check;
alter table public.partner_applications
 add constraint partner_applications_setup_payment_status_check
 check (provider_setup_payment_status in ('not_required','awaiting_review','awaiting_payment','pending','paid','failed','refund_review'));

create or replace function public.snapshot_provider_setup_package()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare v_package public.provider_setup_packages%rowtype;
begin
  if new.partner_type <> 'service_provider' then
    return new;
  end if;
  if new.provider_package_code is null then
    raise exception 'Choose a provider setup package before submitting the application';
  end if;
  if tg_op = 'INSERT' or new.provider_package_code is distinct from old.provider_package_code then
    select * into v_package
    from public.provider_setup_packages
    where code = new.provider_package_code and is_active = true;
    if not found then raise exception 'Selected provider setup package is unavailable'; end if;
    new.provider_setup_fee_amount := v_package.amount_kes;
    new.provider_setup_fee_currency := 'KES';
    new.provider_setup_payment_status := 'awaiting_review';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_snapshot_provider_setup_package on public.partner_applications;
create trigger trg_snapshot_provider_setup_package
 before insert or update of provider_package_code on public.partner_applications
 for each row execute function public.snapshot_provider_setup_package();

create or replace function public.guard_provider_setup_application_updates()
returns trigger
language plpgsql
security definer
set search_path = ''
as $
begin
 if tg_op='UPDATE' then
   if new.provider_package_code is distinct from old.provider_package_code then
     if old.status not in ('new','reviewing','docs_requested') then
       raise exception 'Provider setup package cannot be changed after preliminary review';
     end if;
   elsif new.provider_setup_fee_amount is distinct from old.provider_setup_fee_amount
      or new.provider_setup_fee_currency is distinct from old.provider_setup_fee_currency then
     raise exception 'Provider setup fee snapshot cannot be edited directly';
   end if;

   if new.status='awaiting_setup_payment' and old.status is distinct from new.status
      and not exists (
        select 1 from public.admin_users a
        where a.user_id=auth.uid() and a.is_active=true
          and upper(a.role) in ('ADMIN','SUPER_ADMIN','SUPERADMIN','OPERATIONS')
      ) then
     raise exception 'Only an authorised administrator can preliminarily approve a provider application';
   end if;

   if new.provider_setup_payment_status='awaiting_payment'
      and old.provider_setup_payment_status is distinct from new.provider_setup_payment_status
      and not exists (
        select 1 from public.admin_users a
        where a.user_id=auth.uid() and a.is_active=true
          and upper(a.role) in ('ADMIN','SUPER_ADMIN','SUPERADMIN','OPERATIONS')
      ) then
     raise exception 'Only an authorised administrator can request provider setup payment';
   end if;

   if new.provider_setup_payment_status='pending'
      and old.provider_setup_payment_status is distinct from new.provider_setup_payment_status
      and not exists (
        select 1 from public.provider_setup_payments p
        where p.application_id=new.id and p.user_id=new.user_id
          and p.payment_status='processing'
          and p.amount=new.provider_setup_fee_amount
          and p.package_code=new.provider_package_code
      ) then
     raise exception 'A matching active provider setup payment is required';
   end if;

   if new.provider_setup_payment_status='failed'
      and old.provider_setup_payment_status is distinct from new.provider_setup_payment_status
      and not exists (
        select 1 from public.provider_setup_payments p
        where p.application_id=new.id and p.user_id=new.user_id
          and p.payment_status='failed'
          and p.amount=new.provider_setup_fee_amount
          and p.package_code=new.provider_package_code
      ) then
     raise exception 'A matching failed provider setup payment is required';
   end if;

   if new.provider_setup_payment_status='paid'
      and old.provider_setup_payment_status is distinct from new.provider_setup_payment_status
      and not exists (
        select 1 from public.provider_setup_payments p
        where p.application_id=new.id and p.user_id=new.user_id
          and p.payment_status='paid'
          and p.amount=new.provider_setup_fee_amount
          and p.package_code=new.provider_package_code
      ) then
     raise exception 'A verified provider setup payment is required';
   end if;
 end if;
 return new;
end;
$;

drop trigger if exists trg_guard_provider_setup_application_updates on public.partner_applications;
create trigger trg_guard_provider_setup_application_updates
 before update on public.partner_applications
 for each row execute function public.guard_provider_setup_application_updates();

create table if not exists public.provider_setup_payments (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.partner_applications(id) on delete restrict,
  user_id uuid not null references auth.users(id) on delete restrict,
  package_code text not null references public.provider_setup_packages(code),
  amount numeric(12,2) not null check (amount > 0),
  currency text not null default 'KES' check (currency = 'KES'),
  payment_status text not null default 'pending'
    check (payment_status in ('pending','processing','paid','failed','cancelled','refund_review','refunded')),
  phone_number text,
  account_reference text not null unique,
  checkout_request_id text unique,
  merchant_request_id text,
  mpesa_receipt_number text unique,
  result_code text,
  result_description text,
  callback_payload jsonb,
  initiated_at timestamptz,
  paid_at timestamptz,
  reconciled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists provider_setup_payments_application_idx
 on public.provider_setup_payments(application_id,created_at desc);
create index if not exists provider_setup_payments_user_idx
 on public.provider_setup_payments(user_id,created_at desc);

create unique index if not exists provider_setup_payments_one_active_per_application
 on public.provider_setup_payments(application_id)
 where payment_status in ('pending','processing');

alter table public.provider_setup_payments enable row level security;
revoke all on public.provider_setup_payments from anon, authenticated;
grant select on public.provider_setup_payments to authenticated;

drop policy if exists provider_setup_payments_owner_read on public.provider_setup_payments;
create policy provider_setup_payments_owner_read
 on public.provider_setup_payments for select
 to authenticated using (user_id = (select auth.uid()));

drop policy if exists provider_setup_payments_admin_read on public.provider_setup_payments;
create policy provider_setup_payments_admin_read
 on public.provider_setup_payments for select
 to authenticated using (
   exists (
     select 1 from public.admin_users a
     where a.user_id = (select auth.uid())
       and a.is_active = true
       and upper(a.role) in ('ADMIN','SUPER_ADMIN','SUPERADMIN','FINANCE','OPERATIONS')
   )
 );

create or replace function public.admin_preapprove_provider_application(
 p_application_id uuid,
 p_review_notes text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_app public.partner_applications%rowtype;
begin
 if auth.uid() is null or not exists (
   select 1 from public.admin_users a
   where a.user_id=auth.uid() and a.is_active=true
     and upper(a.role) in ('ADMIN','SUPER_ADMIN','SUPERADMIN','OPERATIONS')
 ) then raise exception 'Administrator access required'; end if;

 select * into v_app from public.partner_applications
 where id=p_application_id for update;
 if not found then raise exception 'Provider application not found'; end if;
 if v_app.partner_type <> 'service_provider' then raise exception 'Not a service-provider application'; end if;
 if v_app.status not in ('new','reviewing','docs_requested') then
   raise exception 'Application is not eligible for preliminary approval';
 end if;
 if v_app.user_id is null then raise exception 'Applicant must have a signed-in MEI One account'; end if;
 if v_app.provider_package_code is null or v_app.provider_setup_fee_amount is null then
   raise exception 'Provider setup package is missing';
 end if;
 if not exists (select 1 from public.partner_application_subservices s where s.application_id=v_app.id) then
   raise exception 'Application has no selected service categories';
 end if;

 update public.partner_applications
 set status='awaiting_setup_payment',
     provider_setup_payment_status='awaiting_payment',
     review_notes=nullif(left(coalesce(p_review_notes,''),2000),''),
     reviewed_by=auth.uid(), reviewed_at=now(), updated_at=now()
 where id=v_app.id;

 return jsonb_build_object(
   'success',true,
   'application_status','awaiting_setup_payment',
   'package_code',v_app.provider_package_code,
   'setup_fee_amount',v_app.provider_setup_fee_amount,
   'currency','KES'
 );
end;
$$;

revoke all on function public.admin_preapprove_provider_application(uuid,text) from public, anon;
grant execute on function public.admin_preapprove_provider_application(uuid,text) to authenticated;

create or replace function public.guard_provider_activation_payment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
 if new.partner_type='service_provider'
    and new.status='approved'
    and (new.provider_package_code is null or not exists (
      select 1 from public.provider_setup_payments p
      where p.application_id=new.id
        and p.user_id=new.user_id
        and p.payment_status='paid'
        and p.amount=new.provider_setup_fee_amount
        and p.package_code=new.provider_package_code
    )) then
   raise exception 'Verified provider setup payment is required before final provider approval';
 end if;
 return new;
end;
$$;

drop trigger if exists trg_guard_provider_activation_payment on public.partner_applications;
create trigger trg_guard_provider_activation_payment
 before update of status on public.partner_applications
 for each row execute function public.guard_provider_activation_payment();

-- Commission is retired for provider service transactions. A trigger protects
-- this invariant even when legacy admin RPCs still pass a commission argument.
create or replace function public.force_zero_service_commission()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
 new.commission_pct := 0;
 return new;
end;
$$;

drop trigger if exists trg_force_zero_service_commission on public.services;
drop trigger if exists aaa_force_zero_service_commission on public.services;
create trigger aaa_force_zero_service_commission
 before insert or update of commission_pct on public.services
 for each row execute function public.force_zero_service_commission();

alter table public.services alter column commission_pct set default 0;
update public.services set commission_pct=0 where commission_pct <> 0;
alter table public.service_request_financials
 alter column platform_commission_rate set default 0;

-- All new/calculated financial records use 0% service commission.
-- Already-finalized records are not rewritten by this trigger.
create or replace function public.enforce_zero_service_financial_commission()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
 if tg_op='UPDATE' and old.financial_status not in ('DRAFT','CALCULATED') then
   return new;
 end if;
 new.platform_commission_rate := 0;
 new.platform_commission_amount := 0;
 new.provider_gross_earnings := new.customer_total;
 new.provider_net_payout := new.customer_total - coalesce(new.processing_fee_amount,0);
 new.calculation_snapshot := jsonb_set(
   jsonb_set(
     jsonb_set(
       coalesce(new.calculation_snapshot,'{}'::jsonb),
       '{commission_rate}','0'::jsonb,true
     ),
     '{totals,platform_commission}','0'::jsonb,true
   ),
   '{formulas,platform_commission}',
   to_jsonb('0.00 (service commission retired)'::text),true
 );
 new.calculation_snapshot := jsonb_set(
   new.calculation_snapshot,
   '{totals,provider_gross_earnings}',
   to_jsonb(new.customer_total),true
 );
 new.calculation_snapshot := jsonb_set(
   new.calculation_snapshot,
   '{totals,provider_net_payout_before_actual_processing_fees}',
   to_jsonb(new.customer_total),true
 );
 return new;
end;
$$;

drop trigger if exists trg_enforce_zero_service_financial_commission on public.service_request_financials;
create trigger trg_enforce_zero_service_financial_commission
 before insert or update on public.service_request_financials
 for each row execute function public.enforce_zero_service_financial_commission();

 
-- Atomic finalization: only service-role callback code may execute this RPC.
create or replace function public.finalize_provider_setup_payment(
 p_checkout_request_id text,
 p_receipt text,
 p_verified_amount numeric,
 p_merchant_request_id text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $
declare v_payment public.provider_setup_payments%rowtype;
begin
 if p_checkout_request_id is null or length(trim(p_checkout_request_id))<5 then
   raise exception 'Invalid checkout request reference';
 end if;
 if p_receipt is null or p_receipt !~ '^[A-Z0-9]{6,20}
 then
   raise exception 'Invalid M-Pesa receipt';
 end if;
 if p_verified_amount is null or p_verified_amount<=0 then
   raise exception 'Invalid verified payment amount';
 end if;

 select * into v_payment
 from public.provider_setup_payments
 where checkout_request_id=p_checkout_request_id
 for update;
 if not found then raise exception 'Provider setup payment not found'; end if;

 if v_payment.payment_status='paid' then
   if v_payment.mpesa_receipt_number=p_receipt and v_payment.amount=p_verified_amount then
     return jsonb_build_object('success',true,'code','ALREADY_FINALIZED','payment_id',v_payment.id);
   end if;
   raise exception 'Payment already finalized with different receipt or amount';
 end if;

 if v_payment.payment_status not in ('processing','pending') then
   raise exception 'Payment is not eligible for finalization';
 end if;
 if v_payment.currency<>'KES' or v_payment.amount<>p_verified_amount then
   raise exception 'Verified payment amount or currency mismatch';
 end if;
 if exists(select 1 from public.provider_setup_payments p
           where p.mpesa_receipt_number=p_receipt and p.id<>v_payment.id) then
   raise exception 'M-Pesa receipt has already been used';
 end if;
 if not exists (
   select 1 from public.partner_applications a
   where a.id=v_payment.application_id
     and a.user_id=v_payment.user_id
     and a.status='awaiting_setup_payment'
     and a.provider_setup_fee_amount=v_payment.amount
     and a.provider_package_code=v_payment.package_code
 ) then
   raise exception 'Provider application and payment do not match';
 end if;

 update public.provider_setup_payments
 set payment_status='paid',
     mpesa_receipt_number=p_receipt,
     merchant_request_id=coalesce(nullif(p_merchant_request_id,''),merchant_request_id),
     result_code='0',
     result_description='Safaricom STK Query confirmed successful payment',
     paid_at=now(),reconciled_at=now(),updated_at=now()
 where id=v_payment.id;

 update public.partner_applications
 set provider_setup_payment_status='paid',updated_at=now()
 where id=v_payment.application_id;

 return jsonb_build_object('success',true,'code','PAYMENT_FINALIZED','payment_id',v_payment.id);
end;
$;

revoke all on function public.finalize_provider_setup_payment(text,text,numeric,text) from public,anon,authenticated;
grant execute on function public.finalize_provider_setup_payment(text,text,numeric,text) to service_role;

commit;
