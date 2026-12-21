-- "Sell to us" portal: people who want to sell stock to the business open the company's sell page
-- (sell.html?shop=<key>), make an account and send offers: the items (name, style code, size, condition,
-- quantity, asking price each), photos and a note. Owners and admins see the offers in Stockroom (Buying → Sell
-- to us) and accept them, counter with their own price per line, or decline with a reply. The seller sees the
-- answer on their page and can accept or turn down a counter. An agreed offer becomes a purchase in Stockroom.
-- Safe to run more than once.
--
-- Sellers never read the tables. Everything they see or do goes through the sell_* functions below, which only
-- show them their own account and offers. Their photos live in the private "offers" bucket at
-- <company id>/<their user id>/<random name>: they can add and see their own; owners and admins see them all.

create table if not exists public.sell_settings (
  company_id uuid primary key references public.companies(id) on delete cascade,
  sell_key text not null unique check (sell_key ~ '^[a-z0-9][a-z0-9-]{2,39}$'),
  enabled boolean not null default true,
  welcome text not null default '' check (char_length(welcome) <= 600),
  updated_at timestamptz not null default now()
);

create table if not exists public.sell_accounts (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  email text not null default '',
  name text not null check (char_length(name) between 1 and 120),
  phone text not null default '' check (char_length(phone) <= 40),
  payout text not null default '' check (char_length(payout) <= 200),
  status text not null default 'active' check (status in ('active','blocked')),
  created_at timestamptz not null default now(),
  primary key (company_id, user_id)
);
create index if not exists sell_accounts_user_idx on public.sell_accounts(user_id);

create table if not exists public.sell_offers (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- new: waiting for the business; countered: the business offered its own prices; accepted: agreed (prices in
  -- `offer`); declined: the business said no; passed: the seller turned down the counter; withdrawn: the seller
  -- took it back before an answer; bought: a purchase was made in Stockroom (purchase_no).
  status text not null default 'new' check (status in ('new','countered','accepted','declined','passed','withdrawn','bought')),
  lines jsonb not null,
  photos jsonb not null default '[]'::jsonb,
  note text not null default '' check (char_length(note) <= 1000),
  ask_total numeric not null default 0,
  offer jsonb,                                    -- the business's price each, one per line (counter or agreed)
  offer_total numeric,
  reply text not null default '' check (char_length(reply) <= 600),
  purchase_no text not null default '' check (char_length(purchase_no) <= 60),
  decided_at timestamptz
);
create index if not exists sell_offers_company_idx on public.sell_offers(company_id, created_at desc);
create index if not exists sell_offers_user_idx on public.sell_offers(user_id, created_at desc);

alter table public.sell_settings enable row level security;
alter table public.sell_accounts enable row level security;
alter table public.sell_offers enable row level security;
revoke all on public.sell_settings, public.sell_accounts, public.sell_offers from anon, authenticated;
grant select on public.sell_settings, public.sell_accounts, public.sell_offers to authenticated;

drop policy if exists sell_settings_read on public.sell_settings;
create policy sell_settings_read on public.sell_settings for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists sell_accounts_read on public.sell_accounts;
create policy sell_accounts_read on public.sell_accounts for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists sell_offers_read on public.sell_offers;
create policy sell_offers_read on public.sell_offers for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));

