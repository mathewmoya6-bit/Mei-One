-- Keep provider request claiming under caller privileges and remove the duplicate provider/status index.
CREATE OR REPLACE FUNCTION public.claim_provider_service_request(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_partner_id uuid;
  v_req public.service_requests%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN
    RAISE EXCEPTION 'Sign in to accept this service request';
  END IF;
  SELECT p.id INTO v_partner_id
  FROM public.partners p
  JOIN public.provider_profiles pp ON pp.user_id = p.user_id
  WHERE p.user_id = v_uid AND p.type = 'service_provider'
    AND p.status = 'approved' AND p.is_verified = true AND pp.is_active = true
  LIMIT 1;
  IF v_partner_id IS NULL THEN
    RAISE EXCEPTION 'An active, verified MEI One service-provider account is required';
  END IF;
  SELECT * INTO v_req FROM public.service_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Service request not found'; END IF;
  IF v_req.status <> 'pending' OR v_req.provider_id IS NOT NULL THEN
    RAISE EXCEPTION 'This request is no longer available';
  END IF;
  IF v_req.requested_provider_id IS NOT NULL AND v_req.requested_provider_id <> v_partner_id THEN
    RAISE EXCEPTION 'This request was directed to another provider';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.partner_subservices ps
    JOIN public.service_subservices ss ON ss.id = ps.subservice_id
    JOIN public.services s ON s.id = ss.service_id
    WHERE ps.partner_id = v_partner_id AND ps.status = 'approved'
      AND ss.is_active = true AND ss.provider_registration_enabled = true
      AND s.is_active = true AND s.id = v_req.service_id
      AND lower(ss.subservice_code) = lower(coalesce(v_req.request_type,''))
  ) THEN
    RAISE EXCEPTION 'You are not approved for the active service category requested';
  END IF;
  UPDATE public.service_requests
  SET provider_id = v_uid, status = 'accepted', accepted_at = now(), updated_at = now()
  WHERE id = v_req.id AND provider_id IS NULL AND status = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'Another provider has already accepted this request'; END IF;
  RETURN jsonb_build_object('success',true,'request_id',v_req.id,'partner_id',v_partner_id,'status','accepted');
END;
$$;
REVOKE ALL ON FUNCTION public.claim_provider_service_request(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_provider_service_request(uuid) TO authenticated;
DROP INDEX IF EXISTS public.service_requests_provider_status_created_idx;
