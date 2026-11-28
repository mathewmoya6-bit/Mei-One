-- MEI One Marketplace admin controls
-- Run once in the Supabase SQL Editor after confirming public.is_admin()
-- is the project's existing administrator-check function.

begin;

create or replace function public.admin_review_marketplace_shop(
  p_shop_id uuid,
  p_status text,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  v_shop public.marketplace_shops%rowtype;
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'Administrator access required'
      using errcode = '42501';
  end if;

  if p_status not in ('approved', 'rejected', 'suspended') then
    raise exception 'Invalid shop status';
  end if;

  update public.marketplace_shops
     set status = p_status,
         rejection_reason = case
           when p_status = 'rejected' then nullif(trim(p_reason), '')
           else null
         end,
         updated_at = now()
   where id = p_shop_id
   returning * into v_shop;

  if not found then
    raise exception 'Marketplace shop not found';
  end if;

  return jsonb_build_object(
    'success', true,
    'shop_id', v_shop.id,
    'status', v_shop.status
  );
end;
$$;

create or replace function public.admin_review_marketplace_product(
  p_product_id uuid,
  p_status text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $$
declare
  v_product public.marketplace_products%rowtype;
begin
  if auth.uid() is null or not public.is_admin() then
    raise exception 'Administrator access required'
      using errcode = '42501';
  end if;

  if p_status not in ('active', 'draft') then
    raise exception 'Invalid product status';
  end if;

  update public.marketplace_products
     set product_status = p_status,
         updated_at = now()
   where id = p_product_id
   returning * into v_product;

  if not found then
    raise exception 'Marketplace product not found';
  end if;

  return jsonb_build_object(
    'success', true,
    'product_id', v_product.id,
    'status', v_product.product_status
  );
end;
$$;

revoke all on function
  public.admin_review_marketplace_shop(uuid, text, text)
  from public, anon;

revoke all on function
  public.admin_review_marketplace_product(uuid, text)
  from public, anon;

grant execute on function
  public.admin_review_marketplace_shop(uuid, text, text)
  to authenticated;

grant execute on function
  public.admin_review_marketplace_product(uuid, text)
  to authenticated;

commit;
