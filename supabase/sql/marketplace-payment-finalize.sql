
-- ============================================================
-- MEI ONE MARKETPLACE
-- FILE 32: SECURE ATOMIC M-PESA PAYMENT FINALIZATION
--
-- Path:
-- supabase/sql/marketplace-payment-finalize.sql
--
-- DEPENDENCY:
-- File 19 must be applied successfully first.
--
-- SECURITY:
-- SECURITY INVOKER
-- EXECUTE granted only to service_role.
--
-- This function does NOT contact Safaricom.
-- It only finalizes a payment after the calling backend
-- has independently verified the Safaricom transaction.
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. Remove the earlier function if it exists
-- ------------------------------------------------------------

DROP FUNCTION IF EXISTS
public.mei_finalize_marketplace_mpesa_payment(
    UUID,
    TEXT,
    TEXT,
    NUMERIC,
    TEXT
);

-- ------------------------------------------------------------
-- 2. Create atomic finalization function
-- ------------------------------------------------------------

CREATE FUNCTION public.mei_finalize_marketplace_mpesa_payment(
    p_payment_id UUID,
    p_checkout_request_id TEXT,
    p_receipt TEXT,
    p_verified_amount NUMERIC,
    p_verified_currency TEXT DEFAULT 'KES'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$

DECLARE
    v_payment public.payments%ROWTYPE;
    v_order public.marketplace_orders%ROWTYPE;

    v_receipt TEXT;
    v_checkout_id TEXT;
    v_currency TEXT;

BEGIN

    -- --------------------------------------------------------
    -- A. Validate input
    -- --------------------------------------------------------

    v_receipt := upper(trim(coalesce(p_receipt, '')));
    v_checkout_id := trim(coalesce(p_checkout_request_id, ''));
    v_currency := upper(trim(coalesce(p_verified_currency, '')));

    IF p_payment_id IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_PAYMENT_ID'
        );
    END IF;

    IF v_checkout_id = '' OR length(v_checkout_id) > 128 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_CHECKOUT_REQUEST_ID'
        );
    END IF;

    IF v_receipt = '' OR length(v_receipt) > 64 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_MPESA_RECEIPT'
        );
    END IF;

    IF p_verified_amount IS NULL OR p_verified_amount <= 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_VERIFIED_AMOUNT'
        );
    END IF;

    IF v_currency <> 'KES' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'UNSUPPORTED_CURRENCY'
        );
    END IF;

    -- --------------------------------------------------------
    -- B. Lock payment row
    -- --------------------------------------------------------

    SELECT *
    INTO v_payment
    FROM public.payments
    WHERE id = p_payment_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'PAYMENT_NOT_FOUND'
        );
    END IF;

    -- --------------------------------------------------------
    -- C. Verify marketplace payment linkage
    -- --------------------------------------------------------

    IF v_payment.marketplace_order_id IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'NOT_A_MARKETPLACE_PAYMENT'
        );
    END IF;

    IF lower(coalesce(v_payment.payment_method, '')) <> 'mpesa' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_PAYMENT_METHOD'
        );
    END IF;

    IF v_payment.external_reference IS DISTINCT FROM v_checkout_id THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CHECKOUT_REFERENCE_MISMATCH'
        );
    END IF;

    -- --------------------------------------------------------
    -- D. Lock corresponding marketplace order
    -- --------------------------------------------------------

    SELECT *
    INTO v_order
    FROM public.marketplace_orders
    WHERE id = v_payment.marketplace_order_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MARKETPLACE_ORDER_NOT_FOUND'
        );
    END IF;

    -- --------------------------------------------------------
    -- E. Verify customer ownership
    -- --------------------------------------------------------

    IF v_payment.user_id IS DISTINCT FROM v_order.customer_user_id THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CUSTOMER_OWNERSHIP_MISMATCH'
        );
    END IF;

    -- --------------------------------------------------------
    -- F. Verify currency
    -- --------------------------------------------------------

    IF upper(coalesce(v_payment.currency, '')) <> v_currency
       OR upper(coalesce(v_order.currency, '')) <> v_currency
    THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CURRENCY_MISMATCH'
        );
    END IF;

    -- --------------------------------------------------------
    -- G. Verify exact amount
    -- --------------------------------------------------------

    IF v_payment.amount <> p_verified_amount
       OR v_order.total_amount <> p_verified_amount
    THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'AMOUNT_MISMATCH',
            'expected_amount', v_order.total_amount,
            'verified_amount', p_verified_amount
        );
    END IF;

    -- --------------------------------------------------------
    -- H. Reject cancelled or refunded orders
    -- --------------------------------------------------------

    IF v_order.order_status IN ('cancelled', 'refunded') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ORDER_NOT_PAYABLE'
        );
    END IF;

    IF v_order.payment_status = 'refunded' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ORDER_ALREADY_REFUNDED'
        );
    END IF;

    -- --------------------------------------------------------
    -- I. Idempotency
    --
    -- Repeated callback with the same receipt is safe.
    -- A different receipt cannot replace an existing payment.
    -- --------------------------------------------------------

    IF v_payment.payment_status = 'paid' THEN

        IF v_payment.transaction_reference = v_receipt
           AND v_order.payment_status = 'paid'
        THEN
            RETURN jsonb_build_object(
                'success', true,
                'code', 'ALREADY_FINALIZED',
                'payment_id', v_payment.id,
                'order_id', v_order.id,
                'receipt', v_receipt
            );
        END IF;

        RETURN jsonb_build_object(
            'success', false,
            'code', 'PAYMENT_ALREADY_FINALIZED_DIFFERENT_RECEIPT'
        );
    END IF;

    IF v_order.payment_status = 'paid' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ORDER_ALREADY_PAID_BY_ANOTHER_ATTEMPT'
        );
    END IF;

    IF v_payment.payment_status NOT IN ('pending', 'processing') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'PAYMENT_NOT_FINALIZABLE',
            'current_status', v_payment.payment_status
        );
    END IF;

    -- --------------------------------------------------------
    -- J. Check receipt reuse
    -- --------------------------------------------------------

    IF EXISTS (
        SELECT 1
        FROM public.payments p
        WHERE lower(coalesce(p.payment_method, '')) = 'mpesa'
          AND p.transaction_reference = v_receipt
          AND p.id <> v_payment.id
    ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MPESA_RECEIPT_ALREADY_USED'
        );
    END IF;

    -- --------------------------------------------------------
    -- K. Atomic payment and order update
    -- --------------------------------------------------------

    BEGIN

        UPDATE public.payments
        SET
            payment_status = 'paid',
            transaction_reference = v_receipt,
            paid_at = coalesce(paid_at, now()),
            updated_at = now()
        WHERE id = v_payment.id
          AND payment_status IN ('pending', 'processing');

        IF NOT FOUND THEN
            RAISE EXCEPTION 'PAYMENT_STATE_CHANGED';
        END IF;

        UPDATE public.marketplace_orders
        SET
            payment_status = 'paid',
            updated_at = now()
        WHERE id = v_order.id
          AND payment_status IN ('unpaid', 'pending', 'failed');

        IF NOT FOUND THEN
            RAISE EXCEPTION 'ORDER_STATE_CHANGED';
        END IF;

    EXCEPTION
        WHEN unique_violation THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'MPESA_RECEIPT_UNIQUENESS_CONFLICT'
            );
    END;

    -- --------------------------------------------------------
    -- L. Return finalization result
    -- --------------------------------------------------------

    RETURN jsonb_build_object(
        'success', true,
        'code', 'PAYMENT_FINALIZED',
        'payment_id', v_payment.id,
        'order_id', v_order.id,
        'receipt', v_receipt,
        'amount', p_verified_amount,
        'currency', v_currency
    );