-- ---------- helpers ----------
-- The company behind a sell key, when the page is on; raises otherwise.
create or replace function public.sell_company(key text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid;
begin
  select s.company_id into cid from public.sell_settings s
   where s.sell_key = lower(btrim(coalesce(key, ''))) and s.enabled;
  if cid is null then raise exception 'This sell page is not open right now.' using errcode = 'P0002'; end if;
  return cid;
end $$;

-- The company of a signed-in seller who is not blocked; raises for anyone else.
create or replace function public.sell_seller(key text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key); st text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  select a.status into st from public.sell_accounts a where a.company_id = cid and a.user_id = auth.uid();
  if st is null then raise exception 'Add your details first.' using errcode = '42501'; end if;
  if st <> 'active' then raise exception 'This account cannot send offers.' using errcode = '42501'; end if;
  return cid;
end $$;

-- A JSON value as a number, or null.
create or replace function public.sell_num(v jsonb) returns numeric
language plpgsql immutable set search_path = '' as $$
begin
  if v is null then return null; end if;
  if jsonb_typeof(v) = 'number' then return (v #>> '{}')::numeric; end if;
  if jsonb_typeof(v) = 'string' and btrim(v #>> '{}') <> '' then return (v #>> '{}')::numeric; end if;
  return null;
exception when others then
  return null;
end $$;

-- May the signed-in person add this photo? Only into <company>/<their id>/ of a company whose sell page is on
-- and where they are an active seller, and at most 300 photos each.
create or replace function public.sell_can_upload(object_name text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare parts text[] := string_to_array(coalesce(object_name, ''), '/'); cid uuid;
begin
  if auth.uid() is null or array_length(parts, 1) <> 3 or parts[2] <> auth.uid()::text
     or parts[3] !~ '^[A-Za-z0-9._-]{1,80}$' then return false; end if;
  cid := public.try_uuid(parts[1]);
  if cid is null then return false; end if;
  if not exists (select 1 from public.sell_settings s where s.company_id = cid and s.enabled) then return false; end if;
  if not exists (select 1 from public.sell_accounts a where a.company_id = cid and a.user_id = auth.uid() and a.status = 'active') then return false; end if;
  return (select count(*) from storage.objects o where o.bucket_id = 'offers' and o.name like parts[1] || '/' || parts[2] || '/%') < 300;
end $$;

-- ---------- photos ----------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('offers', 'offers', false, 8388608, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists offers_read on storage.objects;
create policy offers_read on storage.objects for select to authenticated
  using (bucket_id = 'offers' and (
    public.my_role(public.try_uuid((storage.foldername(name))[1])) in ('owner','admin')
    or (storage.foldername(name))[2] = auth.uid()::text));
drop policy if exists offers_insert on storage.objects;
create policy offers_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'offers' and public.sell_can_upload(name));
drop policy if exists offers_delete on storage.objects;
create policy offers_delete on storage.objects for delete to authenticated
  using (bucket_id = 'offers' and public.my_role(public.try_uuid((storage.foldername(name))[1])) in ('owner','admin'));

-- ---------- what sellers can call ----------
-- The sell page's heading, before signing in.
create or replace function public.sell_info(key text)
returns table(company_name text, logo text, welcome text)
language sql stable security definer set search_path = '' as $$
  select c.name, c.logo, s.welcome
  from public.sell_settings s join public.companies c on c.id = s.company_id
  where s.sell_key = lower(btrim(coalesce(key, ''))) and s.enabled
$$;

-- Add or update the seller's details. Anyone signed in can become a seller; the business can block them.
create or replace function public.sell_join(key text, name text, phone text, payout text default '') returns text
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key); n text := btrim(coalesce(name, '')); ph text := btrim(coalesce(phone, '')); st text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if char_length(n) < 1 or char_length(n) > 120 then raise exception 'Please add your name.' using errcode = '22023'; end if;
  if char_length(regexp_replace(ph, '\D', '', 'g')) < 7 or char_length(ph) > 40 then raise exception 'Please add your phone number.' using errcode = '22023'; end if;
  if char_length(coalesce(payout, '')) > 200 then raise exception 'Please keep how you get paid under 200 characters.' using errcode = '22023'; end if;
  insert into public.sell_accounts(company_id, user_id, email, name, phone, payout)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, ph, btrim(coalesce(payout, '')))
  on conflict (company_id, user_id) do update set name = excluded.name, phone = excluded.phone, payout = excluded.payout
  returning status into st;
  return st;
end $$;

-- The signed-in person's seller account with this company, if any; folder is where their photos go.
drop function if exists public.sell_me(text);   -- a later migration adds to what it returns
create or replace function public.sell_me(key text)
returns table(status text, name text, phone text, payout text, email text, folder text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key);
begin
  if auth.uid() is null then return; end if;
  return query select a.status, a.name, a.phone, a.payout, a.email, cid::text || '/' || auth.uid()::text
    from public.sell_accounts a where a.company_id = cid and a.user_id = auth.uid();
end $$;

-- Send an offer. lines: [{name, sku, category, size, condition, qty, price}]; photos: paths in the seller's folder.
create or replace function public.sell_submit(key text, lines jsonb, photos jsonb default '[]'::jsonb, note text default '') returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  cid uuid := public.sell_seller(key);
  folder text := cid::text || '/' || auth.uid()::text || '/';
  ln jsonb; q numeric; p numeric; nm text; cond text; cat text; ph jsonb;
  out_lines jsonb := '[]'::jsonb; out_photos jsonb := '[]'::jsonb; total numeric := 0; oid uuid;
begin
  if jsonb_typeof(lines) is distinct from 'array' or jsonb_array_length(lines) < 1 then raise exception 'Add at least one item.' using errcode = '22023'; end if;
  if jsonb_array_length(lines) > 100 then raise exception 'An offer can have up to 100 items.' using errcode = '22023'; end if;
  if char_length(coalesce(note, '')) > 1000 then raise exception 'Please keep the note under 1,000 characters.' using errcode = '22023'; end if;
  photos := coalesce(photos, '[]'::jsonb);
  if jsonb_typeof(photos) <> 'array' or jsonb_array_length(photos) > 12 then raise exception 'Add up to 12 photos.' using errcode = '22023'; end if;
  if (select count(*) from public.sell_offers o where o.company_id = cid and o.user_id = auth.uid() and o.status in ('new','countered')) >= 10 then
    raise exception 'You have 10 offers waiting. Please wait for an answer before sending more.' using errcode = '54000';
  end if;
  if (select count(*) from public.sell_offers o where o.company_id = cid and o.user_id = auth.uid() and o.created_at > now() - interval '1 day') >= 20 then
    raise exception 'That is a lot of offers today. Please try again tomorrow.' using errcode = '54000';
  end if;
  for ln in select * from jsonb_array_elements(lines) loop
    if jsonb_typeof(ln) <> 'object' then raise exception 'Bad item line.' using errcode = '22023'; end if;
    nm := btrim(coalesce(ln->>'name', ''));
    if nm = '' or char_length(nm) > 200 then raise exception 'Each item needs a name.' using errcode = '22023'; end if;
    q := public.sell_num(ln->'qty');
    if q is null or q < 1 or q > 100000 or q <> floor(q) then raise exception 'Each item needs a whole number for how many.' using errcode = '22023'; end if;
    p := public.sell_num(ln->'price');
    if p is null or p < 0 or p > 1000000 then raise exception 'Each item needs your price each.' using errcode = '22023'; end if;
    cond := coalesce(ln->>'condition', 'new');
    if cond not in ('new','new_no_box','used') then raise exception 'Unknown condition.' using errcode = '22023'; end if;
    cat := coalesce(ln->>'category', 'other');
    if cat not in ('sneakers','squishy','clothing','other') then cat := 'other'; end if;
    out_lines := out_lines || jsonb_build_array(jsonb_build_object(
      'name', nm, 'sku', left(btrim(coalesce(ln->>'sku', '')), 60), 'category', cat,
      'size', left(btrim(coalesce(ln->>'size', '')), 20), 'condition', cond, 'qty', q::int, 'price', round(p, 2)));
    total := total + round(p, 2) * q;
  end loop;
  for ph in select * from jsonb_array_elements(photos) loop
    if jsonb_typeof(ph) <> 'string' or (ph #>> '{}') not like folder || '%' or substr(ph #>> '{}', char_length(folder) + 1) !~ '^[A-Za-z0-9._-]{1,80}$' then
      raise exception 'A photo could not be added. Please add it again.' using errcode = '22023';
    end if;
    out_photos := out_photos || jsonb_build_array(ph);
  end loop;
  insert into public.sell_offers(company_id, user_id, lines, photos, note, ask_total)
  values (cid, auth.uid(), out_lines, out_photos, btrim(coalesce(note, '')), total) returning id into oid;
  return oid;
end $$;

-- The signed-in seller's offers, newest first.
create or replace function public.sell_my_offers(key text)
returns table(id uuid, created_at timestamptz, updated_at timestamptz, status text, lines jsonb, photos jsonb, note text,
              ask_total numeric, offer jsonb, offer_total numeric, reply text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key);
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  return query select o.id, o.created_at, o.updated_at, o.status, o.lines, o.photos, o.note, o.ask_total, o.offer, o.offer_total, o.reply
    from public.sell_offers o where o.company_id = cid and o.user_id = auth.uid()
    order by o.created_at desc limit 100;
end $$;

-- The seller answers: accept or pass on a counter, or withdraw an offer that has no answer yet.
create or replace function public.sell_answer(key text, offer_id uuid, action text) returns text
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.sell_seller(key); st text; nst text;
begin
  select o.status into st from public.sell_offers o where o.id = offer_id and o.company_id = cid and o.user_id = auth.uid() for update;
  if st is null then raise exception 'No such offer.' using errcode = 'P0002'; end if;
  nst := case
    when action = 'accept' and st = 'countered' then 'accepted'
    when action = 'pass' and st = 'countered' then 'passed'
    when action = 'withdraw' and st = 'new' then 'withdrawn' end;
  if nst is null then raise exception 'This offer has changed. Refresh the page to see where it stands.' using errcode = '22023'; end if;
  update public.sell_offers o set status = nst, updated_at = now() where o.id = offer_id;
  return nst;
end $$;

-- ---------- what owners and admins can call ----------
create or replace function public.sell_set(cid uuid, key text, on_off boolean default true, welcome_text text default '') returns text
language plpgsql security definer set search_path = '' as $$
declare k text := lower(btrim(coalesce(key, '')));
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can set up the sell page' using errcode = '42501';
  end if;
  if k !~ '^[a-z0-9][a-z0-9-]{2,39}$' then
    raise exception 'Use 3 to 40 lowercase letters, numbers and dashes' using errcode = '22023';
  end if;
  if exists (select 1 from public.sell_settings where sell_key = k and company_id <> cid) then
    raise exception 'That link name is taken' using errcode = '23505';
  end if;
  if char_length(coalesce(welcome_text, '')) > 600 then raise exception 'Keep the welcome message under 600 characters' using errcode = '22023'; end if;
  insert into public.sell_settings(company_id, sell_key, enabled, welcome, updated_at)
  values (cid, k, coalesce(on_off, true), btrim(coalesce(welcome_text, '')), now())
  on conflict (company_id) do update
    set sell_key = excluded.sell_key, enabled = excluded.enabled, welcome = excluded.welcome, updated_at = now();
  return k;
end $$;

-- Block a seller (they can no longer send offers or answer) or let them back in.
create or replace function public.sell_account_set(cid uuid, member uuid, new_status text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can manage sellers' using errcode = '42501';
  end if;
  if new_status not in ('active','blocked') then raise exception 'Unknown status' using errcode = '22023'; end if;
  update public.sell_accounts a set status = new_status where a.company_id = cid and a.user_id = member;
  if not found then raise exception 'No such seller' using errcode = 'P0002'; end if;
end $$;

-- Answer an offer:
--   accept:  agree at the seller's prices (new or countered)
--   counter: offer our own price each, one per line, in prices (new or countered)
--   decline: say no, with a reply the seller sees (new, countered or accepted)
--   bought:  a purchase was made for it (accepted), with its number
--   reopen:  a declined offer goes back to new
create or replace function public.sell_offer_set(cid uuid, offer_id uuid, action text, prices jsonb default null,
                                                 reply_text text default '', purchase text default '') returns text
language plpgsql security definer set search_path = '' as $$
declare o public.sell_offers; p jsonb := '[]'::jsonb; t numeric := 0; i int; v numeric; r text := btrim(coalesce(reply_text, ''));
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can answer offers' using errcode = '42501';
  end if;
  select * into o from public.sell_offers x where x.id = offer_id and x.company_id = cid for update;
  if o.id is null then raise exception 'No such offer' using errcode = 'P0002'; end if;
  if char_length(r) > 600 then raise exception 'Keep the reply under 600 characters' using errcode = '22023'; end if;
  if action = 'accept' and o.status in ('new','countered') then
    for i in 0 .. jsonb_array_length(o.lines) - 1 loop
      v := public.sell_num(o.lines->i->'price');
      p := p || jsonb_build_array(v); t := t + v * (o.lines->i->>'qty')::int;
    end loop;
    update public.sell_offers x set status = 'accepted', offer = p, offer_total = t, reply = r, decided_at = now(), updated_at = now() where x.id = o.id;
  elsif action = 'counter' and o.status in ('new','countered') then
    if jsonb_typeof(prices) is distinct from 'array' or jsonb_array_length(prices) <> jsonb_array_length(o.lines) then
      raise exception 'Give a price for every item' using errcode = '22023';
    end if;
    for i in 0 .. jsonb_array_length(o.lines) - 1 loop
      v := public.sell_num(prices->i);
      if v is null or v < 0 or v > 1000000 then raise exception 'Give a price for every item' using errcode = '22023'; end if;
      v := round(v, 2);
      p := p || jsonb_build_array(v); t := t + v * (o.lines->i->>'qty')::int;
    end loop;
    update public.sell_offers x set status = 'countered', offer = p, offer_total = t, reply = r, decided_at = now(), updated_at = now() where x.id = o.id;
  elsif action = 'decline' and o.status in ('new','countered','accepted') then
    if r = '' then raise exception 'Add a short reply for the seller' using errcode = '22023'; end if;
    update public.sell_offers x set status = 'declined', reply = r, decided_at = now(), updated_at = now() where x.id = o.id;
  elsif action = 'bought' and o.status = 'accepted' then
    update public.sell_offers x set status = 'bought', purchase_no = left(btrim(coalesce(purchase, '')), 60), updated_at = now() where x.id = o.id;
  elsif action = 'reopen' and o.status = 'declined' then
    update public.sell_offers x set status = 'new', offer = null, offer_total = null, reply = '', decided_at = null, updated_at = now() where x.id = o.id;
  else
    raise exception 'This offer has changed. Refresh to see where it stands.' using errcode = '22023';
  end if;
  return (select x.status from public.sell_offers x where x.id = o.id);
end $$;

-- A seller account (like a wholesale portal account) cannot be used to start a business on Stockroom.
create or replace function public.create_company(company_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if not public.signups_open() and not public.is_platform_admin() then
    raise exception 'Stockroom is not taking new businesses. To join a team, open the invite link you were sent.' using errcode = '42501';
  end if;
  if exists (select 1 from public.portal_accounts a where a.user_id = auth.uid())
     and not exists (select 1 from public.members m where m.user_id = auth.uid()) then
    raise exception 'This account is for wholesale ordering. Use the order link the business sent you.' using errcode = '42501';
  end if;
  if exists (select 1 from public.sell_accounts a where a.user_id = auth.uid())
     and not exists (select 1 from public.members m where m.user_id = auth.uid()) then
    raise exception 'This account is for selling to a business. Use the sell link the business sent you.' using errcode = '42501';
  end if;
  insert into public.companies(name, created_by) values (btrim(company_name), auth.uid()) returning id into cid;
  insert into public.members(company_id, user_id, role, email) values (cid, auth.uid(), 'owner', auth.jwt()->>'email');
  return cid;
end $$;
revoke execute on function public.create_company(text) from public, anon;
grant execute on function public.create_company(text) to authenticated;

revoke execute on function public.sell_company(text), public.sell_seller(text), public.sell_num(jsonb), public.sell_can_upload(text),
  public.sell_info(text), public.sell_join(text, text, text, text), public.sell_me(text), public.sell_submit(text, jsonb, jsonb, text),
  public.sell_my_offers(text), public.sell_answer(text, uuid, text), public.sell_set(uuid, text, boolean, text),
  public.sell_account_set(uuid, uuid, text), public.sell_offer_set(uuid, uuid, text, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.sell_info(text) to anon, authenticated;
-- sell_can_upload runs inside the storage rule, as the signed-in person.
grant execute on function public.sell_can_upload(text), public.sell_join(text, text, text, text), public.sell_me(text),
  public.sell_submit(text, jsonb, jsonb, text), public.sell_my_offers(text), public.sell_answer(text, uuid, text),
  public.sell_set(uuid, text, boolean, text), public.sell_account_set(uuid, uuid, text),
  public.sell_offer_set(uuid, uuid, text, jsonb, text, text) to authenticated;
