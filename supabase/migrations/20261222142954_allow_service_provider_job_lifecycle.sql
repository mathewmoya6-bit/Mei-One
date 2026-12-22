-- Allow service-provider and home-service jobs to move directly from accepted to in_progress.
-- Preserve the existing driver en_route -> arrived -> in_progress sequence.
CREATE OR REPLACE FUNCTION public.guard_request_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = 'pg_catalog','public'
AS $$
BEGIN
  IF new.status IS NOT DISTINCT FROM old.status THEN RETURN new; END IF;
  IF old.provider_id IS NULL OR auth.uid() IS DISTINCT FROM old.provider_id THEN RETURN new; END IF;
  IF old.service IN ('provider_network','home')
     AND EXISTS (
       SELECT 1 FROM public.partners p
       WHERE p.user_id=auth.uid() AND p.type='service_provider' AND p.status='approved'
     ) THEN
    IF (old.status='accepted' AND new.status IN ('in_progress','cancelled'))
       OR (old.status='in_progress' AND new.status IN ('completed','cancelled')) THEN
      RETURN new;
    END IF;
    RAISE EXCEPTION 'Invalid service-provider status change: % -> %',old.status,new.status;
  END IF;
  IF NOT (
       (old.status='accepted' AND new.status IN ('en_route','cancelled'))
    OR (old.status='en_route' AND new.status IN ('arrived','cancelled'))
    OR (old.status='arrived' AND new.status IN ('in_progress','cancelled'))
    OR (old.status='in_progress' AND new.status IN ('completed','cancelled'))
  ) THEN
    RAISE EXCEPTION 'Invalid status change: % -> %',old.status,new.status;
  END IF;
  RETURN new;
END;
$$;
