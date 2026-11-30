begin;

-- Preserve older cashier/viewer memberships while consolidating the supported
-- role model. Permission overrides are controlled by owner/admin APIs added in
-- the next access-management phase.
alter table public.organization_members
  add column if not exists permissions jsonb not null default '{}'::jsonb;

alter table public.organization_members
  drop constraint if exists organization_members_role_check;
update public.organization_members
set role = case role when 'cashier' then 'staff' when 'viewer' then 'staff' else role end
where role in ('cashier', 'viewer');

alter table public.organization_members
  add constraint organization_members_role_check
  check (role in ('owner', 'admin', 'manager', 'staff'));

create table if not exists public.active_business_context (
  user_id uuid primary key references auth.users(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  updated_at timestamptz not null default now()
);
alter table public.active_business_context enable row level security;
revoke all on public.active_business_context from public, anon, authenticated;

create or replace function public.ensure_current_organization()
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_organization_id uuid;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;

  select context.organization_id into v_organization_id
  from public.active_business_context context
  join public.organization_members member
    on member.organization_id = context.organization_id
   and member.user_id = auth.uid()
  where context.user_id = auth.uid();

  if v_organization_id is null then
    select organization_id into v_organization_id
    from public.organization_members
    where user_id = auth.uid()
    order by
      exists (
        select 1 from public.subscriptions subscription
        where subscription.organization_id = organization_members.organization_id
          and subscription.ends_at > now()
      ) desc,
      exists (
        select 1 from public.subscriptions subscription
        where subscription.organization_id = organization_members.organization_id
          and subscription.ends_at + interval '30 days' > now()
      ) desc,
      created_at, organization_id
    limit 1;
    if v_organization_id is not null then
      insert into public.active_business_context (user_id, organization_id)
      values (auth.uid(), v_organization_id)
      on conflict (user_id) do update
      set organization_id = excluded.organization_id, updated_at = now();
    end if;
  end if;

  if v_organization_id is null then
    raise exception 'No iCanBill business is associated with this login';
  end if;
  return v_organization_id;
end;
$$;

create or replace function public.set_active_business(p_organization_id uuid, p_device_id text)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.assert_current_auth_session(p_device_id);
  if not exists (
    select 1 from public.organization_members
    where user_id = auth.uid() and organization_id = p_organization_id
  ) then
    raise exception 'You do not have access to this business';
  end if;
  insert into public.active_business_context (user_id, organization_id)
  values (auth.uid(), p_organization_id)
  on conflict (user_id) do update
  set organization_id = excluded.organization_id, updated_at = now();
end;
$$;

create or replace function public.get_my_businesses(p_device_id text)
returns table (
  organization_id uuid,
  business_name text,
  member_role text,
  permissions jsonb,
  plan_code text,
  subscription_status text,
  starts_at timestamptz,
  ends_at timestamptz,
  billing_cycle text,
  currency text,
  is_current boolean,
  read_only boolean
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.assert_current_auth_session(p_device_id);
  return query
    select organization.id,
      organization.name,
      member.role,
      member.permissions,
      subscription.plan_code,
      case
        when subscription.ends_at > now() then subscription.status
        when subscription.ends_at + interval '30 days' > now() then 'read_only_grace'
        else 'expired'
      end,
      subscription.starts_at,
      subscription.ends_at,
      subscription.billing_cycle,
      subscription.currency,
      context.organization_id = organization.id,
      subscription.ends_at <= now()
        and subscription.ends_at + interval '30 days' > now()
    from public.organization_members member
    join public.organizations organization on organization.id = member.organization_id
    left join public.subscriptions subscription on subscription.organization_id = organization.id
    left join public.active_business_context context on context.user_id = member.user_id
    where member.user_id = auth.uid()
    order by (context.organization_id = organization.id) desc, member.created_at, organization.name;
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
    join public.registered_subscription_devices device
      on device.user_id = active.user_id
     and device.device_hash = active.device_hash
    join public.active_business_context context
      on context.user_id = member.user_id
     and context.organization_id = member.organization_id
    where member.organization_id = p_organization_id
      and member.user_id = auth.uid()
      and active.session_id = nullif(auth.jwt()->>'session_id', '')::uuid
      and subscription.ends_at + interval '30 days' > now()
  );
$$;

create or replace function public.get_subscription_status(p_device_id text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_subscription public.subscriptions%rowtype;
  v_read_only boolean;
  v_days_remaining integer;
begin
  perform public.assert_current_auth_session(p_device_id);
  update public.registered_subscription_devices
  set last_seen_at = now()
  where user_id = auth.uid()
    and device_hash = encode(extensions.digest(p_device_id, 'sha256'), 'hex');

  select subscription.* into v_subscription
  from public.active_business_context context
  join public.organization_members member
    on member.organization_id = context.organization_id
   and member.user_id = context.user_id
  join public.subscriptions subscription
    on subscription.organization_id = member.organization_id
  where context.user_id = auth.uid();

  if v_subscription.ends_at is null then
    return jsonb_build_object('active', false, 'read_only', false,
      'starts_at', null, 'ends_at', null, 'days_remaining', 0, 'status', 'expired');
  end if;

  v_read_only := v_subscription.ends_at <= now()
    and v_subscription.ends_at + interval '30 days' > now();
  v_days_remaining := greatest(0, ceil(extract(epoch from
    (v_subscription.ends_at - now())) / 86400)::integer);
  return jsonb_build_object(
    'active', v_subscription.ends_at > now(),
    'read_only', v_read_only,
    'read_only_until', case when v_read_only then v_subscription.ends_at + interval '30 days' else null end,
    'starts_at', v_subscription.starts_at,
    'ends_at', v_subscription.ends_at,
    'days_remaining', v_days_remaining,
    'expiry_reminder_due', v_subscription.ends_at > now()
      and v_subscription.ends_at <= now() + interval '5 days',
    'status', case when v_read_only then 'read_only_grace'
      when v_subscription.ends_at <= now() then 'expired'
      else v_subscription.status end,
    'plan_code', v_subscription.plan_code,
    'billing_cycle', v_subscription.billing_cycle,
    'currency', v_subscription.currency
  );
end;
$$;

create or replace function public.get_subscription_status()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_status jsonb;
begin
  perform public.assert_active_auth_session();
  select jsonb_build_object(
      'active', subscription.ends_at > now(),
      'read_only', subscription.ends_at <= now()
        and subscription.ends_at + interval '30 days' > now(),
      'read_only_until', case when subscription.ends_at <= now()
        and subscription.ends_at + interval '30 days' > now()
        then subscription.ends_at + interval '30 days' else null end,
      'starts_at', subscription.starts_at,
      'ends_at', subscription.ends_at,
      'days_remaining', greatest(0, ceil(extract(epoch from
        (subscription.ends_at - now())) / 86400)::integer),
      'status', case when subscription.ends_at > now() then subscription.status
        when subscription.ends_at + interval '30 days' > now() then 'read_only_grace'
        else 'expired' end,
      'plan_code', subscription.plan_code,
      'billing_cycle', subscription.billing_cycle,
      'currency', subscription.currency
    )
    from public.active_business_context context
    join public.subscriptions subscription on subscription.organization_id = context.organization_id
    where context.user_id = auth.uid()
  into v_status;
  return coalesce(v_status, jsonb_build_object(
    'active', false, 'read_only', false, 'starts_at', null,
    'ends_at', null, 'days_remaining', 0, 'status', 'expired'
  ));
end;
$$;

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
          member.role in ('admin', 'manager', 'staff'))
      )
  );
