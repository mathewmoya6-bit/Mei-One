begin;

create table if not exists public.growth_outreach_events (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid references public.growth_prospect_leads(id) on delete set null,
  event_type text not null check (event_type in (
    'email_sent','email_received','follow_up_scheduled','reply_classified','opt_out','note'
  )),
  channel text not null default 'email' check (channel in ('email','phone','sms','web','other')),
  recipient_email text,
  subject text,
  gmail_message_id text,
  gmail_thread_id text,
  classification text check (classification is null or classification in (
    'interested','not_interested','needs_information','quotation_request',
    'partnership','out_of_office','complaint','unsubscribe','other'
  )),
  body_excerpt text check (body_excerpt is null or char_length(body_excerpt) <= 1000),
  occurred_at timestamptz not null default now(),
  created_by uuid references auth.users(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists growth_outreach_events_lead_occurred_idx
  on public.growth_outreach_events(lead_id, occurred_at desc);
create index if not exists growth_outreach_events_thread_idx
  on public.growth_outreach_events(gmail_thread_id)
  where gmail_thread_id is not null;
create unique index if not exists growth_outreach_events_gmail_message_uidx
  on public.growth_outreach_events(gmail_message_id)
  where gmail_message_id is not null;

create unique index if not exists growth_prospect_leads_type_dedupe_uidx
  on public.growth_prospect_leads(lead_type, dedupe_key)
  where dedupe_key is not null and dedupe_key <> '';

alter table public.growth_outreach_events enable row level security;

drop policy if exists "mei admins manage outreach events" on public.growth_outreach_events;
create policy "mei admins manage outreach events"
  on public.growth_outreach_events
  for all to authenticated
  using (public.is_mei_admin())
  with check (public.is_mei_admin());

grant select, insert, update, delete on public.growth_outreach_events to authenticated;

commit;
