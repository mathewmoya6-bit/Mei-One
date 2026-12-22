-- requested_provider_id references auth.users(id), not partners.id.
-- Expose an opaque provider user identifier only through the verified public listing RPC
-- so customer bookings can target the provider account without exposing private contact fields.

DROP FUNCTION IF EXISTS public.list_public_providers(text,text,text);
CREATE FUNCTION public.list_public_providers(
  p_service_code text DEFAULT NULL,
  p_search text DEFAULT NULL,
  p_location text DEFAULT NULL
)
RETURNS TABLE(
  partner_id uuid, provider_user_id uuid, name text, business_name text, full_name text,
  phone text, location text, description text, rating numeric, verified boolean,
  service_codes text[], service_names text[]
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = ''
AS $$
  SELECT p.id,p.user_id,
    COALESCE(NULLIF(p.business_name,''),NULLIF(p.full_name,''),'MEI One provider'),
    p.business_name,p.full_name,p.phone,p.location,p.description,p.rating,p.is_verified,
    array_agg(DISTINCT ss.subservice_code ORDER BY ss.subservice_code),
    array_agg(DISTINCT ss.subservice_name ORDER BY ss.subservice_name)
  FROM public.partners p
  JOIN public.partner_subservices ps ON ps.partner_id=p.id AND ps.status='approved'
  JOIN public.service_subservices ss ON ss.id=ps.subservice_id
    AND ss.provider_registration_enabled=true AND ss.is_active=true
  JOIN public.services s ON s.id=ss.service_id AND s.is_active=true
  WHERE p.status='approved' AND p.type='service_provider' AND p.is_verified=true
    AND (p_service_code IS NULL OR ss.subservice_code=p_service_code)
    AND (p_location IS NULL OR p.location ILIKE '%'||p_location||'%')
    AND (p_search IS NULL OR COALESCE(p.business_name,p.full_name,'') ILIKE '%'||p_search||'%' OR ss.subservice_name ILIKE '%'||p_search||'%')
  GROUP BY p.id,p.user_id,p.business_name,p.full_name,p.phone,p.location,p.description,p.rating,p.is_verified,p.created_at
  ORDER BY p.created_at DESC;
$$;
GRANT EXECUTE ON FUNCTION public.list_public_providers(text,text,text) TO anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION public.claim_provider_service_request(p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE v_uid uuid := auth.uid(); v_partner_id uuid; v_req public.service_requests%ROWTYPE;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in to accept this service request'; END IF;
  SELECT p.id INTO v_partner_id FROM public.partners p
  JOIN public.provider_profiles pp ON pp.user_id=p.user_id
  WHERE p.user_id=v_uid AND p.type='service_provider' AND p.status='approved'
    AND p.is_verified=true AND pp.is_active=true LIMIT 1;
  IF v_partner_id IS NULL THEN RAISE EXCEPTION 'An active, verified MEI One service-provider account is required'; END IF;
  SELECT * INTO v_req FROM public.service_requests WHERE id=p_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Service request not found'; END IF;
  IF v_req.status<>'pending' OR v_req.provider_id IS NOT NULL THEN RAISE EXCEPTION 'This request is no longer available'; END IF;
  IF v_req.requested_provider_id IS NOT NULL AND v_req.requested_provider_id<>v_uid THEN RAISE EXCEPTION 'This request was directed to another provider'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.partner_subservices ps
    JOIN public.service_subservices ss ON ss.id=ps.subservice_id
    JOIN public.services s ON s.id=ss.service_id
    WHERE ps.partner_id=v_partner_id AND ps.status='approved' AND ss.is_active=true
      AND ss.provider_registration_enabled=true AND s.is_active=true AND s.id=v_req.service_id
      AND lower(ss.subservice_code)=lower(coalesce(v_req.request_type,''))
  ) THEN RAISE EXCEPTION 'You are not approved for the active service category requested'; END IF;
  UPDATE public.service_requests SET provider_id=v_uid,status='accepted',accepted_at=now(),updated_at=now()
  WHERE id=v_req.id AND provider_id IS NULL AND status='pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'Another provider has already accepted this request'; END IF;
  RETURN jsonb_build_object('success',true,'request_id',v_req.id,'partner_id',v_partner_id,'status','accepted');
END;
$$;
REVOKE ALL ON FUNCTION public.claim_provider_service_request(uuid) FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.claim_provider_service_request(uuid) TO authenticated;

DROP POLICY IF EXISTS mei_provider_read_requests ON public.service_requests;
CREATE POLICY mei_provider_read_requests ON public.service_requests FOR SELECT TO authenticated
USING (
 provider_id=(SELECT auth.uid()) OR (
  provider_id IS NULL AND status<>ALL(ARRAY['proposed'::text,'cancelled'::text])
  AND service_id IN (SELECT public.my_approved_services())
  AND (requested_provider_id IS NULL OR requested_provider_id=(SELECT auth.uid()))
  AND ((service IS DISTINCT FROM 'home'::text AND service IS DISTINCT FROM 'provider_network'::text)
   OR EXISTS (
    SELECT 1 FROM public.partners p
    JOIN public.partner_subservices ps ON ps.partner_id=p.id
    JOIN public.service_subservices ss ON ss.id=ps.subservice_id
    JOIN public.services s ON s.id=ss.service_id
    WHERE p.user_id=(SELECT auth.uid()) AND p.type='service_provider' AND ps.status='approved'
      AND ss.is_active=true AND ss.provider_registration_enabled=true AND s.is_active=true
      AND lower(ss.subservice_code)=lower(service_requests.request_type)
   ))
 ));
DROP POLICY IF EXISTS mei_provider_claim_update_request ON public.service_requests;
CREATE POLICY mei_provider_claim_update_request ON public.service_requests FOR UPDATE TO authenticated
USING (
 provider_id=(SELECT auth.uid()) OR (
  provider_id IS NULL AND status<>ALL(ARRAY['proposed'::text,'cancelled'::text])
  AND service_id IN (SELECT public.my_approved_services())
  AND (requested_provider_id IS NULL OR requested_provider_id=(SELECT auth.uid()))
  AND ((service IS DISTINCT FROM 'home'::text AND service IS DISTINCT FROM 'provider_network'::text)
   OR EXISTS (
    SELECT 1 FROM public.partners p
    JOIN public.partner_subservices ps ON ps.partner_id=p.id
    JOIN public.service_subservices ss ON ss.id=ps.subservice_id
    JOIN public.services s ON s.id=ss.service_id
    WHERE p.user_id=(SELECT auth.uid()) AND p.type='service_provider' AND ps.status='approved'
      AND ss.is_active=true AND ss.provider_registration_enabled=true AND s.is_active=true
      AND lower(ss.subservice_code)=lower(service_requests.request_type)
   ))
 ))
WITH CHECK (provider_id=(SELECT auth.uid()));

DROP POLICY IF EXISTS mei_validate_targeted_provider_request ON public.service_requests;
CREATE POLICY mei_validate_targeted_provider_request ON public.service_requests AS RESTRICTIVE
FOR INSERT TO authenticated
WITH CHECK (
 requested_provider_id IS NULL OR EXISTS (
  SELECT 1 FROM public.partners p
  JOIN public.partner_subservices ps ON ps.partner_id=p.id
  JOIN public.service_subservices ss ON ss.id=ps.subservice_id
  JOIN public.services s ON s.id=ss.service_id
  WHERE p.user_id=service_requests.requested_provider_id AND p.type='service_provider'
    AND p.status='approved' AND p.is_verified=true AND ps.status='approved'
    AND ss.is_active=true AND ss.provider_registration_enabled=true AND s.is_active=true
    AND s.id=service_requests.service_id
    AND lower(ss.subservice_code)=lower(coalesce(service_requests.request_type,''))
 )
);
