-- Text blasts (the Text blast tab): owners and admins write one text about new stock or a deal and it goes to many
-- people, one text each, through the company's Twilio number. Every text still goes through text_claim, so only people
-- who agreed to texts about new stock and deals get one, only 11 AM to 8 PM Eastern, and a STOP counts at once, also
-- halfway through a blast. The server function supabase/functions/texts (action blast) does the sending.
-- Needs 20270101000000_portal_sms_deals.sql. Safe to run more than once.

create table if not exists public.text_blasts (
  id uuid primary key,                         -- made up by the app, so a second tap starts nothing new
  company_id uuid not null references public.companies(id) on delete cascade,
  words text not null,
  user_id uuid references auth.users(id) on delete set null,
  user_name text not null default '',
  created_at timestamptz not null default now(),
  stopped_at timestamptz                       -- someone pressed Stop sending; whoever was left gets nothing
);
create index if not exists text_blasts_idx on public.text_blasts(company_id, created_at desc);

create table if not exists public.text_blast_people (
  blast_id uuid not null references public.text_blasts(id) on delete cascade,
  phone text not null,
  name text not null default '',
  n int not null default 0,
  done boolean not null default false,         -- false: still waiting for their text
  text_id uuid references public.texts(id) on delete set null,
  skipped text not null default '',            -- why they got nothing
  primary key (blast_id, phone)
);
create index if not exists text_blast_people_wait on public.text_blast_people(blast_id, n) where not done;

alter table public.text_blasts enable row level security;          -- no policies: read through text_blast_list and text_blast_who
alter table public.text_blast_people enable row level security;
revoke all on public.text_blasts, public.text_blast_people from anon, authenticated;
grant all on public.text_blasts, public.text_blast_people to service_role;

-- Can this person send a blast right now? Says why not.
create or replace function public.text_blast_ready(cid uuid, who uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.members m where m.company_id = cid and m.user_id = who and m.role in ('owner','admin'))
     and not exists (select 1 from public.platform_admins p where p.user_id = who) then
    raise exception 'Only owners and admins can send a text blast.' using errcode = '42501';
  end if;
  if not exists (select 1 from public.text_settings s where s.company_id = cid and s.enabled and s.connected_at is not null) then
    raise exception 'Texting is not set up yet.' using errcode = '55000';
  end if;
  if not exists (select 1 from public.text_settings s where s.company_id = cid and s.sending) then
    raise exception 'Sending is off until the phone carriers approve us.' using errcode = '55000';
  end if;
  if not exists (select 1 from public.call_people p where p.company_id = cid and p.user_id = who and p.name <> '') then
    raise exception 'Add your name first, so customers know who is texting.' using errcode = '55000';
  end if;
  if not public.text_deal_hours() then
    raise exception 'Deals can only be texted between 11 AM and 8 PM Eastern.' using errcode = '55000';
  end if;
end $$;

-- Saves a blast and who it is for: [{phone, name}]. Nothing is sent yet. Returns how many people are on it.
create or replace function public.text_blast_start(cid uuid, blast uuid, words text, people jsonb) returns int
language plpgsql security definer set search_path = '' as $$
declare w text := btrim(coalesce(words, '')); k int;
begin
  perform public.text_blast_ready(cid, auth.uid());
  if exists (select 1 from public.text_blasts b where b.id = blast and b.company_id = cid) then
    return (select count(*) from public.text_blast_people p where p.blast_id = blast);
  end if;
  if blast is null or w = '' then raise exception 'Write something first.' using errcode = '22023'; end if;
  if char_length(w) > 1000 then raise exception 'Keep it under 1,000 characters.' using errcode = '22023'; end if;
  if coalesce(jsonb_typeof(people), '') <> 'array' or jsonb_array_length(people) = 0 then raise exception 'Pick who gets the text.' using errcode = '22023'; end if;
  if jsonb_array_length(people) > 2000 then raise exception 'One blast can go to at most 2,000 people.' using errcode = '22023'; end if;
  insert into public.text_blasts(id, company_id, words, user_id, user_name)
  values (blast, cid, w, auth.uid(), (select p.name from public.call_people p where p.company_id = cid and p.user_id = auth.uid()));
  insert into public.text_blast_people(blast_id, phone, name, n)
  select blast, public.text_phone(x.v->>'phone'), left(btrim(coalesce(x.v->>'name', '')), 120), x.n
  from jsonb_array_elements(people) with ordinality x(v, n) where public.text_phone(x.v->>'phone') <> ''
  on conflict (blast_id, phone) do nothing;
  get diagnostics k = row_count;
  if k = 0 then raise exception 'Pick who gets the text.' using errcode = '22023'; end if;
  return k;
end $$;

