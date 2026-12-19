-- Automatically queue a refund when a paid supplier dispatch is rejected.
-- The queue does not call Safaricom; live B2C initiation remains gated.

alter table public.marketplace_b2c_refunds
  alter column requested_by drop not null;

create or replace function public.mei_queue_marketplace_b2c_refund_on_supplier_rejection()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_order record;
  v_payment record;
  v_phone text;
begin
  if new.dispatch_status <> 'rejected'
     or old.dispatch_status = 'rejected' then
    return new;
  end if;

  select o.id, o.customer_user_id, o.total_amount, o.currency, o.payment_status, o.order_number
    into v_order
    from public.marketplace_orders o
   where o.id = new.order_id;

  if not found or v_order.payment_status <> 'paid' or upper(v_order.currency) <> 'KES' then
    return new;
  end if;

  select p.id, p.amount, p.currency, p.mpesa_phone
    into v_payment
    from public.payments p
   where p.marketplace_order_id = v_order.id
     and p.payment_method = 'mpesa'
     and p.payment_status = 'paid'
   order by p.created_at desc
   limit 1;

  if not found then
    update public.marketplace_supplier_order_dispatches
       set last_error = 'Supplier rejection recorded; no paid M-Pesa transaction found for automatic refund queue.',
           updated_at = now()
     where id = new.id;
    return new;
  end if;

  v_phone := regexp_replace(coalesce(v_payment.mpesa_phone, ''), '[^0-9]', '', 'g');
  if v_phone ~ '^0[17][0-9]{8}$' then
    v_phone := '254' || substr(v_phone, 2);
  elsif v_phone ~ '^[17][0-9]{8}$' then
    v_phone := '254' || v_phone;
  end if;

  if v_phone !~ '^254[17][0-9]{8}$'
     or round(v_payment.amount, 2) <> round(v_order.total_amount, 2)
     or upper(v_payment.currency) <> 'KES' then
    update public.marketplace_supplier_order_dispatches
       set last_error = 'Supplier rejection recorded; payment recipient or amount needs manual refund review.',
           updated_at = now()
     where id = new.id;
    return new;
  end if;

  begin
    insert into public.marketplace_b2c_refunds (
      payment_id, order_id, customer_user_id, requested_by,
      amount, currency, recipient_phone, reason,
      status, idempotency_key, originator_conversation_id
    ) values (
      v_payment.id, v_order.id, v_order.customer_user_id, auth.uid(),
      v_payment.amount, 'KES', v_phone,
      left('Supplier dispatch rejected for order ' || coalesce(v_order.order_number, v_order.id::text), 500),
      'pending', gen_random_uuid(), gen_random_uuid()::text
    );
  exception when unique_violation then
    -- A refund has already been queued for this payment; never create a second payout.
    null;
  end;

  return new;
end;
$function$;

drop trigger if exists marketplace_supplier_rejection_queues_refund
  on public.marketplace_supplier_order_dispatches;

create trigger marketplace_supplier_rejection_queues_refund
after update of dispatch_status on public.marketplace_supplier_order_dispatches
for each row
when (new.dispatch_status = 'rejected')
execute function public.mei_queue_marketplace_b2c_refund_on_supplier_rejection();

revoke all on function public.mei_queue_marketplace_b2c_refund_on_supplier_rejection()
  from public, anon, authenticated;
grant execute on function public.mei_queue_marketplace_b2c_refund_on_supplier_rejection()
  to service_role;
