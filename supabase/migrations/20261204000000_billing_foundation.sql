begin;

create table if not exists public.plan_prices (
  plan_code text not null references public.plan_entitlements(plan_code),
  currency text not null check (currency in ('INR', 'USD')),
  billing_cycle text not null check (billing_cycle in ('monthly', 'annual')),
  amount_minor bigint not null check (amount_minor > 0),
  updated_at timestamptz not null default now(),
  primary key (plan_code, currency, billing_cycle)
);
insert into public.plan_prices (plan_code, currency, billing_cycle, amount_minor)
values
  ('starter', 'INR', 'monthly', 29900), ('starter', 'INR', 'annual', 299000),
  ('professional', 'INR', 'monthly', 49900), ('professional', 'INR', 'annual', 499000),
  ('business', 'INR', 'monthly', 99900), ('business', 'INR', 'annual', 999000),
  ('starter', 'USD', 'monthly', 499), ('starter', 'USD', 'annual', 4999),
  ('professional', 'USD', 'monthly', 799), ('professional', 'USD', 'annual', 7999),
  ('business', 'USD', 'monthly', 1499), ('business', 'USD', 'annual', 14999)
on conflict (plan_code, currency, billing_cycle) do update
set amount_minor = excluded.amount_minor, updated_at = now();
alter table public.plan_prices enable row level security;
revoke all on public.plan_prices from public, anon, authenticated;

alter table public.subscriptions
  add column if not exists provider text check (provider in ('razorpay', 'stripe')),
  add column if not exists provider_customer_id text,
  add column if not exists provider_subscription_id text,
  add column if not exists cancel_at_period_end boolean not null default false,
  add column if not exists canceled_at timestamptz;
alter table public.subscriptions drop constraint if exists subscriptions_status_check;
alter table public.subscriptions add constraint subscriptions_status_check
  check (status in ('active', 'trialing', 'past_due', 'cancelled'));
create unique index if not exists subscriptions_provider_subscription_id_unique
  on public.subscriptions (provider, provider_subscription_id)
  where provider_subscription_id is not null;

create table if not exists public.billing_checkout_orders (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  requested_by uuid not null references auth.users(id),
  provider text not null check (provider in ('razorpay', 'stripe')),
  plan_code text not null references public.plan_entitlements(plan_code),
  billing_cycle text not null check (billing_cycle in ('monthly', 'annual')),
  currency text not null check (currency in ('INR', 'USD')),
  amount_minor bigint not null check (amount_minor > 0),
  status text not null default 'pending' check (status in ('pending', 'paid', 'failed', 'cancelled')),
  idempotency_key uuid not null unique,
  provider_checkout_id text,
  provider_subscription_id text,
  checkout_url text,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index if not exists billing_orders_business_created_idx
  on public.billing_checkout_orders (organization_id, created_at desc);
alter table public.billing_checkout_orders enable row level security;
revoke all on public.billing_checkout_orders from public, anon, authenticated;

create table if not exists public.billing_webhook_events (
  provider text not null check (provider in ('razorpay', 'stripe')),
  event_id text not null,
  event_type text not null,
  payload_sha256 text not null,
  event_created_at timestamptz,
  processed_at timestamptz not null default now(),
  primary key (provider, event_id)
);
alter table public.billing_webhook_events enable row level security;
revoke all on public.billing_webhook_events from public, anon, authenticated;

create table if not exists public.billing_payment_transactions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  checkout_order_id uuid references public.billing_checkout_orders(id),
  provider text not null check (provider in ('razorpay', 'stripe')),
  provider_payment_id text not null,
  amount_minor bigint not null check (amount_minor >= 0),
  currency text not null check (currency in ('INR', 'USD')),
  status text not null check (status in ('succeeded', 'failed', 'refunded')),
  created_at timestamptz not null default now(),
  unique (provider, provider_payment_id)
);
create index if not exists billing_payment_transactions_business_idx
  on public.billing_payment_transactions (organization_id, created_at desc);
alter table public.billing_payment_transactions enable row level security;
revoke all on public.billing_payment_transactions from public, anon, authenticated;

