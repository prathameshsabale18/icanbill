begin;

create table if not exists public.plan_entitlements (
  plan_code text primary key check (plan_code in ('starter', 'professional', 'business')),
  max_users integer not null check (max_users > 0),
  storage_limit_bytes bigint not null check (storage_limit_bytes > 0),
  monthly_ai_credits integer not null check (monthly_ai_credits >= 0),
  updated_at timestamptz not null default now()
);

insert into public.plan_entitlements (plan_code, max_users, storage_limit_bytes, monthly_ai_credits)
values
  ('starter', 1, 1073741824, 20),
  ('professional', 1, 5368709120, 100),
  ('business', 5, 21474836480, 300)
on conflict (plan_code) do update
set max_users = excluded.max_users,
    storage_limit_bytes = excluded.storage_limit_bytes,
    monthly_ai_credits = excluded.monthly_ai_credits,
    updated_at = now();

-- Existing manually activated subscriptions did not carry plan metadata.
-- Preserve their access and attach the least expensive configured entitlement.
update public.subscriptions
set plan_code = coalesce(plan_code, 'starter'),
    billing_cycle = coalesce(billing_cycle, 'monthly'),
    currency = coalesce(currency, 'INR')
where plan_code is null or billing_cycle is null or currency is null;
alter table public.subscriptions alter column plan_code set default 'starter';
alter table public.subscriptions alter column billing_cycle set default 'monthly';
alter table public.subscriptions alter column currency set default 'INR';

alter table public.plan_entitlements enable row level security;
revoke all on public.plan_entitlements from public, anon, authenticated;

create table if not exists public.business_storage_usage (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  used_bytes bigint not null default 0 check (used_bytes >= 0),
  updated_at timestamptz not null default now()
);
alter table public.business_storage_usage enable row level security;
revoke all on public.business_storage_usage from public, anon, authenticated;

create table if not exists public.ai_credit_wallets (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  period_starts_at timestamptz not null,
  period_ends_at timestamptz not null,
  included_remaining integer not null default 0 check (included_remaining >= 0),
  purchased_remaining integer not null default 0 check (purchased_remaining >= 0),
  updated_at timestamptz not null default now()
);
alter table public.ai_credit_wallets enable row level security;
revoke all on public.ai_credit_wallets from public, anon, authenticated;

create table if not exists public.ai_credit_transactions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  transaction_type text not null check (transaction_type in (
    'monthly_allocation', 'ai_included_use', 'ai_purchased_use', 'ai_refund', 'credit_pack_purchase'
  )),
  included_delta integer not null default 0,
  purchased_delta integer not null default 0,
  period_starts_at timestamptz,
  idempotency_key text unique,
  reverses_transaction_id uuid unique references public.ai_credit_transactions(id),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists ai_credit_transactions_business_created_idx
  on public.ai_credit_transactions (organization_id, created_at desc);
alter table public.ai_credit_transactions enable row level security;
revoke all on public.ai_credit_transactions from public, anon, authenticated;

create or replace function public.subscription_credit_window(p_start timestamptz, p_now timestamptz)
returns table (period_start timestamptz, period_end timestamptz)
language plpgsql
immutable
set search_path = pg_catalog
as $$
declare
  v_months integer;
begin
  if p_start is null or p_now < p_start then
    return query select p_start, p_start + interval '1 month';
    return;
  end if;
  v_months := greatest(0,
    extract(year from age(p_now, p_start))::integer * 12
    + extract(month from age(p_now, p_start))::integer);
  if p_start + make_interval(months => v_months) > p_now then
    v_months := greatest(0, v_months - 1);
  end if;
  return query select
    p_start + make_interval(months => v_months),
    p_start + make_interval(months => v_months + 1);
end;
$$;

