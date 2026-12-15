-- Compatibility migration for the local PostgreSQL integration-test database.
-- It mirrors the operational schema added by the Supabase migrations while
-- retaining the legacy users.google_sub identity used by legacy API tests.
-- This migration is not applied to the hosted Supabase project.

-- Expand the empty Supabase scaffold to represent current Firebase operational state.
-- Additive migration only; no production records are imported.

alter table public.users
  add column if not exists deleting boolean not null default false,
  add column if not exists deletion_requested_at timestamptz;

alter table public.topics
  add column if not exists tag_names text[] not null default '{}',
  add column if not exists pending_schedule_id uuid,
  add column if not exists next_review_at timestamptz,
  add column if not exists importance_order double precision;

alter table public.memory_states
  add column if not exists latest_review_id uuid,
  add column if not exists latest_rating smallint check (latest_rating between 1 and 5);

alter table public.review_schedules
  add column if not exists recovery boolean not null default false;

alter table public.calendar_connections
  add column if not exists generation bigint not null default 0,
  add column if not exists pending_channel_id text,
  add column if not exists pending_channel_token text,
  add column if not exists pending_resource_id text,
  add column if not exists pending_channel_expires_at timestamptz,
  add column if not exists next_reconcile_at timestamptz,
  add column if not exists outbound_job_id uuid,
  add column if not exists inbound_job_id uuid,
  add column if not exists watch_job_id uuid,
  add column if not exists repair_state jsonb not null default '{}'::jsonb,
  add column if not exists oauth_lock_token text,
  add column if not exists oauth_lock_expires_at timestamptz;

alter table public.calendar_events
  add column if not exists published_hash text,
  add column if not exists published_start timestamptz,
  add column if not exists published_end timestamptz;

alter table public.sync_jobs
  add column if not exists generation bigint not null default 0,
  add column if not exists schedule_ids text[] not null default '{}',
  add column if not exists full_sync boolean not null default false,
  add column if not exists periodic boolean not null default false,
  add column if not exists reset_cursor text,
  add column if not exists lease_token text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists expires_at timestamptz;

create index if not exists topics_user_next_review on public.topics(user_id,next_review_at);
create index if not exists topics_user_importance_order on public.topics(user_id,importance_order);
create index if not exists sync_jobs_claimable on public.sync_jobs(status,retry_at,lease_expires_at);
create index if not exists sync_jobs_expiry on public.sync_jobs(expires_at) where expires_at is not null;

create table if not exists public.sync_locks (
  user_id uuid primary key references public.users(id) on delete cascade,
  lease_token text not null,
  lease_expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);
