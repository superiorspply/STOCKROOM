-- Stockroom is closed to new businesses. Nobody can create a company from the app any more, except support
-- (platform_admins). Existing companies, their teams and invites keep working as before, and wholesale customers
-- still sign up through a company's order page. Support can open sign-ups again with:
--   update public.signup_settings set open = true;
-- Safe to run more than once.
create table if not exists public.signup_settings (
  id int primary key default 1 check (id = 1),
  open boolean not null default false
);
insert into public.signup_settings(id, open) values (1, false) on conflict (id) do nothing;
alter table public.signup_settings enable row level security;   -- no policies: changed only from the SQL editor
revoke all on public.signup_settings from public, anon, authenticated;

create or replace function public.signups_open() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select open from public.signup_settings where id = 1), false)
$$;
revoke execute on function public.signups_open() from public, anon;
grant execute on function public.signups_open() to authenticated;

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
  insert into public.companies(name, created_by) values (btrim(company_name), auth.uid()) returning id into cid;
  insert into public.members(company_id, user_id, role, email) values (cid, auth.uid(), 'owner', auth.jwt()->>'email');
  return cid;
end $$;
revoke execute on function public.create_company(text) from public, anon;
grant execute on function public.create_company(text) to authenticated;
