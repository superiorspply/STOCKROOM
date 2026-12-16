-- Customer order portal: wholesale customers sign up on the company's order page (order.html?shop=<key>), an owner
-- or admin approves them, and approved customers see the items in stock with their exact quantities and the
-- company's order-size prices, and send orders. Orders wait for an owner or admin, who turns each one into an
-- invoice in Stockroom (or declines it). Safe to run more than once.
--
-- Customers never read the docs table. Everything they see or do goes through the portal_* functions below,
-- which check that the portal is on and that the signed-in person is an approved customer of that company,
-- and return only what a customer may see (never cost, notes, location or anything else about the business).

create table if not exists public.portal_settings (
  company_id uuid primary key references public.companies(id) on delete cascade,
  portal_key text not null unique check (portal_key ~ '^[a-z0-9][a-z0-9-]{2,39}$'),
  enabled boolean not null default true,
  welcome text not null default '' check (char_length(welcome) <= 600),
  updated_at timestamptz not null default now()
);

create table if not exists public.portal_accounts (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null default '',
  name text not null check (char_length(name) between 1 and 120),
  shop text not null default '' check (char_length(shop) <= 200),
  phone text not null default '' check (char_length(phone) <= 40),
  status text not null default 'pending' check (status in ('pending','approved','blocked')),
  customer_id text not null default '' check (char_length(customer_id) <= 200),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  primary key (company_id, user_id)
);
create index if not exists portal_accounts_user_idx on public.portal_accounts(user_id);

create table if not exists public.portal_orders (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  status text not null default 'new' check (status in ('new','invoiced','declined','cancelled')),
  lines jsonb not null,
  note text not null default '' check (char_length(note) <= 1000),
  est_total numeric not null default 0,
  invoice_no text not null default '' check (char_length(invoice_no) <= 60),
  reply text not null default '' check (char_length(reply) <= 600),
  decided_at timestamptz
);
create index if not exists portal_orders_company_idx on public.portal_orders(company_id, created_at desc);
create index if not exists portal_orders_user_idx on public.portal_orders(user_id, created_at desc);

alter table public.portal_settings enable row level security;
alter table public.portal_accounts enable row level security;
alter table public.portal_orders enable row level security;
revoke all on public.portal_settings, public.portal_accounts, public.portal_orders from anon, authenticated;
grant select on public.portal_settings, public.portal_accounts, public.portal_orders to authenticated;

-- Owners and admins see their company's portal; customers see their own rows only through the functions.
drop policy if exists portal_settings_read on public.portal_settings;
create policy portal_settings_read on public.portal_settings for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists portal_accounts_read on public.portal_accounts;
create policy portal_accounts_read on public.portal_accounts for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists portal_orders_read on public.portal_orders;
create policy portal_orders_read on public.portal_orders for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));

