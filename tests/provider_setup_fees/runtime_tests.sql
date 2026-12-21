-- Runtime checks executed only against the disposable CI PostgreSQL database.
DO $test$
DECLARE
  v_user uuid := '30000000-0000-4000-8000-000000000001';
  v_admin uuid := '40000000-0000-4000-8000-000000000001';
  v_basic_app uuid;
  v_pro_app uuid;
  v_unpaid_app uuid;
  v_payment uuid;
  v_request uuid := '10000000-0000-4000-8000-000000000002';
  v_financial_id uuid;
  v_result jsonb;
  v_blocked boolean;
  v_amount numeric;
  v_commission numeric;
  v_gross numeric;
BEGIN
  INSERT INTO auth.users(id) VALUES (v_user),(v_admin);
  INSERT INTO public.admin_users(user_id,role,is_active)
  VALUES (v_admin,'ADMIN',true);
  PERFORM set_config('request.jwt.claim.sub',v_admin::text,true);

  -- Package snapshot and Basic one-category limit.
  INSERT INTO public.partner_applications(
    id,user_id,partner_type,full_name,phone,email,location,details,
    consent,policy_version,provider_package_code
  ) VALUES (
    '50000000-0000-4000-8000-000000000001',v_user,'service_provider',
    'Test Provider','0712345678','provider@example.test','Nairobi',
    'A valid test application description.',true,'2026-11','BASIC'
  ) RETURNING id INTO v_basic_app;

  SELECT provider_setup_fee_amount INTO v_amount
  FROM public.partner_applications WHERE id=v_basic_app;
  IF v_amount <> 100 THEN RAISE EXCEPTION 'Basic fee snapshot mismatch: %',v_amount; END IF;
  IF (SELECT amount_kes FROM public.provider_setup_packages WHERE code='PROFESSIONAL') <> 1500
     OR (SELECT amount_kes FROM public.provider_setup_packages WHERE code='BUSINESS') <> 2500 THEN
    RAISE EXCEPTION 'Professional or Business setup package amount mismatch';
  END IF;

  INSERT INTO public.partner_application_subservices(application_id,subservice_id)
  VALUES (v_basic_app,'60000000-0000-4000-8000-000000000001');

  v_blocked := false;
  BEGIN
    INSERT INTO public.partner_application_subservices(application_id,subservice_id)
    VALUES (v_basic_app,'60000000-0000-4000-8000-000000000002');
  EXCEPTION WHEN OTHERS THEN
    IF position('Basic setup package allows one service category' IN SQLERRM) > 0 THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Basic package accepted a second category'; END IF;

  -- A multi-category application cannot be downgraded to Basic.
  INSERT INTO public.partner_applications(
    id,user_id,partner_type,full_name,phone,email,location,details,
    consent,policy_version,provider_package_code
  ) VALUES (
    '50000000-0000-4000-8000-000000000002',v_user,'service_provider',
    'Second Provider','0712345678','second@example.test','Nairobi',
    'Another valid test application description.',true,'2026-11','PROFESSIONAL'
  ) RETURNING id INTO v_pro_app;
  INSERT INTO public.partner_application_subservices(application_id,subservice_id)
  VALUES
    (v_pro_app,'60000000-0000-4000-8000-000000000003'),
    (v_pro_app,'60000000-0000-4000-8000-000000000004');
  v_blocked := false;
  BEGIN
    UPDATE public.partner_applications SET provider_package_code='BASIC' WHERE id=v_pro_app;
  EXCEPTION WHEN OTHERS THEN
    IF position('Basic setup package allows one service category' IN SQLERRM) > 0 THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Multi-category application was downgraded to Basic'; END IF;

  -- Preliminary approval must precede payment; payment finalization is idempotent.
  PERFORM public.admin_preapprove_provider_application(v_basic_app,'CI preliminary approval');
  INSERT INTO public.provider_setup_payments(
    application_id,user_id,package_code,amount,currency,payment_status,
    account_reference,checkout_request_id,merchant_request_id
  ) VALUES (
    v_basic_app,v_user,'BASIC',100,'KES','processing',
    'PSET-CI-0001','ws_CO_CI0000000001','MRQ_CI0000000001'
  ) RETURNING id INTO v_payment;

  UPDATE public.partner_applications
  SET provider_setup_payment_status='pending'
  WHERE id=v_basic_app;

  v_result := public.finalize_provider_setup_payment(
    'ws_CO_CI0000000001','CI12345678',100,'MRQ_CI0000000001'
  );
  IF coalesce((v_result->>'success')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Payment finalization failed: %',v_result;
  END IF;
  v_result := public.finalize_provider_setup_payment(
    'ws_CO_CI0000000001','CI12345678',100,'MRQ_CI0000000001'
  );
  IF v_result->>'code' <> 'ALREADY_APPROVED' THEN
    RAISE EXCEPTION 'Duplicate callback did not remain idempotent after automatic approval: %',v_result;
  END IF;
  IF (SELECT count(*) FROM public.partners WHERE user_id=v_user AND type='service_provider') <> 1
     OR (SELECT count(*) FROM public.partner_subservices WHERE application_id=v_basic_app) <> 1 THEN
    RAISE EXCEPTION 'Duplicate callback created duplicate provider or category records';
  END IF;;

  -- A Safaricom-verified payment automatically approves the provider account
  -- and provisions a provider profile. Service categories remain pending.
  IF (SELECT status FROM public.partner_applications WHERE id=v_basic_app) <> 'approved'
     OR (SELECT provider_setup_payment_status FROM public.partner_applications WHERE id=v_basic_app) <> 'paid' THEN
    RAISE EXCEPTION 'Verified setup payment did not automatically approve the application';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.partners
    WHERE user_id=v_user AND type='service_provider' AND status='approved' AND is_verified=false
  ) THEN
    RAISE EXCEPTION 'Automatic provider profile was not created in the approved, unverified state';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.provider_profiles
    WHERE user_id=v_user AND is_active=true AND is_online=false AND service_codes='{}'::text[]
  ) THEN
    RAISE EXCEPTION 'Automatic provider location profile is missing or incorrectly activated';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.partner_subservices
    WHERE application_id=v_basic_app AND status='pending'
  ) THEN
    RAISE EXCEPTION 'Requested service category was not held pending separate verification';
  END IF;

  -- A different applicant cannot be activated without a paid setup ledger row.
  INSERT INTO auth.users(id) VALUES ('30000000-0000-4000-8000-000000000002');
  INSERT INTO public.partner_applications(
    id,user_id,partner_type,full_name,phone,email,location,details,
    consent,policy_version,provider_package_code
  ) VALUES (
    '50000000-0000-4000-8000-000000000003',
    '30000000-0000-4000-8000-000000000002','service_provider',
    'Unpaid Provider','0712345679','unpaid@example.test','Nairobi',
    'A valid unpaid test application description.',true,'2026-11','BASIC'
  ) RETURNING id INTO v_unpaid_app;
  INSERT INTO public.partner_application_subservices(application_id,subservice_id)
  VALUES (v_unpaid_app,'60000000-0000-4000-8000-000000000005');
  PERFORM public.admin_preapprove_provider_application(v_unpaid_app,'CI preliminary approval');
  v_blocked := false;
  BEGIN
    UPDATE public.partner_applications SET status='approved' WHERE id=v_unpaid_app;
  EXCEPTION WHEN OTHERS THEN
    IF position('Verified provider setup payment is required' IN SQLERRM) > 0 THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Unpaid application was finally approved'; END IF;
  -- The legacy partner-status route must not bypass the paid-setup gate.
  v_blocked := false;
  BEGIN
    INSERT INTO public.partners(user_id,type,status)
    VALUES ('30000000-0000-4000-8000-000000000002','service_provider','approved');
  EXCEPTION WHEN OTHERS THEN
    IF position('Verified provider setup payment is required before approving a service-provider profile' IN SQLERRM) > 0 THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Legacy partner approval route bypassed setup payment'; END IF;

  -- Amount mismatch must not finalize an active setup payment.
  INSERT INTO public.provider_setup_payments(
    application_id,user_id,package_code,amount,currency,payment_status,
    account_reference,checkout_request_id,merchant_request_id
  ) VALUES (
    v_unpaid_app,'30000000-0000-4000-8000-000000000002','BASIC',100,'KES','processing',
    'PSET-CI-0002','ws_CO_CI0000000002','MRQ_CI0000000002'
  );
  v_blocked := false;
  BEGIN
    PERFORM public.finalize_provider_setup_payment(
      'ws_CO_CI0000000002','CI12345679',99,'MRQ_CI0000000002'
    );
  EXCEPTION WHEN OTHERS THEN
    IF position('Verified payment amount or currency mismatch' IN SQLERRM) > 0 THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Payment amount mismatch was not rejected'; END IF;
  IF (SELECT payment_status FROM public.provider_setup_payments WHERE checkout_request_id='ws_CO_CI0000000002') <> 'processing' THEN
    RAISE EXCEPTION 'Mismatched payment attempt changed state';
  END IF;

  -- Merchant reference mismatch must not alter an already paid ledger row.
  v_blocked := false;
  BEGIN
    PERFORM public.finalize_provider_setup_payment(
      'ws_CO_CI0000000001','CI12345678',100,'WRONG_MERCHANT_REFERENCE'
    );
  EXCEPTION WHEN OTHERS THEN
    IF position('Merchant request ID mismatch' IN SQLERRM) > 0 THEN
      v_blocked := true;
    ELSE
      RAISE;
    END IF;
  END;
  IF NOT v_blocked THEN RAISE EXCEPTION 'Merchant reference mismatch was not rejected'; END IF;

  -- New service catalogue writes and new financial calculations use 0% commission.
  INSERT INTO public.services(commission_pct) VALUES (15) RETURNING commission_pct INTO v_commission;
  IF v_commission <> 0 THEN RAISE EXCEPTION 'Service commission trigger did not force zero'; END IF;

  INSERT INTO public.service_requests(id) VALUES (v_request);
  INSERT INTO public.service_request_costs(
    service_request_id,cost_type,description,quantity,unit_amount,amount,
    is_commissionable,is_approved,is_customer_visible
  ) VALUES
    (v_request,'LABOUR','Labour',1,100,100,true,true,true),
    (v_request,'PARTS','Parts',1,50,50,false,true,true);

  v_financial_id := public.calculate_service_request_financials(v_request);
  SELECT platform_commission_rate,platform_commission_amount,provider_gross_earnings
  INTO v_amount,v_commission,v_gross
  FROM public.service_request_financials WHERE id=v_financial_id;
  IF v_amount <> 0 OR v_commission <> 0 OR v_gross <> 150 THEN
    RAISE EXCEPTION 'Zero-commission financial calculation failed: rate %, commission %, gross %',
      v_amount,v_commission,v_gross;
  END IF;

  -- Existing finalized financial snapshots must remain unchanged.
  UPDATE public.service_request_financials
  SET updated_at=now()
  WHERE id='20000000-0000-4000-8000-000000000001';
  SELECT platform_commission_rate,platform_commission_amount
  INTO v_amount,v_commission
  FROM public.service_request_financials
  WHERE id='20000000-0000-4000-8000-000000000001';
  IF v_amount <> 0.15 OR v_commission <> 15 THEN
    RAISE EXCEPTION 'Historical finalized financial snapshot was modified';
  END IF;
