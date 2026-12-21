-- Order portal and "Sell to us" sign-ups say what kind of business they are: the customer types Stockroom already
-- uses (wholesale, retail store, live streamer). '' means none picked. Safe to run more than once.

alter table public.portal_accounts add column if not exists kind text not null default '';
alter table public.sell_accounts add column if not exists kind text not null default '';
do $$ begin
  alter table public.portal_accounts add constraint portal_accounts_kind_known check (kind in ('','wholesale','retail','streamer'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.sell_accounts add constraint sell_accounts_kind_known check (kind in ('','wholesale','retail','streamer'));
exception when duplicate_object then null; end $$;

-- portal_join gains the kind. Pages opened before this change leave it out, which is the same as none picked.
drop function if exists public.portal_join(text, text, text, text, text);
create or replace function public.portal_join(key text, name text, shop text default '', phone text default '', address text default '', kind text default '')
returns text
language plpgsql security definer set search_path = '' as $$
declare
  cid uuid := public.portal_company(key);
  n text := btrim(coalesce(name, '')); ph text := btrim(coalesce(phone, '')); ad text := btrim(coalesce(address, ''));
  kd text := coalesce(kind, '');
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
  if kd not in ('','wholesale','retail','streamer') then raise exception 'Please pick what describes you from the list.' using errcode = '22023'; end if;
  insert into public.portal_accounts(company_id, user_id, email, name, shop, phone, address, kind)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, left(btrim(coalesce(shop, '')), 200), ph, ad, kd)
  on conflict (company_id, user_id) do update
    set name = excluded.name, shop = excluded.shop, phone = excluded.phone, address = excluded.address, kind = excluded.kind
    where public.portal_accounts.status = 'pending'
  returning status into st;
  if st is null then select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid(); end if;
  return st;
end $$;

-- sell_join gains the kind too. Sellers can save their details again later, so leaving it out keeps what is there;
-- '' clears it.
drop function if exists public.sell_join(text, text, text, text);
create or replace function public.sell_join(key text, name text, phone text, payout text default '', kind text default null) returns text
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key); n text := btrim(coalesce(name, '')); ph text := btrim(coalesce(phone, '')); kd text := kind; st text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if char_length(n) < 1 or char_length(n) > 120 then raise exception 'Please add your name.' using errcode = '22023'; end if;
  if char_length(regexp_replace(ph, '\D', '', 'g')) < 7 or char_length(ph) > 40 then raise exception 'Please add your phone number.' using errcode = '22023'; end if;
  if char_length(coalesce(payout, '')) > 200 then raise exception 'Please keep how you get paid under 200 characters.' using errcode = '22023'; end if;
  if kd is not null and kd not in ('','wholesale','retail','streamer') then raise exception 'Please pick what describes you from the list.' using errcode = '22023'; end if;
  insert into public.sell_accounts(company_id, user_id, email, name, phone, payout, kind)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, ph, btrim(coalesce(payout, '')), coalesce(kd, ''))
  on conflict (company_id, user_id) do update set name = excluded.name, phone = excluded.phone, payout = excluded.payout,
    kind = coalesce(kd, public.sell_accounts.kind)
  returning status into st;
  return st;
end $$;

-- sell_me also gives the kind, so the seller's details form can show it.
drop function if exists public.sell_me(text);
create or replace function public.sell_me(key text)
returns table(status text, name text, phone text, payout text, email text, folder text, kind text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key);
begin
  if auth.uid() is null then return; end if;
  return query select a.status, a.name, a.phone, a.payout, a.email, cid::text || '/' || auth.uid()::text, a.kind
    from public.sell_accounts a where a.company_id = cid and a.user_id = auth.uid();
end $$;

revoke execute on function public.portal_join(text, text, text, text, text, text), public.sell_join(text, text, text, text, text),
  public.sell_me(text) from public, anon, authenticated;
grant execute on function public.portal_join(text, text, text, text, text, text), public.sell_join(text, text, text, text, text),
  public.sell_me(text) to authenticated;
