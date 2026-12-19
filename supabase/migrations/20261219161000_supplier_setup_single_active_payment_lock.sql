-- Prevent duplicate concurrent supplier setup STK prompts for one application.
create unique index if not exists marketplace_supplier_setup_payments_one_active_per_application
on public.marketplace_supplier_setup_payments (application_id)
where payment_status in ('pending','processing');
