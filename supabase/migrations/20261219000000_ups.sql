-- UPS shipping labels and tracking. A company saves its UPS app keys (Client ID, Client Secret) and UPS account
-- number once; the server function supabase/functions/ups gets UPS sign-in tokens with them, shows rates, buys
-- labels (charged to that UPS account) and checks tracking. Keys and tokens are only ever read by that function
-- (service role). Owners and admins set it up; owners, admins and staff buy labels and check tracking.
-- Also: the order portal's "My orders" shows the tracking of a shipped order. Safe to run more than once.

create table if not exists public.ups_links (
  company_id uuid primary key references public.companies(id) on delete cascade,
  client_id text, client_secret text, account_number text,
  test_mode boolean not null default false,          -- UPS's test system (wwwcie.ups.com): labels are not real and cost nothing
  access_token text, access_expires timestamptz,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.ups_links enable row level security;   -- no policies: keys and tokens stay server-side
revoke all on public.ups_links from anon, authenticated;

-- Every label bought through Stockroom, with its image (base64 GIF from UPS) so it can be printed again.
create table if not exists public.ups_labels (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  invoice_key text not null default '',
  tracking text not null,
  shipment_id text not null default '',
  service text not null default '',
  cost numeric not null default 0,
  label_format text not null default 'GIF',
  label text not null default '',
  ship_to jsonb not null default '{}'::jsonb,
  package jsonb not null default '{}'::jsonb,
  test_mode boolean not null default false,
  voided_at timestamptz,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists ups_labels_company_idx on public.ups_labels(company_id, created_at desc);
create index if not exists ups_labels_invoice_idx on public.ups_labels(company_id, invoice_key);
alter table public.ups_labels enable row level security;
drop policy if exists ups_labels_read on public.ups_labels;
create policy ups_labels_read on public.ups_labels for select to authenticated
  using (public.my_role(company_id) in ('owner','admin','staff'));
revoke all on public.ups_labels from anon, authenticated;
grant select on public.ups_labels to authenticated;          -- written only by the server function
grant all on public.ups_links, public.ups_labels to service_role;

create or replace function public.ups_require_admin(cid uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can set up UPS' using errcode = '42501';
  end if;
end $$;

create or replace function public.ups_require_staff(cid uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin','staff') then
    raise exception 'Only owners, admins and staff can use UPS shipping' using errcode = '42501';
  end if;
end $$;

-- What is set up, without the keys: the account number shows only its last 3 characters.
drop function if exists public.ups_status(uuid);
create function public.ups_status(cid uuid)
returns table(has_keys boolean, has_account boolean, account_hint text, test_mode boolean, updated_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.ups_require_staff(cid);
  return query
    select coalesce(l.client_id, '') <> '' and coalesce(l.client_secret, '') <> '',
           coalesce(l.account_number, '') <> '',
           case when coalesce(l.account_number, '') = '' then '' else '…' || right(l.account_number, 3) end,
           coalesce(l.test_mode, false),
           l.updated_at
    from (select 1) one left join public.ups_links l on l.company_id = cid;
end $$;

-- Forgets the keys and the sign-in. Labels already bought stay listed.
create or replace function public.ups_disconnect(cid uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.ups_require_admin(cid);
  delete from public.ups_links where company_id = cid;
end $$;

revoke execute on function public.ups_require_admin(uuid), public.ups_require_staff(uuid), public.ups_status(uuid),
  public.ups_disconnect(uuid) from public, anon;
grant execute on function public.ups_require_admin(uuid), public.ups_require_staff(uuid), public.ups_status(uuid),
  public.ups_disconnect(uuid) to authenticated;

-- ---------- order portal: tracking on a customer's own orders ----------
-- Once an order is invoiced and the invoice is marked shipped, the customer sees the carrier, the tracking number
-- and the last tracking status Stockroom saw (nothing else from the invoice).
drop function if exists public.portal_my_orders(text);
create function public.portal_my_orders(key text)
returns table(id uuid, created_at timestamptz, status text, lines jsonb, note text, est_total numeric, invoice_no text, reply text,
  carrier text, tracking text, track_status text, delivered boolean)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_customer(key);
begin
  return query select o.id, o.created_at, o.status, o.lines, o.note, o.est_total, o.invoice_no, o.reply,
      case when i.data->>'shipStatus' = 'shipped' then coalesce(i.data->>'carrier', '') else '' end,
      case when i.data->>'shipStatus' = 'shipped' then coalesce(i.data->>'tracking', '') else '' end,
      case when i.data->>'shipStatus' = 'shipped' then coalesce(i.data->>'trackStatus', '') else '' end,
      coalesce(i.data->>'shipStatus' = 'shipped' and i.data->>'delivered' = 'true', false)
    from public.portal_orders o
    left join public.docs i on i.company_id = o.company_id and i.coll = 'invoices' and o.invoice_no is not null and i.id = o.invoice_no
    where o.company_id = cid and o.user_id = auth.uid()
    order by o.created_at desc limit 100;
end $$;
revoke execute on function public.portal_my_orders(text) from public, anon;
grant execute on function public.portal_my_orders(text) to authenticated;
