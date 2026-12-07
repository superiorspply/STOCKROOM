-- Security hardening. Safe to run more than once.
--  1. The public application form also limits each visitor's connection to 5 applications an hour, so one bot
--     can no longer use up the company's 60-an-hour limit and lock real applicants out.
--  2. Viewers (read-only members) can no longer use the Operator, which spends the company's Claude credit.

-- ---------- 1. Applications per connection ----------
-- Only a hash of the visitor's IP address is kept, never the address itself, and only for a day.
create table if not exists public.apply_hits (
  id bigserial primary key,
  ip_hash text not null,
  at timestamptz not null default now()
);
create index if not exists apply_hits_ip_idx on public.apply_hits(ip_hash, at desc);
alter table public.apply_hits enable row level security;   -- no policies: never readable or writable from the app
revoke all on public.apply_hits from anon, authenticated;
revoke all on sequence public.apply_hits_id_seq from anon, authenticated;

-- The visitor's IP address as Supabase's gateway passes it on, or '' when there is none (local tests).
create or replace function public.request_ip() returns text
language plpgsql stable set search_path = '' as $$
declare h jsonb;
begin
  begin
    h := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    return '';
  end;
  if h is null then return ''; end if;
  return coalesce(nullif(btrim(h->>'cf-connecting-ip'), ''), nullif(btrim(h->>'x-real-ip'), ''),
                  nullif(btrim(split_part(coalesce(h->>'x-forwarded-for', ''), ',', 1)), ''), '');
end $$;

create or replace function public.submit_application(form_key text, name text, email text, phone text default '',
  shop text default '', sales text default '', program text default '', goal text default '',
  website text default '', source text default '') returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  f public.apply_forms;
  n text := btrim(coalesce(name, ''));
  e text := lower(btrim(coalesce(email, '')));
  ip text := public.request_ip();
  ih text;
begin
  select * into f from public.apply_forms a where a.form_key = lower(btrim(coalesce(submit_application.form_key, '')));
  if not found or not f.enabled then
    raise exception 'Applications are closed right now. Please try again later.' using errcode = 'P0002';
  end if;
  -- The hidden "website" field is only ever filled in by bots.
  if btrim(coalesce(website, '')) <> '' then return true; end if;
  if char_length(n) < 1 or char_length(n) > 120 then raise exception 'Please add your name.' using errcode = '22023'; end if;
  if e !~ '^[^\s@]+@[^\s@]+\.[^\s@]+$' or char_length(e) > 200 then raise exception 'Please add a valid email.' using errcode = '22023'; end if;
  if char_length(coalesce(goal, '')) > 4000 then raise exception 'Please keep your answer under 4,000 characters.' using errcode = '22023'; end if;
  -- The same person sending again within ten minutes is a double click, not a new application.
  if exists (select 1 from public.applications a where a.company_id = f.company_id and lower(a.email) = e
             and a.created_at > now() - interval '10 minutes') then
    return true;
  end if;
  -- One connection may send at most 5 applications an hour.
  if ip <> '' then
    ih := encode(sha256(convert_to('stockroom-apply:' || ip, 'UTF8')), 'hex');
    delete from public.apply_hits where at < now() - interval '1 day';
    if (select count(*) from public.apply_hits h where h.ip_hash = ih and h.at > now() - interval '1 hour') >= 5 then
      raise exception 'Too many applications from this connection. Please try again in an hour.' using errcode = '54000';
    end if;
    insert into public.apply_hits(ip_hash) values (ih);
  end if;
  if (select count(*) from public.applications a where a.company_id = f.company_id and a.created_at > now() - interval '1 hour') >= 60 then
    raise exception 'We are getting a lot of applications right now. Please try again in an hour.' using errcode = '54000';
  end if;
  insert into public.applications(company_id, name, email, phone, shop, sales, program, goal, source)
  values (f.company_id, n, e, left(btrim(coalesce(phone, '')), 40), left(btrim(coalesce(shop, '')), 200),
          left(btrim(coalesce(sales, '')), 60), left(btrim(coalesce(program, '')), 60), btrim(coalesce(goal, '')),
          left(btrim(coalesce(source, '')), 300));
  return true;
end $$;

revoke execute on function public.request_ip() from public, anon, authenticated;
revoke execute on function public.submit_application(text, text, text, text, text, text, text, text, text, text) from public;
grant execute on function public.submit_application(text, text, text, text, text, text, text, text, text, text) to anon, authenticated;

-- ---------- 2. Operator: owners, admins and staff only ----------
create or replace function public.operator_begin(cid uuid) returns bigint
language plpgsql security definer set search_path = '' as $$
declare s public.operator_settings; n bigint; r text := public.my_role(cid);
begin
  if r is null then raise exception 'Not a member of this company' using errcode = '42501'; end if;
  if r not in ('owner','admin','staff') then raise exception 'Viewers cannot use the Operator' using errcode = '42501'; end if;
  select * into s from public.operator_settings where company_id = cid for update;
  if not found or not s.enabled then
    raise exception 'The Operator is not turned on for this company' using errcode = 'P0001';
  end if;
  if public.operator_this_month(cid) >= s.monthly_limit then
    raise exception 'This company has used all % Operator requests for this month', s.monthly_limit using errcode = 'P0001';
  end if;
  insert into public.operator_log(company_id, user_id) values (cid, auth.uid()) returning id into n;
  return n;
end $$;
