
-- ============================================================
-- MEI ONE MARKETPLACE
-- Atomic customer order creation
-- File: supabase/sql/marketplace-create-order.sql
--
-- Security:
--   * Authenticated customers only
--   * Customer identity comes from auth.uid()
--   * Prices are calculated from database records
--   * Seller approval and product status are checked
--   * Product rows are locked during stock validation
--   * Stock updates and order creation are atomic
--   * No payment is marked as paid by this function
-- ============================================================

create or replace function public.mei_create_marketplace_order(
    p_items jsonb,
    p_delivery_address text,
    p_delivery_phone text,
    p_customer_notes text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public, auth
as $function$
declare
    v_customer_id uuid;
    v_order_id uuid;
    v_order_number text;
    v_shop_id uuid;

    v_product public.marketplace_products%rowtype;
    v_shop public.marketplace_shops%rowtype;
    v_line record;

    v_quantity integer;
    v_unit_price numeric(14,2);
    v_line_total numeric(14,2);
    v_subtotal numeric(14,2) := 0;
    v_delivery_fee numeric(14,2) := 0;
    v_total numeric(14,2);

    v_item_count integer := 0;
    v_items_created integer := 0;
begin

    -- --------------------------------------------------------
    -- 1. Authenticate customer
    -- --------------------------------------------------------

    v_customer_id := auth.uid();

    if v_customer_id is null then
        raise exception 'Authentication required'
            using errcode = '28000';
    end if;

    -- --------------------------------------------------------
    -- 2. Validate checkout details
    -- --------------------------------------------------------

    if p_items is null
       or jsonb_typeof(p_items) <> 'array'
       or jsonb_array_length(p_items) = 0 then

        raise exception 'Your cart is empty';
    end if;

    if jsonb_array_length(p_items) > 100 then
        raise exception 'Too many different products in one order';
    end if;

    if p_delivery_address is null
       or length(trim(p_delivery_address)) < 5
       or length(p_delivery_address) > 1000 then

        raise exception 'Please provide a valid delivery address';
    end if;

    if p_delivery_phone is null
       or length(trim(p_delivery_phone)) < 7
       or length(p_delivery_phone) > 30 then

        raise exception 'Please provide a valid delivery phone number';
    end if;

    if p_customer_notes is not null
       and length(p_customer_notes) > 1000 then

        raise exception 'Order notes are too long';
    end if;

    -- --------------------------------------------------------
    -- 3. Validate cart structure and quantities
    -- --------------------------------------------------------

    if exists (
        select 1
        from jsonb_array_elements(p_items) as item
        where
            jsonb_typeof(item) <> 'object'
            or coalesce(item->>'product_id', '') = ''
            or coalesce(item->>'quantity', '') !~ '^[0-9]+$'
            or (item->>'quantity')::numeric < 1
            or (item->>'quantity')::numeric > 10000
    ) then

        raise exception 'One or more cart items are invalid';
    end if;

    -- --------------------------------------------------------
    -- 4. Create unique order number
    -- --------------------------------------------------------

    v_order_number :=
        'MEI-' ||
        to_char(clock_timestamp(), 'YYYYMMDDHH24MISS') ||
        '-' ||
        upper(substr(
            replace(gen_random_uuid()::text, '-', ''),
            1,
            8
        ));

    -- --------------------------------------------------------
    -- 5. Validate and lock products
    --
    -- Duplicate product IDs are combined into one quantity.
    -- Ordering by product ID helps reduce deadlock risk.
    -- --------------------------------------------------------

    for v_line in
        select
            (item->>'product_id')::uuid as product_id,
            sum((item->>'quantity')::integer)::integer as quantity
        from jsonb_array_elements(p_items) as item
        group by (item->>'product_id')::uuid
        order by (item->>'product_id')::uuid
    loop

        v_quantity := v_line.quantity;

        select *
        into v_product
        from public.marketplace_products
        where id = v_line.product_id
        for update;

        if not found then
            raise exception 'A product in your cart no longer exists';
        end if;

        if v_product.product_status <> 'active' then
            raise exception 'A product in your cart is no longer available';
        end if;

        -- All items must belong to the same seller.
        if v_shop_id is null then
            v_shop_id := v_product.shop_id;
        elsif v_shop_id <> v_product.shop_id then
            raise exception
                'Please place separate orders for products from different sellers';
        end if;

        -- ----------------------------------------------------
        -- 6. Verify seller approval
        -- ----------------------------------------------------

        select *
        into v_shop
        from public.marketplace_shops
        where id = v_product.shop_id;

        if not found or v_shop.status <> 'approved' then
            raise exception 'This seller is not currently approved';
        end if;

        -- ----------------------------------------------------
        -- 7. Calculate authoritative product price
        --
        -- The customer cannot submit or override unit prices.
        -- The best matching wholesale tier is used when valid.
        -- ----------------------------------------------------

        v_unit_price := null;

        if v_product.wholesale_enabled then

            select wp.price_per_unit
            into v_unit_price
            from public.marketplace_wholesale_prices wp
            where wp.product_id = v_product.id
              and wp.minimum_quantity <= v_quantity
              and (
                    wp.maximum_quantity is null
                    or wp.maximum_quantity >= v_quantity
                  )
            order by wp.minimum_quantity desc
            limit 1;

        end if;

        -- Use retail price if no applicable wholesale tier exists.
        if v_unit_price is null then
            v_unit_price := v_product.retail_price;
        end if;

        if v_unit_price is null or v_unit_price < 0 then
            raise exception
                'A valid price is not available for product %',
                v_product.product_name;
        end if;

        -- ----------------------------------------------------
        -- 8. Verify and reserve stock
        -- ----------------------------------------------------

        if v_product.stock_quantity < v_quantity
           and not v_product.allow_backorders then

            raise exception
                'Insufficient stock for product: %',
                v_product.product_name;
        end if;

        -- Backorders are permitted only where seller enabled them.
        -- Stock is never allowed to become negative.
        if v_product.stock_quantity >= v_quantity then

            update public.marketplace_products
            set
                stock_quantity = stock_quantity - v_quantity,
                updated_at = now()
            where id = v_product.id;

        elsif not v_product.allow_backorders then

            raise exception
                'Insufficient stock for product: %',
                v_product.product_name;

        end if;

        -- ----------------------------------------------------
        -- 9. Calculate line total and accumulate subtotal
        -- ----------------------------------------------------

        v_line_total := round(v_unit_price * v_quantity, 2);

        v_subtotal := v_subtotal + v_line_total;

        v_item_count := v_item_count + 1;

    end loop;

    if v_shop_id is null or v_item_count = 0 then
        raise exception 'No valid products were found in your cart';
    end if;

    -- --------------------------------------------------------
    -- 10. Calculate order total
    --
    -- Delivery is deliberately zero until a verified delivery
    -- pricing configuration is implemented.
    -- --------------------------------------------------------

    v_total := v_subtotal + v_delivery_fee;

    -- --------------------------------------------------------
    -- 11. Create order
    --
    -- Payment remains unpaid. This function does not initiate
    -- M-Pesa or any other payment.
    -- --------------------------------------------------------

    insert into public.marketplace_orders (
        order_number,
        customer_user_id,
        shop_id,
        order_status,
        subtotal,
        delivery_fee,
        total_amount,
        currency,
        payment_status,
        delivery_address,
        delivery_phone,
        customer_notes
    )
    values (
        v_order_number,
        v_customer_id,
        v_shop_id,
        'pending',
        v_subtotal,
        v_delivery_fee,
        v_total,
        'KES',
        'unpaid',
        trim(p_delivery_address),
        trim(p_delivery_phone),
        nullif(trim(coalesce(p_customer_notes, '')), '')
    )
    returning id into v_order_id;

    -- --------------------------------------------------------
    -- 12. Create order items using database prices
    -- --------------------------------------------------------

    for v_line in
        select
            (item->>'product_id')::uuid as product_id,
            sum((item->>'quantity')::integer)::integer as quantity
        from jsonb_array_elements(p_items) as item
        group by (item->>'product_id')::uuid
        order by (item->>'product_id')::uuid
    loop

        select *
        into v_product
        from public.marketplace_products
        where id = v_line.product_id;

        v_quantity := v_line.quantity;

        v_unit_price := null;

        if v_product.wholesale_enabled then

            select wp.price_per_unit
            into v_unit_price
            from public.marketplace_wholesale_prices wp
            where wp.product_id = v_product.id
              and wp.minimum_quantity <= v_quantity
              and (
                    wp.maximum_quantity is null
                    or wp.maximum_quantity >= v_quantity
                  )
            order by wp.minimum_quantity desc
            limit 1;

        end if;

        if v_unit_price is null then
            v_unit_price := v_product.retail_price;
        end if;

        v_line_total := round(v_unit_price * v_quantity, 2);

        insert into public.marketplace_order_items (
            order_id,
            product_id,
            product_name,
            quantity,
            unit_price,
            line_total
        )
        values (
            v_order_id,
            v_product.id,
            v_product.product_name,
            v_quantity,
            v_unit_price,
            v_line_total
        );

        v_items_created := v_items_created + 1;

    end loop;

    -- --------------------------------------------------------
    -- 13. Return order confirmation
    -- --------------------------------------------------------

    return jsonb_build_object(
        'success', true,
        'message', 'Order created successfully',
        'order', jsonb_build_object(
            'id', v_order_id,
            'order_number', v_order_number,
            'shop_id', v_shop_id,
            'order_status', 'pending',
            'payment_status', 'unpaid',
            'currency', 'KES',
            'subtotal', v_subtotal,
            'delivery_fee', v_delivery_fee,
            'total_amount', v_total,
            'items_count', v_items_created
        )
    );

end;
$function$;

-- ------------------------------------------------------------
-- 14. Restrict function execution
-- ------------------------------------------------------------

revoke all on function public.mei_create_marketplace_order(
    jsonb,
    text,
    text,
    text
) from public;

revoke all on function public.mei_create_marketplace_order(
    jsonb,
    text,
    text,
    text
) from anon;

grant execute on function public.mei_create_marketplace_order(
    jsonb,
    text,
    text,
    text
) to authenticated;

-- ============================================================
-- END
-- ============================================================
