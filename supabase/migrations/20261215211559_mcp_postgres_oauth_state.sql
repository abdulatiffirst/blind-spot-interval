-- Expand the PostgreSQL-backed MCP OAuth model without changing existing grants.
alter table public.mcp_accounts
  add column if not exists recent_expiries jsonb not null default '{}'::jsonb,
  add column if not exists authorization_reset jsonb;

alter table public.mcp_grants
  add column if not exists grant_handle text,
  add column if not exists client_name text,
  add column if not exists client_host text,
  add column if not exists connected_at timestamptz not null default now(),
  add column if not exists grant_expires_at timestamptz;

create unique index if not exists mcp_grants_grant_handle_key
  on public.mcp_grants(grant_handle) where grant_handle is not null;
create unique index if not exists mcp_grants_active_user_client_key
  on public.mcp_grants(user_id, client_id) where revoked_at is null;

-- Cover operational foreign keys so cleanup and joins remain efficient.
create index if not exists mcp_actions_grant_id_idx on public.mcp_actions(grant_id);
create index if not exists mcp_ephemeral_user_id_idx on public.mcp_ephemeral(user_id);
create index if not exists mcp_grants_client_id_idx on public.mcp_grants(client_id);
create index if not exists oauth_states_user_id_idx on public.oauth_states(user_id);
create index if not exists push_queue_device_id_idx on public.push_queue(device_id);
create index if not exists push_queue_user_id_idx on public.push_queue(user_id);
create index if not exists review_corrections_review_id_idx on public.review_corrections(review_id);
create index if not exists sessions_user_id_idx on public.sessions(user_id);
create index if not exists sync_jobs_user_id_idx on public.sync_jobs(user_id);
create index if not exists topic_tags_tag_id_idx on public.topic_tags(tag_id);
