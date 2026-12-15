-- Only Google OAuth may create the single owner identity.
create or replace function private.enforce_single_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  allowed_email text;
  auth_provider text;
begin
  select lower(owner_email)
    into allowed_email
    from private.owner_config
   where singleton = true;

  auth_provider := coalesce(new.raw_app_meta_data ->> 'provider', '');

  if auth_provider <> 'google' then
    raise exception 'Blind Spot Interval allows Google OAuth only'
      using errcode = '42501';
  end if;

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
