-- Preserve Firebase SHA-256 document identifiers as text.
-- Applied to Supabase project mqupnlmgvsftulwdzvnn.
drop policy if exists topic_materials_select_self on public.topic_materials;
drop policy if exists topic_tags_select_self on public.topic_tags;
drop policy if exists memory_states_select_self on public.memory_states;
drop policy if exists review_schedules_select_self on public.review_schedules;
drop policy if exists review_logs_select_self on public.review_logs;
drop policy if exists review_corrections_select_self on public.review_corrections;
drop policy if exists calendar_events_select_self on public.calendar_events;

alter table public.review_logs drop constraint if exists review_logs_topic_id_fkey;
alter table public.review_schedules drop constraint if exists review_schedules_topic_id_fkey;
alter table public.memory_states drop constraint if exists memory_states_topic_id_fkey;
alter table public.topic_tags drop constraint if exists topic_tags_topic_id_fkey;
alter table public.topic_tags drop constraint if exists topic_tags_tag_id_fkey;
alter table public.topic_materials drop constraint if exists topic_materials_topic_id_fkey;
alter table public.topics alter column id type text using id::text;
alter table public.tags alter column id type text using id::text;
alter table public.topic_materials alter column topic_id type text using topic_id::text;
alter table public.topic_tags alter column topic_id type text using topic_id::text;
alter table public.topic_tags alter column tag_id type text using tag_id::text;
alter table public.memory_states alter column topic_id type text using topic_id::text;
alter table public.review_schedules alter column topic_id type text using topic_id::text;
alter table public.review_logs alter column topic_id type text using topic_id::text;

alter table public.topic_materials add constraint topic_materials_topic_id_fkey foreign key (topic_id) references public.topics(id) on delete cascade;
alter table public.topic_tags add constraint topic_tags_topic_id_fkey foreign key (topic_id) references public.topics(id) on delete cascade, add constraint topic_tags_tag_id_fkey foreign key (tag_id) references public.tags(id) on delete cascade;
alter table public.memory_states add constraint memory_states_topic_id_fkey foreign key (topic_id) references public.topics(id) on delete cascade;
alter table public.review_schedules add constraint review_schedules_topic_id_fkey foreign key (topic_id) references public.topics(id) on delete cascade;
alter table public.review_logs add constraint review_logs_topic_id_fkey foreign key (topic_id) references public.topics(id);

create policy topic_materials_select_self on public.topic_materials for select to authenticated using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy topic_tags_select_self on public.topic_tags for select to authenticated using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy memory_states_select_self on public.memory_states for select to authenticated using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy review_schedules_select_self on public.review_schedules for select to authenticated using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy review_logs_select_self on public.review_logs for select to authenticated using(exists(select 1 from public.topics t where t.id=topic_id and t.user_id=public.current_app_user_id()));
create policy review_corrections_select_self on public.review_corrections for select to authenticated using(exists(select 1 from public.review_logs rl join public.topics t on t.id=rl.topic_id where rl.id=review_id and t.user_id=public.current_app_user_id()));
create policy calendar_events_select_self on public.calendar_events for select to authenticated using(exists(select 1 from public.review_schedules rs join public.topics t on t.id=rs.topic_id where rs.id=schedule_id and t.user_id=public.current_app_user_id()));

alter table public.users add column if not exists revision bigint not null default 0;
alter table public.users add column if not exists topic_index_version integer not null default 1;