create table if not exists public.calendar_oauth_locks (
  user_id uuid primary key references public.users(id) on delete cascade,
  lease_token text not null,
  lease_expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.account_deletions (
  user_id uuid primary key references public.users(id) on delete cascade,
  status text not null default 'pending' check(status in ('pending','running','retry','completed','failed')),
  attempts integer not null default 0,
  retry_at timestamptz not null default now(),
  lease_token text,
  lease_expires_at timestamptz,
  cleanup_state jsonb not null default '{}'::jsonb,
  last_error text,
  requested_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists account_deletions_ready on public.account_deletions(status,retry_at);

create table if not exists public.mcp_accounts (
  user_id uuid primary key references public.users(id) on delete cascade,
  approval_mode text not null default 'always_ask' check(approval_mode in ('always_ask','always_allow')),
  recent_grant_expiry timestamptz,
  updated_at timestamptz not null default now()
);
create table if not exists public.mcp_clients (
  client_id text primary key,
  client_secret_hash text,
  client_name text,
  redirect_uris text[] not null,
  grant_types text[] not null default '{}',
  response_types text[] not null default '{}',
  token_endpoint_auth_method text not null default 'none',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  expires_at timestamptz
);
create table if not exists public.mcp_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  client_id text not null references public.mcp_clients(client_id) on delete cascade,
  scopes text[] not null default '{}',
  approval_mode text not null default 'always_ask' check(approval_mode in ('always_ask','always_allow')),
  access_token_hash text unique,
  refresh_token_hash text unique,
  access_expires_at timestamptz,
  refresh_expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists mcp_grants_user_client on public.mcp_grants(user_id,client_id);
create table if not exists public.mcp_ephemeral (
  state_hash text primary key,
  kind text not null,
  user_id uuid references public.users(id) on delete cascade,
  client_id text,
  payload jsonb not null default '{}'::jsonb,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists mcp_ephemeral_expiry on public.mcp_ephemeral(expires_at);
create table if not exists public.mcp_actions (
  action_id text primary key,
  user_id uuid not null references public.users(id) on delete cascade,
  client_id text not null,
  grant_id uuid references public.mcp_grants(id) on delete set null,
  idempotency_key text not null,
  action_type text not null,
  preview jsonb not null,
  approval_status text not null default 'pending' check(approval_status in ('pending','approved','rejected','expired','completed')),
  signature_hash text,
  expires_at timestamptz not null,
  receipt jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  unique(user_id,client_id,idempotency_key)
);
create index if not exists mcp_actions_expiry on public.mcp_actions(expires_at);
create table if not exists public.rate_limits (
  bucket_key text primary key,
  window_started_at timestamptz not null,
  request_count integer not null default 0,
  expires_at timestamptz not null
);
create index if not exists rate_limits_expiry on public.rate_limits(expires_at);
create table if not exists public.mcp_configuration (
  config_key text primary key,
  config_value jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists public.push_settings (
  user_id uuid primary key references public.users(id) on delete cascade,
  enabled boolean not null default true,
  preferences jsonb not null default '{}'::jsonb,
  badge_count integer not null default 0,
  updated_at timestamptz not null default now()
);
create table if not exists public.push_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth_secret text not null,
  device_label text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  disabled_at timestamptz
);
create index if not exists push_devices_user on public.push_devices(user_id) where disabled_at is null;
create table if not exists public.push_queue (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  device_id uuid references public.push_devices(id) on delete cascade,
  payload jsonb not null,
  status text not null default 'pending' check(status in ('pending','running','sent','failed','cancelled')),
  attempts integer not null default 0,
  retry_at timestamptz not null default now(),
  lease_token text,
  lease_expires_at timestamptz,
  idempotency_key text not null unique,
  seed_cursor text,
  error text,
  created_at timestamptz not null default now(),
  expires_at timestamptz
);
create index if not exists push_queue_ready on public.push_queue(status,retry_at,lease_expires_at);

alter table public.sync_locks enable row level security;
alter table public.calendar_oauth_locks enable row level security;
alter table public.account_deletions enable row level security;
alter table public.mcp_accounts enable row level security;
alter table public.mcp_clients enable row level security;
alter table public.mcp_grants enable row level security;
alter table public.mcp_ephemeral enable row level security;
alter table public.mcp_actions enable row level security;
alter table public.rate_limits enable row level security;
alter table public.mcp_configuration enable row level security;
alter table public.push_settings enable row level security;
alter table public.push_devices enable row level security;
alter table public.push_queue enable row level security;



-- Keep the legacy PostgreSQL integration-test database aligned with the
-- operational tables/columns required by the Supabase-backed API and worker.
-- Production Supabase schema remains managed by supabase/migrations/.
ALTER TABLE public.calendar_connections
  ADD COLUMN IF NOT EXISTS channel_message text,
  ADD COLUMN IF NOT EXISTS pending_channel_message text;

ALTER TABLE public.mcp_accounts
  ADD COLUMN IF NOT EXISTS recent_expiries jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS authorization_reset jsonb;

ALTER TABLE public.mcp_grants
  ADD COLUMN IF NOT EXISTS grant_handle text,
  ADD COLUMN IF NOT EXISTS client_name text,
  ADD COLUMN IF NOT EXISTS client_host text,
  ADD COLUMN IF NOT EXISTS connected_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS grant_expires_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS mcp_grants_grant_handle_key
  ON public.mcp_grants(grant_handle) WHERE grant_handle IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS mcp_grants_active_user_client_key
  ON public.mcp_grants(user_id, client_id) WHERE revoked_at IS NULL;

ALTER TABLE public.mcp_actions
  ADD COLUMN IF NOT EXISTS action_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS grant_handle text,
  ADD COLUMN IF NOT EXISTS automatic boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS approval_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS execution_mode text;

ALTER TABLE public.mcp_actions DROP CONSTRAINT IF EXISTS mcp_actions_user_id_client_id_idempotency_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS mcp_actions_user_client_action_idempotency_key
  ON public.mcp_actions(user_id, client_id, action_type, idempotency_key);

ALTER TABLE public.push_devices
  ADD COLUMN IF NOT EXISTS binding uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS badge boolean NOT NULL DEFAULT false;
ALTER TABLE public.push_settings
  ADD COLUMN IF NOT EXISTS last_test_at timestamptz;

CREATE INDEX IF NOT EXISTS mcp_actions_grant_id_idx ON public.mcp_actions(grant_id);
CREATE INDEX IF NOT EXISTS mcp_ephemeral_user_id_idx ON public.mcp_ephemeral(user_id);
CREATE INDEX IF NOT EXISTS mcp_grants_client_id_idx ON public.mcp_grants(client_id);
CREATE INDEX IF NOT EXISTS push_queue_device_id_idx ON public.push_queue(device_id);
CREATE INDEX IF NOT EXISTS push_queue_user_id_idx ON public.push_queue(user_id);
