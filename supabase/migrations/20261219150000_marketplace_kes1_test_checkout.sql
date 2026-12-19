-- Temporary KES 1 marketplace payment test. This creates a clearly labelled, no-goods order
-- only for an active SUPER_ADMIN and the existing approved MEI One admin shop.
create or replace function public.mei_create_marketplace_test_checkout(
  p_customer_user_id uuid,
  p_delivery_phone text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_checkout_id uuid;
  v_payment_id uuid;
  v_order_id uuid;
  v_order_number text;
  v_shop_id uuid := '09b9f848-0c7d-465f-b6c1-7cb4d16ccee6'::uuid;
  v_request_id uuid := gen_random_uuid();
  v_now timestamptz := now();
begin
  if p_customer_user_id is null or nullif(btrim(p_delivery_phone), '') is null then
    raise exception 'Customer and phone are required';
  end if;

  if not exists (
    select 1 from public.admin_users a
    where a.user_id = p_customer_user_id
      and a.is_active is true
      and upper(coalesce(a.role, '')) = 'SUPER_ADMIN'
  ) then
    raise exception 'Only an active SUPER_ADMIN can create the temporary marketplace test checkout';
  end if;

  if not exists (
    select 1 from public.marketplace_shops s
    where s.id = v_shop_id and s.status = 'approved'
  ) then
    raise exception 'The MEI One admin shop is not approved';
  end if;

  insert into public.marketplace_checkouts (
    customer_user_id, client_request_id, status, payment_status,
    subtotal, delivery_fee, total_amount, currency,
    delivery_address, delivery_phone, customer_notes,
    created_at, updated_at, expires_at
  ) values (
    p_customer_user_id, v_request_id, 'awaiting_payment', 'pending',
    1, 0, 1, 'KES',
    'TEMPORARY TEST ONLY - NO DELIVERY',
    btrim(p_delivery_phone),
    'TEMPORARY KES 1 PAYMENT FLOW TEST - NO GOODS - DO NOT FULFIL',
    v_now, v_now, v_now + interval '30 minutes'
  ) returning id into v_checkout_id;

  v_order_number := 'TEST-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  insert into public.marketplace_orders (
    order_number, customer_user_id, shop_id, checkout_id,
    order_status, subtotal, delivery_fee, total_amount, currency,
    payment_status, delivery_address, delivery_phone, customer_notes,
    created_at, updated_at
  ) values (
    v_order_number, p_customer_user_id, v_shop_id, v_checkout_id,
    'pending', 1, 0, 1, 'KES', 'pending',
    'TEMPORARY TEST ONLY - NO DELIVERY', btrim(p_delivery_phone),
    'TEMPORARY KES 1 PAYMENT FLOW TEST - NO GOODS - DO NOT FULFIL',
    v_now, v_now
  ) returning id into v_order_id;

  insert into public.marketplace_order_items (
    order_id, product_id, product_name, quantity, unit_price, line_total
  ) values (
    v_order_id, null, 'Temporary KES 1 payment test (no goods)', 1, 1, 1
  );

  insert into public.payments (
    user_id, amount, currency, payment_method, payment_status,
    processing_fee, processing_fee_snapshot, checkout_id, marketplace_order_id,
    created_at, updated_at
  ) values (
    p_customer_user_id, 1, 'KES', 'mpesa', 'pending',
    0, jsonb_build_object('status','TEST_ONLY','processing_fee',0,
      'fee_borne_by','PROVIDER','customer_bill_includes_fee',false),
    v_checkout_id, v_order_id, v_now, v_now
  ) returning id into v_payment_id;

  return jsonb_build_object(
    'success', true,
    'checkout_id', v_checkout_id,
    'payment_id', v_payment_id,
    'order_id', v_order_id,
    'order_number', v_order_number,
    'amount', 1,
    'currency', 'KES',
    'test_only', true
  );
end;
$$;

revoke all on function public.mei_create_marketplace_test_checkout(uuid, text) from public, anon, authenticated;
grant execute on function public.mei_create_marketplace_test_checkout(uuid, text) to service_role;
