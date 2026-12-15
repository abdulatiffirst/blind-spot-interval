-- Fresh Supabase identity model: the application profile UUID is the Supabase Auth UUID.
-- This project is empty; no Firebase identity or user records are being converted.
drop policy if exists users_select_self on public.users;
alter table public.users drop constraint if exists users_has_identity;
alter table public.users drop constraint if exists users_auth_user_id_key;
alter table public.users drop constraint if exists users_firebase_uid_key;
alter table public.users drop constraint if exists users_google_sub_key;
alter table public.users drop column if exists auth_user_id;
alter table public.users drop column if exists firebase_uid;
alter table public.users drop column if exists google_sub;
alter table public.users alter column id drop default;
alter table public.users add constraint users_id_auth_user_fkey
  foreign key (id) references auth.users(id) on delete cascade;

create or replace function public.current_app_user_id()
returns uuid
language sql
stable
set search_path = ''
as $$
  select (select auth.uid())
$$;

create policy users_select_self on public.users
for select to authenticated
using (id = (select auth.uid()));
