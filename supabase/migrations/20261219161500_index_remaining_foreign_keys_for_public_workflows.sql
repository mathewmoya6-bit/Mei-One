-- Cover remaining foreign keys reported by the project performance advisor.
create index if not exists idx_activity_logs_admin_user
  on public.activity_logs(admin_user_id);
create index if not exists idx_application_events_application
  on public.application_events(application_id);
create index if not exists idx_incident_reports_reporter_user
  on public.incident_reports(reporter_user_id);
create index if not exists idx_marketplace_b2c_refunds_customer_user
  on public.marketplace_b2c_refunds(customer_user_id);
create index if not exists idx_marketplace_b2c_refunds_requested_by
  on public.marketplace_b2c_refunds(requested_by);
create index if not exists idx_partner_services_reviewed_by
  on public.partner_services(reviewed_by);
create index if not exists idx_payment_processing_rates_updated_by
  on public.payment_processing_rates(updated_by);
create index if not exists idx_payments_processing_rate
  on public.payments(processing_rate_id);
create index if not exists idx_payments_service_request
  on public.payments(service_request_id);
create index if not exists idx_provider_ratings_customer
  on public.provider_ratings(customer_id);
create index if not exists idx_service_request_costs_created_by
  on public.service_request_costs(created_by);
create index if not exists idx_service_request_costs_reviewed_by
  on public.service_request_costs(reviewed_by);