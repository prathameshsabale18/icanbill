begin;

delete from public.registered_subscription_devices older
using public.registered_subscription_devices newer
where older.user_id = newer.user_id
  and (older.last_seen_at, older.registered_at, older.device_hash)
    < (newer.last_seen_at, newer.registered_at, newer.device_hash);

delete from public.device_sessions;

create unique index if not exists registered_subscription_devices_one_per_user
  on public.registered_subscription_devices (user_id);

create unique index if not exists active_device_auth_sessions_one_per_user
  on public.active_device_auth_sessions (user_id);

create or replace function public.claim_auth_session(
  p_device_id text,
  p_replace_oldest boolean default false
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id uuid := auth.uid();
  v_session_id uuid := nullif(auth.jwt()->>'session_id', '')::uuid;
  v_session_created_at timestamptz;
  v_device_hash text;
  v_registered_device_hash text;
begin
  if v_user_id is null or v_session_id is null then
    raise exception 'Authentication required';
  end if;
  if length(coalesce(p_device_id, '')) < 32 then
    raise exception 'This browser could not establish a secure session. Refresh and try again.';
  end if;
  if not exists (
    select 1
    from public.organization_members member
    where member.user_id = v_user_id
  ) then
    raise exception 'No paid iCanBill account is associated with this login';
  end if;

  perform 1 from auth.users where id = v_user_id for update;

  select auth_session.created_at
  into v_session_created_at
  from auth.sessions auth_session
  where auth_session.id = v_session_id
    and auth_session.user_id = v_user_id;

  if v_session_created_at is null then
    raise exception 'The login session is no longer valid. Sign in again.';
  end if;

  v_device_hash := encode(extensions.digest(p_device_id, 'sha256'), 'hex');

  select device.device_hash
  into v_registered_device_hash
  from public.registered_subscription_devices device
  where device.user_id = v_user_id
  for update;

  if v_registered_device_hash is not null and v_registered_device_hash <> v_device_hash then
    if not coalesce(p_replace_oldest, false) then
      raise exception 'DEVICE_LIMIT_REACHED: This subscription is already active on another browser or device.';
    end if;

    delete from public.registered_subscription_devices
    where user_id = v_user_id;
    delete from public.device_sessions
    where user_id = v_user_id;
  end if;

  insert into public.registered_subscription_devices (user_id, device_hash)
  values (v_user_id, v_device_hash)
  on conflict (user_id, device_hash) do nothing;

  update public.registered_subscription_devices
  set last_seen_at = now()
  where user_id = v_user_id
    and device_hash = v_device_hash;

  insert into public.active_device_auth_sessions (
    user_id,
    device_hash,
    session_id,
    auth_session_created_at
  )
  values (v_user_id, v_device_hash, v_session_id, v_session_created_at)
  on conflict (user_id, device_hash) do update
  set session_id = excluded.session_id,
      auth_session_created_at = excluded.auth_session_created_at,
      updated_at = now();

  perform public.assert_current_auth_session(p_device_id);
end;
$$;

create or replace function public.claim_device_session(p_device_id text, p_tab_id text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id uuid := auth.uid();
  v_device_hash text;
  v_tab_hash text;
  v_active_device_hash text;
  v_active_tab_hash text;
  v_lease_expires_at timestamptz;
begin
  if v_user_id is null then
    raise exception 'Authentication required';
  end if;
  if length(coalesce(p_device_id, '')) < 32 or length(coalesce(p_tab_id, '')) < 32 then
    raise exception 'This browser could not establish a secure session. Refresh and try again.';
  end if;

  perform public.assert_current_auth_session(p_device_id);
  perform 1 from auth.users where id = v_user_id for update;

  v_device_hash := encode(extensions.digest(p_device_id, 'sha256'), 'hex');
  v_tab_hash := encode(extensions.digest(p_tab_id, 'sha256'), 'hex');

  select device.device_hash, device.active_tab_hash, device.lease_expires_at
  into v_active_device_hash, v_active_tab_hash, v_lease_expires_at
  from public.device_sessions device
  where device.user_id = v_user_id
  for update;

  if v_active_device_hash is not null and v_active_device_hash <> v_device_hash then
    raise exception 'This account is already open on another browser or device.';
  end if;
  if v_lease_expires_at > now() and v_active_tab_hash <> v_tab_hash then
    raise exception 'This account is already open in another browser tab.';
  end if;

  insert into public.device_sessions (
    user_id,
    device_hash,
    active_tab_hash,
    lease_expires_at
  )
  values (v_user_id, v_device_hash, v_tab_hash, now() + interval '90 seconds')
  on conflict (user_id) do update
  set device_hash = excluded.device_hash,
      active_tab_hash = excluded.active_tab_hash,
      lease_expires_at = excluded.lease_expires_at,
      updated_at = now();
end;
$$;

create or replace function public.assert_device_access(p_device_id text, p_tab_id text)
returns uuid
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_organization_id uuid;
begin
  perform public.assert_current_auth_session(p_device_id);

  select member.organization_id
  into v_organization_id
  from public.organization_members member
  join public.subscriptions subscription
    on subscription.organization_id = member.organization_id
  join public.device_sessions device
    on device.user_id = member.user_id
   and device.device_hash = encode(extensions.digest(p_device_id, 'sha256'), 'hex')
   and device.active_tab_hash = encode(extensions.digest(p_tab_id, 'sha256'), 'hex')
   and device.lease_expires_at > now()
  where member.user_id = auth.uid()
    and subscription.ends_at > now()
  order by member.created_at
  limit 1;

  if v_organization_id is null then
    raise exception 'Subscription or active browser session required';
  end if;
  return v_organization_id;
end;
$$;

create or replace function public.is_organization_member(p_organization_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, public
as $$
  select exists (
    select 1
    from public.organization_members member
    join public.subscriptions subscription
      on subscription.organization_id = member.organization_id
    join public.active_device_auth_sessions active
      on active.user_id = member.user_id
    join public.registered_subscription_devices registered
      on registered.user_id = active.user_id
     and registered.device_hash = active.device_hash
    join public.device_sessions browser
      on browser.user_id = member.user_id
     and browser.device_hash = active.device_hash
     and browser.lease_expires_at > now()
    where member.organization_id = p_organization_id
      and member.user_id = auth.uid()
      and active.session_id = nullif(auth.jwt()->>'session_id', '')::uuid
      and subscription.ends_at > now()
  );
$$;

revoke all on function public.claim_auth_session(text, boolean) from public, anon;
grant execute on function public.claim_auth_session(text, boolean) to authenticated;
revoke all on function public.claim_device_session(text, text) from public, anon;
grant execute on function public.claim_device_session(text, text) to authenticated;
revoke all on function public.assert_device_access(text, text) from public, anon, authenticated;
revoke all on function public.is_organization_member(uuid) from public, anon;
grant execute on function public.is_organization_member(uuid) to authenticated;

notify pgrst, 'reload schema';

commit;
