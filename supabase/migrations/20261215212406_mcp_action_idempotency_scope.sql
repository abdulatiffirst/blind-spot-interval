alter table public.mcp_actions
  drop constraint if exists mcp_actions_user_id_client_id_idempotency_key_key;
create unique index if not exists mcp_actions_user_client_action_idempotency_key
  on public.mcp_actions(user_id,client_id,action_type,idempotency_key);
