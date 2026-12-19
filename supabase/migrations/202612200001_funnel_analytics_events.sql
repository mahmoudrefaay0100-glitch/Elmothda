create table if not exists public.analytics_events (
  event_key text primary key,
  event_type text not null check (event_type in ('page_view','add_to_cart','purchase')),
  visitor_id text,
  page_path text,
  order_id text,
  created_at timestamptz not null default now()
);
create index if not exists analytics_events_type_created_idx
  on public.analytics_events (event_type, created_at desc);
create index if not exists analytics_events_visitor_created_idx
  on public.analytics_events (visitor_id, created_at desc)
  where visitor_id is not null;
alter table public.analytics_events enable row level security;
revoke all on table public.analytics_events from anon, authenticated;
grant all on table public.analytics_events to service_role;
