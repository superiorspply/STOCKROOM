-- Order map for the public website: how many TikTok orders went to each area (the first 3 digits of the ZIP
-- code, plus the state) per day, so the mentorship site can show where orders go. Areas only, never a name,
-- street or full ZIP. Safe to run more than once.
--
-- The tiktok function's hourly job already reads every order of the last 30 days for Squishy City; it now
-- also counts them by area into tiktok_place_days. Nothing is public until an owner or admin switches on
-- "Show the order map on your website" in Reports → Applications; then public_order_map(form_key) returns
-- the last 30 days' totals by area, and nothing else.

create table if not exists public.tiktok_place_days (
  company_id uuid not null references public.companies(id) on delete cascade,
  day date not null,
  zip3 text not null default '' check (zip3 ~ '^([0-9]{3})?$'),
  state text not null default '' check (char_length(state) <= 60),
  orders int not null default 0,
  primary key (company_id, day, zip3, state)
);
alter table public.tiktok_place_days enable row level security;
drop policy if exists tiktok_place_days_read on public.tiktok_place_days;
create policy tiktok_place_days_read on public.tiktok_place_days for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
revoke all on public.tiktok_place_days from anon, authenticated;
grant select on public.tiktok_place_days to authenticated;
grant all on public.tiktok_place_days to service_role;

-- Days added up before this update have no areas yet: the function adds them up again (places = false).
alter table public.tiktok_city_days add column if not exists places boolean not null default false;

-- Whether the website may show the order map.
alter table public.apply_forms add column if not exists show_map boolean not null default false;

create or replace function public.apply_form_map(cid uuid, on_off boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can change the website' using errcode = '42501';
  end if;
  update public.apply_forms set show_map = coalesce(on_off, false) where company_id = cid;
  if not found then raise exception 'Turn on the website form first' using errcode = 'P0002'; end if;
end $$;

-- For the public website: the last 30 days (TikTok's day, Pacific time) by area, biggest first, or null when
-- the map is off. Only totals per area and day counts; nothing about any single order.
create or replace function public.public_order_map(form_key text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  f public.apply_forms;
  d_to date := (now() at time zone 'America/Los_Angeles')::date;
  d_from date := d_to - 29;
begin
  select * into f from public.apply_forms a where a.form_key = lower(btrim(coalesce(public_order_map.form_key, '')));
  if not found or not f.show_map then return null; end if;
  return jsonb_build_object(
    'from', d_from, 'to', d_to,
    'orders', coalesce((select sum(p.orders) from public.tiktok_place_days p where p.company_id = f.company_id and p.day between d_from and d_to), 0),
    'states', (select count(distinct p.state) from public.tiktok_place_days p where p.company_id = f.company_id and p.day between d_from and d_to and p.state <> ''),
    'areas', coalesce((select jsonb_agg(jsonb_build_object('z', z, 's', s, 'n', n) order by n desc)
      from (select p.zip3 as z, p.state as s, sum(p.orders)::int as n from public.tiktok_place_days p
            where p.company_id = f.company_id and p.day between d_from and d_to
            group by p.zip3, p.state order by sum(p.orders) desc limit 900) x), '[]'::jsonb),
    'updated', (select max(c.filled_at) from public.tiktok_city_days c where c.company_id = f.company_id and c.places));
end $$;

revoke execute on function public.apply_form_map(uuid, boolean), public.public_order_map(text) from public, anon;
grant execute on function public.apply_form_map(uuid, boolean) to authenticated;
grant execute on function public.public_order_map(text) to anon, authenticated;
