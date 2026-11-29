begin;

alter table public.subscriptions
  add column if not exists plan_code text
    check (plan_code in ('starter', 'professional', 'business')),
  add column if not exists billing_cycle text
    check (billing_cycle in ('monthly', 'annual')),
  add column if not exists currency text
    check (currency in ('INR', 'USD')),
  add column if not exists status text not null default 'active'
    check (status in ('active', 'trialing'));

create or replace function public.handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_code text := upper(trim(coalesce(new.raw_user_meta_data->>'activation_code', '')));
  v_code_id uuid;
  v_organization_id uuid;
  v_plan_code text;
  v_billing_cycle text;
  v_currency text;
  v_trial boolean;
begin
  v_trial := v_code = '';

  if v_trial then
    v_plan_code := lower(trim(coalesce(new.raw_user_meta_data->>'subscription_plan', '')));
    v_billing_cycle := lower(trim(coalesce(new.raw_user_meta_data->>'subscription_billing_cycle', '')));
    v_currency := upper(trim(coalesce(new.raw_user_meta_data->>'subscription_currency', '')));

    if v_plan_code not in ('starter', 'professional', 'business')
      or v_billing_cycle not in ('monthly', 'annual')
      or v_currency not in ('INR', 'USD') then
      raise exception 'Choose a valid iCanBill plan and billing cycle to start your trial';
    end if;
  else
    select id into v_code_id
    from public.subscription_codes
    where code_hash = encode(extensions.digest(v_code, 'sha256'), 'hex')
      and email = lower(new.email)
      and redeemed_at is null
    for update;

    if v_code_id is null then
      raise exception 'This activation code is invalid, already used, or belongs to a different email address';
    end if;
  end if;

  insert into public.organizations (name)
  values (coalesce(new.raw_user_meta_data->>'display_name', new.email, 'My iCanBill workspace'))
  returning id into v_organization_id;

  insert into public.organization_members (organization_id, user_id, role)
  values (v_organization_id, new.id, 'owner');

  if v_trial then
    insert into public.subscriptions (
      organization_id, starts_at, ends_at, plan_code, billing_cycle, currency, status
    )
    values (
      v_organization_id, now(), now() + interval '7 days',
      v_plan_code, v_billing_cycle, v_currency, 'trialing'
    );
  else
    insert into public.subscriptions (organization_id, starts_at, ends_at)
    values (v_organization_id, now(), now() + interval '30 days');

    update public.subscription_codes
    set redeemed_by = new.id, redeemed_at = now()
    where id = v_code_id;
  end if;

  insert into public.profiles (id, email)
  values (new.id, new.email)
  on conflict (id) do update
  set email = excluded.email, updated_at = now();

  update auth.users
  set raw_user_meta_data = raw_user_meta_data
    - 'activation_code'
    - 'subscription_plan'
    - 'subscription_billing_cycle'
    - 'subscription_currency'
  where id = new.id;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_auth_user();

create or replace function public.get_subscription_status()
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_subscription public.subscriptions%rowtype;
  v_days_remaining integer;
begin
  perform public.assert_active_auth_session();

  select subscription.*
  into v_subscription
  from public.organization_members member
  join public.subscriptions subscription
    on subscription.organization_id = member.organization_id
  where member.user_id = auth.uid()
  order by member.created_at
  limit 1;

  if v_subscription.ends_at is null then
    return jsonb_build_object(
      'active', false, 'starts_at', null, 'ends_at', null,
      'days_remaining', 0, 'status', 'expired'
    );
  end if;

  v_days_remaining := greatest(0, ceil(extract(epoch from (v_subscription.ends_at - now())) / 86400)::integer);
  return jsonb_build_object(
    'active', v_subscription.ends_at > now(),
    'starts_at', v_subscription.starts_at,
    'ends_at', v_subscription.ends_at,
    'days_remaining', v_days_remaining,
    'expiry_reminder_due', v_subscription.ends_at > now()
      and v_subscription.ends_at <= now() + interval '5 days',
    'status', case
      when v_subscription.ends_at <= now() then 'expired'
      else v_subscription.status
    end,
    'plan_code', v_subscription.plan_code,
    'billing_cycle', v_subscription.billing_cycle,
    'currency', v_subscription.currency
  );
