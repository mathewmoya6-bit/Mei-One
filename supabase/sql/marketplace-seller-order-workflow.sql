
-- ============================================================
-- MEI ONE MARKETPLACE
-- FILE 11: SECURE SELLER ORDER WORKFLOW
-- Save: supabase/sql/marketplace-seller-order-workflow.sql
--
-- Run in Supabase SQL Editor after reviewing the migration.
-- This script does not change existing customer or payment data.
-- ============================================================

begin;

-- 1. Optional shipping information
alter table public.marketplace_orders
  add column if not exists tracking_number text,
  add column if not exists carrier text;

-- 2. Order status audit history
create table if not exists public.marketplace_order_status_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null
    references public.marketplace_orders(id) on delete cascade,
  actor_user_id uuid
    references auth.users(id) on delete set null,
  from_status text,
  to_status text not null,
  note text,
  created_at timestamptz not null default now()
);

create index if not exists
  marketplace_order_status_events_order_idx
on public.marketplace_order_status_events(order_id, created_at desc);

alter table public.marketplace_order_status_events
  enable row level security;

revoke all on public.marketplace_order_status_events
  from anon, authenticated;

grant select on public.marketplace_order_status_events
  to authenticated;

-- Customers, shop owners and administrators may view
-- the history for orders they are authorised to access.
drop policy if exists "Authorised users view marketplace order history"
  on public.marketplace_order_status_events;

create policy "Authorised users view marketplace order history"
on public.marketplace_order_status_events
for select
to authenticated
using (
  public.is_admin()
  or exists (
    select 1
    from public.marketplace_orders o
    where o.id = marketplace_order_status_events.order_id
      and o.customer_user_id = (select auth.uid())
  )
  or exists (
    select 1
    from public.marketplace_orders o
    join public.marketplace_shops s on s.id = o.shop_id
    where o.id = marketplace_order_status_events.order_id
      and s.owner_user_id = (select auth.uid())
  )
);

-- 3. Secure seller status transition function
create or replace function public.mei_seller_update_marketplace_order_status(
  p_order_id uuid,
  p_new_status text,
  p_note text default null,
  p_tracking_number text default null,
  p_carrier text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  v_user uuid := auth.uid();
  v_order public.marketplace_orders%rowtype;
  v_new_status text := lower(trim(coalesce(p_new_status, '')));
begin
  if v_user is null then
    raise exception 'Authentication required'
      using errcode = '28000';
  end if;

  if p_order_id is null then
    raise exception 'Order ID is required';
  end if;

  if v_new_status not in (
    'confirmed',
    'processing',
    'ready',
    'shipped',
    'delivered',
    'cancelled'
  ) then
    raise exception 'Unsupported order status';
  end if;

  -- Lock the order and verify that the caller owns its shop.
  select o.*
  into v_order
  from public.marketplace_orders o
  join public.marketplace_shops s
    on s.id = o.shop_id
  where o.id = p_order_id
    and s.owner_user_id = v_user
  for update of o;

  if not found then
    raise exception 'Order not found or access denied'
      using errcode = '42501';
  end if;

  if v_order.order_status in ('delivered', 'cancelled', 'refunded') then
    raise exception 'This order is already closed';
  end if;

  -- Only permitted forward transitions are accepted.
  if not (
    (v_order.order_status = 'pending'
      and v_new_status in ('confirmed', 'cancelled'))
    or
    (v_order.order_status = 'confirmed'
      and v_new_status in ('processing', 'cancelled'))
    or
    (v_order.order_status = 'processing'
      and v_new_status in ('ready', 'cancelled'))
    or
    (v_order.order_status = 'ready'
      and v_new_status in ('shipped', 'cancelled'))
    or
    (v_order.order_status = 'shipped'
      and v_new_status = 'delivered')
  ) then
    raise exception 'Invalid order status transition: % to %',
      v_order.order_status, v_new_status;
  end if;

  -- Fulfilment cannot proceed before payment confirmation.
  if v_new_status in (
    'processing', 'ready', 'shipped', 'delivered'
  ) and v_order.payment_status is distinct from 'paid' then
    raise exception
      'Confirmed payment is required before fulfilment';
  end if;

  -- Paid orders must use the authorised refund/cancellation process.
  if v_new_status = 'cancelled'
     and v_order.payment_status = 'paid' then
    raise exception
      'Paid orders require the administrator refund and cancellation workflow';
  end if;

  -- Update the order.
  update public.marketplace_orders
  set
    order_status = v_new_status,
    tracking_number = coalesce(
      nullif(trim(p_tracking_number), ''),
      tracking_number
    ),
    carrier = coalesce(
      nullif(trim(p_carrier), ''),
      carrier
    ),
    updated_at = now()
  where id = p_order_id;

  -- Restore reserved stock when an unpaid order is cancelled.
  if v_new_status = 'cancelled' then
    update public.marketplace_products p
    set
      stock_quantity = p.stock_quantity + oi.quantity,
      updated_at = now()
    from public.marketplace_order_items oi
    where oi.order_id = p_order_id
      and oi.product_id = p.id
      and p.allow_backorders = false;
  end if;

  -- Record the transition.
  insert into public.marketplace_order_status_events (
    order_id,
    actor_user_id,
    from_status,
    to_status,
    note
  )
  values (
    p_order_id,
    v_user,
    v_order.order_status,
    v_new_status,
    nullif(trim(coalesce(p_note, '')), '')
  );

  return jsonb_build_object(
    'success', true,
    'order_id', p_order_id,
    'previous_status', v_order.order_status,
    'order_status', v_new_status
  );
end;
$$;

-- 4. Restrict execution to authenticated users.
revoke all on function
  public.mei_seller_update_marketplace_order_status(
    uuid, text, text, text, text
  )
from public, anon;

grant execute on function
  public.mei_seller_update_marketplace_order_status(
    uuid, text, text, text, text
  )
to authenticated;

commit;
