-- Provider-network and home-service requests must match an active approved subservice.
-- This prevents a provider from seeing or claiming another provider category's customer request.
DROP POLICY IF EXISTS mei_provider_read_requests ON public.service_requests;
CREATE POLICY mei_provider_read_requests ON public.service_requests
FOR SELECT TO authenticated
USING (
  provider_id = (SELECT auth.uid())
  OR (
    provider_id IS NULL
    AND status <> ALL (ARRAY['proposed'::text,'cancelled'::text])
    AND service_id IN (SELECT public.my_approved_services())
    AND (requested_provider_id IS NULL OR requested_provider_id = (SELECT auth.uid()))
    AND (
      (service IS DISTINCT FROM 'home'::text AND service IS DISTINCT FROM 'provider_network'::text)
      OR EXISTS (
        SELECT 1 FROM public.partners p
        JOIN public.partner_subservices ps ON ps.partner_id=p.id
        JOIN public.service_subservices ss ON ss.id=ps.subservice_id
        JOIN public.services s ON s.id=ss.service_id
        WHERE p.user_id=(SELECT auth.uid()) AND p.type='service_provider'
          AND ps.status='approved' AND ss.is_active=true
          AND ss.provider_registration_enabled=true AND s.is_active=true
          AND lower(ss.subservice_code)=lower(service_requests.request_type)
      )
    )
  )
);
DROP POLICY IF EXISTS mei_provider_claim_update_request ON public.service_requests;
CREATE POLICY mei_provider_claim_update_request ON public.service_requests
FOR UPDATE TO authenticated
USING (
  provider_id = (SELECT auth.uid())
  OR (
    provider_id IS NULL
    AND status <> ALL (ARRAY['proposed'::text,'cancelled'::text])
    AND service_id IN (SELECT public.my_approved_services())
    AND (requested_provider_id IS NULL OR requested_provider_id = (SELECT auth.uid()))
    AND (
      (service IS DISTINCT FROM 'home'::text AND service IS DISTINCT FROM 'provider_network'::text)
      OR EXISTS (
        SELECT 1 FROM public.partners p
        JOIN public.partner_subservices ps ON ps.partner_id=p.id
        JOIN public.service_subservices ss ON ss.id=ps.subservice_id
        JOIN public.services s ON s.id=ss.service_id
        WHERE p.user_id=(SELECT auth.uid()) AND p.type='service_provider'
          AND ps.status='approved' AND ss.is_active=true
          AND ss.provider_registration_enabled=true AND s.is_active=true
          AND lower(ss.subservice_code)=lower(service_requests.request_type)
      )
    )
  )
)
WITH CHECK (provider_id=(SELECT auth.uid()));
