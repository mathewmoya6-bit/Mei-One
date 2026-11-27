
-- ============================================================================
-- MEI ONE MARKETPLACE
-- FILE 29: M-PESA PAYMENT INTEGRITY AUDIT
--
-- Path:
-- supabase/sql/marketplace-payment-integrity-audit.sql
--
-- PURPOSE:
-- 1. Inspect required database columns.
-- 2. Find marketplace orders without M-Pesa payment records.
-- 3. Find order/payment status mismatches.
-- 4. Find amount and currency mismatches.
-- 5. Identify multiple payment attempts for the same order.
-- 6. Identify potentially inconsistent paid orders.
--
-- SECURITY:
-- READ ONLY.
-- No INSERT, UPDATE, DELETE, ALTER, DROP or CREATE statements.
--
-- Run in Supabase SQL Editor.
-- ============================================================================


-- ============================================================================
-- AUDIT 1: REQUIRED TABLES AND COLUMNS
-- ============================================================================

SELECT
    required.table_name,
    required.column_name,
    CASE
        WHEN actual.column_name IS NOT NULL THEN 'PRESENT'
        ELSE 'MISSING'
    END AS audit_result
FROM (
    VALUES
        ('marketplace_orders', 'id'),
        ('marketplace_orders', 'order_number'),
        ('marketplace_orders', 'customer_user_id'),
        ('marketplace_orders', 'total_amount'),
        ('marketplace_orders', 'currency'),
        ('marketplace_orders', 'payment_status'),
        ('marketplace_orders', 'order_status'),
        ('marketplace_orders', 'created_at'),
        ('marketplace_orders', 'updated_at'),

        ('payments', 'id'),
        ('payments', 'marketplace_order_id'),
        ('payments', 'user_id'),
        ('payments', 'amount'),
        ('payments', 'currency'),
        ('payments', 'payment_method'),
        ('payments', 'payment_status'),
        ('payments', 'transaction_reference'),
        ('payments', 'paid_at'),
        ('payments', 'created_at'),
        ('payments', 'updated_at')
) AS required(table_name, column_name)
LEFT JOIN information_schema.columns actual
    ON actual.table_schema = 'public'
   AND actual.table_name = required.table_name
   AND actual.column_name = required.column_name
ORDER BY
    required.table_name,
    required.column_name;


-- ============================================================================
-- AUDIT 2: MARKETPLACE PAYMENT OVERVIEW
-- ============================================================================

SELECT
    COUNT(*) AS total_marketplace_orders,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'paid'
    ) AS orders_marked_paid,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'unpaid'
    ) AS orders_marked_unpaid,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(order_status::text, '')) = 'cancelled'
    ) AS cancelled_orders

FROM public.marketplace_orders;


-- ============================================================================
-- AUDIT 3: PAYMENT RECORD OVERVIEW
-- ============================================================================

SELECT
    COUNT(*) AS total_mpesa_payment_records,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'paid'
    ) AS paid_payment_records,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'processing'
    ) AS processing_payment_records,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'pending'
    ) AS pending_payment_records,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'failed'
    ) AS failed_payment_records,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'cancelled'
    ) AS cancelled_payment_records,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'refunded'
    ) AS refunded_payment_records

FROM public.payments
WHERE LOWER(COALESCE(payment_method::text, '')) = 'mpesa'
  AND marketplace_order_id IS NOT NULL;


-- ============================================================================
-- AUDIT 4: ORDERS WITHOUT AN M-PESA PAYMENT RECORD
-- ============================================================================

SELECT
    o.id AS order_id,
    o.order_number,
    o.customer_user_id,
    o.total_amount,
    o.currency,
    o.payment_status,
    o.order_status,
    o.created_at

FROM public.marketplace_orders o

LEFT JOIN public.payments p
    ON p.marketplace_order_id = o.id
   AND p.user_id = o.customer_user_id
   AND LOWER(COALESCE(p.payment_method::text, '')) = 'mpesa'

