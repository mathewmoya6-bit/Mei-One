
-- ============================================================
-- MEI ONE MARKETPLACE PAYMENT LINK & INTEGRITY MIGRATION
-- File 19
-- Path: supabase/sql/marketplace-payment-link.sql
--
-- Purpose:
--   Link the existing shared payments table to marketplace orders.
--   Preserve existing service-request payment functionality.
--
-- IMPORTANT:
--   Review and execute manually in Supabase SQL Editor.
--   This migration does not initiate or verify M-Pesa payments.
-- ============================================================

BEGIN;

-- ------------------------------------------------------------
-- 1. Add marketplace order relationship
-- ------------------------------------------------------------

ALTER TABLE public.payments
ADD COLUMN IF NOT EXISTS marketplace_order_id UUID;

-- ------------------------------------------------------------
-- 2. Add foreign key safely
-- ------------------------------------------------------------

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conrelid = 'public.payments'::regclass
          AND conname = 'payments_marketplace_order_id_fkey'
    ) THEN
        ALTER TABLE public.payments
        ADD CONSTRAINT payments_marketplace_order_id_fkey
        FOREIGN KEY (marketplace_order_id)
        REFERENCES public.marketplace_orders(id)
        ON DELETE RESTRICT;
    END IF;
END
$$;

-- ------------------------------------------------------------
-- 3. Lookup indexes
-- ------------------------------------------------------------

CREATE INDEX IF NOT EXISTS
    idx_payments_marketplace_order
ON public.payments (marketplace_order_id)
WHERE marketplace_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS
    idx_payments_marketplace_external_reference
ON public.payments (external_reference)
WHERE external_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS
    idx_payments_marketplace_reconciliation
ON public.payments (payment_status, created_at)
WHERE marketplace_order_id IS NOT NULL
  AND lower(coalesce(payment_method, '')) = 'mpesa';

-- ------------------------------------------------------------
-- 4. Check active payment attempt duplicates
--
-- An order must not have multiple active M-Pesa attempts.
-- Do not silently delete or modify existing payment records.
-- ------------------------------------------------------------

DO $$
DECLARE
    duplicate_count INTEGER;
BEGIN
    SELECT COUNT(*)
    INTO duplicate_count
    FROM (
        SELECT marketplace_order_id
        FROM public.payments
        WHERE marketplace_order_id IS NOT NULL
          AND lower(coalesce(payment_method, '')) = 'mpesa'
          AND payment_status IN ('pending', 'processing')
        GROUP BY marketplace_order_id
        HAVING COUNT(*) > 1
    ) duplicates;

    IF duplicate_count > 0 THEN
        RAISE EXCEPTION
            'Migration stopped: % marketplace orders have multiple active M-Pesa attempts. Resolve duplicates before applying the unique index.',
            duplicate_count;
    END IF;
END
$$;

-- ------------------------------------------------------------
-- 5. Enforce one active M-Pesa attempt per marketplace order
--
-- Failed, cancelled and paid attempts are retained as history.
-- This index applies only to active attempts.
-- ------------------------------------------------------------

CREATE UNIQUE INDEX IF NOT EXISTS
    uq_payments_one_active_marketplace_mpesa_attempt
ON public.payments (marketplace_order_id)
WHERE marketplace_order_id IS NOT NULL
  AND lower(coalesce(payment_method, '')) = 'mpesa'
  AND payment_status IN ('pending', 'processing');

-- ------------------------------------------------------------
-- 6. Prevent reuse of an M-Pesa receipt across payment rows
--
-- Receipt values are stored in transaction_reference.
-- NULL values are allowed while awaiting confirmation.
-- ------------------------------------------------------------

CREATE UNIQUE INDEX IF NOT EXISTS
    uq_payments_mpesa_transaction_receipt
ON public.payments (transaction_reference)
WHERE lower(coalesce(payment_method, '')) = 'mpesa'
  AND transaction_reference IS NOT NULL
  AND transaction_reference <> '';

COMMIT;

-- ============================================================
-- 7. POST-MIGRATION VERIFICATION
-- Run these queries after the migration succeeds.
-- ============================================================

-- Verify marketplace_order_id column
SELECT
    column_name,
    data_type,
    is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'payments'
  AND column_name = 'marketplace_order_id';

-- Verify foreign key
SELECT
    conname,
    pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.payments'::regclass
  AND conname = 'payments_marketplace_order_id_fkey';

-- Verify payment indexes
SELECT
    indexname,
    indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'payments'
  AND indexname LIKE '%marketplace%'
ORDER BY indexname;

-- Check duplicate active attempts
SELECT
    marketplace_order_id,
    COUNT(*) AS active_attempts
FROM public.payments
WHERE marketplace_order_id IS NOT NULL
  AND lower(coalesce(payment_method, '')) = 'mpesa'
  AND payment_status IN ('pending', 'processing')
GROUP BY marketplace_order_id
HAVING COUNT(*) > 1;

-- Check marketplace payment linkage
SELECT
    COUNT(*) AS linked_marketplace_payments
FROM public.payments
WHERE marketplace_order_id IS NOT NULL;