-- The next person's text, claimed for sending; no row when nobody is left. People who may not be texted are passed over
-- with the reason. The Inbox keeps showing each conversation as it was: a blast neither marks texts as read nor moves
-- anyone to the top, and someone who only ever got blasts (last_at 'epoch') is not listed until they text back.
create or replace function public.text_blast_next(cid uuid, who uuid, blast uuid)
returns table(text_id uuid, to_number text, from_number text, service_sid text, full_text text)
language plpgsql security definer set search_path = '' as $$
declare b public.text_blasts; r public.text_blast_people; t public.text_threads; c record; msg uuid; body_out text;
begin
  perform public.text_blast_ready(cid, who);
  loop
    select * into b from public.text_blasts x where x.id = blast and x.company_id = cid;
    if not found then raise exception 'That blast could not be found.' using errcode = '22023'; end if;
    if b.stopped_at is not null then return; end if;
    select * into r from public.text_blast_people p where p.blast_id = blast and not p.done order by p.n limit 1 for update skip locked;
    if not found then return; end if;
    begin
      insert into public.text_threads(company_id, phone, customer_id, last_at, last_dir) values (cid, r.phone, public.call_match(cid, r.phone), 'epoch', 'out')
      on conflict (company_id, phone) do nothing;
      select * into t from public.text_threads x where x.company_id = cid and x.phone = r.phone for update;
      msg := gen_random_uuid();
      select * into c from public.text_claim(cid, who, r.phone, b.words, 'deal', msg);
      update public.text_threads x set last_at = t.last_at, last_body = t.last_body, last_dir = t.last_dir, unread = t.unread where x.id = t.id;
      -- Every blast says how to stop, not only the first text to someone.
      body_out := c.full_text || case when c.full_text like '%Reply STOP to opt out' then '' else E'\nReply STOP to opt out' end;
      update public.texts x set body = body_out where x.id = msg;
      update public.text_blast_people p set done = true, text_id = msg where p.blast_id = blast and p.phone = r.phone;
      return query select msg, c.to_number, c.from_number, c.service_sid, body_out;
      return;
    exception when insufficient_privilege or invalid_parameter_value then
      update public.text_blast_people p set done = true, skipped = sqlerrm where p.blast_id = blast and p.phone = r.phone;
    end;
  end loop;
end $$;

-- Twilio turned the text down for a reason that has nothing to do with this person: they wait for Finish sending.
create or replace function public.text_blast_requeue(msg uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.text_blast_people p set done = false, text_id = null from public.texts x where p.text_id = msg and x.id = msg and x.status = 'failed';
  if found then delete from public.texts x where x.id = msg; end if;
end $$;

create or replace function public.text_blast_stop(cid uuid, blast uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.text_require(cid, true);
  update public.text_blasts b set stopped_at = now() where b.id = blast and b.company_id = cid and b.stopped_at is null
    and exists (select 1 from public.text_blast_people p where p.blast_id = blast and not p.done);
end $$;

-- What happened to each person's text: waiting, canceled, skipped, sending, sent, delivered, failed or unknown.
create or replace function public.text_blast_state(p public.text_blast_people, stopped timestamptz, x public.texts) returns text
language sql stable set search_path = '' as $$
  select case when not p.done then case when stopped is null then 'waiting' else 'canceled' end
    when p.skipped <> '' then 'skipped' when x.id is null then 'unknown'
    when x.status = 'sending' and x.at < now() - interval '2 minutes' then 'unknown' else x.status end
$$;

create or replace function public.text_blast_list(cid uuid)
returns table(id uuid, words text, user_name text, created_at timestamptz, total int, waiting int, canceled int, skipped int, sent int, delivered int, failed int, unknown int, stops int)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.text_require(cid, true);
  return query
    select b.id, b.words, b.user_name, b.created_at, count(s.st)::int, (count(*) filter (where s.st = 'waiting'))::int, (count(*) filter (where s.st = 'canceled'))::int,
      (count(*) filter (where s.st = 'skipped'))::int, (count(*) filter (where s.st in ('sending','sent')))::int, (count(*) filter (where s.st = 'delivered'))::int,
      (count(*) filter (where s.st = 'failed'))::int, (count(*) filter (where s.st = 'unknown'))::int, (count(*) filter (where s.stop))::int
    from (select * from public.text_blasts q where q.company_id = cid order by q.created_at desc limit 50) b
    left join lateral (
      select public.text_blast_state(p, b.stopped_at, x) as st,
        exists (select 1 from public.text_optouts o where o.company_id = cid and o.phone = p.phone and o.source <> 'staff' and o.at >= x.at and o.at < x.at + interval '3 days') as stop
      from public.text_blast_people p left join public.texts x on x.id = p.text_id where p.blast_id = b.id) s on true
    group by b.id, b.words, b.user_name, b.created_at order by b.created_at desc;
end $$;

create or replace function public.text_blast_who(cid uuid, blast uuid)
returns table(phone text, name text, state text, reason text, error_code text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.text_require(cid, true);
  return query select p.phone, p.name, public.text_blast_state(p, b.stopped_at, x), p.skipped, coalesce(x.error_code, '')
    from public.text_blasts b join public.text_blast_people p on p.blast_id = b.id left join public.texts x on x.id = p.text_id
    where b.id = blast and b.company_id = cid order by p.n;
end $$;

revoke execute on function public.text_blast_ready(uuid, uuid), public.text_blast_start(uuid, uuid, text, jsonb), public.text_blast_next(uuid, uuid, uuid), public.text_blast_requeue(uuid), public.text_blast_stop(uuid, uuid),
  public.text_blast_state(public.text_blast_people, timestamptz, public.texts), public.text_blast_list(uuid), public.text_blast_who(uuid, uuid) from public, anon, authenticated;
grant execute on function public.text_blast_start(uuid, uuid, text, jsonb), public.text_blast_stop(uuid, uuid), public.text_blast_list(uuid), public.text_blast_who(uuid, uuid) to authenticated;
grant execute on function public.text_blast_next(uuid, uuid, uuid), public.text_blast_requeue(uuid) to service_role;
