-- Marketplace B2C refund ledger and atomic finalization.
-- Live B2C execution remains disabled until Safaricom grants production permissions.

create table if not exists public.marketplace_b2c_refunds (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid not null references public.payments(id) on delete restrict,
  order_id uuid not null references public.marketplace_orders(id) on delete restrict,
  customer_user_id uuid not null references auth.users(id) on delete restrict,
  requested_by uuid not null references auth.users(id) on delete restrict,
  amount numeric(12,2) not null check (amount > 0),
  currency text not null default 'KES' check (currency = 'KES'),
  recipient_phone text not null check (recipient_phone ~ '^254[17][0-9]{8}$'),
  reason text not null check (char_length(reason) between 2 and 500),
  status text not null default 'pending'
    check (status in ('pending','submitting','submitted','succeeded','failed','timeout_unknown','manual_review')),
  idempotency_key uuid not null default gen_random_uuid() unique,
  originator_conversation_id text not null unique,
  conversation_id text,
  transaction_id text unique,
  request_payload jsonb not null default '{}'::jsonb,
  response_payload jsonb not null default '{}'::jsonb,
  result_payload jsonb not null default '{}'::jsonb,
  timeout_payload jsonb not null default '{}'::jsonb,
  last_error text,
  submitted_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint marketplace_b2c_refunds_one_per_payment unique(payment_id)
);

create index if not exists marketplace_b2c_refunds_order_idx
  on public.marketplace_b2c_refunds(order_id, created_at desc);
create index if not exists marketplace_b2c_refunds_status_idx
  on public.marketplace_b2c_refunds(status, updated_at);

alter table public.marketplace_b2c_refunds enable row level security;
revoke all on public.marketplace_b2c_refunds from public, anon, authenticated;
grant all on public.marketplace_b2c_refunds to service_role;

create or replace function public.mei_finalize_marketplace_b2c_refund(
  p_refund_id uuid,
  p_originator_conversation_id text,
  p_result_code text,
  p_transaction_id text,
  p_amount numeric,
  p_receiver_phone text,
  p_payload jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_refund public.marketplace_b2c_refunds%rowtype;
  v_payment_status text;
  v_normalized_phone text;
begin
  select * into v_refund
  from public.marketplace_b2c_refunds
  where id = p_refund_id
    and originator_conversation_id = p_originator_conversation_id
  for update;

  if not found then
    return jsonb_build_object('success', false, 'code', 'REFUND_NOT_FOUND');
  end if;

  if v_refund.status = 'succeeded' then
    return jsonb_build_object('success', true, 'idempotent', true, 'status', 'succeeded');
  end if;

  if v_refund.status not in ('submitting','submitted','timeout_unknown','manual_review') then
    return jsonb_build_object('success', false, 'code', 'REFUND_NOT_AWAITING_RESULT', 'status', v_refund.status);
  end if;

  if coalesce(p_result_code, '') <> '0' then
    update public.marketplace_b2c_refunds
       set status = 'failed',
           result_payload = coalesce(p_payload, '{}'::jsonb),
           last_error = left(coalesce(p_payload->>'ResultDesc', 'Safaricom reported an unsuccessful B2C result'), 1000),
           completed_at = now(),
           updated_at = now()
     where id = v_refund.id;
    return jsonb_build_object('success', true, 'status', 'failed', 'payment_unchanged', true);
  end if;

  v_normalized_phone := regexp_replace(coalesce(p_receiver_phone, ''), '[^0-9]', '', 'g');
  if p_transaction_id is null or length(trim(p_transaction_id)) < 5
     or p_amount is null or round(p_amount, 2) <> round(v_refund.amount, 2)
     or v_normalized_phone <> v_refund.recipient_phone then
    update public.marketplace_b2c_refunds
       set status = 'manual_review',
           result_payload = coalesce(p_payload, '{}'::jsonb),
           last_error = 'Successful B2C callback did not match stored amount, recipient, or receipt.',
           updated_at = now()
     where id = v_refund.id;
    return jsonb_build_object('success', false, 'code', 'CALLBACK_MISMATCH', 'status', 'manual_review');
  end if;

  select payment_status into v_payment_status
  from public.payments where id = v_refund.payment_id for update;

  if v_payment_status <> 'paid' then
    if v_payment_status = 'refunded' then
      update public.marketplace_b2c_refunds
         set status = 'succeeded', transaction_id = p_transaction_id,
             result_payload = coalesce(p_payload, '{}'::jsonb),
             completed_at = now(), updated_at = now()
       where id = v_refund.id;
      return jsonb_build_object('success', true, 'idempotent', true, 'status', 'succeeded');
    end if;
    update public.marketplace_b2c_refunds
       set status = 'manual_review',
           result_payload = coalesce(p_payload, '{}'::jsonb),
           last_error = 'Payment is not in paid state at refund finalization.',
           updated_at = now()
     where id = v_refund.id;
    return jsonb_build_object('success', false, 'code', 'PAYMENT_STATE_MISMATCH', 'status', 'manual_review');
  end if;

  update public.payments
     set payment_status = 'refunded', updated_at = now()
   where id = v_refund.payment_id and payment_status = 'paid';

  update public.marketplace_orders
     set payment_status = 'refunded', order_status = 'refunded', updated_at = now()
   where id = v_refund.order_id and payment_status = 'paid';

  update public.marketplace_checkouts
     set payment_status = 'refunded', updated_at = now()
   where id = (select checkout_id from public.payments where id = v_refund.payment_id)
     and payment_status = 'paid';

  update public.marketplace_b2c_refunds
     set status = 'succeeded',
         transaction_id = p_transaction_id,
         result_payload = coalesce(p_payload, '{}'::jsonb),
         last_error = null,
         completed_at = now(),
         updated_at = now()
   where id = v_refund.id;

  return jsonb_build_object('success', true, 'status', 'succeeded');
end;
$function$;

revoke all on function public.mei_finalize_marketplace_b2c_refund(uuid,text,text,text,numeric,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.mei_finalize_marketplace_b2c_refund(uuid,text,text,text,numeric,text,jsonb)
  to service_role;