-- ---------- helpers ----------
-- A JSON value as a number, or null (items store numbers, but older ones may hold them as text).
create or replace function public.portal_num(v jsonb) returns numeric
language plpgsql immutable set search_path = '' as $$
begin
  if v is null then return null; end if;
  if jsonb_typeof(v) = 'number' then return (v #>> '{}')::numeric; end if;
  if jsonb_typeof(v) = 'string' and btrim(v #>> '{}') <> '' then return (v #>> '{}')::numeric; end if;
  return null;
exception when others then
  return null;
end $$;

-- The company behind a portal key, when the portal is on; raises otherwise.
create or replace function public.portal_company(key text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid;
begin
  select s.company_id into cid from public.portal_settings s
   where s.portal_key = lower(btrim(coalesce(key, ''))) and s.enabled;
  if cid is null then raise exception 'This order page is not open right now.' using errcode = 'P0002'; end if;
  return cid;
end $$;

-- The company of an approved customer; raises for anyone else.
create or replace function public.portal_customer(key text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key); st text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid();
  if st is distinct from 'approved' then
    raise exception 'Your account has not been approved yet.' using errcode = '42501';
  end if;
  return cid;
end $$;

-- The company's order sizes (settings/orders), as {medium, large}.
create or replace function public.portal_order_sizes(cid uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare m numeric; l numeric;
begin
  select public.portal_num(d.data->'medium'), public.portal_num(d.data->'large') into m, l
    from public.docs d where d.company_id = cid and d.coll = 'settings' and d.id = 'orders';
  if m is null or l is null or m < 2 or l <= m then m := 1000; l := 5000; end if;
  return jsonb_build_object('medium', floor(m)::int, 'large', floor(l)::int);
end $$;

-- An item's price each for a line of q units, as the app works it out (tierPrices / priceFor in index.html).
create or replace function public.portal_price(item jsonb, q int, sizes jsonb) returns numeric
language plpgsql immutable set search_path = '' as $$
declare
  sm numeric := coalesce(public.portal_num(item->'price'), 0);
  md numeric := public.portal_num(item->'priceMedium');
  lg numeric := public.portal_num(item->'priceLarge');
  mq int := (sizes->>'medium')::int; lq int := (sizes->>'large')::int;
  t record; pm numeric; pl numeric;
begin
  if md is null and lg is null and jsonb_typeof(item->'tiers') = 'array' and jsonb_array_length(item->'tiers') > 0 then
    pm := sm; pl := sm;
    for t in select public.portal_num(x->'min') as mn, public.portal_num(x->'price') as pr
               from jsonb_array_elements(item->'tiers') x
              where public.portal_num(x->'min') > 1 and public.portal_num(x->'price') >= 0
              order by 1 loop
      if mq >= t.mn then pm := t.pr; end if;
      if lq >= t.mn then pl := t.pr; end if;
    end loop;
    md := pm; lg := pl;
  end if;
  if md is null then md := sm; end if;
  if lg is null then lg := md; end if;
  return case when q >= lq then lg when q >= mq then md else sm end;
end $$;

-- Sneakers and clothing are ordered by size (isSized in index.html).
create or replace function public.portal_sized(item jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select lower(btrim(coalesce(item->>'category', ''))) like any (array['sneak%', 'cloth%'])
$$;

-- An item's units by size: the sizes map plus 'Unsized' for any units not in it (sizeMapOf in index.html).
create or replace function public.portal_size_map(item jsonb) returns jsonb
language plpgsql immutable set search_path = '' as $$
declare m jsonb := '{}'::jsonb; k text; v numeric; total numeric := 0; q numeric := coalesce(public.portal_num(item->'qty'), 0);
begin
  if jsonb_typeof(item->'sizes') = 'object' then
    for k, v in select e.key, floor(public.portal_num(e.value)) from jsonb_each(item->'sizes') e loop
      if v > 0 then m := m || jsonb_build_object(k, v); total := total + v; end if;
    end loop;
  end if;
  if q - total > 0 then m := m || jsonb_build_object('Unsized', coalesce(public.portal_num(m->'Unsized'), 0) + (q - total)); end if;
  return m;
end $$;

-- ---------- what customers can call ----------
-- The order page's heading, before signing in.
create or replace function public.portal_info(key text)
returns table(company_name text, logo text, welcome text)
language sql stable security definer set search_path = '' as $$
  select c.name, c.logo, s.welcome
  from public.portal_settings s join public.companies c on c.id = s.company_id
  where s.portal_key = lower(btrim(coalesce(key, ''))) and s.enabled
$$;

-- Ask for an account (or update the details while still waiting).
create or replace function public.portal_join(key text, name text, shop text default '', phone text default '') returns text
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key); n text := btrim(coalesce(name, '')); st text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if char_length(n) < 1 or char_length(n) > 120 then raise exception 'Please add your name.' using errcode = '22023'; end if;
  insert into public.portal_accounts(company_id, user_id, email, name, shop, phone)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, left(btrim(coalesce(shop, '')), 200), left(btrim(coalesce(phone, '')), 40))
  on conflict (company_id, user_id) do update
    set name = excluded.name, shop = excluded.shop, phone = excluded.phone
    where public.portal_accounts.status = 'pending'
  returning status into st;
  if st is null then select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid(); end if;
  return st;
end $$;

-- The signed-in person's account with this company, if any.
create or replace function public.portal_me(key text)
returns table(status text, name text, shop text, phone text, email text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key);
begin
  if auth.uid() is null then return; end if;
  return query select a.status, a.name, a.shop, a.phone, a.email from public.portal_accounts a
    where a.company_id = cid and a.user_id = auth.uid() and a.status <> 'blocked';
end $$;

-- Items in stock with a price, and only what a customer may see.
create or replace function public.portal_catalog(key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_customer(key);
begin
  return jsonb_build_object(
    'order_sizes', public.portal_order_sizes(cid),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', d.id, 'name', coalesce(d.data->>'name', ''), 'sku', coalesce(d.data->>'sku', ''),
        'category', coalesce(d.data->>'category', ''), 'qty', floor(public.portal_num(d.data->'qty')),
        'sizes', case when public.portal_sized(d.data) then public.portal_size_map(d.data) else null end,
        'sizeType', coalesce(d.data->>'sizeType', ''), 'caseQty', public.portal_num(d.data->'caseQty'),
        'price', public.portal_num(d.data->'price'), 'priceMedium', public.portal_num(d.data->'priceMedium'),
        'priceLarge', public.portal_num(d.data->'priceLarge'),
        'tiers', case when jsonb_typeof(d.data->'tiers') = 'array' then d.data->'tiers' else '[]'::jsonb end,
        'photo', case when coalesce(d.data->>'photoId', '') ~ '^[0-9a-f-]{36}/[A-Za-z0-9._-]+$' then d.data->>'photoId' else '' end
      ) order by lower(coalesce(d.data->>'name', '')))
      from public.docs d
      where d.company_id = cid and d.coll = 'items'
        and coalesce(public.portal_num(d.data->'qty'), 0) >= 1
        and coalesce(public.portal_num(d.data->'price'), 0) > 0), '[]'::jsonb));
