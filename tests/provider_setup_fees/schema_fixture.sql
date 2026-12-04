-- Minimal schema fixture copied from the live MEI One table contracts.
-- This database is disposable and is used only by GitHub Actions.
DO $roles$
BEGIN
  CREATE ROLE anon NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END
$roles$;
DO $roles$
BEGIN
  CREATE ROLE authenticated NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END
$roles$;
DO $roles$
BEGIN
  CREATE ROLE service_role NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END
$roles$;

CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE
AS $uid$
  SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$uid$;

CREATE TABLE public.admin_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id),
  role text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.partner_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users(id),
  partner_type text NOT NULL,
  full_name text NOT NULL,
  business_name text,
  phone text NOT NULL,
  email text NOT NULL,
  location text NOT NULL,
  experience_years integer,
  details text NOT NULL,
  consent boolean NOT NULL,
  consent_at timestamptz NOT NULL DEFAULT now(),
  policy_version text NOT NULL,
  status text NOT NULL DEFAULT 'new',
  review_notes text,
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT partner_applications_status_check
    CHECK (status IN ('new','reviewing','docs_requested','approved','rejected'))
);

CREATE TABLE public.partner_application_subservices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES public.partner_applications(id),
  subservice_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES auth.users(id),
  type text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
);

CREATE TABLE public.services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  commission_pct numeric NOT NULL DEFAULT 15
);

CREATE TABLE public.service_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid()
);

CREATE TABLE public.service_request_costs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_request_id uuid NOT NULL REFERENCES public.service_requests(id),
  cost_type text NOT NULL,
  description text,
  quantity numeric NOT NULL DEFAULT 1,
  unit_amount numeric NOT NULL DEFAULT 0,
  amount numeric NOT NULL DEFAULT 0,
  is_commissionable boolean NOT NULL DEFAULT false,
  is_approved boolean NOT NULL DEFAULT false,
  is_customer_visible boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.service_request_financials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_request_id uuid NOT NULL UNIQUE REFERENCES public.service_requests(id),
  currency text NOT NULL DEFAULT 'KES',
  commissionable_amount numeric NOT NULL DEFAULT 0,
  pass_through_amount numeric NOT NULL DEFAULT 0,
  customer_total numeric NOT NULL DEFAULT 0,
  platform_commission_rate numeric NOT NULL DEFAULT 0.15
    CHECK (platform_commission_rate >= 0 AND platform_commission_rate <= 1),
  platform_commission_amount numeric NOT NULL DEFAULT 0,
  processing_fee_amount numeric NOT NULL DEFAULT 0,
  provider_gross_earnings numeric NOT NULL DEFAULT 0,
  provider_net_payout numeric NOT NULL DEFAULT 0,
  processing_fee_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  calculation_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  financial_status text NOT NULL DEFAULT 'DRAFT'
    CHECK (financial_status IN ('DRAFT','CALCULATED','FINALIZED','PARTIALLY_PAID','PAID','VOID')),
  calculated_at timestamptz,
  finalized_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- A historical finalized record exists before the migration is applied.
INSERT INTO public.service_requests(id)
VALUES ('10000000-0000-4000-8000-000000000001');
INSERT INTO public.service_request_financials(
  id, service_request_id, customer_total, platform_commission_rate,
  platform_commission_amount, provider_gross_earnings, provider_net_payout,
  financial_status
) VALUES (
  '20000000-0000-4000-8000-000000000001',
  '10000000-0000-4000-8000-000000000001',
  100, 0.15, 15, 85, 85, 'FINALIZED'
);

GRANT SELECT ON public.admin_users TO authenticated;
