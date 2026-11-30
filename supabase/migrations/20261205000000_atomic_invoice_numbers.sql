begin;

-- Each business owns a monotonic invoice sequence. Numbers are allocated by a
-- locked server-side function so concurrent staff sessions cannot receive the
-- same automatically generated invoice number. Gaps are intentional: once a
-- number has been allocated it is never silently reused.
create table if not exists public.invoice_number_sequences (
  organization_id uuid primary key references public.organizations(id) on delete cascade,
  next_number bigint not null check (next_number > 0),
  updated_at timestamptz not null default now()
);
alter table public.invoice_number_sequences enable row level security;
revoke all on public.invoice_number_sequences from public, anon, authenticated;

create or replace function public.allocate_invoice_number(
  p_device_id text,
  p_tab_id text
)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_organization_id uuid;
  v_next_number bigint;
  v_highest_existing bigint;
begin
  v_organization_id := public.assert_device_access(p_device_id, p_tab_id);
  if not public.can_write_business(v_organization_id) then
    raise exception 'This business is read-only. Renew its subscription to create invoices.';
  end if;

  -- Serialise initialisation and allocation per business.
  perform 1 from public.organizations where id = v_organization_id for update;
  select sequence.next_number into v_next_number
  from public.invoice_number_sequences sequence
  where sequence.organization_id = v_organization_id
  for update;

  if v_next_number is null then
    select coalesce(max((substring(invoice.invoice_no from '^INV-([0-9]+)$'))::bigint), 0) + 1
    into v_highest_existing
    from public.invoices invoice
    where invoice.organization_id = v_organization_id
      and invoice.invoice_no ~* '^INV-[0-9]+$';
    v_next_number := v_highest_existing;
    insert into public.invoice_number_sequences (organization_id, next_number)
    values (v_organization_id, v_next_number + 1)
    on conflict (organization_id) do update
      set next_number = greatest(public.invoice_number_sequences.next_number, excluded.next_number),
          updated_at = now()
    returning next_number - 1 into v_next_number;
  else
    update public.invoice_number_sequences
    set next_number = next_number + 1, updated_at = now()
    where organization_id = v_organization_id
    returning next_number - 1 into v_next_number;
  end if;

  return 'INV-' || lpad(v_next_number::text, 4, '0');
end;
$$;

revoke all on function public.allocate_invoice_number(text, text) from public, anon;
grant execute on function public.allocate_invoice_number(text, text) to authenticated;

notify pgrst, 'reload schema';
commit;
