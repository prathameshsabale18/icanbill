begin;

create or replace function public.enforce_business_seat_limit()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_max_users integer;
  v_member_count integer;
begin
  if tg_table_name = 'subscriptions' then
    v_org_id := new.organization_id;
  elsif tg_op = 'DELETE' then
    return old;
  else
    v_org_id := new.organization_id;
  end if;

  select entitlement.max_users into v_max_users
  from public.subscriptions subscription
  join public.plan_entitlements entitlement
    on entitlement.plan_code = subscription.plan_code
  where subscription.organization_id = v_org_id;
  if v_max_users is null then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  select count(*) into v_member_count
  from public.organization_members member
  where member.organization_id = v_org_id;
  if v_member_count > v_max_users then
    raise exception 'This business plan allows up to % users', v_max_users;
  end if;
  if tg_op = 'DELETE' then return old; else return new; end if;
end;
$$;

drop trigger if exists enforce_business_member_seat_limit on public.organization_members;
create constraint trigger enforce_business_member_seat_limit
after insert or update or delete on public.organization_members
deferrable initially deferred
for each row execute function public.enforce_business_seat_limit();

drop trigger if exists enforce_business_plan_seat_limit on public.subscriptions;
create constraint trigger enforce_business_plan_seat_limit
after insert or update on public.subscriptions
deferrable initially deferred
for each row execute function public.enforce_business_seat_limit();

create or replace function public.get_business_team()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_role text;
  v_can_manage boolean;
  v_limit integer;
  v_members jsonb;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  select role, role = 'owner' or (role = 'admin'
      and coalesce((permissions->>'members.manage')::boolean, true))
  into v_role, v_can_manage from public.organization_members
  where organization_id = v_org_id and user_id = auth.uid();
  if v_role is null then raise exception 'You do not have access to this business'; end if;
  select entitlement.max_users into v_limit
  from public.subscriptions subscription
  join public.plan_entitlements entitlement on entitlement.plan_code = subscription.plan_code
  where subscription.organization_id = v_org_id;
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', member.user_id,
    'email', auth_user.email,
    'display_name', coalesce(auth_user.raw_user_meta_data->>'display_name', profile.display_name),
    'role', member.role,
    'permissions', member.permissions
  ) order by case member.role when 'owner' then 0 when 'admin' then 1 when 'manager' then 2 else 3 end, auth_user.email), '[]'::jsonb)
  into v_members
  from public.organization_members member
  left join auth.users auth_user on auth_user.id = member.user_id
  left join public.profiles profile on profile.id = member.user_id
  where member.organization_id = v_org_id;
  return jsonb_build_object(
    'members', v_members,
    'member_count', jsonb_array_length(v_members),
    'max_users', coalesce(v_limit, 0),
    'can_manage', coalesce(v_can_manage, false)
  );
end;
$$;

