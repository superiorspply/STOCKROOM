-- StockX: a company saves its StockX app keys once and connects through StockX's sign-in, then the server
-- function supabase/functions/stockx keeps the access token fresh and makes the StockX calls for the app.
-- Keys and tokens are only ever read by that function (service role); people never see them again after saving.
-- Owners and admins only. Safe to run more than once.

create table if not exists public.stockx_links (
  company_id uuid primary key references public.companies(id) on delete cascade,
  client_id text, client_secret text, api_key text,
  access_token text, access_expires timestamptz, refresh_token text,
  connected_by uuid references auth.users(id) on delete set null,
  connected_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.stockx_links enable row level security;   -- no policies: keys and tokens stay server-side
revoke all on public.stockx_links from anon, authenticated;

-- One-time "state" values that tie StockX's redirect back to the person and company that started it.
create table if not exists public.stockx_states (
  state text primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);
alter table public.stockx_states enable row level security;
revoke all on public.stockx_states from anon, authenticated;
grant all on public.stockx_links, public.stockx_states to service_role;

create or replace function public.stockx_require_admin(cid uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can use StockX' using errcode = '42501';
  end if;
end $$;

-- What is set up, without the keys or tokens.
drop function if exists public.stockx_status(uuid);
create function public.stockx_status(cid uuid)
returns table(has_keys boolean, has_api_key boolean, connected boolean, connected_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.stockx_require_admin(cid);
  return query
    select coalesce(l.client_id, '') <> '' and coalesce(l.client_secret, '') <> '',
           coalesce(l.api_key, '') <> '',
           coalesce(l.refresh_token, '') <> '' or coalesce(l.access_token, '') <> '',
           l.connected_at
    from (select 1) one left join public.stockx_links l on l.company_id = cid;
end $$;

-- Starts connecting: returns a one-time state for StockX's sign-in link.
create or replace function public.stockx_begin(cid uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare st text := 'sx' || replace(gen_random_uuid()::text, '-', '');
begin
  perform public.stockx_require_admin(cid);
  delete from public.stockx_states where created_at < now() - interval '1 hour';
  insert into public.stockx_states(state, company_id, user_id) values (st, cid, auth.uid());
  return st;
end $$;

-- Finishing: uses up the state (only the person who started, within 30 minutes) and returns its company.
create or replace function public.stockx_take_state(st text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  delete from public.stockx_states
   where state = st and user_id = auth.uid() and created_at > now() - interval '30 minutes'
  returning company_id into cid;
  if cid is null then raise exception 'This StockX connection link has expired. Start again from Stockroom.' using errcode = 'P0001'; end if;
  perform public.stockx_require_admin(cid);
  return cid;
end $$;

-- Disconnects: forgets the tokens. The saved app keys stay, so connecting again is one click.
create or replace function public.stockx_disconnect(cid uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.stockx_require_admin(cid);
  update public.stockx_links set access_token = null, access_expires = null, refresh_token = null, connected_at = null, updated_at = now()
   where company_id = cid;
end $$;

revoke execute on function public.stockx_require_admin(uuid), public.stockx_status(uuid), public.stockx_begin(uuid),
  public.stockx_take_state(text), public.stockx_disconnect(uuid) from public, anon;
grant execute on function public.stockx_require_admin(uuid), public.stockx_status(uuid), public.stockx_begin(uuid),
  public.stockx_take_state(text), public.stockx_disconnect(uuid) to authenticated;
