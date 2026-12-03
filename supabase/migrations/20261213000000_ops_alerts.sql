-- Alerts for the owner (server/modules/alerts): what the checks need that wasn't saved anywhere, and what they
-- already told the owner. All of it is service-role only: RLS is on with no policies, and the functions are
-- granted to service_role alone.

-- Things that happened once and would otherwise only be in short-lived logs (a query cancelled by the
-- statement timeout). `detail` is the operation's name, never data.
create table ops_events (
  id bigint generated always as identity primary key,
  kind text not null,
  detail text,
  created_at timestamptz not null default now()
);
create index ops_events_kind_created_idx on ops_events (kind, created_at desc);
alter table ops_events enable row level security;

-- What each kind of client downloaded from Supabase (its egress), per UTC day, as the egress meter counted it.
create table ops_egress (
  day date not null,
  source text not null,
  bytes bigint not null default 0,
  requests integer not null default 0,
  primary key (day, source)
);
alter table ops_egress enable row level security;

-- Each problem the checks found: when it opened, when the owner was last emailed about it, and when it cleared.
create table ops_alerts (
  key text primary key,
  summary text not null,
  opened_at timestamptz not null,
  last_sent_at timestamptz,
  cleared_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table ops_alerts enable row level security;

-- Adds one run's download to today's row for its source.
create function ops_add_egress(p_source text, p_bytes bigint, p_requests integer)
returns void
language sql
set search_path = public
as $$
  insert into ops_egress (day, source, bytes, requests)
  values ((now() at time zone 'utc')::date, p_source, greatest(p_bytes, 0), greatest(p_requests, 0))
  on conflict (day, source) do update
    set bytes = ops_egress.bytes + excluded.bytes, requests = ops_egress.requests + excluded.requests;
$$;

-- The database's size in bytes (the Free plan allows 500 MB).
create function ops_database_size()
returns bigint
language sql
stable
security definer
set search_path = public
as $$ select pg_database_size(current_database()) $$;

revoke all on table ops_events, ops_egress, ops_alerts from anon, authenticated;
revoke all on function ops_add_egress(text, bigint, integer) from public, anon, authenticated;
revoke all on function ops_database_size() from public, anon, authenticated;
grant execute on function ops_add_egress(text, bigint, integer) to service_role;
grant execute on function ops_database_size() to service_role;
