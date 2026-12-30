-- Two separate choices about texts on the order portal, as the phone carriers require (Twilio error 30913): texts about
-- orders and questions (sms_ok, as before), and marketing texts about new stock and deals (sms_deals_ok).
-- Everyone who said yes to the old single box counts for orders and questions only, until they agree to deals.
-- Sending follows the same split: a text about new stock or a deal needs the deals yes (text_claim). STOP turns off both.
-- The wording is registered with the carriers: change it only together with that registration, terms.html and privacy.html.
-- Needs 20261231000000_text_list.sql. Run it before the new pages go live. Safe to run more than once.

alter table public.portal_accounts add column if not exists sms_deals_ok boolean not null default false;
alter table public.portal_accounts add column if not exists sms_deals_at timestamptz;
alter table public.portal_accounts add column if not exists sms_deals_wording text not null default '';
alter table public.portal_sms_log add column if not exists topic text not null default 'orders' check (topic in ('orders','deals'));
create index if not exists portal_sms_log_topic on public.portal_sms_log(company_id, topic, public.text_phone(phone), id desc);

create or replace function public.portal_sms_words(cid uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select 'I agree to receive text messages from ' || s.sms_business || ' about my orders and questions. '
    || 'Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.'
    from public.portal_settings s where s.company_id = cid and s.sms_business <> ''), '')
$$;
create or replace function public.portal_sms_deals_words(cid uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select 'I agree to receive marketing text messages from ' || s.sms_business || ' about new stock and deals. '
    || 'Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.'
    from public.portal_settings s where s.company_id = cid and s.sms_business <> ''), '')
$$;

-- portal_join gains the deals answer. An answer left null (an older page) means the question was not asked.
drop function if exists public.portal_join(text, text, text, text, text, text, boolean, text, timestamptz);
create or replace function public.portal_join(key text, name text, shop text default '', phone text default '', address text default '', kind text default '',
  sms_ok boolean default null, sms_wording text default '', sms_agreed_at timestamptz default null, deals_ok boolean default null, deals_wording text default '')
returns text
language plpgsql security definer set search_path = '' as $$
declare
  cid uuid := public.portal_company(key);
  n text := btrim(coalesce(name, '')); ph text := btrim(coalesce(phone, '')); ad text := btrim(coalesce(address, ''));
  kd text := coalesce(kind, ''); em text := coalesce(auth.jwt()->>'email', '');
  st text; words text := public.portal_sms_words(cid); dwords text := public.portal_sms_deals_words(cid); yes boolean; dyes boolean; t timestamptz;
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
  -- Only the wording this company uses right now counts as a yes. The time is when they pressed Create account (they may
  -- confirm their email later), never in the future or more than 30 days back.
  t := case when sms_agreed_at between now() - interval '30 days' and now() then sms_agreed_at else now() end;
  if words <> '' and portal_join.sms_ok is not null then yes := portal_join.sms_ok and coalesce(portal_join.sms_wording, '') = words; end if;
  if dwords <> '' and portal_join.deals_ok is not null then dyes := portal_join.deals_ok and coalesce(portal_join.deals_wording, '') = dwords; end if;
  insert into public.portal_accounts as acc (company_id, user_id, email, name, shop, phone, address, kind, sms_ok, sms_at, sms_wording, sms_deals_ok, sms_deals_at, sms_deals_wording)
  values (cid, auth.uid(), em, n, left(btrim(coalesce(shop, '')), 200), ph, ad, kd,
    coalesce(yes, false), case when yes is not null then t end, case when yes then words else '' end,
    coalesce(dyes, false), case when dyes is not null then t end, case when dyes then dwords else '' end)
  on conflict (company_id, user_id) do update
    set name = excluded.name, shop = excluded.shop, phone = excluded.phone, address = excluded.address, kind = excluded.kind,
        sms_ok = case when yes is null then acc.sms_ok else excluded.sms_ok end,
        sms_at = case when yes is null then acc.sms_at else excluded.sms_at end,
        sms_wording = case when yes is null then acc.sms_wording else excluded.sms_wording end,
        sms_deals_ok = case when dyes is null then acc.sms_deals_ok else excluded.sms_deals_ok end,
        sms_deals_at = case when dyes is null then acc.sms_deals_at else excluded.sms_deals_at end,
        sms_deals_wording = case when dyes is null then acc.sms_deals_wording else excluded.sms_deals_wording end
    where acc.status = 'pending'
  returning status into st;
  if st is not null and yes is not null then
    insert into public.portal_sms_log(company_id, user_id, email, phone, ok, wording, at, topic) values (cid, auth.uid(), em, ph, yes, case when yes then words else '' end, t, 'orders');
  end if;
  if st is not null and dyes is not null then
    insert into public.portal_sms_log(company_id, user_id, email, phone, ok, wording, at, topic) values (cid, auth.uid(), em, ph, dyes, case when dyes then dwords else '' end, t, 'deals');
  end if;
  if st is null then select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid(); end if;
  return st;
