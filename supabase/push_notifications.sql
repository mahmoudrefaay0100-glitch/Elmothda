-- Deduplication ledger for web push events.
-- Uses the Supabase service role from the server only.
create table if not exists public.push_events (
    event_key text primary key,
    event_type text not null check (event_type in ('visit', 'cart', 'order')),
    created_at timestamptz not null default now()
);

alter table public.push_events enable row level security;

-- No public policies are intentionally created.