create or replace function public.consume_ai_credit()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_plan_code text;
  v_credit_limit integer;
  v_subscription_start timestamptz;
  v_subscription_end timestamptz;
  v_period_start timestamptz;
  v_period_end timestamptz;
  v_wallet public.ai_credit_wallets%rowtype;
  v_transaction_id uuid;
  v_included_delta integer := 0;
  v_purchased_delta integer := 0;
  v_key text;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  if not public.can_use_business_ai(v_org_id) then
    raise exception 'AI extraction requires an active, writable business subscription';
  end if;

  select subscription.plan_code, subscription.starts_at, subscription.ends_at
  into v_plan_code, v_subscription_start, v_subscription_end
  from public.subscriptions subscription
  where subscription.organization_id = v_org_id;
  if v_subscription_end is null or v_subscription_end <= now() then
    raise exception 'An active subscription is required to use AI credits';
  end if;

  select entitlements.monthly_ai_credits into v_credit_limit
  from public.plan_entitlements entitlements
  where entitlements.plan_code = v_plan_code;
  if v_credit_limit is null then raise exception 'Plan entitlement is not configured'; end if;

  select credit_window.period_start, credit_window.period_end
  into v_period_start, v_period_end
  from public.subscription_credit_window(v_subscription_start, now()) credit_window;

  insert into public.ai_credit_wallets (
    organization_id, period_starts_at, period_ends_at, included_remaining
  ) values (v_org_id, v_period_start, v_period_end, v_credit_limit)
  on conflict (organization_id) do nothing;

  select * into v_wallet from public.ai_credit_wallets
  where organization_id = v_org_id for update;

  if v_wallet.period_starts_at is distinct from v_period_start then
    update public.ai_credit_wallets
    set period_starts_at = v_period_start,
        period_ends_at = v_period_end,
        included_remaining = v_credit_limit,
        updated_at = now()
    where organization_id = v_org_id
    returning * into v_wallet;
  end if;

  v_key := 'monthly-allocation:' || v_org_id::text || ':' || v_period_start::text;
  insert into public.ai_credit_transactions (
    organization_id, user_id, transaction_type, included_delta,
    period_starts_at, idempotency_key
  ) values (v_org_id, auth.uid(), 'monthly_allocation', v_credit_limit, v_period_start, v_key)
  on conflict (idempotency_key) do nothing;

  if v_wallet.included_remaining > 0 then
    v_included_delta := -1;
  elsif v_wallet.purchased_remaining > 0 then
    v_purchased_delta := -1;
  else
    raise exception 'No AI credits remain for this billing period';
  end if;

  update public.ai_credit_wallets
  set included_remaining = included_remaining + v_included_delta,
      purchased_remaining = purchased_remaining + v_purchased_delta,
      updated_at = now()
  where organization_id = v_org_id
  returning * into v_wallet;

  insert into public.ai_credit_transactions (
    organization_id, user_id, transaction_type, included_delta,
    purchased_delta, period_starts_at
  ) values (
    v_org_id, auth.uid(),
    case when v_included_delta < 0 then 'ai_included_use' else 'ai_purchased_use' end,
    v_included_delta, v_purchased_delta, v_period_start
  ) returning id into v_transaction_id;

  return jsonb_build_object(
    'transaction_id', v_transaction_id,
    'included_remaining', v_wallet.included_remaining,
    'purchased_remaining', v_wallet.purchased_remaining,
    'period_ends_at', v_wallet.period_ends_at
  );
end;
$$;

create or replace function public.refund_ai_credit(p_transaction_id uuid)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_original public.ai_credit_transactions%rowtype;
  v_wallet public.ai_credit_wallets%rowtype;
  v_included_refund integer := 0;
  v_purchased_refund integer := 0;
begin
  if auth.role() <> 'service_role' then
    raise exception 'AI credit refunds are restricted to the trusted server';
  end if;

  select * into v_original from public.ai_credit_transactions
  where id = p_transaction_id
    and transaction_type in ('ai_included_use', 'ai_purchased_use')
  for update;
  if not found then raise exception 'AI credit transaction was not found'; end if;
  v_org_id := v_original.organization_id;

  insert into public.ai_credit_transactions (
    organization_id, user_id, transaction_type, included_delta,
    purchased_delta, period_starts_at, idempotency_key, reverses_transaction_id
  ) values (
    v_org_id, auth.uid(), 'ai_refund', -v_original.included_delta,
    -v_original.purchased_delta, v_original.period_starts_at,
    'refund:' || p_transaction_id::text, p_transaction_id
  ) on conflict (reverses_transaction_id) do nothing;
  if not found then return; end if;

  select * into v_wallet from public.ai_credit_wallets
  where organization_id = v_org_id for update;
  if not found then raise exception 'AI credit wallet was not found'; end if;

  if v_original.purchased_delta < 0 then
    v_purchased_refund := -v_original.purchased_delta;
  elsif v_original.period_starts_at = v_wallet.period_starts_at then
    v_included_refund := -v_original.included_delta;
  end if;

  update public.ai_credit_wallets
  set included_remaining = included_remaining + v_included_refund,
      purchased_remaining = purchased_remaining + v_purchased_refund,
      updated_at = now()
  where organization_id = v_org_id;
