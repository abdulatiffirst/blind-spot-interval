-- Applied to Supabase project mqupnlmgvsftulwdzvnn as 20261215204208_initial_bsi_schema.
create extension if not exists pgcrypto;

create table public.users (
 id uuid primary key default gen_random_uuid(),
 auth_user_id uuid unique references auth.users(id) on delete cascade,
 firebase_uid text unique,
 google_sub text unique,
 email text,
 display_name text,
 timezone text not null default 'UTC',
 created_at timestamptz not null default now(),
 constraint users_has_identity check (auth_user_id is not null or firebase_uid is not null or google_sub is not null)
);
create or replace function public.current_app_user_id()
returns uuid language sql stable security definer set search_path=public
as $$ select id from public.users where auth_user_id=auth.uid() limit 1 $$;
revoke all on function public.current_app_user_id() from public;
grant execute on function public.current_app_user_id() to authenticated, service_role;

create table public.user_preferences (
 user_id uuid primary key references public.users(id) on delete cascade,
 settings jsonb not null default '{}'::jsonb
);
create table public.topics (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.users(id) on delete cascade,
 title text not null check(char_length(title) between 1 and 200),
 initial_knowledge smallint check(initial_knowledge between 1 and 5),
 importance smallint check(importance between 1 and 5),
 target_retention real not null check(target_retention between 0.8 and 0.97),
 duration integer not null check(duration between 5 and 180),
 status text not null default 'active' check(status in ('active','archived')),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 idempotency_key text
);
create unique index topics_creation_key on public.topics(user_id,idempotency_key) where idempotency_key is not null;
create index topics_user on public.topics(user_id,status);

create table public.topic_materials (
 id uuid primary key default gen_random_uuid(),
 topic_id uuid not null references public.topics(id) on delete cascade,
 text text not null, url text, position integer not null,
 unique(topic_id,position)
);
create table public.tags (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.users(id) on delete cascade,
 name text not null, normalized text not null,
 unique(user_id,normalized)
);
create table public.topic_tags (
 topic_id uuid not null references public.topics(id) on delete cascade,
 tag_id uuid not null references public.tags(id) on delete cascade,
 primary key(topic_id,tag_id)
);
create table public.memory_states (
 topic_id uuid primary key references public.topics(id) on delete cascade,
 card jsonb, stability double precision, difficulty double precision,
 algorithm_version text not null, parameters jsonb not null,
 review_count integer not null default 0, last_review_at timestamptz
);
create table public.review_schedules (
 id uuid primary key default gen_random_uuid(),
 topic_id uuid not null references public.topics(id) on delete cascade,
 ideal_due_at timestamptz not null, scheduled_at timestamptz,
 duration integer not null,
 mode text not null default 'automatic' check(mode in ('automatic','manual')),
 status text not null default 'pending' check(status in ('pending','completed','cancelled')),
 adjustment_reason text, created_at timestamptz not null default now()
);
create unique index one_pending_topic on public.review_schedules(topic_id) where status='pending';
create index schedule_due on public.review_schedules(scheduled_at) where status='pending';

create table public.review_logs (
 id uuid primary key default gen_random_uuid(),
 topic_id uuid not null references public.topics(id),
 schedule_id uuid not null references public.review_schedules(id),
 original_rating smallint not null check(original_rating between 1 and 5),
 mapped_rating smallint not null, completed_at timestamptz not null,
 previous_state jsonb, new_state jsonb not null, fsrs_log jsonb not null,
 algorithm_version text not null, parameters jsonb not null, corrected_at timestamptz,
 unique(schedule_id)
);
create index review_logs_topic_completed on public.review_logs(topic_id,completed_at desc);
create table public.review_corrections (
 id uuid primary key default gen_random_uuid(),
 review_id uuid not null references public.review_logs(id),
 old_rating smallint not null, new_rating smallint not null,
 old_state jsonb not null, corrected_at timestamptz not null default now()
);
create table public.calendar_connections (
 user_id uuid primary key references public.users(id) on delete cascade,
 calendar_id text, encrypted_tokens text not null, scopes text not null,
 sync_token text, channel_id text, channel_token text, resource_id text,
 channel_expires_at timestamptz, connected boolean not null default true,
 last_sync_at timestamptz, error text
);
create table public.calendar_events (
 schedule_id uuid primary key references public.review_schedules(id),
 google_event_id text not null unique, etag text,
 sync_status text not null default 'pending',
 deletion_count integer not null default 0, last_deleted_at timestamptz
);
create table public.sync_jobs (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references public.users(id) on delete cascade,
 type text not null, payload jsonb not null default '{}'::jsonb,
 status text not null default 'pending' check(status in ('pending','running','done','failed')),
 attempts integer not null default 0, retry_at timestamptz not null default now(),
 locked_at timestamptz, idempotency_key text not null unique, error text,
 created_at timestamptz not null default now()
);
create index jobs_ready on public.sync_jobs(status,retry_at);
create table public.sessions (
 id text primary key, user_id uuid not null references public.users(id) on delete cascade,
 csrf text not null, expires_at timestamptz not null
);
create index sessions_expiry on public.sessions(expires_at);
create table public.oauth_states (
 id text primary key, kind text not null,
 user_id uuid references public.users(id) on delete cascade,
 nonce text not null, verifier text not null, expires_at timestamptz not null
);

alter table public.users enable row level security;
alter table public.user_preferences enable row level security;
alter table public.topics enable row level security;
alter table public.topic_materials enable row level security;
alter table public.tags enable row level security;
alter table public.topic_tags enable row level security;
alter table public.memory_states enable row level security;
alter table public.review_schedules enable row level security;
alter table public.review_logs enable row level security;
alter table public.review_corrections enable row level security;
alter table public.calendar_connections enable row level security;
alter table public.calendar_events enable row level security;
alter table public.sync_jobs enable row level security;
alter table public.sessions enable row level security;
alter table public.oauth_states enable row level security;

create policy users_select_self on public.users for select to authenticated
 using(auth_user_id=auth.uid());
create policy preferences_select_self on public.user_preferences for select to authenticated
 using(user_id=public.current_app_user_id());
create policy topics_select_self on public.topics for select to authenticated
 using(user_id=public.current_app_user_id());
create policy topic_materials_select_self on public.topic_materials for select to authenticated
 using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy tags_select_self on public.tags for select to authenticated
 using(user_id=public.current_app_user_id());
create policy topic_tags_select_self on public.topic_tags for select to authenticated
 using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy memory_states_select_self on public.memory_states for select to authenticated
 using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy review_schedules_select_self on public.review_schedules for select to authenticated
 using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy review_logs_select_self on public.review_logs for select to authenticated
 using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy review_corrections_select_self on public.review_corrections for select to authenticated
 using(exists(select 1 from public.review_logs rl join public.topics t on t.id=rl.topic_id where rl.id=review_id and t.user_id=public.current_app_user_id()));
create policy calendar_events_select_self on public.calendar_events for select to authenticated
 using(exists(select 1 from public.review_schedules rs join public.topics t on t.id=rs.topic_id where rs.id=schedule_id and t.user_id=public.current_app_user_id()));
-- No authenticated-client policies on Calendar secrets, worker jobs, sessions or OAuth state.
