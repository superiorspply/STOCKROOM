-- "OK to text me offers" on the order portal and "Sell to us" sign-ups. text_ok_at is when they said yes; empty means
-- they did not. Everyone who signed up before this was never asked, so they stay empty. Nothing is texted by this; it
-- only records who may be. Safe to run more than once.

alter table public.portal_accounts add column if not exists text_ok_at timestamptz;
alter table public.sell_accounts add column if not exists text_ok_at timestamptz;

-- The answer to keep when details are saved again. A yes belongs to the number it was given for: with a new number it
-- is dated again, or dropped when the page did not ask.
create or replace function public.text_ok_next(answer boolean, was timestamptz, old_phone text, new_phone text) returns timestamptz
language sql stable set search_path = '' as $$
  select case
    when answer is false then null
    when regexp_replace(old_phone, '\D', '', 'g') = regexp_replace(new_phone, '\D', '', 'g') then coalesce(was, case when answer then now() end)
    when answer then now()
  end
$$;

-- portal_join gains text_ok (true, false, or null when the page did not ask, which keeps what is there).
drop function if exists public.portal_join(text, text, text, text, text, text);
create or replace function public.portal_join(key text, name text, shop text default '', phone text default '', address text default '', kind text default '', text_ok boolean default null)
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
  insert into public.portal_accounts(company_id, user_id, email, name, shop, phone, address, kind, text_ok_at)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, left(btrim(coalesce(shop, '')), 200), ph, ad, kd, case when text_ok then now() end)
  on conflict (company_id, user_id) do update
    set name = excluded.name, shop = excluded.shop, phone = excluded.phone, address = excluded.address, kind = excluded.kind,
        text_ok_at = public.text_ok_next(portal_join.text_ok, public.portal_accounts.text_ok_at, public.portal_accounts.phone, excluded.phone)
    where public.portal_accounts.status = 'pending'
  returning status into st;
  if st is null then select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid(); end if;
  return st;
end $$;

-- sell_join too. Sellers can save their details again later, so they can also take it back there.
drop function if exists public.sell_join(text, text, text, text, text);
create or replace function public.sell_join(key text, name text, phone text, payout text default '', kind text default null, text_ok boolean default null) returns text
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key); n text := btrim(coalesce(name, '')); ph text := btrim(coalesce(phone, '')); kd text := kind; st text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if char_length(n) < 1 or char_length(n) > 120 then raise exception 'Please add your name.' using errcode = '22023'; end if;
  if char_length(regexp_replace(ph, '\D', '', 'g')) < 7 or char_length(ph) > 40 then raise exception 'Please add your phone number.' using errcode = '22023'; end if;
  if char_length(coalesce(payout, '')) > 200 then raise exception 'Please keep how you get paid under 200 characters.' using errcode = '22023'; end if;
  if kd is not null and kd not in ('','wholesale','retail','streamer') then raise exception 'Please pick what describes you from the list.' using errcode = '22023'; end if;
  insert into public.sell_accounts(company_id, user_id, email, name, phone, payout, kind, text_ok_at)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, ph, btrim(coalesce(payout, '')), coalesce(kd, ''), case when text_ok then now() end)
  on conflict (company_id, user_id) do update set name = excluded.name, phone = excluded.phone, payout = excluded.payout,
    kind = coalesce(kd, public.sell_accounts.kind),
    text_ok_at = public.text_ok_next(sell_join.text_ok, public.sell_accounts.text_ok_at, public.sell_accounts.phone, excluded.phone)
  returning status into st;
  return st;
end $$;

-- sell_me also gives the answer, so the seller's details form can show it.
drop function if exists public.sell_me(text);
create or replace function public.sell_me(key text)
returns table(status text, name text, phone text, payout text, email text, folder text, kind text, text_ok boolean)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.sell_company(key);
begin
  if auth.uid() is null then return; end if;
  return query select a.status, a.name, a.phone, a.payout, a.email, cid::text || '/' || auth.uid()::text, a.kind, a.text_ok_at is not null
    from public.sell_accounts a where a.company_id = cid and a.user_id = auth.uid();
end $$;

revoke execute on function public.portal_join(text, text, text, text, text, text, boolean), public.sell_join(text, text, text, text, text, boolean),
  public.sell_me(text) from public, anon, authenticated;
grant execute on function public.portal_join(text, text, text, text, text, text, boolean), public.sell_join(text, text, text, text, text, boolean),
  public.sell_me(text) to authenticated;
revoke execute on function public.text_ok_next(boolean, timestamptz, text, text) from public, anon, authenticated;
