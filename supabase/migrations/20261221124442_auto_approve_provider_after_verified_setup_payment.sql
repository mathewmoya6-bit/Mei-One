-- Automatically provision the provider profile after a Safaricom-verified setup payment.
-- The provider account is approved, but each requested service category remains pending
-- until its required evidence has been reviewed and the category is separately approved.

create or replace function public.finalize_provider_setup_payment(
 p_checkout_request_id text,
 p_receipt text,
 p_verified_amount numeric,
 p_merchant_request_id text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
 v_payment public.provider_setup_payments%rowtype;
 v_app public.partner_applications%rowtype;
 v_partner_id uuid;
 v_category_count integer;
begin
 if p_checkout_request_id is null or length(trim(p_checkout_request_id)) < 5 then
   raise exception 'Invalid checkout request reference';
 end if;
 if p_receipt is null or p_receipt !~ '^[A-Z0-9]{6,20}$' then
   raise exception 'Invalid M-Pesa receipt';
 end if;
 if p_verified_amount is null or p_verified_amount <= 0 then
   raise exception 'Invalid verified payment amount';
 end if;

 select * into v_payment
 from public.provider_setup_payments
 where checkout_request_id = p_checkout_request_id
 for update;
 if not found then raise exception 'Provider setup payment not found'; end if;

 if v_payment.merchant_request_id is null
    or p_merchant_request_id is null
    or v_payment.merchant_request_id <> p_merchant_request_id then
   raise exception 'Merchant request ID mismatch';
 end if;

 if v_payment.payment_status = 'paid' then
   if v_payment.mpesa_receipt_number is distinct from p_receipt
      or v_payment.amount <> p_verified_amount then
     raise exception 'Payment already finalized with different receipt or amount';
   end if;
 elsif v_payment.payment_status not in ('processing','pending') then
   raise exception 'Payment is not eligible for finalization';
 end if;

 if v_payment.currency <> 'KES' or v_payment.amount <> p_verified_amount then
   raise exception 'Verified payment amount or currency mismatch';
 end if;

 if exists (
   select 1 from public.provider_setup_payments p
   where p.mpesa_receipt_number = p_receipt and p.id <> v_payment.id
 ) then
   raise exception 'M-Pesa receipt has already been used';
 end if;

 select * into v_app
 from public.partner_applications
 where id = v_payment.application_id
 for update;
 if not found
    or v_app.user_id is distinct from v_payment.user_id
    or v_app.partner_type <> 'service_provider'
    or v_app.provider_setup_fee_amount <> v_payment.amount
    or v_app.provider_setup_fee_currency <> 'KES'
    or v_app.provider_package_code <> v_payment.package_code
    or v_app.status not in ('awaiting_setup_payment','approved') then
   raise exception 'Provider application and payment do not match or are not eligible for automatic approval';
 end if;

 select count(*) into v_category_count
 from public.partner_application_subservices
 where application_id = v_app.id;
 if v_category_count = 0 then
   raise exception 'Provider application has no selected service categories';
 end if;

 if exists (
   select 1 from public.partners p
   where p.user_id = v_app.user_id
     and p.type <> 'service_provider'
 ) then
   raise exception 'This account already has a different provider profile; manual support review is required';
 end if;

 if v_payment.payment_status <> 'paid' then
   update public.provider_setup_payments
   set payment_status = 'paid',
       mpesa_receipt_number = p_receipt,
       result_code = '0',
       result_description = 'Safaricom STK Query confirmed successful payment',
       paid_at = coalesce(paid_at, now()),
       reconciled_at = now(),
       updated_at = now()
   where id = v_payment.id;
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

 insert into public.partner_subservices
   (partner_id,application_id,subservice_id,status)
 select v_partner_id,v_app.id,pas.subservice_id,'pending'
 from public.partner_application_subservices pas
 where pas.application_id = v_app.id
 on conflict (partner_id,subservice_id) do update set
   application_id = excluded.application_id,
   status = case when public.partner_subservices.status = 'approved'
                 then public.partner_subservices.status else 'pending' end;

 update public.partner_applications
 set status = 'approved',
     provider_setup_payment_status = 'paid',
     review_notes = 'Automatically approved after Safaricom-verified setup payment. Selected service categories remain pending until required evidence is reviewed and approved.',
     reviewed_at = coalesce(reviewed_at,now()),
     updated_at = now()
 where id = v_app.id;

 return jsonb_build_object(
   'success',true,
   'code',case when v_app.status = 'approved' then 'ALREADY_APPROVED' else 'PAYMENT_FINALIZED_AND_PROVIDER_APPROVED' end,
   'payment_id',v_payment.id,
   'partner_id',v_partner_id,
   'application_status','approved',
   'payment_status','paid',
   'categories_submitted',v_category_count,
   'category_approval_required',true
 );
end;
$function$;

revoke all on function public.finalize_provider_setup_payment(text,text,numeric,text)
 from public, anon, authenticated;
grant execute on function public.finalize_provider_setup_payment(text,text,numeric,text)
 to service_role;
