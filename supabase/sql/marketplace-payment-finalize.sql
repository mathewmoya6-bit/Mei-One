
-- ============================================================
-- MEI ONE MARKETPLACE
-- FILE 32: ATOMIC M-PESA PAYMENT FINALIZATION
-- Path: supabase/sql/marketplace-payment-finalize.sql
--
-- Purpose:
--   1. Accept only a Safaricom-verified payment from a trusted
--      backend using the Supabase service_role.
--   2. Validate payment, order, amount, currency and references.
--   3. Prevent receipt reuse and conflicting paid attempts.
--   4. Update payment and order atomically.
--
-- IMPORTANT:
--   Save this file to GitHub, then execute it in the Supabase
--   SQL Editor to install the function.
--   Saving it to GitHub does not install it.
-- ============================================================

CREATE OR REPLACE FUNCTION public.mei_finalize_marketplace_mpesa_payment(
    p_payment_id UUID,
    p_checkout_request_id TEXT,
    p_receipt TEXT,
    p_verified_amount NUMERIC,
    p_verified_currency TEXT DEFAULT 'KES'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
    v_payment public.payments%ROWTYPE;
    v_order public.marketplace_orders%ROWTYPE;
    v_currency TEXT;
    v_receipt TEXT;
BEGIN
    -- --------------------------------------------------------
    -- 1. Validate supplied arguments
    -- --------------------------------------------------------

    IF p_payment_id IS NULL THEN
        RAISE EXCEPTION 'Payment ID is required'
            USING ERRCODE = '22023';
    END IF;

    v_receipt := NULLIF(BTRIM(p_receipt), '');

    IF v_receipt IS NULL THEN
        RAISE EXCEPTION 'M-Pesa receipt is required'
            USING ERRCODE = '22023';
    END IF;

    IF NULLIF(BTRIM(p_checkout_request_id), '') IS NULL THEN
        RAISE EXCEPTION 'Checkout request ID is required'
            USING ERRCODE = '22023';
    END IF;

    IF p_verified_amount IS NULL OR p_verified_amount <= 0 THEN
        RAISE EXCEPTION 'Verified payment amount is invalid'
            USING ERRCODE = '22023';
    END IF;

    v_currency := UPPER(BTRIM(COALESCE(p_verified_currency, '')));

    IF v_currency <> 'KES' THEN
        RAISE EXCEPTION 'Unsupported payment currency'
            USING ERRCODE = '22023';
    END IF;

    -- Serialize attempts using the same receipt number.
    -- This prevents concurrent calls from accepting one
    -- receipt against two different payment records.
    PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(
            'mei-one-mpesa-receipt:' || v_receipt,
            0
        )
    );

    -- --------------------------------------------------------
    -- 2. Lock and retrieve payment
    -- --------------------------------------------------------

    SELECT *
    INTO v_payment
    FROM public.payments
    WHERE id = p_payment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Marketplace payment was not found'
            USING ERRCODE = 'P0002';
    END IF;

    IF v_payment.marketplace_order_id IS NULL THEN
        RAISE EXCEPTION 'Payment is not linked to a marketplace order'
            USING ERRCODE = '23514';
    END IF;

    IF LOWER(COALESCE(v_payment.payment_method, '')) <> 'mpesa' THEN
        RAISE EXCEPTION 'Payment method is not M-Pesa'
            USING ERRCODE = '23514';
    END IF;

    IF v_payment.external_reference IS DISTINCT FROM
       BTRIM(p_checkout_request_id) THEN
        RAISE EXCEPTION 'Checkout request reference does not match'
            USING ERRCODE = '23514';
    END IF;

    -- --------------------------------------------------------
    -- 3. Lock and retrieve marketplace order
    -- --------------------------------------------------------

    SELECT *
    INTO v_order
    FROM public.marketplace_orders
    WHERE id = v_payment.marketplace_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Marketplace order was not found'
            USING ERRCODE = 'P0002';
    END IF;

    IF v_order.customer_user_id IS DISTINCT FROM v_payment.user_id THEN
        RAISE EXCEPTION 'Payment owner does not match order owner'
            USING ERRCODE = '23514';
    END IF;

    IF LOWER(COALESCE(v_order.order_status, '')) = 'cancelled' THEN
        RAISE EXCEPTION 'Cannot finalize payment for a cancelled order'
            USING ERRCODE = '23514';
    END IF;

    -- --------------------------------------------------------
    -- 4. Verify amount and currency against database records
    -- --------------------------------------------------------

    IF UPPER(BTRIM(COALESCE(v_payment.currency, ''))) <> 'KES'
       OR UPPER(BTRIM(COALESCE(v_order.currency, ''))) <> 'KES' THEN
        RAISE EXCEPTION 'Stored payment or order currency is not KES'
            USING ERRCODE = '23514';
    END IF;

    IF v_payment.amount IS DISTINCT FROM v_order.total_amount THEN
        RAISE EXCEPTION 'Payment amount does not match order total'
            USING ERRCODE = '23514';
    END IF;

    IF v_payment.amount IS DISTINCT FROM p_verified_amount THEN
        RAISE EXCEPTION 'Safaricom verified amount does not match payment'
            USING ERRCODE = '23514';
    END IF;

    -- --------------------------------------------------------
    -- 5. Reject receipt reuse on another payment
    -- --------------------------------------------------------

    IF EXISTS (
        SELECT 1
        FROM public.payments p
        WHERE p.transaction_reference = v_receipt
          AND p.id <> v_payment.id
    ) THEN
        RAISE EXCEPTION 'M-Pesa receipt has already been used'
            USING ERRCODE = '23505';
    END IF;

    -- --------------------------------------------------------
    -- 6. Idempotency and conflicting payment protection
    -- --------------------------------------------------------

    IF LOWER(COALESCE(v_payment.payment_status, '')) = 'paid'
       AND v_payment.transaction_reference IS DISTINCT FROM v_receipt THEN
        RAISE EXCEPTION 'Payment was already finalized with another receipt'
            USING ERRCODE = '23514';
    END IF;

    IF LOWER(COALESCE(v_order.payment_status, '')) = 'paid'
       AND LOWER(COALESCE(v_payment.payment_status, '')) <> 'paid' THEN
        RAISE EXCEPTION 'Order has already been paid by another attempt'
            USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.payments p
        WHERE p.marketplace_order_id = v_order.id
          AND p.id <> v_payment.id
          AND LOWER(COALESCE(p.payment_status, '')) = 'paid'
    ) THEN
        RAISE EXCEPTION 'Another payment attempt has already paid this order'
            USING ERRCODE = '23514';
    END IF;

    -- --------------------------------------------------------
    -- 7. Atomically finalize payment and order
    -- --------------------------------------------------------

    UPDATE public.payments
    SET
        payment_status = 'paid',
        transaction_reference = v_receipt,
        paid_at = COALESCE(paid_at, NOW()),
        updated_at = NOW()
    WHERE id = v_payment.id;

    UPDATE public.marketplace_orders
    SET
        payment_status = 'paid',
        updated_at = NOW()
    WHERE id = v_order.id;

    -- Both updates commit together or roll back together.

    RETURN JSONB_BUILD_OBJECT(
        'success', TRUE,
        'already_processed',
            (
                LOWER(COALESCE(v_payment.payment_status, '')) = 'paid'
                AND v_payment.transaction_reference = v_receipt
                AND LOWER(COALESCE(v_order.payment_status, '')) = 'paid'
            ),
        'payment_id', v_payment.id,
        'order_id', v_order.id,
        'receipt', v_receipt,
        'payment_status', 'paid',
        'order_payment_status', 'paid',
        'currency', 'KES',
        'amount', p_verified_amount,
        'finalized_at', NOW()
    );
END;
$function$;

-- ------------------------------------------------------------
-- 8. Restrict execution to trusted backend service role
-- ------------------------------------------------------------

REVOKE ALL ON FUNCTION
    public.mei_finalize_marketplace_mpesa_payment(
        UUID, TEXT, TEXT, NUMERIC, TEXT
    )
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
    public.mei_finalize_marketplace_mpesa_payment(
        UUID, TEXT, TEXT, NUMERIC, TEXT
    )
TO service_role;

COMMENT ON FUNCTION
    public.mei_finalize_marketplace_mpesa_payment(
        UUID, TEXT, TEXT, NUMERIC, TEXT
    )
IS
'Atomically finalizes a Safaricom-verified MEI One marketplace M-Pesa payment and its order. Restricted to service_role.';