create or replace function public.prepare_subscription_checkout(
  p_plan_code text,
  p_billing_cycle text,
  p_currency text,
  p_provider text,
  p_idempotency_key uuid
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_role text;
  v_permissions jsonb;
  v_amount bigint;
  v_order public.billing_checkout_orders%rowtype;
begin
  perform public.assert_active_auth_session();
  v_org_id := public.ensure_current_organization();
  select role, permissions into v_role, v_permissions
  from public.organization_members
  where organization_id = v_org_id and user_id = auth.uid();
  if v_role <> 'owner' and not (
    v_role = 'admin' and coalesce((v_permissions->>'billing.manage')::boolean, true)
  ) then
    raise exception 'Only the owner or an authorized admin can change billing';
  end if;
  if p_plan_code not in ('starter', 'professional', 'business')
    or p_billing_cycle not in ('monthly', 'annual')
    or p_currency not in ('INR', 'USD')
    or p_provider <> (case when p_currency = 'INR' then 'razorpay' else 'stripe' end)
    or p_idempotency_key is null then
    raise exception 'Invalid plan or payment configuration';
  end if;
  select amount_minor into v_amount from public.plan_prices
  where plan_code = p_plan_code and currency = p_currency and billing_cycle = p_billing_cycle;
  if v_amount is null then raise exception 'Price is not configured for this plan'; end if;

  select * into v_order from public.billing_checkout_orders
  where idempotency_key = p_idempotency_key for update;
  if found then
    if v_order.organization_id <> v_org_id or v_order.plan_code <> p_plan_code
      or v_order.billing_cycle <> p_billing_cycle or v_order.currency <> p_currency
      or v_order.provider <> p_provider then
      raise exception 'Idempotency key was already used for a different checkout';
    end if;
  else
    insert into public.billing_checkout_orders (
      organization_id, requested_by, provider, plan_code,
      billing_cycle, currency, amount_minor, idempotency_key
    ) values (
      v_org_id, auth.uid(), p_provider, p_plan_code,
      p_billing_cycle, p_currency, v_amount, p_idempotency_key
    ) returning * into v_order;
  end if;

  return jsonb_build_object(
    'order_id', v_order.id,
    'organization_id', v_org_id,
    'provider', v_order.provider,
    'plan_code', v_order.plan_code,
    'billing_cycle', v_order.billing_cycle,
    'currency', v_order.currency,
    'amount_minor', v_order.amount_minor,
    'status', v_order.status,
    'provider_checkout_id', v_order.provider_checkout_id,
    'checkout_url', v_order.checkout_url
  );
end;
$$;

create or replace function public.attach_provider_checkout(
  p_order_id uuid,
  p_provider_checkout_id text,
  p_provider_subscription_id text,
  p_checkout_url text
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception 'Payment checkout is restricted to the trusted server';
  end if;
  update public.billing_checkout_orders
  set provider_checkout_id = p_provider_checkout_id,
      provider_subscription_id = coalesce(p_provider_subscription_id, provider_subscription_id),
      checkout_url = p_checkout_url
  where id = p_order_id and status = 'pending';
  if not found then raise exception 'Pending checkout order was not found'; end if;
end;
$$;

create or replace function public.process_verified_billing_event(
  p_provider text,
  p_event_id text,
  p_event_type text,
  p_payload_sha256 text,
  p_event_created_at timestamptz,
  p_order_id uuid,
  p_provider_subscription_id text,
  p_provider_customer_id text,
  p_provider_payment_id text,
  p_status text,
  p_period_start timestamptz,
  p_period_end timestamptz,
  p_amount_minor bigint,
  p_currency text
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_order public.billing_checkout_orders%rowtype;
  v_subscription public.subscriptions%rowtype;
  v_org_id uuid;
  v_plan_code text;
  v_cycle text;
  v_currency text;
  v_expected_amount bigint;
  v_inserted integer;
  v_initial_checkout boolean := false;
begin
  if auth.role() <> 'service_role' then
    raise exception 'Verified billing events are restricted to the trusted server';
  end if;
  if p_provider not in ('razorpay', 'stripe')
    or p_event_id is null or length(p_event_id) = 0
    or p_status not in ('active', 'past_due', 'cancelled')
    or p_payload_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid verified billing event';
  end if;

  insert into public.billing_webhook_events (
    provider, event_id, event_type, payload_sha256, event_created_at
  ) values (
    p_provider, p_event_id, p_event_type, p_payload_sha256, p_event_created_at
  ) on conflict (provider, event_id) do nothing;
  get diagnostics v_inserted = row_count;
  if v_inserted = 0 then return jsonb_build_object('duplicate', true); end if;

  if p_order_id is not null then
    select * into v_order from public.billing_checkout_orders
    where id = p_order_id and provider = p_provider for update;
    if not found then raise exception 'Checkout order was not found'; end if;
    v_org_id := v_order.organization_id;
    if v_order.status = 'paid' then
      select subscription.* into v_subscription
      from public.subscriptions subscription
      where subscription.organization_id = v_order.organization_id
        and subscription.provider = p_provider
        and subscription.provider_subscription_id = p_provider_subscription_id
      for update;
      if not found then raise exception 'Paid checkout does not match the active provider subscription'; end if;
      v_plan_code := v_subscription.plan_code;
      v_cycle := v_subscription.billing_cycle;
      v_currency := v_subscription.currency;
      select amount_minor into v_expected_amount from public.plan_prices
      where plan_code = v_plan_code and billing_cycle = v_cycle and currency = v_currency;
      if p_status = 'active' and (p_amount_minor is distinct from v_expected_amount
        or p_currency is distinct from v_currency) then
        raise exception 'Verified renewal amount or currency does not match the subscription plan';
      end if;
    else
      v_initial_checkout := true;
      v_plan_code := v_order.plan_code;
      v_cycle := v_order.billing_cycle;
      v_currency := v_order.currency;
      v_expected_amount := v_order.amount_minor;
    end if;
    if p_status = 'active' and (p_amount_minor is distinct from v_expected_amount
      or p_currency is distinct from v_currency) then
      raise exception 'Verified payment amount or currency does not match the checkout order';
    end if;
  else
    select subscription.* into v_subscription
    from public.subscriptions subscription
    where subscription.provider = p_provider
      and subscription.provider_subscription_id = p_provider_subscription_id
    for update;
    if not found then raise exception 'Provider subscription was not found'; end if;
    if p_event_created_at is not null and v_subscription.updated_at > p_event_created_at then
      return jsonb_build_object('duplicate', true, 'stale', true);
    end if;
    v_org_id := v_subscription.organization_id;
    v_plan_code := v_subscription.plan_code;
    v_cycle := v_subscription.billing_cycle;
    v_currency := v_subscription.currency;
    if p_status = 'active' then
      select amount_minor into v_expected_amount from public.plan_prices
      where plan_code = v_plan_code and billing_cycle = v_cycle and currency = v_currency;
      if p_amount_minor is distinct from v_expected_amount or p_currency is distinct from v_currency then
        raise exception 'Verified renewal amount or currency does not match the subscription plan';
      end if;
    end if;
  end if;

  if p_status = 'active' then
    if p_period_start is null or p_period_end is null or p_period_end <= p_period_start then
      raise exception 'Provider billing period dates are invalid';
    end if;
    insert into public.subscriptions (
      organization_id, starts_at, ends_at, plan_code, billing_cycle, currency,
      status, provider, provider_customer_id, provider_subscription_id,
      cancel_at_period_end, canceled_at, updated_at
    ) values (
      v_org_id, p_period_start, p_period_end, v_plan_code, v_cycle, v_currency,
      'active', p_provider, p_provider_customer_id, p_provider_subscription_id,
      false, null, coalesce(p_event_created_at, now())
    ) on conflict (organization_id) do update
      set starts_at = excluded.starts_at,
          ends_at = excluded.ends_at,
          plan_code = excluded.plan_code,
          billing_cycle = excluded.billing_cycle,
          currency = excluded.currency,
          status = 'active',
          provider = excluded.provider,
          provider_customer_id = coalesce(excluded.provider_customer_id, public.subscriptions.provider_customer_id),
          provider_subscription_id = coalesce(excluded.provider_subscription_id, public.subscriptions.provider_subscription_id),
          cancel_at_period_end = false,
          canceled_at = null,
          updated_at = coalesce(p_event_created_at, now());
  elsif p_status = 'past_due' then
    update public.subscriptions
    set status = 'past_due', updated_at = coalesce(p_event_created_at, now())
    where organization_id = v_org_id;
  else
    update public.subscriptions
    set status = 'cancelled', canceled_at = coalesce(p_event_created_at, now()),
        cancel_at_period_end = false, updated_at = coalesce(p_event_created_at, now())
    where organization_id = v_org_id;
  end if;

  if p_order_id is not null and v_initial_checkout then
    update public.billing_checkout_orders
    set status = case when p_status = 'active' then 'paid'
      when p_status = 'past_due' then 'failed' else 'cancelled' end,
      completed_at = now(),
      provider_subscription_id = coalesce(p_provider_subscription_id, provider_subscription_id)
    where id = p_order_id;
  end if;

  if p_provider_payment_id is not null and p_status = 'active' then
    insert into public.billing_payment_transactions (
      organization_id, checkout_order_id, provider, provider_payment_id,
      amount_minor, currency, status
    ) values (
      v_org_id, p_order_id, p_provider, p_provider_payment_id,
      p_amount_minor, v_currency, 'succeeded'
    ) on conflict (provider, provider_payment_id) do nothing;
  end if;

  return jsonb_build_object('duplicate', false, 'organization_id', v_org_id, 'status', p_status);
end;
$$;

revoke all on function public.prepare_subscription_checkout(text, text, text, text, uuid) from public, anon;
revoke all on function public.attach_provider_checkout(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.process_verified_billing_event(text, text, text, text, timestamptz, uuid, text, text, text, text, timestamptz, timestamptz, bigint, text) from public, anon, authenticated;
grant execute on function public.prepare_subscription_checkout(text, text, text, text, uuid) to authenticated;
grant execute on function public.attach_provider_checkout(uuid, text, text, text) to service_role;
grant execute on function public.process_verified_billing_event(text, text, text, text, timestamptz, uuid, text, text, text, text, timestamptz, timestamptz, bigint, text) to service_role;

notify pgrst, 'reload schema';
commit;