end;
$$;

create or replace function public.get_ai_credit_balance()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_plan_code text;
  v_credit_limit integer;
  v_subscription_start timestamptz;
  v_period_start timestamptz;
  v_period_end timestamptz;
  v_wallet public.ai_credit_wallets%rowtype;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  select plan_code, starts_at into v_plan_code, v_subscription_start
  from public.subscriptions where organization_id = v_org_id;
  select monthly_ai_credits into v_credit_limit
  from public.plan_entitlements where plan_code = v_plan_code;
  select credit_window.period_start, credit_window.period_end into v_period_start, v_period_end
  from public.subscription_credit_window(v_subscription_start, now()) credit_window;
  select * into v_wallet from public.ai_credit_wallets where organization_id = v_org_id;
  return jsonb_build_object(
    'included_remaining', case when v_wallet.period_starts_at = v_period_start
      then v_wallet.included_remaining else coalesce(v_credit_limit, 0) end,
    'purchased_remaining', coalesce(v_wallet.purchased_remaining, 0),
    'monthly_allocation', coalesce(v_credit_limit, 0),
    'period_starts_at', v_period_start,
    'period_ends_at', v_period_end
  );
end;
$$;

create or replace function public.get_ai_credit_history(p_limit integer default 50)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_history jsonb;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', transaction.id,
    'type', transaction.transaction_type,
    'included_delta', transaction.included_delta,
    'purchased_delta', transaction.purchased_delta,
    'created_at', transaction.created_at
  ) order by transaction.created_at desc), '[]'::jsonb)
  into v_history
  from (
    select * from public.ai_credit_transactions transaction
    where transaction.organization_id = v_org_id
    order by transaction.created_at desc
    limit greatest(1, least(coalesce(p_limit, 50), 100))
  ) transaction;
  return v_history;
end;
$$;

create or replace function public.get_business_resource_usage()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_storage_used bigint;
  v_storage_limit bigint;
  v_user_count integer;
  v_user_limit integer;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  select coalesce(usage.used_bytes, 0), entitlement.storage_limit_bytes,
    entitlement.max_users
  into v_storage_used, v_storage_limit, v_user_limit
  from public.subscriptions subscription
  join public.plan_entitlements entitlement on entitlement.plan_code = subscription.plan_code
  left join public.business_storage_usage usage on usage.organization_id = subscription.organization_id
  where subscription.organization_id = v_org_id;
  select count(*) into v_user_count from public.organization_members
  where organization_id = v_org_id;
  return jsonb_build_object(
    'file_storage_used_bytes', coalesce(v_storage_used, 0),
    'file_storage_limit_bytes', coalesce(v_storage_limit, 0),
    'user_count', coalesce(v_user_count, 0),
    'user_limit', coalesce(v_user_limit, 0),
    'database_storage_bytes', null,
    'database_storage_scope', 'Supabase project-level monitoring'
  );
end;
$$;

create or replace function public.enforce_storage_quota()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_old_org_id uuid;
  v_new_size bigint;
  v_old_size bigint := 0;
  v_used bigint;
  v_limit bigint;