END
$test$;

SELECT 'Provider setup fee database runtime tests passed' AS result;

-- RLS isolation: applicants see only their own payment; admins can review payments.
SET ROLE authenticated;
SELECT set_config('request.jwt.claim.sub','30000000-0000-4000-8000-000000000001',false);
DO $rls$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM public.provider_setup_payments;
  IF v_count <> 1 THEN RAISE EXCEPTION 'Applicant cannot read their own setup payment'; END IF;
END
$rls$;

SELECT set_config('request.jwt.claim.sub','30000000-0000-4000-8000-000000000003',false);
DO $rls$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM public.provider_setup_payments;
  IF v_count <> 0 THEN RAISE EXCEPTION 'Applicant can read another user setup payment'; END IF;
END
$rls$;

SELECT set_config('request.jwt.claim.sub','40000000-0000-4000-8000-000000000001',false);
DO $rls$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM public.provider_setup_payments;
  IF v_count <> 2 THEN RAISE EXCEPTION 'Administrator cannot review all setup payments'; END IF;
END
$rls$;
RESET ROLE;

-- Public package catalogue is readable; payment records and privileged RPCs are not public.
SET ROLE anon;
DO $rls$
DECLARE v_count integer;
BEGIN
  SELECT count(*) INTO v_count FROM public.provider_setup_packages;
  IF v_count <> 3 THEN RAISE EXCEPTION 'Public package catalogue is not readable'; END IF;
