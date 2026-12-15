ALTER TABLE public.calendar_connections
  ADD COLUMN IF NOT EXISTS channel_message text,
  ADD COLUMN IF NOT EXISTS pending_channel_message text;

CREATE INDEX IF NOT EXISTS calendar_connections_generation_idx
  ON public.calendar_connections(user_id,generation,connected);

CREATE INDEX IF NOT EXISTS sync_jobs_generation_ready
  ON public.sync_jobs(user_id,generation,status,retry_at);
