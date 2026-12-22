-- Provider marketplace visibility and provider-specific request claiming.
-- Only active service categories assigned to verified providers with approved evidence are activated.

CREATE OR REPLACE FUNCTION public.list_public_providers(
  p_service_code text DEFAULT NULL,
  p_search text DEFAULT NULL,
  p_location text DEFAULT NULL
)
RETURNS TABLE(
  partner_id uuid, name text, business_name text, full_name text, phone text,
  location text, description text, rating numeric, verified boolean,
  service_codes text[], service_names text[]
)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT
    p.id,
    COALESCE(NULLIF(p.business_name,''), NULLIF(p.full_name,''), 'MEI One provider'),
    p.business_name,
    p.full_name,
    p.phone,
    p.location,
    p.description,
    p.rating,
    p.is_verified,
    array_agg(DISTINCT ss.subservice_code ORDER BY ss.subservice_code),
    array_agg(DISTINCT ss.subservice_name ORDER BY ss.subservice_name)
  FROM public.partners p
  JOIN public.partner_subservices ps
    ON ps.partner_id = p.id AND ps.status = 'approved'
  JOIN public.service_subservices ss
    ON ss.id = ps.subservice_id
   AND ss.provider_registration_enabled = true
   AND ss.is_active = true
  JOIN public.services s
    ON s.id = ss.service_id AND s.is_active = true
  WHERE p.status = 'approved'
    AND p.type = 'service_provider'
    AND p.is_verified = true
    AND (p_service_code IS NULL OR ss.subservice_code = p_service_code)
    AND (p_location IS NULL OR p.location ILIKE '%' || p_location || '%')
    AND (
      p_search IS NULL
      OR COALESCE(p.business_name,p.full_name,'') ILIKE '%' || p_search || '%'
      OR ss.subservice_name ILIKE '%' || p_search || '%'
    )
  GROUP BY p.id,p.business_name,p.full_name,p.phone,p.location,p.description,p.rating,p.is_verified,p.created_at
  ORDER BY p.created_at DESC;
$$;

CREATE OR REPLACE FUNCTION public.claim_provider_service_request(p_request_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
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
  WHERE p.user_id = v_uid
    AND p.type = 'service_provider'
    AND p.status = 'approved'
    AND p.is_verified = true
    AND pp.is_active = true
  LIMIT 1;

  IF v_partner_id IS NULL THEN
    RAISE EXCEPTION 'An active, verified MEI One service-provider account is required';
  END IF;

  SELECT * INTO v_req
  FROM public.service_requests
  WHERE id = p_request_id
  FOR UPDATE;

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
    WHERE ps.partner_id = v_partner_id
      AND ps.status = 'approved'
      AND ss.is_active = true
      AND ss.provider_registration_enabled = true
      AND s.is_active = true
      AND s.id = v_req.service_id
      AND lower(ss.subservice_code) = lower(coalesce(v_req.request_type,''))
  ) THEN
    RAISE EXCEPTION 'You are not approved for the active service category requested';
  END IF;

  UPDATE public.service_requests
  SET provider_id = v_uid,
      status = 'accepted',
      accepted_at = now(),
      updated_at = now()
  WHERE id = v_req.id
    AND provider_id IS NULL
    AND status = 'pending';

  IF NOT FOUND THEN RAISE EXCEPTION 'Another provider has already accepted this request'; END IF;

  UPDATE public.request_offers
  SET status = CASE WHEN provider_id = v_uid THEN 'accepted' ELSE 'cancelled' END
  WHERE request_id = v_req.id AND status = 'pending';

  RETURN jsonb_build_object(
    'success', true,
    'request_id', v_req.id,
    'provider_id', v_partner_id,
    'status', 'accepted'
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_provider_service_request(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_provider_service_request(uuid) TO authenticated;

CREATE INDEX IF NOT EXISTS service_requests_requested_provider_status_created_idx
  ON public.service_requests (requested_provider_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS service_requests_provider_status_created_idx
  ON public.service_requests (provider_id, status, created_at DESC);

UPDATE public.service_subservices ss
SET is_active = true, updated_at = now()
WHERE ss.service_id IN (
  SELECT s.id FROM public.services s WHERE s.service_code = 'provider_network'
)
AND EXISTS (
  SELECT 1
  FROM public.partner_subservices ps
  JOIN public.partners p ON p.id = ps.partner_id
  WHERE ps.subservice_id = ss.id
    AND ps.status = 'approved'
    AND p.type = 'service_provider'
    AND p.status = 'approved'
    AND p.is_verified = true
    AND NOT EXISTS (
      SELECT 1
      FROM unnest(coalesce(ss.required_documents, ARRAY['identity_document']::text[])) AS req(doc_type)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.provider_application_documents d
        WHERE d.application_id = ps.application_id
          AND d.subservice_id = ps.subservice_id
          AND d.document_type = req.doc_type
          AND d.review_status = 'approved'
      )
    )
);

UPDATE public.services s
SET is_active = true, updated_at = now()
WHERE s.service_code = 'provider_network'
  AND EXISTS (
    SELECT 1 FROM public.service_subservices ss
    WHERE ss.service_id = s.id AND ss.is_active = true
  );
