-- Order portal, two changes. Safe to run more than once.
--
-- 1. Sign-up asks for a phone number and a shipping address (email comes from the account), so an approved
--    customer can be added to Stockroom with everything needed to invoice and ship.
-- 2. Items in stock with no price yet are shown as "Price on request" instead of being hidden. Customers can
--    order them; the line is sent with price 0 and on_request = true, and the owner or admin sets the price
--    when making the invoice. Cost, notes and location stay hidden, as before.

alter table public.portal_accounts add column if not exists address text not null default '';
do $$ begin
  alter table public.portal_accounts add constraint portal_accounts_address_len check (char_length(address) <= 400);
exception when duplicate_object then null; end $$;

-- portal_join gains the address (and now needs a phone and an address).
drop function if exists public.portal_join(text, text, text, text);
create or replace function public.portal_join(key text, name text, shop text default '', phone text default '', address text default '')
returns text
language plpgsql security definer set search_path = '' as $$
declare
  cid uuid := public.portal_company(key);
  n text := btrim(coalesce(name, '')); ph text := btrim(coalesce(phone, '')); ad text := btrim(coalesce(address, ''));
  st text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if char_length(n) < 1 or char_length(n) > 120 then raise exception 'Please add your name.' using errcode = '22023'; end if;
  if char_length(regexp_replace(ph, '\D', '', 'g')) < 7 or char_length(ph) > 40 then
    raise exception 'Please add a phone number.' using errcode = '22023';
  end if;
  if char_length(ad) < 8 or char_length(ad) > 400 then
    raise exception 'Please add your shipping address.' using errcode = '22023';
  end if;
  insert into public.portal_accounts(company_id, user_id, email, name, shop, phone, address)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, left(btrim(coalesce(shop, '')), 200), ph, ad)
  on conflict (company_id, user_id) do update
    set name = excluded.name, shop = excluded.shop, phone = excluded.phone, address = excluded.address
    where public.portal_accounts.status = 'pending'
  returning status into st;
  if st is null then select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid(); end if;
  return st;
end $$;

-- Every item in stock, with "onRequest" true when it has no price yet.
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
        'onRequest', coalesce(public.portal_num(d.data->'price'), 0) <= 0,
        'price', greatest(coalesce(public.portal_num(d.data->'price'), 0), 0),
        'priceMedium', case when coalesce(public.portal_num(d.data->'price'), 0) > 0 then public.portal_num(d.data->'priceMedium') end,
        'priceLarge', case when coalesce(public.portal_num(d.data->'price'), 0) > 0 then public.portal_num(d.data->'priceLarge') end,
        'tiers', case when coalesce(public.portal_num(d.data->'price'), 0) > 0 and jsonb_typeof(d.data->'tiers') = 'array' then d.data->'tiers' else '[]'::jsonb end,
        'photo', case when coalesce(d.data->>'photoId', '') ~ '^[0-9a-f-]{36}/[A-Za-z0-9._-]+$' then d.data->>'photoId' else '' end
      ) order by lower(coalesce(d.data->>'name', '')))
      from public.docs d
      where d.company_id = cid and d.coll = 'items'
        and coalesce(public.portal_num(d.data->'qty'), 0) >= 1), '[]'::jsonb));
end $$;

-- Send an order: lines are [{id, size, qty}]. Checks every line against the stock right now.
-- Items with no price go through at price 0 with on_request = true.
create or replace function public.portal_place_order(key text, lines jsonb, note text default '') returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  cid uuid := public.portal_customer(key);
  sizes jsonb := public.portal_order_sizes(cid);
  ln jsonb; it jsonb; q int; sz text; smap jsonb; have numeric; p numeric; req boolean;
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
    if it is null then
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
    req := coalesce(public.portal_num(it->'price'), 0) <= 0;
    p := case when req then 0 else public.portal_price(it, q, sizes) end;
    total := total + round(p * q, 2);
    out_lines := out_lines || jsonb_build_array(jsonb_build_object('id', ln->>'id', 'sku', coalesce(it->>'sku', ''),
      'name', coalesce(it->>'name', ''), 'size', sz, 'sizeType', case when sz <> '' then coalesce(it->>'sizeType', '') else '' end,
      'qty', q, 'price', p, 'on_request', req));
  end loop;
  insert into public.portal_orders(company_id, user_id, lines, note, est_total)
  values (cid, auth.uid(), out_lines, btrim(coalesce(note, '')), total) returning id into oid;
  return oid;
end $$;

revoke execute on function public.portal_join(text, text, text, text, text), public.portal_catalog(text),
  public.portal_place_order(text, jsonb, text) from public, anon, authenticated;
grant execute on function public.portal_join(text, text, text, text, text), public.portal_catalog(text),
  public.portal_place_order(text, jsonb, text) to authenticated;