$$;

-- Existing reads now honor the selected business, and a 30-day grace period
-- remains read-only. The write guard also protects snapshot RPCs, which run as
-- SECURITY DEFINER and therefore do not pass through table RLS policies.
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
  select member.organization_id into v_organization_id
  from public.organization_members member
  join public.subscriptions subscription
    on subscription.organization_id = member.organization_id
  join public.active_device_auth_sessions active
    on active.user_id = member.user_id
  join public.active_business_context context
    on context.user_id = member.user_id
   and context.organization_id = member.organization_id
  where member.user_id = auth.uid()
    and active.session_id = nullif(auth.jwt()->>'session_id', '')::uuid
    and exists (
      select 1 from public.device_sessions browser
      where browser.user_id = member.user_id
        and browser.device_hash = active.device_hash
        and browser.active_tab_hash = encode(extensions.digest(p_tab_id, 'sha256'), 'hex')
        and browser.lease_expires_at > now()
    )
    and subscription.ends_at + interval '30 days' > now()
  limit 1;
  if v_organization_id is null then
    raise exception 'This business is outside its subscription read-only period';
  end if;
  return v_organization_id;
end;
$$;

create or replace function public.require_active_business_write()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if new.workspace_revision > old.workspace_revision
     and not public.can_write_business(new.id) then
    raise exception 'This business is read-only. Renew its subscription to make changes.';
  end if;
  return new;