WHERE p.id IS NULL

ORDER BY o.created_at DESC;


-- ============================================================================
-- AUDIT 5: ORDER AND PAYMENT STATUS MISMATCHES
-- ============================================================================

WITH payment_summary AS (
    SELECT
        marketplace_order_id,
        user_id,

        COUNT(*) AS payment_attempts,

        BOOL_OR(
            LOWER(COALESCE(payment_status::text, '')) = 'paid'
        ) AS has_paid_attempt,

        BOOL_OR(
            LOWER(COALESCE(payment_status::text, '')) = 'processing'
        ) AS has_processing_attempt,

        MAX(created_at) AS latest_payment_attempt

    FROM public.payments

    WHERE LOWER(COALESCE(payment_method::text, '')) = 'mpesa'
      AND marketplace_order_id IS NOT NULL

    GROUP BY
        marketplace_order_id,
        user_id
)

SELECT
    o.id AS order_id,
    o.order_number,
    o.payment_status AS order_payment_status,

    COALESCE(ps.payment_attempts, 0) AS payment_attempts,

    COALESCE(ps.has_paid_attempt, FALSE) AS has_paid_attempt,

    COALESCE(ps.has_processing_attempt, FALSE)
        AS has_processing_attempt,

    CASE
        WHEN LOWER(COALESCE(o.payment_status::text, '')) = 'paid'
             AND NOT COALESCE(ps.has_paid_attempt, FALSE)
            THEN 'ORDER_PAID_WITHOUT_PAID_PAYMENT'

        WHEN LOWER(COALESCE(o.payment_status::text, '')) <> 'paid'
             AND COALESCE(ps.has_paid_attempt, FALSE)
            THEN 'PAYMENT_PAID_BUT_ORDER_NOT_PAID'

        ELSE 'CHECK_OTHER_PAYMENT_ATTEMPTS'
    END AS audit_finding,

    ps.latest_payment_attempt

FROM public.marketplace_orders o

LEFT JOIN payment_summary ps
    ON ps.marketplace_order_id = o.id
   AND ps.user_id = o.customer_user_id

WHERE
    (
        LOWER(COALESCE(o.payment_status::text, '')) = 'paid'
        AND NOT COALESCE(ps.has_paid_attempt, FALSE)
    )
    OR
    (
        LOWER(COALESCE(o.payment_status::text, '')) <> 'paid'
        AND COALESCE(ps.has_paid_attempt, FALSE)
    )

ORDER BY o.created_at DESC;


-- ============================================================================
-- AUDIT 6: AMOUNT AND CURRENCY MISMATCHES
-- ============================================================================

SELECT
    o.id AS order_id,
    o.order_number,

    o.total_amount AS order_amount,
    o.currency AS order_currency,

    p.id AS payment_id,
    p.amount AS payment_amount,
    p.currency AS payment_currency,
    p.payment_status,

    CASE
        WHEN p.amount IS NULL
            THEN 'MISSING_PAYMENT_AMOUNT'

        WHEN p.currency IS NULL
            THEN 'MISSING_PAYMENT_CURRENCY'

        WHEN p.amount::numeric <> o.total_amount::numeric
            THEN 'AMOUNT_MISMATCH'

        WHEN UPPER(COALESCE(p.currency::text, ''))
             <> UPPER(COALESCE(o.currency::text, ''))
            THEN 'CURRENCY_MISMATCH'

        ELSE 'MATCH'
    END AS audit_finding

FROM public.marketplace_orders o

JOIN public.payments p
    ON p.marketplace_order_id = o.id
   AND p.user_id = o.customer_user_id

WHERE LOWER(COALESCE(p.payment_method::text, '')) = 'mpesa'
  AND (
      p.amount IS NULL
      OR p.currency IS NULL
      OR p.amount::numeric <> o.total_amount::numeric
      OR UPPER(COALESCE(p.currency::text, ''))
         <> UPPER(COALESCE(o.currency::text, ''))
  )