end $$;

-- Send an order: lines are [{id, size, qty}]. Checks every line against the stock right now.
create or replace function public.portal_place_order(key text, lines jsonb, note text default '') returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  cid uuid := public.portal_customer(key);
  sizes jsonb := public.portal_order_sizes(cid);
  ln jsonb; it jsonb; q int; sz text; smap jsonb; have numeric; p numeric;
  out_lines jsonb := '[]'::jsonb; total numeric := 0; oid uuid;
  per_item jsonb := '{}'::jsonb; per_size jsonb := '{}'::jsonb; k text;
begin
  if jsonb_typeof(lines) <> 'array' or jsonb_array_length(lines) < 1 then raise exception 'Add at least one item.' using errcode = '22023'; end if;
  if jsonb_array_length(lines) > 200 then raise exception 'An order can have up to 200 lines.' using errcode = '22023'; end if;
  if char_length(coalesce(note, '')) > 1000 then raise exception 'Please keep the note under 1,000 characters.' using errcode = '22023'; end if;
  if (select count(*) from public.portal_orders o where o.company_id = cid and o.user_id = auth.uid() and o.status = 'new') >= 10 then
    raise exception 'You have 10 orders waiting. Please wait for some to be confirmed.' using errcode = '54000';
  end if;
  if (select count(*) from public.portal_orders o where o.company_id = cid and o.user_id = auth.uid() and o.created_at > now() - interval '1 day') >= 30 then
    raise exception 'That is a lot of orders today. Please try again tomorrow.' using errcode = '54000';
  end if;
  for ln in select * from jsonb_array_elements(lines) loop
    if jsonb_typeof(ln) <> 'object' then raise exception 'Bad order line.' using errcode = '22023'; end if;
    q := case when jsonb_typeof(ln->'qty') = 'number' and (ln->>'qty')::numeric = floor((ln->>'qty')::numeric) then (ln->>'qty')::numeric::int else null end;
    if q is null or q < 1 or q > 1000000 then raise exception 'Each line needs a whole number of units.' using errcode = '22023'; end if;
    select d.data into it from public.docs d where d.company_id = cid and d.coll = 'items' and d.id = coalesce(ln->>'id', '');
    if it is null or coalesce(public.portal_num(it->'price'), 0) <= 0 then
      raise exception 'An item in your order is no longer available. Refresh the page and try again.' using errcode = 'P0002';
    end if;
    sz := btrim(coalesce(ln->>'size', ''));
    if public.portal_sized(it) then
      smap := public.portal_size_map(it);
      if sz = '' or not smap ? sz then raise exception 'Pick a size for %.', it->>'name' using errcode = '22023'; end if;
      k := (ln->>'id') || '|' || sz;
      per_size := per_size || jsonb_build_object(k, coalesce((per_size->>k)::int, 0) + q);
      have := public.portal_num(smap->sz);
      if (per_size->>k)::int > have then
        raise exception 'Only % left of % in size %.', have, it->>'name', sz using errcode = '22023';
      end if;
    else
      sz := '';
    end if;
    per_item := per_item || jsonb_build_object(ln->>'id', coalesce((per_item->>(ln->>'id'))::int, 0) + q);
    have := floor(coalesce(public.portal_num(it->'qty'), 0));
    if (per_item->>(ln->>'id'))::int > have then
      raise exception 'Only % left of %.', have, it->>'name' using errcode = '22023';
    end if;
    p := public.portal_price(it, q, sizes);
    total := total + round(p * q, 2);
    out_lines := out_lines || jsonb_build_array(jsonb_build_object('id', ln->>'id', 'sku', coalesce(it->>'sku', ''),
      'name', coalesce(it->>'name', ''), 'size', sz, 'sizeType', case when sz <> '' then coalesce(it->>'sizeType', '') else '' end,
      'qty', q, 'price', p));
  end loop;
  insert into public.portal_orders(company_id, user_id, lines, note, est_total)
  values (cid, auth.uid(), out_lines, btrim(coalesce(note, '')), total) returning id into oid;
  return oid;