create or replace function public.add_business_member(
  p_email text,
  p_role text,
  p_permissions jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_actor_role text;
  v_user_id uuid;
  v_plan_code text;
  v_max_users integer;
  v_member_count integer;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  if not public.can_write_business(v_org_id) then
    raise exception 'An active subscription is required to manage business users';
  end if;

  select role into v_actor_role
  from public.organization_members
  where organization_id = v_org_id and user_id = auth.uid();
  if v_actor_role not in ('owner', 'admin') then
    raise exception 'Only the business owner or an admin can manage users';
  end if;
  if v_actor_role = 'admin'
    and not coalesce((select (permissions->>'members.manage')::boolean
      from public.organization_members
      where organization_id = v_org_id and user_id = auth.uid()), true) then
    raise exception 'This admin does not have permission to manage users';
  end if;
  if p_role not in ('admin', 'manager', 'staff') then
    raise exception 'Choose Admin, Manager, or Staff';
  end if;
  if p_role = 'admin' and v_actor_role <> 'owner' then
    raise exception 'Only the owner can grant the Admin role';
  end if;
  if jsonb_typeof(coalesce(p_permissions, '{}'::jsonb)) <> 'object'
    or length(coalesce(p_permissions::text, '')) > 2048 then
    raise exception 'Invalid permission settings';
  end if;
  if exists (
    select 1 from jsonb_each(coalesce(p_permissions, '{}'::jsonb)) permission
    where permission.key not in ('workspace.write', 'members.manage', 'billing.manage', 'settings.manage', 'ai.use')
      or jsonb_typeof(permission.value) <> 'boolean'
  ) then
    raise exception 'Permission settings contain an unknown key or non-boolean value';
  end if;

  select id into v_user_id from auth.users
  where lower(email) = lower(trim(coalesce(p_email, '')))
  limit 1;
  if v_user_id is null then
    raise exception 'The user must create an iCanBill account before being added to a business';
  end if;

  select subscription.plan_code into v_plan_code
  from public.subscriptions subscription
  where subscription.organization_id = v_org_id;
  select max_users into v_max_users from public.plan_entitlements
  where plan_code = v_plan_code;
  perform 1 from public.organizations where id = v_org_id for update;
  select count(*) into v_member_count from public.organization_members
  where organization_id = v_org_id;

  if not exists (
    select 1 from public.organization_members
    where organization_id = v_org_id and user_id = v_user_id
  ) and v_member_count >= coalesce(v_max_users, 0) then
    raise exception 'This plan has reached its % user limit', v_max_users;
  end if;
  if exists (
    select 1 from public.organization_members
    where organization_id = v_org_id and user_id = v_user_id and role = 'owner'
  ) then
    raise exception 'The owner role cannot be changed or reassigned';
  end if;
  if v_actor_role = 'admin' and exists (
    select 1 from public.organization_members
    where organization_id = v_org_id and user_id = v_user_id and role = 'admin'
  ) then
    raise exception 'An admin cannot change another admin';
  end if;

  insert into public.organization_members (organization_id, user_id, role, permissions)
  values (v_org_id, v_user_id, p_role, coalesce(p_permissions, '{}'::jsonb))
  on conflict (organization_id, user_id) do update
  set role = excluded.role, permissions = excluded.permissions;
  return v_user_id;
end;
$$;

create or replace function public.remove_business_member(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_actor_role text;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  if not public.can_write_business(v_org_id) then
    raise exception 'An active subscription is required to manage business users';
  end if;
  select role into v_actor_role from public.organization_members
  where organization_id = v_org_id and user_id = auth.uid();
  if v_actor_role not in ('owner', 'admin') then
    raise exception 'Only the business owner or an admin can manage users';
  end if;
  if v_actor_role = 'admin'
    and not coalesce((select (permissions->>'members.manage')::boolean
      from public.organization_members
      where organization_id = v_org_id and user_id = auth.uid()), true) then
    raise exception 'This admin does not have permission to manage users';
  end if;
  if exists (
    select 1 from public.organization_members
    where organization_id = v_org_id and user_id = p_user_id and role = 'owner'
  ) then
    raise exception 'The owner cannot be removed from the business';
  end if;
  if v_actor_role = 'admin' and exists (
    select 1 from public.organization_members
    where organization_id = v_org_id and user_id = p_user_id and role = 'admin'
  ) then
    raise exception 'An admin cannot remove another admin';
  end if;
  delete from public.organization_members
  where organization_id = v_org_id and user_id = p_user_id;
end;
$$;

-- Staff starts read-only. Owners can grant the broad write permission while
-- the legacy snapshot API is being replaced with per-feature operations.
create or replace function public.can_write_business(p_organization_id uuid)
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
    join public.registered_subscription_devices device
      on device.user_id = active.user_id
     and device.device_hash = active.device_hash
    join public.active_business_context context
      on context.user_id = member.user_id
     and context.organization_id = member.organization_id
    where member.organization_id = p_organization_id
      and member.user_id = auth.uid()
      and active.session_id = nullif(auth.jwt()->>'session_id', '')::uuid
      and exists (
        select 1 from public.device_sessions browser
        where browser.user_id = member.user_id
          and browser.device_hash = active.device_hash
          and browser.lease_expires_at > now()
      )
      and subscription.ends_at > now()
      and (
        member.role = 'owner'
        or coalesce((member.permissions->>'workspace.write')::boolean,
          member.role in ('admin', 'manager'))
      )
  );
$$;

create or replace function public.can_use_business_ai(p_organization_id uuid)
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
    join public.registered_subscription_devices device
      on device.user_id = active.user_id
     and device.device_hash = active.device_hash
    join public.active_business_context context
      on context.user_id = member.user_id
     and context.organization_id = member.organization_id
    where member.organization_id = p_organization_id
      and member.user_id = auth.uid()
      and active.session_id = nullif(auth.jwt()->>'session_id', '')::uuid
      and exists (
        select 1 from public.device_sessions browser
        where browser.user_id = member.user_id
          and browser.device_hash = active.device_hash
          and browser.lease_expires_at > now()
      )
      and subscription.ends_at > now()
      and (
        member.role = 'owner'
        or coalesce((member.permissions->>'ai.use')::boolean,
          member.role in ('admin', 'manager'))
      )
  );
$$;

revoke all on function public.add_business_member(text, text, jsonb) from public, anon;
revoke all on function public.remove_business_member(uuid) from public, anon;
revoke all on function public.get_business_team() from public, anon;
grant execute on function public.add_business_member(text, text, jsonb) to authenticated;
grant execute on function public.remove_business_member(uuid) to authenticated;
grant execute on function public.get_business_team() to authenticated;
revoke all on function public.can_use_business_ai(uuid) from public, anon;
grant execute on function public.can_use_business_ai(uuid) to authenticated;

notify pgrst, 'reload schema';
commit;
