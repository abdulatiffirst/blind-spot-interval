-- Enforce one human owner before any Supabase Auth account can be created.
-- The owner email is deliberately unset until the owner supplies/confirms it.
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create table if not exists private.owner_config (
  singleton boolean primary key default true check (singleton),
  owner_email text,
  updated_at timestamptz not null default now()
);
insert into private.owner_config(singleton, owner_email)
values (true, null)
on conflict (singleton) do nothing;
revoke all on table private.owner_config from public, anon, authenticated;

create or replace function private.enforce_single_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  allowed_email text;
begin
  select lower(owner_email)
    into allowed_email
    from private.owner_config
   where singleton = true;

  if allowed_email is null or allowed_email = '' then
    raise exception 'Blind Spot Interval owner account has not been configured'
      using errcode = 'P0001';
  end if;

  if new.email is null or lower(new.email) <> allowed_email then
    raise exception 'This Blind Spot Interval instance has a single authorized owner'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

create or replace function private.create_owner_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.users(id, email, display_name)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data ->> 'full_name',
             new.raw_user_meta_data ->> 'name',
             new.email)
  )
  on conflict (id) do update
    set email = excluded.email,
        display_name = excluded.display_name;
  return new;
end;
$$;

drop trigger if exists bsi_enforce_single_owner on auth.users;
create trigger bsi_enforce_single_owner
before insert or update of email on auth.users
for each row execute function private.enforce_single_owner();

drop trigger if exists bsi_create_owner_profile on auth.users;
create trigger bsi_create_owner_profile
after insert on auth.users
for each row execute function private.create_owner_profile();

revoke all on function private.enforce_single_owner() from public, anon, authenticated;
revoke all on function private.create_owner_profile() from public, anon, authenticated;
