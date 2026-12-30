-- The texting Inbox (Twilio Messaging) on the company's number. Employees read and answer customers' texts in Stockroom;
-- the server function supabase/functions/texts talks to Twilio, with the same Supabase secrets as calls.
-- Off for every company until support switches it on, and sending is a second switch, for after the carriers approve:
--   receive only:  select public.support_set_texting('<company id>', true, '+18625550100', 'LEGAL NAME');
--   and send:      select public.support_set_texting('<company id>', true, '+18625550100', 'LEGAL NAME', true);
-- Who may be texted is decided here, inside the step that sends (text_claim), so nothing in the app can skip it:
--   agreed to texts on the order portal, for that same phone number: anything (deals only 11 AM to 8 PM Eastern)
--   texted us in the last 30 days: replies only
--   replied STOP, or asked in their own words and nobody has decided yet: nothing
-- Needs 20261225000000_portal_sms.sql and 20261226000000_calls.sql. Safe to run more than once.

create table if not exists public.text_settings (
  company_id uuid primary key references public.companies(id) on delete cascade,
  enabled boolean not null default false,
  sending boolean not null default false,
  number text not null unique check (number ~ '^\+1[2-9][0-9]{9}$'),
  business text not null check (char_length(btrim(business)) between 1 and 80),   -- the name every text is signed with
  number_sid text not null default '',
  service_sid text not null default '',        -- the Twilio Messaging Service the number is in, if any
  before jsonb,                                -- Twilio's texting settings before Stockroom, put back on disconnect
  connected_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.text_settings enable row level security;   -- read through text_status()
revoke all on public.text_settings from anon, authenticated;

-- One conversation per phone number.
create table if not exists public.text_threads (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  phone text not null,
  customer_id text not null default '',
  linked boolean not null default false,       -- someone picked the customer by hand
  last_at timestamptz not null default now(),
  last_body text not null default '',
  last_dir text not null default 'in',
  last_in_at timestamptz,                      -- their last text, which opens 30 days of replies (STOP and HELP don't count)
  unread int not null default 0,
  paused_at timestamptz,                       -- they seem to have asked us to stop, in their own words
  stopped boolean not null default false,      -- a copy of text_optouts, for the list
  unique (company_id, phone)
);
create index if not exists text_threads_idx on public.text_threads(company_id, last_at desc);

create table if not exists public.texts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  thread_id uuid not null references public.text_threads(id) on delete cascade,
  direction text not null check (direction in ('in','out')),
  body text not null default '',               -- exactly what was received or sent
  media jsonb not null default '[]',           -- [{type, message, media}]: Twilio's ids for photos
  sid text unique,
  kind text not null default 'reply' check (kind in ('reply','deal')),
  status text not null default 'received' check (status in ('received','sending','sent','delivered','failed','unknown')),
  error_code text not null default '',
  user_id uuid references auth.users(id) on delete set null,
  user_name text not null default '',
  at timestamptz not null default now()
);
create index if not exists texts_thread_idx on public.texts(thread_id, at desc);

-- Numbers that must not be texted. Only the person can lift it, by texting START.
create table if not exists public.text_optouts (
  company_id uuid not null references public.companies(id) on delete cascade,
  phone text not null,
  source text not null default 'stop',         -- stop (they texted it), twilio (Twilio told us), staff (blocked by hand)
  by_name text not null default '',
  at timestamptz not null default now(),
  lifted_at timestamptz,
  primary key (company_id, phone)
);

alter table public.text_threads enable row level security;
alter table public.texts enable row level security;
alter table public.text_optouts enable row level security;
drop policy if exists text_threads_read on public.text_threads;
create policy text_threads_read on public.text_threads for select to authenticated using (public.my_role(company_id) in ('owner','admin','staff'));
drop policy if exists texts_read on public.texts;
create policy texts_read on public.texts for select to authenticated using (public.my_role(company_id) in ('owner','admin','staff'));
revoke all on public.text_threads, public.texts, public.text_optouts from anon, authenticated;
grant select on public.text_threads, public.texts to authenticated;      -- written only by the functions below
grant all on public.text_settings, public.text_threads, public.texts, public.text_optouts to service_role;

-- Live updates: every member hears the topic, viewers too, so only the conversation's id is sent.
create or replace function public.texts_broadcast() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(jsonb_build_object('id', case when tg_table_name = 'texts' then to_jsonb(new)->>'thread_id' else new.id::text end),
    'texts', 'company:' || new.company_id::text, true);
  return null;
end $$;
drop trigger if exists texts_broadcast on public.texts;
create trigger texts_broadcast after insert or update on public.texts for each row execute function public.texts_broadcast();
drop trigger if exists text_threads_broadcast on public.text_threads;
create trigger text_threads_broadcast after insert or update on public.text_threads for each row execute function public.texts_broadcast();

-- ---------- the rules ----------
-- A US or Canadian number however it was typed, as +1…; '' for anything else (other countries and pay-per-call numbers too).
create or replace function public.text_phone(raw text) returns text
language sql immutable set search_path = '' as $$
  select case when d ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$' and btrim(coalesce(raw, '')) !~ '^\+(?!1)'
      and left(d, 3) <> all (string_to_array('242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876 900 976', ' '))
    then '+1' || d else '' end
  from (select regexp_replace(regexp_replace(coalesce(raw, ''), '\D', '', 'g'), '^1(?=[0-9]{10}$)', '') as d) x
$$;

-- What a text means: 'stop', 'start', 'help', 'maybe_stop' (asks to stop in other words) or ''.
create or replace function public.text_meaning(words text) returns text
language sql immutable set search_path = '' as $$
  select case
    when w in ('stop','stopall','stop all','unsubscribe','cancel','end','quit','revoke','optout','opt out') then 'stop'
    when w in ('start','unstop') then 'start'
    when w in ('help','info') then 'help'
    when w ~ '\m(stop|quit|dont|do not|no more|cease)( \w+){0,2} (text|texts|texting|txt|txting|messaging|messages|message|contacting|contact)\M'
      or w ~ '\mnever (text|message|contact)\M' or w ~ '\m(remove|take) (me|my number|this number)\M' or w ~ '\m(opt|opting) (me )?out\M' or w ~ '\munsubscribe\M'
      or w ~ '\m(leave me alone|lose my number|wrong number|stop please|please stop)\M' then 'maybe_stop'
    else '' end
  from (select btrim(regexp_replace(regexp_replace(lower(coalesce(words, '')), '[''’]', '', 'g'), '[^a-z0-9]+', ' ', 'g')) as w) x
$$;

-- Deals go out only between 11 AM and 8 PM Eastern, which is daytime across the mainland US.
create or replace function public.text_deal_hours(t timestamptz default now()) returns boolean
language sql stable set search_path = '' as $$
  select (t at time zone 'America/New_York')::time >= time '11:00' and (t at time zone 'America/New_York')::time < time '20:00'
$$;

-- The latest answer given for this phone number on the order portal is yes, it still stands, and no STOP came after it.
create or replace function public.text_agreed_at(cid uuid, ph text) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select l.at from (select g.* from public.portal_sms_log g where g.company_id = cid and public.text_phone(g.phone) = ph order by g.id desc limit 1) l
  where ph <> '' and l.ok
    and exists (select 1 from public.portal_accounts a where a.company_id = cid and a.user_id = l.user_id and a.sms_ok)
    and not exists (select 1 from public.text_optouts o where o.company_id = cid and o.phone = ph and o.at >= l.at)
$$;

-- May this number be texted? state: agreed, replies (until then), stopped, paused, no, or bad (not a US or Canadian number).
drop function if exists public.text_can(uuid, text);   -- a later migration changes what it returns
create or replace function public.text_can(cid uuid, ph text) returns table(state text, since timestamptz, until timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare t public.text_threads; o public.text_optouts; a timestamptz;
begin
  if ph = '' or public.text_phone(ph) <> ph then return query select 'bad', null::timestamptz, null::timestamptz; return; end if;
  select * into o from public.text_optouts x where x.company_id = cid and x.phone = ph and x.lifted_at is null;
  if found then return query select 'stopped', o.at, null::timestamptz; return; end if;
  select * into t from public.text_threads x where x.company_id = cid and x.phone = ph;
  if t.paused_at is not null then return query select 'paused', t.paused_at, null::timestamptz; return; end if;
  a := public.text_agreed_at(cid, ph);
  if a is not null then return query select 'agreed', a, null::timestamptz; return; end if;
  if t.last_in_at > now() - interval '30 days' then return query select 'replies', t.last_in_at, t.last_in_at + interval '30 days'; return; end if;
  return query select 'no', t.last_in_at, null::timestamptz;
end $$;

-- Blocks a number: STOP. Their order portal answer turns to no as well, with a line in its history.
create or replace function public.text_block_number(cid uuid, ph text, why text, who text default '') returns void
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.text_optouts(company_id, phone, source, by_name) values (cid, ph, why, coalesce(who, ''))
  on conflict (company_id, phone) do update set source = excluded.source, by_name = excluded.by_name, at = now(), lifted_at = null;
  update public.text_threads set stopped = true, paused_at = null where company_id = cid and phone = ph;
  with off as (
    update public.portal_accounts a set sms_ok = false, sms_at = now(), sms_wording = ''
    where a.company_id = cid and a.sms_ok and (public.text_phone(a.phone) = ph
      or ph = (select public.text_phone(g.phone) from public.portal_sms_log g where g.company_id = cid and g.user_id = a.user_id order by g.id desc limit 1))
    returning a.user_id, a.email)
  insert into public.portal_sms_log(company_id, user_id, email, phone, ok, wording)
  select cid, off.user_id, off.email, ph, false, case why when 'staff' then 'Texts stopped by our team' else 'Replied STOP by text' end from off;
end $$;

-- ---------- for the app ----------
create or replace function public.text_require(cid uuid, admin_only boolean default false) returns void
language plpgsql stable security definer set search_path = '' as $$
declare r text := public.my_role(cid);
begin
  if r is null or not (r in ('owner','admin') or (r = 'staff' and not admin_only)) then
    raise exception '%', case when admin_only then 'Only owners and admins can do that.' else 'Only owners, admins and staff can use texting.' end using errcode = '42501';
  end if;
end $$;

create or replace function public.support_set_texting(cid uuid, on_off boolean, phone text, business text, can_send boolean default false) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- The SQL editor (no signed-in person) or support.
  if auth.uid() is not null and not public.is_platform_admin() then raise exception 'Support access only' using errcode = '42501'; end if;
  insert into public.text_settings(company_id, enabled, sending, number, business) values (cid, on_off, can_send, phone, btrim(business))
  on conflict (company_id) do update set enabled = excluded.enabled, sending = excluded.sending, number = excluded.number, business = excluded.business, updated_at = now(),
    connected_at = case when public.text_settings.number = excluded.number then public.text_settings.connected_at end;
end $$;

create or replace function public.text_status(cid uuid)
returns table(enabled boolean, connected boolean, sending boolean, number text, business text, my_name text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.text_require(cid);
  return query select coalesce(s.enabled, false), coalesce(s.enabled and s.connected_at is not null, false), coalesce(s.enabled and s.connected_at is not null and s.sending, false),
      coalesce(s.number, ''), coalesce(s.business, ''),
      coalesce((select p.name from public.call_people p where p.company_id = cid and p.user_id = auth.uid()), '')
    from (select 1) one left join public.text_settings s on s.company_id = cid;
end $$;

drop function if exists public.text_permission(uuid, text);   -- a later migration changes what it returns
create or replace function public.text_permission(cid uuid, phone_number text)
returns table(state text, since timestamptz, until timestamptz, deal_hours boolean, first boolean)
language plpgsql stable security definer set search_path = '' as $$
declare ph text := public.text_phone(phone_number);
begin
  perform public.text_require(cid);
  return query select c.state, c.since, c.until, public.text_deal_hours(), public.text_is_first(cid, ph) from public.text_can(cid, ph) c;
end $$;

create or replace function public.text_is_first(cid uuid, ph text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (select 1 from public.texts x join public.text_threads t on t.id = x.thread_id
    where t.company_id = cid and t.phone = ph and x.direction = 'out' and x.status <> 'failed')
$$;

create or replace function public.text_seen(cid uuid, phone_number text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.text_require(cid);
  update public.text_threads set unread = 0 where company_id = cid and phone = phone_number and unread > 0;
end $$;

-- Puts a number's conversation, and its calls, on a customer's page.
create or replace function public.text_link(cid uuid, phone_number text, customer text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.text_require(cid);
  if not exists (select 1 from public.docs d where d.company_id = cid and d.coll = 'customers' and d.id = customer) then
    raise exception 'That customer could not be found.' using errcode = '22023';
  end if;
  update public.text_threads set customer_id = customer, linked = true where company_id = cid and phone = phone_number;
  update public.calls set customer_id = customer, linked = true where company_id = cid and phone = phone_number;
end $$;

-- Someone asked us, on a call or in person, to stop texting them.
create or replace function public.text_block(cid uuid, phone_number text) returns void
language plpgsql security definer set search_path = '' as $$
declare ph text := public.text_phone(phone_number);
begin
  perform public.text_require(cid);
  if ph = '' then raise exception 'That number can''t be texted anyway.' using errcode = '22023'; end if;
  if not exists (select 1 from public.text_optouts o where o.company_id = cid and o.phone = ph and o.lifted_at is null) then
    perform public.text_block_number(cid, ph, 'staff', public.call_name(cid, auth.uid()));
  end if;
end $$;

-- They seemed to ask us to stop, but an owner or admin read it and they did not.
create or replace function public.text_unpause(cid uuid, phone_number text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.text_require(cid, true);
  update public.text_threads set paused_at = null where company_id = cid and phone = phone_number;
end $$;

-- ---------- for the server function only ----------
-- A text came in. Safe to repeat. Returns false when the number is not one of ours.
create or replace function public.text_in(to_number text, msg_sid text, from_number text, words text, photos jsonb default '[]', opt_type text default '') returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  s public.text_settings; t public.text_threads;
  ph text := coalesce(nullif(public.text_phone(from_number), ''), left(regexp_replace(coalesce(from_number, ''), '[^0-9A-Za-z+]', '', 'g'), 20));
  m text := case upper(coalesce(opt_type, '')) when 'STOP' then 'stop' when 'START' then 'start' when 'HELP' then 'help' else public.text_meaning(words) end;
  line text := left(coalesce(nullif(btrim(words), ''), case when jsonb_array_length(photos) > 0 then 'Photo' else '' end), 160);
begin
  select * into s from public.text_settings x where x.number = to_number and x.enabled and x.connected_at is not null;
  if not found or ph = '' then return false; end if;
  insert into public.text_threads as x (company_id, phone) values (s.company_id, ph)
  on conflict (company_id, phone) do update set phone = excluded.phone returning x.* into t;     -- also locks it against a text going out
  insert into public.texts(company_id, thread_id, direction, body, media, sid) values (s.company_id, t.id, 'in', left(coalesce(words, ''), 5000), photos, msg_sid)
  on conflict (sid) do nothing;
  if not found then return true; end if;
  update public.text_threads x set last_at = now(), last_body = line, last_dir = 'in', unread = x.unread + 1,
    last_in_at = case when m in ('stop','help') then x.last_in_at else now() end,
    paused_at = case when m = 'maybe_stop' then coalesce(x.paused_at, now()) else x.paused_at end,
    customer_id = case when x.linked then x.customer_id else public.call_match(s.company_id, ph) end
  where x.id = t.id;
  if m = 'stop' then perform public.text_block_number(s.company_id, ph, 'stop');
  elsif m = 'start' then
    update public.text_optouts set lifted_at = now() where company_id = s.company_id and phone = ph and lifted_at is null;
    update public.text_threads set stopped = false, paused_at = null where id = t.id;
  end if;
  return true;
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
  if c.state not in ('agreed','replies') then raise exception 'They have not agreed to texts, and have not texted us in the last 30 days.' using errcode = '42501'; end if;
  if about = 'deal' and c.state <> 'agreed' then raise exception 'They have not agreed to texts about deals. You can only answer what they asked.' using errcode = '42501'; end if;
  if about = 'deal' and not public.text_deal_hours() then raise exception 'Deals can only be texted between 11 AM and 8 PM Eastern.' using errcode = '42501'; end if;

  full_body := w || E'\n- ' || n || ', ' || s.business || case when public.text_is_first(cid, ph) then E'\nReply STOP to opt out' else '' end;
  insert into public.texts(id, company_id, thread_id, direction, body, kind, status, user_id, user_name) values (msg, cid, t.id, 'out', full_body, about, 'sending', who, n);
  update public.text_threads x set last_at = now(), last_body = left(w, 160), last_dir = 'out', unread = 0 where x.id = t.id;
  return query select ph, s.number, s.service_sid, full_body;
end $$;

-- What Twilio says happened to a text we sent. Safe to repeat, and in any order: delivered and failed are final.
create or replace function public.text_result(msg uuid, msg_sid text, how text, code text default '') returns void
language plpgsql security definer set search_path = '' as $$
declare r record;
begin
  update public.texts x set sid = coalesce(x.sid, nullif(msg_sid, '')), error_code = case when coalesce(code, '') <> '' then left(code, 10) else x.error_code end,
    status = case when x.status in ('delivered','failed') and how <> 'delivered' then x.status
                  when how = 'unknown' and x.status <> 'sending' then x.status else how end
  where x.id = msg and x.direction = 'out' and (x.sid is null or coalesce(msg_sid, '') in ('', x.sid));
  if found and code = '21610' then     -- Twilio is blocking this number because they replied STOP
    select t.company_id, t.phone into r from public.texts x join public.text_threads t on t.id = x.thread_id where x.id = msg;
    if not exists (select 1 from public.text_optouts o where o.company_id = r.company_id and o.phone = r.phone and o.lifted_at is null) then
      perform public.text_block_number(r.company_id, r.phone, 'twilio');
    end if;
  end if;
end $$;

revoke execute on function public.texts_broadcast(), public.text_phone(text), public.text_meaning(text), public.text_deal_hours(timestamptz), public.text_agreed_at(uuid, text),
  public.text_can(uuid, text), public.text_block_number(uuid, text, text, text), public.text_require(uuid, boolean), public.support_set_texting(uuid, boolean, text, text, boolean),
  public.text_status(uuid), public.text_permission(uuid, text), public.text_is_first(uuid, text), public.text_seen(uuid, text), public.text_link(uuid, text, text),
  public.text_block(uuid, text), public.text_unpause(uuid, text), public.text_in(text, text, text, text, jsonb, text),
  public.text_claim(uuid, uuid, text, text, text, uuid), public.text_result(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.text_require(uuid, boolean), public.support_set_texting(uuid, boolean, text, text, boolean), public.text_status(uuid),
  public.text_permission(uuid, text), public.text_seen(uuid, text), public.text_link(uuid, text, text), public.text_block(uuid, text), public.text_unpause(uuid, text) to authenticated;
grant execute on function public.text_in(text, text, text, text, jsonb, text), public.text_claim(uuid, uuid, text, text, text, uuid),
  public.text_result(uuid, text, text, text) to service_role;
