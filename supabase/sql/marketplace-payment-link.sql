
-- ============================================================
-- MEI ONE MARKETPLACE
-- FILE 19: MARKETPLACE PAYMENT LINK
-- Path: supabase/sql/marketplace-payment-link.sql
--
-- Purpose:
-- Link existing payment records to marketplace orders.
--
-- Safety:
--   - Does not create or initiate payments.
--   - Does not mark orders as paid.
--   - Does not modify existing payment records.
--   - Allows multiple payment attempts for one order.
--   - Prevents deletion of an order that has payment records.
-- ============================================================

BEGIN;

-- 1. Add marketplace order reference to existing payments.
ALTER TABLE public.payments
ADD COLUMN IF NOT EXISTS marketplace_order_id uuid;

-- 2. Add foreign key safely if it does not already exist.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'payments_marketplace_order_id_fkey'
          AND conrelid = 'public.payments'::regclass
    ) THEN
        ALTER TABLE public.payments
        ADD CONSTRAINT payments_marketplace_order_id_fkey
        FOREIGN KEY (marketplace_order_id)
        REFERENCES public.marketplace_orders(id)
        ON DELETE RESTRICT;
    END IF;
END
$$;

-- 3. Index marketplace payment lookups.
CREATE INDEX IF NOT EXISTS
    idx_payments_marketplace_order_id
ON public.payments (marketplace_order_id)
WHERE marketplace_order_id IS NOT NULL;

-- 4. Index user and marketplace order payment history.
CREATE INDEX IF NOT EXISTS
    idx_payments_user_marketplace_order
ON public.payments (user_id, marketplace_order_id)
WHERE marketplace_order_id IS NOT NULL;

-- 5. Document the relationship.
COMMENT ON COLUMN public.payments.marketplace_order_id IS
'Marketplace order associated with this payment attempt. Multiple payment attempts may reference one order.';

COMMIT;

-- ============================================================
-- VERIFICATION
-- Run after applying the migration.
-- ============================================================

SELECT
    column_name,
    data_type,
    is_nullable
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'payments'
  AND column_name = 'marketplace_order_id';

SELECT
    conname,
    pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.payments'::regclass
  AND conname = 'payments_marketplace_order_id_fkey';
