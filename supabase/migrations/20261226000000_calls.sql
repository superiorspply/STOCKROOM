-- Phone calls in Stockroom (Twilio Voice). Employees call and answer on the company's Twilio number from the browser;
-- calls nobody answers go to voicemail. The server function supabase/functions/calls talks to Twilio; its keys are
-- Supabase secrets, never stored here. Each call is one row in calls, matched to a customer by phone number.
-- Off for every company until support switches it on: select public.support_set_calls('<company id>', true, '+18625550100');
-- Nothing here sends or receives texts. Safe to run more than once.

create table if not exists public.call_settings (
  company_id uuid primary key references public.companies(id) on delete cascade,
  enabled boolean not null default false,
  number text not null unique check (number ~ '^\+1[2-9][0-9]{9}$'),
  greeting text not null default '',
  app_sid text not null default '',            -- the TwiML app that outgoing calls go through
  number_sid text not null default '',
  voice_before jsonb,                          -- the number's call settings before Stockroom, put back on disconnect
  connected_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.call_settings enable row level security;   -- read through call_status()
revoke all on public.call_settings from anon, authenticated;

-- Each person's name on calls, and when their Stockroom last asked for a calling pass (who to ring).
create table if not exists public.call_people (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null default '',
  seen_at timestamptz,
  primary key (company_id, user_id)
);
alter table public.call_people enable row level security;
revoke all on public.call_people from anon, authenticated;

create table if not exists public.calls (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  call_sid text not null unique,
  direction text not null check (direction in ('in','out')),
  phone text not null default '',              -- the customer's number, +1…; empty when the caller hides it
  customer_id text not null default '',
  linked boolean not null default false,       -- someone picked the customer by hand
  user_id uuid references auth.users(id) on delete set null,
  user_name text not null default '',
  started_at timestamptz not null default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  seconds int not null default 0,
  result text not null default '',             -- Twilio's word for how the ringing ended: busy, no-answer, failed, canceled
  recording_sid text not null default '',
  recording_seconds int not null default 0,
  note text not null default '',
  note_by text not null default '',
  seen_at timestamptz,                         -- a missed call or voicemail someone has looked at
  -- Worked out from the columns above, so Twilio's notices may arrive in any order.
  status text generated always as (case
    when answered_at is not null then case when ended_at is null then 'talking' else 'completed' end
    when recording_sid <> '' then 'voicemail'
    when ended_at is null and result = '' then 'ringing'
    when direction = 'in' then 'missed'
    else 'no_answer' end) stored
);
create index if not exists calls_company_idx on public.calls(company_id, started_at desc);
create index if not exists calls_phone_idx on public.calls(company_id, phone);
alter table public.calls enable row level security;
drop policy if exists calls_read on public.calls;
create policy calls_read on public.calls for select to authenticated using (public.my_role(company_id) in ('owner','admin','staff'));
revoke all on public.calls from anon, authenticated;
grant select on public.calls to authenticated;                 -- written only by the functions below
grant all on public.call_settings, public.call_people, public.calls to service_role;

-- Live updates: every member hears the topic, viewers too, so only the call's id is sent.
create or replace function public.calls_broadcast() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send(jsonb_build_object('id', new.id), 'calls', 'company:' || new.company_id::text, true);
  return null;
end $$;
drop trigger if exists calls_broadcast on public.calls;
create trigger calls_broadcast after insert or update on public.calls for each row execute function public.calls_broadcast();

create or replace function public.call_require(cid uuid, admin_only boolean default false) returns void
language plpgsql stable security definer set search_path = '' as $$
declare r text := public.my_role(cid);
begin
  if r is null or not (r in ('owner','admin') or (r = 'staff' and not admin_only)) then
    raise exception '%', case when admin_only then 'Only owners and admins can change the calling settings' else 'Only owners, admins and staff can use calling' end
      using errcode = '42501';
  end if;
end $$;

create or replace function public.support_set_calls(cid uuid, on_off boolean, phone text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- The SQL editor (no signed-in person) or support.
  if auth.uid() is not null and not public.is_platform_admin() then raise exception 'Support access only' using errcode = '42501'; end if;
  insert into public.call_settings(company_id, enabled, number) values (cid, on_off, phone)
  on conflict (company_id) do update set enabled = excluded.enabled, number = excluded.number, updated_at = now(),
    connected_at = case when public.call_settings.number = excluded.number then public.call_settings.connected_at end;
end $$;

create or replace function public.call_status(cid uuid)
returns table(enabled boolean, connected boolean, number text, greeting text, my_name text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.call_require(cid);
  return query select coalesce(s.enabled, false), coalesce(s.enabled and s.connected_at is not null, false), coalesce(s.number, ''), coalesce(s.greeting, ''),
      coalesce((select p.name from public.call_people p where p.company_id = cid and p.user_id = auth.uid()), '')
    from (select 1) one left join public.call_settings s on s.company_id = cid;
end $$;

create or replace function public.call_set_greeting(cid uuid, words text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.call_require(cid, true);
  if char_length(coalesce(words, '')) > 500 then raise exception 'Keep the greeting under 500 characters.' using errcode = '22023'; end if;
  update public.call_settings set greeting = btrim(coalesce(words, '')), updated_at = now() where company_id = cid;
end $$;

create or replace function public.call_set_name(cid uuid, my_name text) returns void
language plpgsql security definer set search_path = '' as $$
declare n text := btrim(coalesce(my_name, ''));
begin
  perform public.call_require(cid);
  if char_length(n) < 1 or char_length(n) > 60 then raise exception 'Please add your name.' using errcode = '22023'; end if;
  insert into public.call_people(company_id, user_id, name) values (cid, auth.uid(), n)
  on conflict (company_id, user_id) do update set name = excluded.name;
end $$;

-- Before a calling pass is given: may this person call here? Also marks them as someone to ring.
create or replace function public.call_begin(cid uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.call_require(cid);
  if not exists (select 1 from public.call_settings s where s.company_id = cid and s.enabled and s.connected_at is not null) then
    raise exception 'Calling is not set up yet.' using errcode = '55000';
  end if;
  insert into public.call_people(company_id, user_id, seen_at) values (cid, auth.uid(), now())
  on conflict (company_id, user_id) do update set seen_at = now();
end $$;

create or replace function public.call_note(call uuid, words text) returns void
language plpgsql security definer set search_path = '' as $$
declare cid uuid := (select c.company_id from public.calls c where c.id = call);
begin
  perform public.call_require(cid);
  if char_length(coalesce(words, '')) > 2000 then raise exception 'Keep the note under 2,000 characters.' using errcode = '22023'; end if;
  update public.calls set note = btrim(coalesce(words, '')), seen_at = coalesce(seen_at, now()),
    note_by = coalesce(nullif((select p.name from public.call_people p where p.company_id = cid and p.user_id = auth.uid()), ''), auth.jwt()->>'email', '')
  where id = call;
end $$;

create or replace function public.call_seen(call uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.call_require((select c.company_id from public.calls c where c.id = call));
  update public.calls set seen_at = now() where id = call and seen_at is null;
end $$;

-- Puts every call with this number on a customer's page, earlier ones too; later calls follow.
create or replace function public.call_link(cid uuid, phone_number text, customer text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.call_require(cid);
  if coalesce(phone_number, '') = '' then raise exception 'That caller hid their number.' using errcode = '22023'; end if;
  if not exists (select 1 from public.docs d where d.company_id = cid and d.coll = 'customers' and d.id = customer) then
    raise exception 'That customer could not be found.' using errcode = '22023';
  end if;
  update public.calls set customer_id = customer, linked = true where company_id = cid and phone = phone_number;
end $$;

-- ---------- for the server function only ----------
-- The customer a number belongs to: the one picked by hand, else the only customer with that phone number.
create or replace function public.call_match(cid uuid, phone_number text) returns text
language sql stable security definer set search_path = '' as $$
  select case when coalesce(phone_number, '') = '' then '' else coalesce(
    (select c.customer_id from public.calls c join public.docs d on d.company_id = cid and d.coll = 'customers' and d.id = c.customer_id
       where c.company_id = cid and c.phone = phone_number and c.linked order by c.started_at desc limit 1),
    (select min(d.id) from public.docs d where d.company_id = cid and d.coll = 'customers'
       and right(regexp_replace(coalesce(d.data->>'phone', ''), '\D', '', 'g'), 10) = right(phone_number, 10) having count(*) = 1), '') end
$$;

-- A call came in on a company's number: keeps it and says who to ring (up to 10 people whose Stockroom is open).
create or replace function public.call_in(to_number text, sid text, from_number text)
returns table(call_id uuid, company_name text, greeting text, ring uuid[])
language plpgsql security definer set search_path = '' as $$
declare s public.call_settings; n text := case when from_number ~ '^\+[1-9][0-9]{7,14}$' then from_number else '' end; k uuid;
begin
  select * into s from public.call_settings x where x.number = to_number and x.enabled and x.connected_at is not null;
  if not found then return; end if;
  insert into public.calls(company_id, call_sid, direction, phone, customer_id) values (s.company_id, sid, 'in', n, public.call_match(s.company_id, n))
  on conflict (call_sid) do update set call_sid = excluded.call_sid returning id into k;
  return query select k, (select c.name from public.companies c where c.id = s.company_id), s.greeting,
    array(select p.user_id from public.call_people p join public.members m on m.company_id = p.company_id and m.user_id = p.user_id and m.role in ('owner','admin','staff')
          where p.company_id = s.company_id and p.seen_at > now() - interval '65 minutes' order by p.seen_at desc limit 10);
end $$;

-- An employee is calling out. Returns the number to show, or nothing when they may not.
create or replace function public.call_out(cid uuid, caller uuid, sid text, to_number text) returns text
language plpgsql security definer set search_path = '' as $$
declare s public.call_settings;
begin
  select * into s from public.call_settings x where x.company_id = cid and x.enabled and x.connected_at is not null;
  if not found then return null; end if;
  if not exists (select 1 from public.members m where m.company_id = cid and m.user_id = caller and m.role in ('owner','admin','staff'))
     and not exists (select 1 from public.platform_admins p where p.user_id = caller) then return null; end if;
  insert into public.calls(company_id, call_sid, direction, phone, customer_id, user_id, user_name)
  values (cid, sid, 'out', to_number, public.call_match(cid, to_number), caller, public.call_name(cid, caller))
  on conflict (call_sid) do nothing;
  return s.number;
end $$;

create or replace function public.call_name(cid uuid, who uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select nullif(p.name, '') from public.call_people p where p.company_id = cid and p.user_id = who),
                  (select u.email::text from auth.users u where u.id = who), '')
$$;

-- What Twilio says happened to a call. Safe to repeat, and in any order.
create or replace function public.call_event(sid text, answered_by uuid default null, answered boolean default false, ended boolean default false,
  secs int default null, how text default null, recording text default null, recording_secs int default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.calls c set
    answered_at = case when answered then coalesce(c.answered_at, now() - make_interval(secs => coalesce(secs, 0))) else c.answered_at end,
    user_id = coalesce(c.user_id, answered_by),
    user_name = case when c.user_name = '' and answered_by is not null then public.call_name(c.company_id, answered_by) else c.user_name end,
    seconds = case when secs is not null then greatest(c.seconds, secs)
                   when ended and c.seconds = 0 and c.answered_at is not null then greatest(0, extract(epoch from now() - c.answered_at)::int) else c.seconds end,
    ended_at = case when ended then coalesce(c.ended_at, now()) else c.ended_at end,
    result = case when how is not null and c.result = '' then left(how, 20) else c.result end,
    recording_sid = coalesce(recording, c.recording_sid),
    recording_seconds = coalesce(recording_secs, c.recording_seconds)
  where c.call_sid = sid;
end $$;

revoke execute on function public.calls_broadcast(), public.call_require(uuid, boolean), public.support_set_calls(uuid, boolean, text), public.call_status(uuid),
  public.call_set_greeting(uuid, text), public.call_set_name(uuid, text), public.call_begin(uuid), public.call_note(uuid, text), public.call_seen(uuid),
  public.call_link(uuid, text, text), public.call_match(uuid, text), public.call_in(text, text, text), public.call_out(uuid, uuid, text, text),
  public.call_name(uuid, uuid), public.call_event(text, uuid, boolean, boolean, int, text, text, int) from public, anon, authenticated;
grant execute on function public.call_require(uuid, boolean), public.support_set_calls(uuid, boolean, text), public.call_status(uuid),
  public.call_set_greeting(uuid, text), public.call_set_name(uuid, text), public.call_begin(uuid), public.call_note(uuid, text), public.call_seen(uuid),
  public.call_link(uuid, text, text) to authenticated;
grant execute on function public.call_in(text, text, text), public.call_out(uuid, uuid, text, text),
  public.call_event(text, uuid, boolean, boolean, int, text, text, int) to service_role;