END
$rls$;
RESET ROLE;

DO $privileges$
BEGIN
  IF has_table_privilege('anon','public.provider_setup_payments','SELECT') THEN
    RAISE EXCEPTION 'Anonymous users have payment ledger access';
  END IF;
  IF has_table_privilege('authenticated','public.provider_setup_payments','INSERT') THEN
    RAISE EXCEPTION 'Authenticated users can directly insert payment ledger rows';
  END IF;
  IF has_function_privilege('anon','public.guard_basic_provider_category_limit()','EXECUTE') THEN
    RAISE EXCEPTION 'Anonymous users can execute a SECURITY DEFINER trigger function';
  END IF;
  IF has_function_privilege('authenticated','public.guard_provider_setup_application_updates()','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated users can execute an application guard trigger function';
  END IF;
  IF has_function_privilege('anon','public.admin_preapprove_provider_application(uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Anonymous users can preliminarily approve applications';
  END IF;
  IF NOT has_function_privilege('authenticated','public.admin_preapprove_provider_application(uuid,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated admin RPC grant is missing';
  END IF;
  IF has_function_privilege('authenticated','public.finalize_provider_setup_payment(text,text,numeric,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Authenticated users can directly finalize setup payments';
  END IF;
  IF NOT has_function_privilege('service_role','public.finalize_provider_setup_payment(text,text,numeric,text)','EXECUTE') THEN
    RAISE EXCEPTION 'Service-role finalizer grant is missing';
  END IF;
END
$privileges$;

SELECT 'Provider setup fee RLS and privilege tests passed' AS result;
