alter table public.mcp_actions
  add column if not exists action_payload jsonb not null default '{}'::jsonb,
  add column if not exists grant_handle text,
  add column if not exists automatic boolean not null default false,
  add column if not exists approval_expires_at timestamptz,
  add column if not exists execution_mode text;
