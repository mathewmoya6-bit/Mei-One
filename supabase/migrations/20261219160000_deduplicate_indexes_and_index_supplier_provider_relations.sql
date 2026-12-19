-- Remove exact duplicate indexes identified by Supabase's performance advisor.
drop index if exists public.idx_activity_created;
drop index if exists public.partner_apps_user_idx;
drop index if exists public.ride_requests_driver_status_idx;
drop index if exists public.ride_requests_user_idx;

-- Add covering indexes for provider/supplier application joins and foreign keys.
create index if not exists idx_marketplace_supplier_setup_applicant
  on public.marketplace_supplier_setup_payments(applicant_user_id);
create index if not exists idx_partner_application_subservices_subservice
  on public.partner_application_subservices(subservice_id);
create index if not exists idx_partner_applications_provider_package
  on public.partner_applications(provider_package_code);
create index if not exists idx_partner_subservices_application
  on public.partner_subservices(application_id);
create index if not exists idx_partner_subservices_subservice
  on public.partner_subservices(subservice_id);
create index if not exists idx_provider_application_documents_subservice
  on public.provider_application_documents(subservice_id);
create index if not exists idx_provider_setup_payments_package
  on public.provider_setup_payments(package_code);