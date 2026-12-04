begin;

create table if not exists public.financial_tax_rules (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  tax_type text not null check (tax_type in ('GST', 'TDS')),
  code text not null,
  label text not null,
  rate numeric(7,4) not null check (rate >= 0 and rate <= 100),
  threshold_amount numeric(14,2) not null default 0 check (threshold_amount >= 0),
  threshold_basis text not null default 'transaction'
    check (threshold_basis in ('transaction', 'cumulative')),
  effective_from date not null,
  effective_until date,
  enabled boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (effective_until is null or effective_until >= effective_from),
  unique (organization_id, tax_type, code, effective_from)
);

create index if not exists financial_tax_rules_lookup_idx
  on public.financial_tax_rules (organization_id, tax_type, code, effective_from desc)
  where enabled;

create table if not exists public.payment_reminder_log (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  invoice_id bigint not null,
  invoice_no text not null,
  due_date date not null,
  reminder_key text not null,
  recipient text not null,
  status text not null default 'sending' check (status in ('sending', 'sent')),
  sent_at timestamptz,
  unique (organization_id, invoice_id, due_date, reminder_key)
);
alter table public.payment_reminder_log enable row level security;
create policy "members read payment reminder history" on public.payment_reminder_log
for select to authenticated using (public.is_organization_member(organization_id));
revoke all on public.payment_reminder_log from public, anon, authenticated;
grant select on public.payment_reminder_log to authenticated;
grant select, insert, update, delete on public.payment_reminder_log to service_role;

alter table public.financial_tax_rules enable row level security;
create policy "members read financial tax rules" on public.financial_tax_rules
for select to authenticated using (public.is_organization_member(organization_id));
create policy "business writers manage financial tax rules" on public.financial_tax_rules
for all to authenticated
using (public.can_write_business(organization_id))
with check (public.can_write_business(organization_id));
revoke all on public.financial_tax_rules from public, anon;
grant select, insert, update, delete on public.financial_tax_rules to authenticated;

create table if not exists public.financial_audit_log (
  id bigint generated always as identity primary key,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  actor_id uuid references auth.users(id) on delete set null,
  entity_type text not null check (entity_type in ('client', 'invoice', 'payment', 'tax_rule')),
  entity_id text not null,
  action text not null check (action in ('created', 'updated', 'deleted')),
  old_data jsonb,
  new_data jsonb,
  occurred_at timestamptz not null default now()
);
create index if not exists financial_audit_log_workspace_timeline_idx
  on public.financial_audit_log (organization_id, occurred_at desc);

alter table public.financial_audit_log enable row level security;
create policy "members read financial audit log" on public.financial_audit_log
for select to authenticated using (public.is_organization_member(organization_id));
revoke all on public.financial_audit_log from public, anon, authenticated;
grant select on public.financial_audit_log to authenticated;

create or replace function public.audit_financial_tax_rule_change()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_org_id uuid;
  v_id text;
begin
  if tg_op = 'DELETE' then
    v_org_id := old.organization_id;
    v_id := old.id::text;
  else
    v_org_id := new.organization_id;
    v_id := new.id::text;
  end if;
  insert into public.financial_audit_log
    (organization_id, actor_id, entity_type, entity_id, action, old_data, new_data)
  values (
    v_org_id, auth.uid(), 'tax_rule', v_id,
    case when tg_op = 'INSERT' then 'created' when tg_op = 'UPDATE' then 'updated' else 'deleted' end,
    case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) else null end,
    case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) else null end
  );
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function public.audit_financial_tax_rule_change() from public, anon, authenticated;
create trigger financial_tax_rules_audit
after insert or update or delete on public.financial_tax_rules
for each row execute function public.audit_financial_tax_rule_change();

-- The existing workspace snapshot RPC remains the single atomic write path.
-- This wrapper compares before/after records, writes immutable audit rows, then
-- saves the snapshot in the same transaction so failed writes leave no logs.
create or replace function public.save_workspace_snapshot_with_audit(
  p_snapshot jsonb,
  p_expected_revision bigint,
  p_device_id text,
  p_tab_id text
)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_organization_id uuid := public.assert_device_access(p_device_id, p_tab_id);
  v_before jsonb;
  v_table text;
  v_entity text;
  v_old_row jsonb;
  v_new_row jsonb;
  v_row jsonb;
  v_id text;
  v_revision bigint;
begin
  v_before := public.get_workspace_snapshot(p_device_id, p_tab_id);

  foreach v_table in array array['clients', 'invoices', 'payments'] loop
    v_entity := case v_table
      when 'clients' then 'client'
      when 'invoices' then 'invoice'
      else 'payment'
    end;

    for v_old_row in
      select value from jsonb_array_elements(v_before->'tables'->v_table)
    loop
      v_id := v_old_row->>'id';
      select value into v_new_row
      from jsonb_array_elements(p_snapshot->'tables'->v_table)
      where value->>'id' = v_id
      limit 1;

      if v_new_row is null then
        insert into public.financial_audit_log
          (organization_id, actor_id, entity_type, entity_id, action, old_data)
        values (v_organization_id, auth.uid(), v_entity, v_id, 'deleted', v_old_row);
      elsif v_new_row is distinct from v_old_row then
        insert into public.financial_audit_log
          (organization_id, actor_id, entity_type, entity_id, action, old_data, new_data)
        values (v_organization_id, auth.uid(), v_entity, v_id, 'updated', v_old_row, v_new_row);
      end if;
      v_new_row := null;
    end loop;

    for v_row in
      select value from jsonb_array_elements(p_snapshot->'tables'->v_table)
    loop
      v_id := v_row->>'id';
      if not exists (
        select 1 from jsonb_array_elements(v_before->'tables'->v_table) old_row
        where old_row->>'id' = v_id
      ) then
        insert into public.financial_audit_log
          (organization_id, actor_id, entity_type, entity_id, action, new_data)
        values (v_organization_id, auth.uid(), v_entity, v_id, 'created', v_row);
      end if;
    end loop;
  end loop;

  v_revision := public.save_workspace_snapshot(
    p_snapshot, p_expected_revision, p_device_id, p_tab_id
  );
  return v_revision;
end;
$$;

revoke all on function public.save_workspace_snapshot_with_audit(jsonb, bigint, text, text)
  from public, anon;
grant execute on function public.save_workspace_snapshot_with_audit(jsonb, bigint, text, text)
  to authenticated;

notify pgrst, 'reload schema';
commit;
