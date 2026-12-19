create table if not exists public.site_visitors (
  visitor_id text primary key,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  visit_count integer not null default 1 check (visit_count >= 1),
  first_page text,
  last_page text,
  source text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.orders add column if not exists visitor_id text;
create index if not exists site_visitors_last_seen_idx on public.site_visitors (last_seen desc);
create index if not exists orders_visitor_id_idx on public.orders (visitor_id) where visitor_id is not null;
alter table public.site_visitors enable row level security;
revoke all on table public.site_visitors from anon, authenticated;
grant all on table public.site_visitors to service_role;
