-- Order links for single items: order.html?shop=<key>&item=<id>. An item opens to people without an account only once
-- someone in Stockroom makes its link (items/<id>.orderLink = {price: 'small'|'medium'|'large'|'none'}, the price shown).
-- A new customer signs up from the link and sends an order for that item, which waits with their account for approval;
-- the rest of the catalog stays closed until then. Safe to run more than once.

-- What the link shows: the item's price at the chosen order size, or null for "price on request".
create or replace function public.portal_link_price(cid uuid, item jsonb) returns numeric
language sql stable security definer set search_path = '' as $$
  select nullif(greatest(coalesce(public.portal_price(item,
      case item->'orderLink'->>'price' when 'medium' then (z.s->>'medium')::int when 'large' then (z.s->>'large')::int else 1 end, z.s), 0), 0), 0)
  from (select public.portal_order_sizes(cid) as s) z
  where item->'orderLink'->>'price' in ('small','medium','large') and coalesce(public.portal_num(item->'price'), 0) > 0
$$;

-- One item for anyone with its link: never the stock count, only which sizes are left and whether there is any.
create or replace function public.portal_item(key text, item text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key); d jsonb; sized boolean;
begin
  select x.data into d from public.docs x where x.company_id = cid and x.coll = 'items' and x.id = coalesce(item, '');
  if d is null or coalesce(d->'orderLink'->>'price', '') not in ('small','medium','large','none') then return null; end if;
  sized := public.portal_sized(d);
  return jsonb_build_object('id', item, 'name', coalesce(d->>'name', ''), 'category', coalesce(d->>'category', ''),
    'inStock', coalesce(public.portal_num(d->'qty'), 0) >= 1,
    'sizes', case when sized then coalesce((select jsonb_agg(e.key) from jsonb_each(public.portal_size_map(d)) e where public.portal_num(e.value) >= 1), '[]'::jsonb) else null end,
    'sizeType', coalesce(d->>'sizeType', ''), 'price', public.portal_link_price(cid, d),
    'photo', case when coalesce(d->>'photoId', '') ~ '^[0-9a-f-]{36}/[A-Za-z0-9._-]+$' then d->>'photoId' else '' end);
end $$;

-- A customer still waiting for approval orders an item from its link, at the price the link shows. Approved customers
-- order through portal_place_order as before.
create or replace function public.portal_request_item(key text, item text, size text, qty int) returns uuid
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key); st text; d jsonb; sz text := btrim(coalesce(size, '')); have numeric; p numeric; oid uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  -- Locked, so two requests at once cannot both slip under the limit.
  select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid() for update;
  if st is distinct from 'pending' then raise exception 'Please order from your account.' using errcode = '42501'; end if;
  if qty is null or qty < 1 or qty > 1000000 then raise exception 'Enter how many you want.' using errcode = '22023'; end if;
  if (select count(*) from public.portal_orders o where o.company_id = cid and o.user_id = auth.uid() and o.created_at > now() - interval '1 day') >= 5 then
    raise exception 'You can send 5 orders while your account is waiting for approval.' using errcode = '54000';
  end if;
  select x.data into d from public.docs x where x.company_id = cid and x.coll = 'items' and x.id = coalesce(item, '');
  if d is null or coalesce(d->'orderLink'->>'price', '') not in ('small','medium','large','none') then
    raise exception 'This item is no longer available.' using errcode = 'P0002';
  end if;
  if public.portal_sized(d) then
    if sz = '' or not public.portal_size_map(d) ? sz then raise exception 'Pick a size.' using errcode = '22023'; end if;
    have := public.portal_num(public.portal_size_map(d)->sz);
  else sz := ''; have := floor(coalesce(public.portal_num(d->'qty'), 0)); end if;
  if qty > coalesce(have, 0) then raise exception 'We do not have that many left. Try fewer.' using errcode = '22023'; end if;
  p := public.portal_link_price(cid, d);
  insert into public.portal_orders(company_id, user_id, lines, est_total)
  values (cid, auth.uid(), jsonb_build_array(jsonb_build_object('id', item, 'sku', coalesce(d->>'sku', ''), 'name', coalesce(d->>'name', ''),
      'size', sz, 'sizeType', case when sz <> '' then coalesce(d->>'sizeType', '') else '' end, 'qty', qty, 'price', coalesce(p, 0), 'on_request', p is null)),
    round(coalesce(p, 0) * qty, 2)) returning id into oid;
  return oid;
end $$;

-- What a waiting customer has sent so far (approved ones use portal_my_orders).
create or replace function public.portal_my_requests(key text)
returns table(id uuid, created_at timestamptz, status text, lines jsonb, reply text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key);
begin
  return query select o.id, o.created_at, o.status, o.lines, o.reply from public.portal_orders o
    join public.portal_accounts a on a.company_id = o.company_id and a.user_id = o.user_id
    where o.company_id = cid and o.user_id = auth.uid() and a.status = 'pending' order by o.created_at desc limit 20;
end $$;

revoke execute on function public.portal_link_price(uuid, jsonb), public.portal_item(text, text), public.portal_request_item(text, text, text, int),
  public.portal_my_requests(text) from public, anon, authenticated;
grant execute on function public.portal_item(text, text) to anon, authenticated;
grant execute on function public.portal_request_item(text, text, text, int), public.portal_my_requests(text) to authenticated;
