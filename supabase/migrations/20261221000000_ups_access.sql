-- UPS shipping is switched on per company by support, like TikTok Shop and invoice scanning.
-- It is off for every company except those that had already saved UPS keys when this runs.
-- Safe to run more than once.

create table if not exists public.ups_settings (
  company_id uuid primary key references public.companies(id) on delete cascade,
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);
alter table public.ups_settings enable row level security;   -- read through ups_status(), changed through support_set_ups()
revoke all on public.ups_settings from anon, authenticated;
grant all on public.ups_settings to service_role;

-- Companies that already saved keys keep it.
insert into public.ups_settings(company_id, enabled)
select company_id, true from public.ups_links
on conflict (company_id) do nothing;

create or replace function public.ups_enabled(cid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select enabled from public.ups_settings where company_id = cid), false)
$$;

-- Role checks used by the ups server function for every action: they now also refuse a company with UPS off.
create or replace function public.ups_require_admin(cid uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can set up UPS' using errcode = '42501';
  end if;
  if not public.ups_enabled(cid) then raise exception 'UPS shipping is not turned on for this company' using errcode = 'P0001'; end if;
end $$;

create or replace function public.ups_require_staff(cid uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin','staff') then
    raise exception 'Only owners, admins and staff can use UPS shipping' using errcode = '42501';
  end if;
  if not public.ups_enabled(cid) then raise exception 'UPS shipping is not turned on for this company' using errcode = 'P0001'; end if;
end $$;

-- Status now says whether UPS is switched on; with it off, nothing else is told.
drop function if exists public.ups_status(uuid);
create function public.ups_status(cid uuid)
returns table(enabled boolean, has_keys boolean, has_account boolean, account_hint text, test_mode boolean, updated_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin','staff') then
    raise exception 'Only owners, admins and staff can use UPS shipping' using errcode = '42501';
  end if;
  if not public.ups_enabled(cid) then
    return query select false, false, false, ''::text, false, null::timestamptz;
    return;
  end if;
  return query
    select true,
           coalesce(l.client_id, '') <> '' and coalesce(l.client_secret, '') <> '',
           coalesce(l.account_number, '') <> '',
           case when coalesce(l.account_number, '') = '' then '' else '…' || right(l.account_number, 3) end,
           coalesce(l.test_mode, false),
           l.updated_at
    from (select 1) one left join public.ups_links l on l.company_id = cid;
end $$;

-- Support switches UPS on or off for a company.
create or replace function public.support_set_ups(cid uuid, on_off boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception 'Support access only' using errcode = '42501'; end if;
  insert into public.ups_settings(company_id, enabled, updated_at) values (cid, on_off, now())
  on conflict (company_id) do update set enabled = excluded.enabled, updated_at = now();
end $$;

revoke execute on function public.ups_enabled(uuid), public.ups_require_admin(uuid), public.ups_require_staff(uuid),
  public.ups_status(uuid), public.support_set_ups(uuid, boolean) from public, anon;
grant execute on function public.ups_enabled(uuid), public.ups_require_admin(uuid), public.ups_require_staff(uuid),
  public.ups_status(uuid), public.support_set_ups(uuid, boolean) to authenticated;
