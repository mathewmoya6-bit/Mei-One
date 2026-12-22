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