end $$;

-- The signed-in customer's own orders, newest first.
drop function if exists public.portal_my_orders(text);
create function public.portal_my_orders(key text)
returns table(id uuid, created_at timestamptz, status text, lines jsonb, note text, est_total numeric, invoice_no text, reply text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_customer(key);
begin
  return query select o.id, o.created_at, o.status, o.lines, o.note, o.est_total, o.invoice_no, o.reply
    from public.portal_orders o where o.company_id = cid and o.user_id = auth.uid()
    order by o.created_at desc limit 100;
end $$;

-- A customer takes back an order that has not been dealt with yet.
create or replace function public.portal_cancel(key text, order_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.portal_customer(key);
begin
  update public.portal_orders o set status = 'cancelled', decided_at = now()
   where o.id = order_id and o.company_id = cid and o.user_id = auth.uid() and o.status = 'new';
  if not found then raise exception 'This order can no longer be cancelled.' using errcode = 'P0002'; end if;
end $$;

-- ---------- what owners and admins can call ----------
create or replace function public.portal_set(cid uuid, key text, on_off boolean default true, welcome_text text default '') returns text
language plpgsql security definer set search_path = '' as $$
declare k text := lower(btrim(coalesce(key, '')));
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can set up the order portal' using errcode = '42501';
  end if;
  if k !~ '^[a-z0-9][a-z0-9-]{2,39}$' then
    raise exception 'Use 3 to 40 lowercase letters, numbers and dashes' using errcode = '22023';
  end if;
  if exists (select 1 from public.portal_settings where portal_key = k and company_id <> cid) then
    raise exception 'That link name is taken' using errcode = '23505';
  end if;
  if char_length(coalesce(welcome_text, '')) > 600 then raise exception 'Keep the welcome message under 600 characters' using errcode = '22023'; end if;
  insert into public.portal_settings(company_id, portal_key, enabled, welcome, updated_at)
  values (cid, k, coalesce(on_off, true), btrim(coalesce(welcome_text, '')), now())
  on conflict (company_id) do update
    set portal_key = excluded.portal_key, enabled = excluded.enabled, welcome = excluded.welcome, updated_at = now();
  return k;
end $$;

-- Approve, block or re-open a customer's account, and link it to a customer in Stockroom.
create or replace function public.portal_account_set(cid uuid, member uuid, new_status text, customer text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can approve customers' using errcode = '42501';
  end if;
  if new_status not in ('pending','approved','blocked') then raise exception 'Unknown status' using errcode = '22023'; end if;
  update public.portal_accounts a
     set status = new_status, customer_id = coalesce(left(customer, 200), a.customer_id),
         decided_at = case when new_status = 'pending' then null else now() end
   where a.company_id = cid and a.user_id = member;
  if not found then raise exception 'No such customer account' using errcode = 'P0002'; end if;
end $$;

-- Mark an order as invoiced (with its invoice number), declined (with a reason for the customer), or new again.
create or replace function public.portal_order_set(cid uuid, order_id uuid, new_status text, invoice text default '', reply_text text default '') returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can handle portal orders' using errcode = '42501';
  end if;
  if new_status not in ('new','invoiced','declined') then raise exception 'Unknown status' using errcode = '22023'; end if;
  update public.portal_orders o
     set status = new_status, invoice_no = left(btrim(coalesce(invoice, '')), 60), reply = left(btrim(coalesce(reply_text, '')), 600),
         decided_at = case when new_status = 'new' then null else now() end
   where o.id = order_id and o.company_id = cid;
  if not found then raise exception 'No such order' using errcode = 'P0002'; end if;
end $$;

revoke execute on function public.portal_num(jsonb), public.portal_company(text), public.portal_customer(text),
  public.portal_order_sizes(uuid), public.portal_price(jsonb, int, jsonb), public.portal_sized(jsonb), public.portal_size_map(jsonb),
  public.portal_info(text), public.portal_join(text, text, text, text), public.portal_me(text), public.portal_catalog(text),
  public.portal_place_order(text, jsonb, text), public.portal_my_orders(text), public.portal_cancel(text, uuid),
  public.portal_set(uuid, text, boolean, text), public.portal_account_set(uuid, uuid, text, text),
  public.portal_order_set(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.portal_info(text) to anon, authenticated;
grant execute on function public.portal_join(text, text, text, text), public.portal_me(text), public.portal_catalog(text),
  public.portal_place_order(text, jsonb, text), public.portal_my_orders(text), public.portal_cancel(text, uuid),
  public.portal_set(uuid, text, boolean, text), public.portal_account_set(uuid, uuid, text, text),
  public.portal_order_set(uuid, uuid, text, text, text) to authenticated;