end $$;

-- What the page shows: both wordings ('' = no boxes), the signed-in customer's own answers, and the business's legal name.
drop function if exists public.portal_sms(text);
create or replace function public.portal_sms(key text)
returns table(wording text, ok boolean, at timestamptz, deals_wording text, deals_ok boolean, deals_at timestamptz, business text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key);
begin
  return query select public.portal_sms_words(cid), coalesce(a.sms_ok, false), a.sms_at, public.portal_sms_deals_words(cid), coalesce(a.sms_deals_ok, false), a.sms_deals_at,
      coalesce((select s.sms_business from public.portal_settings s where s.company_id = cid), '')
    from (select 1) one left join public.portal_accounts a on a.company_id = cid and a.user_id = auth.uid();
end $$;

-- A customer with an account turns one kind of text on or off.
drop function if exists public.portal_sms_set(text, boolean, text);
create or replace function public.portal_sms_set(key text, turn_on boolean, shown text default '', about text default 'orders') returns boolean
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key); words text; ph text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if turn_on is null or about is null or about not in ('orders','deals') then raise exception 'Say yes or no.' using errcode = '22023'; end if;
  words := case about when 'deals' then public.portal_sms_deals_words(cid) else public.portal_sms_words(cid) end;
  if turn_on and (words = '' or coalesce(shown, '') <> words) then
    raise exception 'This page is out of date. Refresh it and try again.' using errcode = '22023';
  end if;
  if about = 'deals' then
    update public.portal_accounts a set sms_deals_ok = turn_on, sms_deals_at = now(), sms_deals_wording = case when turn_on then words else '' end
      where a.company_id = cid and a.user_id = auth.uid() and a.sms_deals_ok is distinct from turn_on returning a.phone into ph;
  else
    update public.portal_accounts a set sms_ok = turn_on, sms_at = now(), sms_wording = case when turn_on then words else '' end
      where a.company_id = cid and a.user_id = auth.uid() and a.sms_ok is distinct from turn_on returning a.phone into ph;
  end if;
  if found then
    insert into public.portal_sms_log(company_id, user_id, email, phone, ok, wording, topic)
    values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), ph, turn_on, case when turn_on then words else '' end, about);
  elsif not exists (select 1 from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid()) then
    raise exception 'Ask for an account first.' using errcode = '42501';
  end if;
  return turn_on;
end $$;

-- ---------- sending ----------
-- The latest answer given for this phone number is yes, it still stands, and no STOP came after it: orders and questions...
create or replace function public.text_agreed_at(cid uuid, ph text) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select l.at from (select g.* from public.portal_sms_log g where g.company_id = cid and g.topic = 'orders' and public.text_phone(g.phone) = ph order by g.id desc limit 1) l
  where ph <> '' and l.ok
    and exists (select 1 from public.portal_accounts a where a.company_id = cid and a.user_id = l.user_id and a.sms_ok)
    and not exists (select 1 from public.text_optouts o where o.company_id = cid and o.phone = ph and o.at >= l.at)
$$;
-- ...and new stock and deals.
create or replace function public.text_deals_at(cid uuid, ph text) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select l.at from (select g.* from public.portal_sms_log g where g.company_id = cid and g.topic = 'deals' and public.text_phone(g.phone) = ph order by g.id desc limit 1) l
  where ph <> '' and l.ok
    and exists (select 1 from public.portal_accounts a where a.company_id = cid and a.user_id = l.user_id and a.sms_deals_ok)
    and not exists (select 1 from public.text_optouts o where o.company_id = cid and o.phone = ph and o.at >= l.at)
$$;