begin
  if tg_op = 'DELETE' then return old; end if;
  if new.bucket_id not in ('invoice-pdfs', 'documents') then return new; end if;

  v_org_id := nullif((storage.foldername(new.name))[1], '')::uuid;
  v_new_size := greatest(0, coalesce((new.metadata->>'size')::bigint, 0));

  if tg_op = 'UPDATE' and old.bucket_id in ('invoice-pdfs', 'documents') then
    v_old_org_id := nullif((storage.foldername(old.name))[1], '')::uuid;
    v_old_size := greatest(0, coalesce((old.metadata->>'size')::bigint, 0));
    if v_old_org_id is distinct from v_org_id then
      raise exception 'Moving files between businesses is not allowed';
    end if;
  end if;

  if tg_op = 'INSERT' or v_new_size > v_old_size then
    select entitlements.storage_limit_bytes into v_limit
    from public.subscriptions subscription
    join public.plan_entitlements entitlements on entitlements.plan_code = subscription.plan_code
    where subscription.organization_id = v_org_id
      and subscription.ends_at > now();
    if v_limit is null then
      raise exception 'An active plan with storage entitlements is required to upload files';
    end if;
    insert into public.business_storage_usage (organization_id, used_bytes)
    values (v_org_id, 0) on conflict (organization_id) do nothing;
    select used_bytes into v_used from public.business_storage_usage
    where organization_id = v_org_id for update;
    if v_used + greatest(0, v_new_size - v_old_size) > v_limit then
      raise exception 'This upload exceeds the business storage limit';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.track_storage_usage()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_size bigint;
  v_old_size bigint := 0;
begin
  if tg_op = 'DELETE' then
    if old.bucket_id in ('invoice-pdfs', 'documents') then
      v_org_id := nullif((storage.foldername(old.name))[1], '')::uuid;
      v_size := greatest(0, coalesce((old.metadata->>'size')::bigint, 0));
      update public.business_storage_usage
      set used_bytes = greatest(0, used_bytes - v_size), updated_at = now()
      where organization_id = v_org_id;
    end if;
    return old;
  end if;

  if new.bucket_id in ('invoice-pdfs', 'documents') then
    v_org_id := nullif((storage.foldername(new.name))[1], '')::uuid;
    v_size := greatest(0, coalesce((new.metadata->>'size')::bigint, 0));
    if tg_op = 'UPDATE' and old.bucket_id in ('invoice-pdfs', 'documents') then
      v_old_size := greatest(0, coalesce((old.metadata->>'size')::bigint, 0));
    end if;
    insert into public.business_storage_usage (organization_id, used_bytes)
    values (v_org_id, v_size)
    on conflict (organization_id) do update
      set used_bytes = greatest(0, public.business_storage_usage.used_bytes
        + v_size - v_old_size),
          updated_at = now();
  elsif tg_op = 'UPDATE' and old.bucket_id in ('invoice-pdfs', 'documents') then
    v_org_id := nullif((storage.foldername(old.name))[1], '')::uuid;
    v_size := greatest(0, coalesce((old.metadata->>'size')::bigint, 0));
    update public.business_storage_usage
    set used_bytes = greatest(0, used_bytes - v_size), updated_at = now()
    where organization_id = v_org_id;
  end if;
  return new;
end;
$$;

insert into public.business_storage_usage (organization_id, used_bytes)
select (storage.foldername(object.name))[1]::uuid,
  sum(greatest(0, coalesce((object.metadata->>'size')::bigint, 0)))
from storage.objects object
where object.bucket_id in ('invoice-pdfs', 'documents')
  and (storage.foldername(object.name))[1] ~* '^[0-9a-f-]{36}$'
group by (storage.foldername(object.name))[1]
on conflict (organization_id) do update
set used_bytes = excluded.used_bytes, updated_at = now();

drop trigger if exists enforce_business_storage_quota on storage.objects;
create trigger enforce_business_storage_quota
before insert or update of bucket_id, name, metadata on storage.objects
for each row execute function public.enforce_storage_quota();
drop trigger if exists track_business_storage_usage on storage.objects;
create trigger track_business_storage_usage
after insert or update or delete on storage.objects
for each row execute function public.track_storage_usage();

revoke all on function public.consume_ai_credit() from public, anon;
revoke all on function public.refund_ai_credit(uuid) from public, anon, authenticated;
revoke all on function public.get_ai_credit_balance() from public, anon;
revoke all on function public.get_ai_credit_history(integer) from public, anon;
revoke all on function public.get_business_resource_usage() from public, anon;
grant execute on function public.consume_ai_credit() to authenticated;
grant execute on function public.refund_ai_credit(uuid) to service_role;
grant execute on function public.get_ai_credit_balance() to authenticated;
grant execute on function public.get_ai_credit_history(integer) to authenticated;
grant execute on function public.get_business_resource_usage() to authenticated;

notify pgrst, 'reload schema';
commit;
