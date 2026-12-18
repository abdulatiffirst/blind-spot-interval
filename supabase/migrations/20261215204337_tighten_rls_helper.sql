-- Applied as 20261215204337_tighten_rls_helper.
create or replace function public.current_app_user_id()
returns uuid
language sql
stable
security invoker
set search_path = public
as $$
  select id from public.users where auth_user_id = (select auth.uid()) limit 1
$$;
revoke all on function public.current_app_user_id() from public;
grant execute on function public.current_app_user_id() to authenticated, service_role;

drop policy if exists users_select_self on public.users;
create policy users_select_self on public.users for select to authenticated
  using (auth_user_id = (select auth.uid()));
