-- Order portal: customers may agree to text messages at sign-up, and turn that on or off later. Kept on their account:
-- yes or no (sms_ok), when (sms_at) and the exact wording they agreed to (sms_wording). Accounts from before this were
-- never asked, so they are no. Every answer is also kept in portal_sms_log, as proof. Nothing is texted by this.
-- The box shows only for a company with portal_settings.sms_business (its legal name), set in the SQL editor by support
-- because privacy.html and terms.html name that business. Safe to run more than once.

alter table public.portal_settings add column if not exists sms_business text not null default '';
alter table public.portal_accounts add column if not exists sms_ok boolean not null default false;
alter table public.portal_accounts add column if not exists sms_at timestamptz;
alter table public.portal_accounts add column if not exists sms_wording text not null default '';

create table if not exists public.portal_sms_log (
  id bigint generated always as identity primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null,
  email text not null default '',
  phone text not null default '',
  ok boolean not null,
  wording text not null default '',
  at timestamptz not null default now()
);
create index if not exists portal_sms_log_user on public.portal_sms_log(company_id, user_id, at);
alter table public.portal_sms_log enable row level security;
revoke all on public.portal_sms_log from anon, authenticated;
grant select on public.portal_sms_log to authenticated;
drop policy if exists portal_sms_log_read on public.portal_sms_log;
create policy portal_sms_log_read on public.portal_sms_log for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));

-- The words next to the box, or '' when the company does not offer texts. This wording is registered with the phone
-- carriers: change it only together with that registration, terms.html and privacy.html.
create or replace function public.portal_sms_words(cid uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select 'I agree to receive text messages from ' || s.sms_business || ' about my orders, questions, new stock and deals. '
    || 'Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.'
    from public.portal_settings s where s.company_id = cid and s.sms_business <> ''), '')
$$;

-- portal_join gains the answer. sms_ok null (an older page) means the question was not asked.
drop function if exists public.portal_join(text, text, text, text, text, text);
create or replace function public.portal_join(key text, name text, shop text default '', phone text default '', address text default '', kind text default '',
  sms_ok boolean default null, sms_wording text default '', sms_agreed_at timestamptz default null)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  cid uuid := public.portal_company(key);
  n text := btrim(coalesce(name, '')); ph text := btrim(coalesce(phone, '')); ad text := btrim(coalesce(address, ''));
  kd text := coalesce(kind, '');
  st text; words text := public.portal_sms_words(cid); yes boolean; t timestamptz;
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
  if words <> '' and portal_join.sms_ok is not null then
    yes := portal_join.sms_ok and coalesce(portal_join.sms_wording, '') = words;
    t := case when sms_agreed_at between now() - interval '30 days' and now() then sms_agreed_at else now() end;
  end if;
  insert into public.portal_accounts as acc (company_id, user_id, email, name, shop, phone, address, kind, sms_ok, sms_at, sms_wording)
  values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), n, left(btrim(coalesce(shop, '')), 200), ph, ad, kd,
    coalesce(yes, false), t, case when yes then words else '' end)
  on conflict (company_id, user_id) do update
    set name = excluded.name, shop = excluded.shop, phone = excluded.phone, address = excluded.address, kind = excluded.kind,
        sms_ok = case when yes is null then acc.sms_ok else excluded.sms_ok end,
        sms_at = case when yes is null then acc.sms_at else excluded.sms_at end,
        sms_wording = case when yes is null then acc.sms_wording else excluded.sms_wording end
    where acc.status = 'pending'
  returning status into st;
  if st is not null and yes is not null then
    insert into public.portal_sms_log(company_id, user_id, email, phone, ok, wording, at)
    values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), ph, yes, case when yes then words else '' end, t);
  end if;
  if st is null then select a.status into st from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid(); end if;
  return st;
end $$;

-- What the page shows: the wording ('' = no box), and the signed-in customer's own answer.
drop function if exists public.portal_sms(text);   -- a later migration changes what it returns
create or replace function public.portal_sms(key text) returns table(wording text, ok boolean, at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key);
begin
  return query select public.portal_sms_words(cid), coalesce(a.sms_ok, false), a.sms_at
    from (select 1) one left join public.portal_accounts a on a.company_id = cid and a.user_id = auth.uid();
end $$;

-- A customer with an account turns texts on or off.
create or replace function public.portal_sms_set(key text, turn_on boolean, shown text default '') returns boolean
language plpgsql security definer set search_path = '' as $$
declare cid uuid := public.portal_company(key); words text := public.portal_sms_words(cid); ph text;
begin
  if auth.uid() is null then raise exception 'Sign in first.' using errcode = '42501'; end if;
  if turn_on is null then raise exception 'Say yes or no.' using errcode = '22023'; end if;
  if turn_on and (words = '' or coalesce(shown, '') <> words) then
    raise exception 'This page is out of date. Refresh it and try again.' using errcode = '22023';
  end if;
  update public.portal_accounts a set sms_ok = turn_on, sms_at = now(), sms_wording = case when turn_on then words else '' end
    where a.company_id = cid and a.user_id = auth.uid() and a.sms_ok is distinct from turn_on returning a.phone into ph;
  if found then
    insert into public.portal_sms_log(company_id, user_id, email, phone, ok, wording)
    values (cid, auth.uid(), coalesce(auth.jwt()->>'email', ''), ph, turn_on, case when turn_on then words else '' end);
  elsif not exists (select 1 from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid()) then
    raise exception 'Ask for an account first.' using errcode = '42501';
  end if;
  return turn_on;
end $$;

revoke execute on function public.portal_sms_words(uuid),
  public.portal_join(text, text, text, text, text, text, boolean, text, timestamptz), public.portal_sms(text),
  public.portal_sms_set(text, boolean, text) from public, anon, authenticated;
grant execute on function public.portal_sms(text) to anon, authenticated;
grant execute on function public.portal_join(text, text, text, text, text, text, boolean, text, timestamptz),
  public.portal_sms_set(text, boolean, text) to authenticated;
