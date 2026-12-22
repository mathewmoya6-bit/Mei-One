-- MEI One Growth & Lead Discovery
-- Admin-only prospect pipeline. Buyer leads are limited to opt-in/inbound records.
create table if not exists public.growth_lead_discovery_runs (
  id uuid primary key default gen_random_uuid(),
  source_provider text not null,
  lead_type text not null check (lead_type in ('provider','shop','buyer')),
  search_query text,
  location text,
  category text,
  run_status text not null default 'queued' check (run_status in ('queued','running','completed','partial','failed','cancelled')),
  records_seen integer not null default 0 check (records_seen >= 0),
  leads_created integer not null default 0 check (leads_created >= 0),
  duplicates_skipped integer not null default 0 check (duplicates_skipped >= 0),
  error_message text,
  started_at timestamptz,
  finished_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create table if not exists public.growth_prospect_leads (
  id uuid primary key default gen_random_uuid(),
  lead_type text not null check (lead_type in ('provider','shop','buyer')),
  business_name text,
  contact_name text,
  email text,
  phone text,
  website_url text,
  source_provider text not null default 'manual',
  source_url text,
  source_kind text not null default 'manual' check (source_kind in ('manual','public_web','partner_referral','inbound_signup','ad_campaign','marketplace_enquiry')),
  category text,
  country_code text not null default 'KE',
  county text,
  town text,
  description text,
  consent_status text not null default 'unknown' check (consent_status in ('unknown','public_business_contact','explicit_opt_in','not_required','do_not_contact')),
  lead_status text not null default 'new' check (lead_status in ('new','reviewed','qualified','contacted','converted','dismissed')),
  lead_score integer not null default 0 check (lead_score between 0 and 100),
  dedupe_key text,
  discovery_run_id uuid references public.growth_lead_discovery_runs(id) on delete set null,
  assigned_to uuid references auth.users(id) on delete set null,
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  next_follow_up_at timestamptz,
  notes text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists growth_prospect_leads_dedupe_uq
  on public.growth_prospect_leads(lead_type,dedupe_key)
  where dedupe_key is not null and dedupe_key <> '';
create index if not exists growth_prospect_leads_queue_idx
  on public.growth_prospect_leads(lead_status,lead_type,created_at desc);
create index if not exists growth_prospect_leads_location_idx
  on public.growth_prospect_leads(country_code,county,town);
create index if not exists growth_lead_discovery_runs_created_idx
  on public.growth_lead_discovery_runs(created_at desc);

alter table public.growth_lead_discovery_runs enable row level security;
alter table public.growth_prospect_leads enable row level security;

drop policy if exists "mei admins manage discovery runs" on public.growth_lead_discovery_runs;
create policy "mei admins manage discovery runs"
  on public.growth_lead_discovery_runs for all to authenticated
  using (public.is_mei_admin()) with check (public.is_mei_admin());

drop policy if exists "mei admins manage prospect leads" on public.growth_prospect_leads;
create policy "mei admins manage prospect leads"
  on public.growth_prospect_leads for all to authenticated
  using (public.is_mei_admin()) with check (public.is_mei_admin());

revoke all on public.growth_lead_discovery_runs from anon;
revoke all on public.growth_prospect_leads from anon;
grant select,insert,update,delete on public.growth_lead_discovery_runs to authenticated;
grant select,insert,update,delete on public.growth_prospect_leads to authenticated;
grant all on public.growth_lead_discovery_runs to service_role;
grant all on public.growth_prospect_leads to service_role;

create or replace function public.set_growth_lead_updated_at()
returns trigger language plpgsql set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists growth_prospect_leads_updated_at on public.growth_prospect_leads;
create trigger growth_prospect_leads_updated_at
  before update on public.growth_prospect_leads
  for each row execute function public.set_growth_lead_updated_at();
