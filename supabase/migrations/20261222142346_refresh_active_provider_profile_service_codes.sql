-- Recompute denormalized provider service codes after the catalogue activation rules run.
UPDATE public.partner_subservices ps
SET status = ps.status
WHERE ps.status = 'approved'
  AND EXISTS (
    SELECT 1
    FROM public.service_subservices ss
    JOIN public.services s ON s.id = ss.service_id
    WHERE ss.id = ps.subservice_id
      AND ss.is_active = true
      AND s.is_active = true
  );
