create or replace function public.mei_finalize_marketplace_checkout_mpesa_payment(
    p_payment_id uuid,
    p_checkout_request_id text,
    p_receipt text,
    p_verified_amount numeric,
    p_verified_currency text default 'KES'
)
returns jsonb
language plpgsql
set search_path = ''
as $function$
declare
    v_payment public.payments%rowtype;
    v_checkout public.marketplace_checkouts%rowtype;
    v_receipt text;
    v_checkout_request text;
    v_currency text;
begin
    if p_payment_id is null
       or nullif(btrim(p_checkout_request_id), '') is null
       or nullif(btrim(p_receipt), '') is null
       or p_verified_amount is null
       or p_verified_amount <= 0 then
        return jsonb_build_object('success', false, 'code', 'INVALID_INPUT');
    end if;

    v_receipt := upper(btrim(p_receipt));
    v_checkout_request := btrim(p_checkout_request_id);
    v_currency := upper(btrim(coalesce(p_verified_currency, '')));

    if v_currency <> 'KES' then
        return jsonb_build_object('success', false, 'code', 'UNSUPPORTED_CURRENCY');
    end if;

    select * into v_payment
      from public.payments
     where id = p_payment_id
     for update;

    if not found then
        return jsonb_build_object('success', false, 'code', 'PAYMENT_NOT_FOUND');
    end if;

    if lower(coalesce(v_payment.payment_method, '')) <> 'mpesa'
       or v_payment.checkout_id is null then
        return jsonb_build_object('success', false, 'code', 'INVALID_CHECKOUT_PAYMENT');
    end if;

    if v_payment.external_reference is distinct from v_checkout_request then
        return jsonb_build_object('success', false, 'code', 'CHECKOUT_REFERENCE_MISMATCH');
    end if;

    select * into v_checkout
      from public.marketplace_checkouts
     where id = v_payment.checkout_id
     for update;

    if not found then
        return jsonb_build_object('success', false, 'code', 'MARKETPLACE_CHECKOUT_NOT_FOUND');
    end if;

    if v_payment.user_id is distinct from v_checkout.customer_user_id then
        return jsonb_build_object('success', false, 'code', 'CUSTOMER_MISMATCH');
    end if;

    if upper(coalesce(v_payment.currency, '')) <> 'KES'
       or upper(coalesce(v_checkout.currency, '')) <> 'KES'
       or v_payment.amount is distinct from p_verified_amount
       or v_checkout.total_amount is distinct from p_verified_amount then
        return jsonb_build_object('success', false, 'code', 'AMOUNT_OR_CURRENCY_MISMATCH');
    end if;

    if lower(coalesce(v_checkout.status, '')) in ('cancelled', 'canceled', 'void', 'voided', 'expired') then
        return jsonb_build_object('success', false, 'code', 'CHECKOUT_NOT_PAYABLE');
    end if;

    if v_payment.payment_status = 'paid' then
        if upper(coalesce(v_payment.transaction_reference, '')) = v_receipt
           and v_checkout.payment_status = 'paid' then
            return jsonb_build_object(
                'success', true,
                'code', 'ALREADY_FINALIZED',
                'payment_id', v_payment.id,
                'checkout_id', v_checkout.id,
                'receipt', v_receipt
            );
        end if;
        return jsonb_build_object('success', false, 'code', 'PAYMENT_ALREADY_FINALIZED_DIFFERENTLY');
    end if;

    if exists (
        select 1 from public.payments p
         where p.checkout_id = v_checkout.id
           and p.id <> v_payment.id
           and p.payment_status = 'paid'
    ) then
        return jsonb_build_object('success', false, 'code', 'CHECKOUT_HAS_ANOTHER_PAID_PAYMENT');
    end if;

    if v_checkout.payment_status = 'paid' then
        return jsonb_build_object('success', false, 'code', 'CHECKOUT_ALREADY_PAID');
    end if;

    if v_payment.payment_status not in ('pending', 'processing') then
        return jsonb_build_object('success', false, 'code', 'PAYMENT_NOT_FINALIZABLE');
    end if;

    update public.payments
       set payment_status = 'paid',
           transaction_reference = v_receipt,
           paid_at = coalesce(paid_at, now()),
           updated_at = now()
     where id = v_payment.id;

    update public.marketplace_checkouts
       set payment_status = 'paid',
           updated_at = now()
     where id = v_checkout.id;

    update public.marketplace_orders
       set payment_status = 'paid',
           updated_at = now()
     where checkout_id = v_checkout.id
       and customer_user_id = v_checkout.customer_user_id;

    return jsonb_build_object(
        'success', true,
        'code', 'FINALIZED',
        'payment_id', v_payment.id,
        'checkout_id', v_checkout.id,
        'receipt', v_receipt,
        'amount', p_verified_amount,
        'currency', 'KES'
    );
exception
    when unique_violation then
        return jsonb_build_object('success', false, 'code', 'DUPLICATE_RECEIPT_OR_PAYMENT');
end;
$function$;

revoke all on function public.mei_finalize_marketplace_checkout_mpesa_payment(uuid, text, text, numeric, text) from public, anon;
grant execute on function public.mei_finalize_marketplace_checkout_mpesa_payment(uuid, text, text, numeric, text) to service_role;
