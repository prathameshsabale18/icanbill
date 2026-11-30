begin;

-- A new business deliberately starts without a trial or inherited entitlement.
-- The owner must complete an independent checkout for that business.
create or replace function public.create_business(
  p_name text,
  p_workspace_mode text,
  p_device_id text
)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_organization_id uuid;
  v_name text := trim(coalesce(p_name, ''));
begin
  perform public.assert_current_auth_session(p_device_id);
  if length(v_name) < 2 or length(v_name) > 160 then
    raise exception 'Business name must be between 2 and 160 characters';
  end if;
  if p_workspace_mode not in ('retail', 'business') then
    raise exception 'Choose a valid workspace mode';
  end if;

  insert into public.organizations (name, workspace_mode)
  values (v_name, p_workspace_mode)
  returning id into v_organization_id;
  insert into public.organization_members (organization_id, user_id, role, permissions)
  values (v_organization_id, auth.uid(), 'owner', '{}'::jsonb);
  insert into public.subscriptions (
    organization_id, starts_at, ends_at, plan_code, billing_cycle, currency, status
  ) values (
    v_organization_id, now(), now(), 'starter', 'monthly', 'INR', 'cancelled'
  );
  return v_organization_id;
end;
$$;

revoke all on function public.create_business(text, text, text) from public, anon;
grant execute on function public.create_business(text, text, text) to authenticated;

notify pgrst, 'reload schema';
commit;