end;
$$;

drop trigger if exists enforce_active_business_write on public.organizations;
create trigger enforce_active_business_write
before update of workspace_revision on public.organizations
for each row execute function public.require_active_business_write();

do $$
declare table_name text;
begin
  foreach table_name in array array[
    'clients','products','invoices','invoice_items','payments','orders',
    'purchase_orders','purchase_order_items','quotations','quotation_items',
    'documents','suppliers','business_settings'
  ] loop
    execute format('drop policy if exists "tenant insert" on public.%I', table_name);
    execute format('drop policy if exists "tenant update" on public.%I', table_name);
    execute format('drop policy if exists "tenant delete" on public.%I', table_name);
    execute format('create policy "tenant insert" on public.%I for insert to authenticated with check (can_write_business(organization_id))', table_name);
    execute format('create policy "tenant update" on public.%I for update to authenticated using (can_write_business(organization_id)) with check (can_write_business(organization_id))', table_name);
    execute format('create policy "tenant delete" on public.%I for delete to authenticated using (can_write_business(organization_id))', table_name);
  end loop;
end;
$$;

drop policy if exists "workspace files access" on storage.objects;
drop policy if exists "business files read" on storage.objects;
drop policy if exists "business files insert" on storage.objects;
drop policy if exists "business files update" on storage.objects;
drop policy if exists "business files delete" on storage.objects;
create policy "business files read" on storage.objects
for select to authenticated
using (
  bucket_id in ('invoice-pdfs', 'documents')
  and (storage.foldername(name))[1] in (
    select member.organization_id::text
    from public.organization_members member
    where member.user_id = auth.uid()
  )
  and exists (
    select 1 from public.organization_members member
    where member.user_id = auth.uid()
      and member.organization_id::text = (storage.foldername(name))[1]
      and public.is_organization_member(member.organization_id)
  )
);
create policy "business files insert" on storage.objects
for insert to authenticated
with check (
  bucket_id in ('invoice-pdfs', 'documents')
  and exists (
    select 1 from public.organization_members member
    where member.user_id = auth.uid()
      and member.organization_id::text = (storage.foldername(name))[1]
      and public.can_write_business(member.organization_id)
  )
);
create policy "business files update" on storage.objects
for update to authenticated
using (
  bucket_id in ('invoice-pdfs', 'documents')
  and exists (
    select 1 from public.organization_members member
    where member.user_id = auth.uid()
      and member.organization_id::text = (storage.foldername(name))[1]
      and public.can_write_business(member.organization_id)
  )
)
with check (
  bucket_id in ('invoice-pdfs', 'documents')
  and exists (
    select 1 from public.organization_members member
    where member.user_id = auth.uid()
      and member.organization_id::text = (storage.foldername(name))[1]
      and public.can_write_business(member.organization_id)
  )
);
create policy "business files delete" on storage.objects
for delete to authenticated
using (
  bucket_id in ('invoice-pdfs', 'documents')
  and exists (
    select 1 from public.organization_members member
    where member.user_id = auth.uid()
      and member.organization_id::text = (storage.foldername(name))[1]
      and public.can_write_business(member.organization_id)
  )
);

revoke all on function public.set_active_business(uuid, text) from public, anon;
revoke all on function public.get_my_businesses(text) from public, anon;
revoke all on function public.can_write_business(uuid) from public, anon;
grant execute on function public.set_active_business(uuid, text) to authenticated;
grant execute on function public.get_my_businesses(text) to authenticated;
grant execute on function public.can_write_business(uuid) to authenticated;

notify pgrst, 'reload schema';
commit;