ORDER BY p.created_at DESC;


-- ============================================================================
-- AUDIT 7: MULTIPLE PAYMENT ATTEMPTS FOR THE SAME ORDER
-- ============================================================================

SELECT
    marketplace_order_id AS order_id,
    user_id,

    COUNT(*) AS total_attempts,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'paid'
    ) AS paid_attempts,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'processing'
    ) AS processing_attempts,

    COUNT(*) FILTER (
        WHERE LOWER(COALESCE(payment_status::text, '')) = 'pending'
    ) AS pending_attempts,

    MAX(created_at) AS latest_attempt_at

FROM public.payments

WHERE LOWER(COALESCE(payment_method::text, '')) = 'mpesa'
  AND marketplace_order_id IS NOT NULL

GROUP BY
    marketplace_order_id,
    user_id

HAVING COUNT(*) > 1

ORDER BY latest_attempt_at DESC;


-- ============================================================================
-- AUDIT 8: PAID ORDERS WITHOUT A TRANSACTION REFERENCE
-- ============================================================================

SELECT
    o.id AS order_id,
    o.order_number,
    o.payment_status AS order_payment_status,

    p.id AS payment_id,
    p.payment_status AS payment_status,
    p.transaction_reference,
    p.paid_at

FROM public.marketplace_orders o

JOIN public.payments p
    ON p.marketplace_order_id = o.id
   AND p.user_id = o.customer_user_id

WHERE LOWER(COALESCE(o.payment_status::text, '')) = 'paid'
  AND LOWER(COALESCE(p.payment_status::text, '')) = 'paid'
  AND LOWER(COALESCE(p.payment_method::text, '')) = 'mpesa'
  AND (
      NULLIF(TRIM(p.transaction_reference::text), '') IS NULL
      OR p.paid_at IS NULL
  )

ORDER BY o.created_at DESC;


-- ============================================================================
-- AUDIT 9: RECENT UNRESOLVED M-PESA ATTEMPTS
-- ============================================================================

SELECT
    p.id AS payment_id,
    p.marketplace_order_id AS order_id,
    o.order_number,

    p.amount,
    p.currency,
    p.payment_status,

    p.created_at,
    p.updated_at,

    CASE
        WHEN p.created_at < NOW() - INTERVAL '30 minutes'
            THEN 'OLDER_THAN_30_MINUTES'

        WHEN p.created_at < NOW() - INTERVAL '10 minutes'
            THEN 'OLDER_THAN_10_MINUTES'

        ELSE 'RECENT'
    END AS age_classification

FROM public.payments p

LEFT JOIN public.marketplace_orders o
    ON o.id = p.marketplace_order_id

WHERE LOWER(COALESCE(p.payment_method::text, '')) = 'mpesa'
  AND LOWER(COALESCE(p.payment_status::text, ''))
      IN ('pending', 'processing')

ORDER BY p.created_at ASC;


-- ============================================================================
-- AUDIT 10: PAYMENT REFERENCES USED MORE THAN ONCE
-- ============================================================================

SELECT
    transaction_reference,
    COUNT(*) AS reference_count,

    ARRAY_AGG(id ORDER BY created_at DESC)
        AS payment_record_ids,

    ARRAY_AGG(marketplace_order_id ORDER BY created_at DESC)
        AS associated_order_ids

FROM public.payments

WHERE LOWER(COALESCE(payment_method::text, '')) = 'mpesa'
  AND NULLIF(TRIM(transaction_reference::text), '') IS NOT NULL

GROUP BY transaction_reference

HAVING COUNT(*) > 1

ORDER BY reference_count DESC;


-- ============================================================================
-- END OF READ-ONLY PAYMENT INTEGRITY AUDIT
-- ============================================================================