END;

$function$;

-- ------------------------------------------------------------
-- 3. Restrict execution privileges
-- ------------------------------------------------------------

REVOKE ALL ON FUNCTION
public.mei_finalize_marketplace_mpesa_payment(
    UUID,
    TEXT,
    TEXT,
    NUMERIC,
    TEXT
)
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
public.mei_finalize_marketplace_mpesa_payment(
    UUID,
    TEXT,
    TEXT,
    NUMERIC,
    TEXT
)
TO service_role;

COMMIT;

-- ============================================================
-- 4. VERIFICATION
-- ============================================================

-- Confirm function exists and its security mode.
SELECT
    n.nspname AS schema_name,
    p.proname AS function_name,
    p.prosecdef AS security_definer,
    pg_get_function_identity_arguments(p.oid) AS arguments
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'mei_finalize_marketplace_mpesa_payment';

-- Confirm execution privileges.
SELECT
    has_function_privilege(
        'service_role',
        'public.mei_finalize_marketplace_mpesa_payment(uuid,text,text,numeric,text)',
        'EXECUTE'
    ) AS service_role_can_execute,

    has_function_privilege(
        'authenticated',
        'public.mei_finalize_marketplace_mpesa_payment(uuid,text,text,numeric,text)',
        'EXECUTE'
    ) AS authenticated_can_execute,

    has_function_privilege(
        'anon',
        'public.mei_finalize_marketplace_mpesa_payment(uuid,text,text,numeric,text)',
        'EXECUTE'
    ) AS anon_can_execute;

-- Expected:
-- security_definer = false
-- service_role_can_execute = true
-- authenticated_can_execute = false
-- anon_can_execute = false
