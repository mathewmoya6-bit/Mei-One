begin;

alter table public.growth_outreach_events
  drop constraint if exists growth_outreach_events_event_type_check;

alter table public.growth_outreach_events
  add constraint growth_outreach_events_event_type_check
  check (event_type = any (array[
    'email_sent','email_received','delivery_failed','follow_up_scheduled',
    'reply_classified','opt_out','note'
  ]::text[]));

commit;