end;
$$;

create or replace function public.get_subscription_status(p_device_id text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_subscription public.subscriptions%rowtype;
  v_days_remaining integer;
  v_device_hash text;
begin
  perform public.assert_current_auth_session(p_device_id);

  v_device_hash := encode(extensions.digest(p_device_id, 'sha256'), 'hex');
  update public.registered_subscription_devices
  set last_seen_at = now()
  where user_id = auth.uid()
    and device_hash = v_device_hash;

  select subscription.*
  into v_subscription
  from public.organization_members member
  join public.subscriptions subscription
    on subscription.organization_id = member.organization_id
  where member.user_id = auth.uid()
  order by member.created_at
  limit 1;

  if v_subscription.ends_at is null then
    return jsonb_build_object(
      'active', false, 'starts_at', null, 'ends_at', null,
      'days_remaining', 0, 'status', 'expired'
    );
  end if;

  v_days_remaining := greatest(0, ceil(extract(epoch from (v_subscription.ends_at - now())) / 86400)::integer);
  return jsonb_build_object(
    'active', v_subscription.ends_at > now(),
    'starts_at', v_subscription.starts_at,
    'ends_at', v_subscription.ends_at,
    'days_remaining', v_days_remaining,
    'expiry_reminder_due', v_subscription.ends_at > now()
      and v_subscription.ends_at <= now() + interval '5 days',
    'status', case
      when v_subscription.ends_at <= now() then 'expired'
      else v_subscription.status
    end,
    'plan_code', v_subscription.plan_code,
    'billing_cycle', v_subscription.billing_cycle,
    'currency', v_subscription.currency
  );
end;
$$;

create or replace function public.redeem_subscription_code(p_code text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_user_id uuid := auth.uid();
  v_email text;
  v_organization_id uuid;
  v_code_id uuid;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
begin
  perform public.assert_active_auth_session();

  select lower(email) into v_email
  from auth.users
  where id = v_user_id;

  select id into v_code_id
  from public.subscription_codes
  where code_hash = encode(extensions.digest(upper(trim(coalesce(p_code, ''))), 'sha256'), 'hex')
    and email = v_email
    and redeemed_at is null
  for update;

  if v_code_id is null then
    raise exception 'This activation code is invalid, already used, or belongs to a different email address';
  end if;

  select organization_id into v_organization_id
  from public.organization_members
  where user_id = v_user_id
  order by created_at
  limit 1;

  if v_organization_id is null then
    raise exception 'No iCanBill workspace is associated with this login';
  end if;

  insert into public.subscriptions (organization_id, starts_at, ends_at, status)
  values (v_organization_id, now(), now() + interval '30 days', 'active')
  on conflict (organization_id) do update
  set starts_at = case
        when public.subscriptions.ends_at > now() then public.subscriptions.starts_at
        else now()
      end,
      ends_at = greatest(public.subscriptions.ends_at, now()) + interval '30 days',
      status = 'active',
      updated_at = now()
  returning starts_at, ends_at into v_starts_at, v_ends_at;

  update public.subscription_codes
  set redeemed_by = v_user_id,
      redeemed_at = now()
  where id = v_code_id;

  return jsonb_build_object('active', true, 'starts_at', v_starts_at, 'ends_at', v_ends_at);
end;
$$;

create or replace function public.redeem_subscription_code(p_code text, p_device_id text)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  perform public.assert_current_auth_session(p_device_id);
  return public.redeem_subscription_code(p_code);
end;
$$;

revoke all on function public.handle_new_auth_user() from public, anon, authenticated;
grant execute on function public.get_subscription_status() to authenticated;
grant execute on function public.get_subscription_status(text) to authenticated;
grant execute on function public.redeem_subscription_code(text) to authenticated;
grant execute on function public.redeem_subscription_code(text, text) to authenticated;

notify pgrst, 'reload schema';

commit;
