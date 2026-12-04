-- Applications: people apply on a company's public website (for example the mentorship site), and the
-- applications land here for the company's owners and admins to review. Safe to run more than once.
--
-- The website is signed out, so it can never read or change anything. It can only call
-- submit_application(form_key, ...), which checks every field, ignores bots that fill the hidden field and
-- limits how many applications arrive per hour. The form key names which company receives them; an owner
-- turns it on in Reports → Applications and can switch it off again at any time.

create table if not exists public.apply_forms (
  form_key text primary key check (form_key ~ '^[a-z0-9][a-z0-9-]{2,39}$'),
  company_id uuid not null unique references public.companies(id) on delete cascade,
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.applications (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  name text not null check (char_length(name) between 1 and 120),
  email text not null check (char_length(email) between 3 and 200),
  phone text not null default '' check (char_length(phone) <= 40),
  shop text not null default '' check (char_length(shop) <= 200),
  sales text not null default '' check (char_length(sales) <= 60),
  program text not null default '' check (char_length(program) <= 60),
  goal text not null default '' check (char_length(goal) <= 4000),
  source text not null default '' check (char_length(source) <= 300),
  status text not null default 'new' check (status in ('new','contacted','booked','enrolled','not_fit')),
  note text not null default '' check (char_length(note) <= 4000)
);
create index if not exists applications_company_idx on public.applications(company_id, created_at desc);
create index if not exists applications_email_idx on public.applications(company_id, lower(email), created_at desc);

alter table public.apply_forms enable row level security;
alter table public.applications enable row level security;
-- Supabase gives new tables to the signed-out role by default; these must stay closed to it.
revoke all on public.apply_forms, public.applications from anon;
revoke all on public.apply_forms, public.applications from authenticated;
grant select on public.apply_forms to authenticated;
grant select, update, delete on public.applications to authenticated;

drop policy if exists apply_forms_read on public.apply_forms;
create policy apply_forms_read on public.apply_forms for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));

drop policy if exists applications_read on public.applications;
create policy applications_read on public.applications for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists applications_update on public.applications;
create policy applications_update on public.applications for update to authenticated
  using (public.my_role(company_id) in ('owner','admin')) with check (public.my_role(company_id) in ('owner','admin'));
drop policy if exists applications_delete on public.applications;
create policy applications_delete on public.applications for delete to authenticated
  using (public.my_role(company_id) in ('owner','admin'));

-- Only the status and the note change after an application arrives.
create or replace function public.applications_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.id := old.id; new.company_id := old.company_id; new.created_at := old.created_at;
  new.name := old.name; new.email := old.email; new.phone := old.phone; new.shop := old.shop;
  new.sales := old.sales; new.program := old.program; new.goal := old.goal; new.source := old.source;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists applications_guard on public.applications;
create trigger applications_guard before update on public.applications
  for each row execute function public.applications_guard();

-- Turn the website form on (or change its key) for a company. Owners and admins only.
create or replace function public.apply_form_set(cid uuid, key text, on_off boolean default true) returns text
language plpgsql security definer set search_path = '' as $$
declare k text := lower(btrim(coalesce(key, '')));
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can set up applications' using errcode = '42501';
  end if;
  if k !~ '^[a-z0-9][a-z0-9-]{2,39}$' then
    raise exception 'Use 3 to 40 lowercase letters, numbers and dashes' using errcode = '22023';
  end if;
  if exists (select 1 from public.apply_forms where form_key = k and company_id <> cid) then
    raise exception 'That form name is taken' using errcode = '23505';
  end if;
  insert into public.apply_forms(form_key, company_id, enabled) values (k, cid, coalesce(on_off, true))
    on conflict (company_id) do update set form_key = excluded.form_key, enabled = excluded.enabled;
  return k;
end $$;

-- Called by the public website. Returns true when the application was taken (or quietly dropped as a bot or a
-- repeat), and raises a plain-English error the form can show when something needs fixing.
create or replace function public.submit_application(form_key text, name text, email text, phone text default '',
  shop text default '', sales text default '', program text default '', goal text default '',
  website text default '', source text default '') returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  f public.apply_forms;
  n text := btrim(coalesce(name, ''));
  e text := lower(btrim(coalesce(email, '')));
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
  if (select count(*) from public.applications a where a.company_id = f.company_id and a.created_at > now() - interval '1 hour') >= 60 then
    raise exception 'We are getting a lot of applications right now. Please try again in an hour.' using errcode = '54000';
  end if;
  insert into public.applications(company_id, name, email, phone, shop, sales, program, goal, source)
  values (f.company_id, n, e, left(btrim(coalesce(phone, '')), 40), left(btrim(coalesce(shop, '')), 200),
          left(btrim(coalesce(sales, '')), 60), left(btrim(coalesce(program, '')), 60), btrim(coalesce(goal, '')),
          left(btrim(coalesce(source, '')), 300));
  return true;
end $$;

revoke execute on function public.applications_guard(), public.apply_form_set(uuid, text, boolean),
  public.submit_application(text, text, text, text, text, text, text, text, text, text) from public, anon;
grant execute on function public.apply_form_set(uuid, text, boolean) to authenticated;
grant execute on function public.submit_application(text, text, text, text, text, text, text, text, text, text) to anon, authenticated;
