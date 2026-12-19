-- Retire standalone ride/delivery provider offerings while preserving records and marketplace fulfilment.
update public.service_subservices
set provider_registration_enabled = false,
    updated_at = now()
where subservice_code in ('moving', 'transport_boda_errands', 'transport_private_driver')
  and provider_registration_enabled is distinct from false;

-- The top-level MEI Rides and Delivery services were already inactive; keep them inactive.
update public.services
set is_active = false,
    updated_at = now()
where service_code in ('rides', 'delivery')
  and is_active is distinct from false;