-- May this number be texted? state: agreed, replies (until then), deals (only about new stock and deals), stopped, paused, no,
-- or bad (not a US or Canadian number). deals_since: when they agreed to deals, null if they may not be sent any.
drop function if exists public.text_can(uuid, text);
create or replace function public.text_can(cid uuid, ph text) returns table(state text, since timestamptz, until timestamptz, deals_since timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare t public.text_threads; o public.text_optouts; a timestamptz; d timestamptz; none timestamptz;
begin
  if ph = '' or public.text_phone(ph) <> ph then return query select 'bad', none, none, none; return; end if;
  select * into o from public.text_optouts x where x.company_id = cid and x.phone = ph and x.lifted_at is null;
  if found then return query select 'stopped', o.at, none, none; return; end if;
  select * into t from public.text_threads x where x.company_id = cid and x.phone = ph;
  if t.paused_at is not null then return query select 'paused', t.paused_at, none, none; return; end if;
  a := public.text_agreed_at(cid, ph); d := public.text_deals_at(cid, ph);
  if a is not null then return query select 'agreed', a, none, d; return; end if;
  if t.last_in_at > now() - interval '30 days' then return query select 'replies', t.last_in_at, t.last_in_at + interval '30 days', d; return; end if;
  if d is not null then return query select 'deals', d, none, d; return; end if;
  return query select 'no', t.last_in_at, none, none;
end $$;

-- Blocks a number: STOP. Both of their order portal answers turn to no as well, each with a line in its history.
create or replace function public.text_block_number(cid uuid, ph text, why text, who text default '') returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.text_optouts(company_id, phone, source, by_name) values (cid, ph, why, coalesce(who, ''))
  on conflict (company_id, phone) do update set source = excluded.source, by_name = excluded.by_name, at = now(), lifted_at = null;
  update public.text_threads set stopped = true, paused_at = null where company_id = cid and phone = ph;
  with was as (
    select a.user_id, a.email, a.sms_ok, a.sms_deals_ok from public.portal_accounts a
    where a.company_id = cid and (a.sms_ok or a.sms_deals_ok) and (public.text_phone(a.phone) = ph
      or ph in (select public.text_phone(g.phone) from (select distinct on (x.topic) x.phone from public.portal_sms_log x
        where x.company_id = cid and x.user_id = a.user_id order by x.topic, x.id desc) g))
    for update),
  off as (
    update public.portal_accounts a set
      sms_at = case when a.sms_ok then now() else a.sms_at end, sms_deals_at = case when a.sms_deals_ok then now() else a.sms_deals_at end,
      sms_ok = false, sms_wording = '', sms_deals_ok = false, sms_deals_wording = ''
    from was where a.company_id = cid and a.user_id = was.user_id returning a.user_id)
  insert into public.portal_sms_log(company_id, user_id, email, phone, ok, wording, topic)
  select cid, was.user_id, was.email, ph, false, case why when 'staff' then 'Texts stopped by our team' else 'Replied STOP by text' end, k.topic
  from was join off on off.user_id = was.user_id cross join (values ('orders'), ('deals')) k(topic)
  where case k.topic when 'orders' then was.sms_ok else was.sms_deals_ok end;
end $$;

drop function if exists public.text_permission(uuid, text);
create or replace function public.text_permission(cid uuid, phone_number text)
returns table(state text, since timestamptz, until timestamptz, deal_hours boolean, first boolean, deals_since timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare ph text := public.text_phone(phone_number);
begin
  perform public.text_require(cid);
  return query select c.state, c.since, c.until, public.text_deal_hours(), public.text_is_first(cid, ph), c.deals_since from public.text_can(cid, ph) c;
end $$;

-- The text list: everyone who agreed to either kind and may be texted right now, one row per phone number.
drop function if exists public.text_list(uuid);
create or replace function public.text_list(cid uuid)
returns table(phone text, agreed_at timestamptz, name text, shop text, kind text, customer_id text, orders boolean, deals boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.text_require(cid);
  return query
    select l.ph, coalesce(public.text_agreed_at(cid, l.ph), c.deals_since), coalesce(a.name, ''), coalesce(a.shop, ''), coalesce(a.kind, ''), coalesce(a.customer_id, ''),
      public.text_agreed_at(cid, l.ph) is not null, c.deals_since is not null
    from (select distinct on (public.text_phone(g.phone)) public.text_phone(g.phone) as ph, g.user_id
          from public.portal_sms_log g where g.company_id = cid and g.ok order by public.text_phone(g.phone), g.id desc) l
    join public.portal_accounts a on a.company_id = cid and a.user_id = l.user_id
    cross join lateral public.text_can(cid, l.ph) c
    where l.ph <> '' and c.state in ('agreed','replies','deals') and (c.deals_since is not null or public.text_agreed_at(cid, l.ph) is not null);
end $$;

-- An employee is sending. Every rule is checked here, then the text is saved as 'sending' and what to send is returned.
-- msg is made up by the app, so a second tap or a retry of the same text returns nothing and sends nothing.
create or replace function public.text_claim(cid uuid, who uuid, phone_number text, words text, about text, msg uuid)
returns table(to_number text, from_number text, service_sid text, full_text text)
language plpgsql security definer set search_path = '' as $$
declare
  s public.text_settings; t public.text_threads; c record; n text; w text := btrim(coalesce(words, '')); ph text := public.text_phone(phone_number); full_body text;
begin
  if not exists (select 1 from public.members m where m.company_id = cid and m.user_id = who and m.role in ('owner','admin','staff'))
     and not exists (select 1 from public.platform_admins p where p.user_id = who) then
    raise exception 'Only owners, admins and staff can use texting.' using errcode = '42501';
  end if;
  select * into s from public.text_settings x where x.company_id = cid and x.enabled and x.connected_at is not null;
  if not found then raise exception 'Texting is not set up yet.' using errcode = '55000'; end if;
  if not s.sending then raise exception 'Sending is off until the phone carriers approve us.' using errcode = '55000'; end if;
  if about not in ('reply','deal') then raise exception 'Say what the text is about.' using errcode = '22023'; end if;
  if w = '' then raise exception 'Write something first.' using errcode = '22023'; end if;
  if char_length(w) > 1000 then raise exception 'Keep it under 1,000 characters.' using errcode = '22023'; end if;
  select p.name into n from public.call_people p where p.company_id = cid and p.user_id = who;
  if coalesce(n, '') = '' then raise exception 'Add your name first, so the customer knows who is texting.' using errcode = '22023'; end if;
  if ph = '' then raise exception 'Stockroom can only text numbers in the United States and Canada.' using errcode = '22023'; end if;
  if ph = s.number then raise exception 'That is our own number.' using errcode = '22023'; end if;

  insert into public.text_threads as x (company_id, phone, customer_id) values (cid, ph, public.call_match(cid, ph))
  on conflict (company_id, phone) do update set phone = excluded.phone returning x.* into t;     -- one at a time per number, STOP included
  if exists (select 1 from public.texts x where x.id = msg) then return; end if;
  select * into c from public.text_can(cid, ph);
  if c.state = 'stopped' then raise exception 'They replied STOP. They can text START to our number to get texts again.' using errcode = '42501'; end if;
  if c.state = 'paused' then raise exception 'They seem to have asked us to stop texting. An owner or admin has to look at it first.' using errcode = '42501'; end if;
  if about = 'deal' and c.deals_since is null then raise exception 'They have not agreed to texts about new stock and deals.' using errcode = '42501'; end if;
  if about = 'reply' and c.state = 'deals' then raise exception 'They only agreed to texts about new stock and deals.' using errcode = '42501'; end if;
  if c.state not in ('agreed','replies','deals') then raise exception 'They have not agreed to texts, and have not texted us in the last 30 days.' using errcode = '42501'; end if;
  if about = 'deal' and not public.text_deal_hours() then raise exception 'Deals can only be texted between 11 AM and 8 PM Eastern.' using errcode = '42501'; end if;

  full_body := w || E'\n- ' || n || ', ' || s.business || case when public.text_is_first(cid, ph) then E'\nReply STOP to opt out' else '' end;
  insert into public.texts(id, company_id, thread_id, direction, body, kind, status, user_id, user_name) values (msg, cid, t.id, 'out', full_body, about, 'sending', who, n);
  update public.text_threads x set last_at = now(), last_body = left(w, 160), last_dir = 'out', unread = 0 where x.id = t.id;
  return query select ph, s.number, s.service_sid, full_body;
end $$;

revoke execute on function public.portal_sms_words(uuid), public.portal_sms_deals_words(uuid), public.portal_sms(text), public.portal_sms_set(text, boolean, text, text),
  public.portal_join(text, text, text, text, text, text, boolean, text, timestamptz, boolean, text),
  public.text_agreed_at(uuid, text), public.text_deals_at(uuid, text), public.text_can(uuid, text), public.text_block_number(uuid, text, text, text),
  public.text_permission(uuid, text), public.text_list(uuid), public.text_claim(uuid, uuid, text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.portal_sms(text) to anon, authenticated;
grant execute on function public.portal_join(text, text, text, text, text, text, boolean, text, timestamptz, boolean, text),
  public.portal_sms_set(text, boolean, text, text), public.text_permission(uuid, text), public.text_list(uuid) to authenticated;
grant execute on function public.text_claim(uuid, uuid, text, text, text, uuid) to service_role;
