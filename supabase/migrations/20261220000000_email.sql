-- Email blasts: owners and admins write one email and send it to many customers at once, through the company's own
-- Resend account (resend.com). The server function supabase/functions/email holds the Resend API key, builds each
-- email (with the company's mailing address and an unsubscribe link, which the law asks for), sends them in batches
-- of 100 and records what happened. Anyone who unsubscribes is never emailed by that company again.
-- Safe to run more than once.

-- The Resend key and the sender. Only the server function reads it (service role).
create table if not exists public.email_links (
  company_id uuid primary key references public.companies(id) on delete cascade,
  api_key text,
  from_email text not null default '',
  from_name text not null default '',
  reply_to text not null default '',
  address text not null default '',                  -- mailing address shown at the bottom of every email
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);
alter table public.email_links enable row level security;   -- no policies: the key stays server-side
revoke all on public.email_links from anon, authenticated;

-- One row per email sent to a group, with the message as it was written.
create table if not exists public.email_campaigns (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  subject text not null default '',
  message jsonb not null default '{}'::jsonb,        -- {text, button:{label,url}, items:[{name,price,photo,sku}]}
  status text not null default 'sending' check (status in ('sending','sent','failed')),
  total int not null default 0,
  sent int not null default 0,
  failed int not null default 0,
  skipped int not null default 0,
  created_by uuid references auth.users(id) on delete set null,
  created_by_email text not null default '',
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
create index if not exists email_campaigns_company_idx on public.email_campaigns(company_id, created_at desc);

-- Each person an email went to. token is the secret in their unsubscribe link.
create table if not exists public.email_sends (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references public.email_campaigns(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  email text not null,
  name text not null default '',
  source text not null default '',                   -- customer, portal, seller, typed
  ref text not null default '',                      -- the customer id or account id it came from
  token uuid not null default gen_random_uuid() unique,
  status text not null default 'queued' check (status in ('queued','sent','failed','skipped')),
  error text not null default '',
  provider_id text not null default '',
  sent_at timestamptz,
  unsubscribed_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists email_sends_campaign_idx on public.email_sends(campaign_id, status);
create index if not exists email_sends_company_idx on public.email_sends(company_id, created_at desc);

-- Addresses that asked to stop getting a company's emails (lower case).
create table if not exists public.email_unsubscribes (
  company_id uuid not null references public.companies(id) on delete cascade,
  email text not null,
  campaign_id uuid references public.email_campaigns(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (company_id, email)
);

alter table public.email_campaigns enable row level security;
alter table public.email_sends enable row level security;
alter table public.email_unsubscribes enable row level security;
drop policy if exists email_campaigns_read on public.email_campaigns;
create policy email_campaigns_read on public.email_campaigns for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists email_sends_read on public.email_sends;
create policy email_sends_read on public.email_sends for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists email_unsubscribes_read on public.email_unsubscribes;
create policy email_unsubscribes_read on public.email_unsubscribes for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
revoke all on public.email_campaigns, public.email_sends, public.email_unsubscribes from anon, authenticated;
grant select on public.email_campaigns, public.email_sends, public.email_unsubscribes to authenticated;   -- written only by the server
grant all on public.email_links, public.email_campaigns, public.email_sends, public.email_unsubscribes to service_role;

create or replace function public.email_require_admin(cid uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null or public.my_role(cid) not in ('owner','admin') then
    raise exception 'Only owners and admins can send emails' using errcode = '42501';
  end if;
end $$;

-- What is set up, without the key: only its last 4 characters.
drop function if exists public.email_status(uuid);
create function public.email_status(cid uuid)
returns table(has_key boolean, key_hint text, from_email text, from_name text, reply_to text, address text, updated_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.email_require_admin(cid);
  return query
    select coalesce(l.api_key, '') <> '',
           case when coalesce(l.api_key, '') = '' then '' else '…' || right(l.api_key, 4) end,
           coalesce(l.from_email, ''), coalesce(l.from_name, ''), coalesce(l.reply_to, ''), coalesce(l.address, ''),
           l.updated_at
    from (select 1) one left join public.email_links l on l.company_id = cid;
end $$;

-- Forgets the key. Emails already sent stay listed.
create or replace function public.email_disconnect(cid uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.email_require_admin(cid);
  delete from public.email_links where company_id = cid;
end $$;

revoke execute on function public.email_require_admin(uuid), public.email_status(uuid), public.email_disconnect(uuid) from public, anon;
grant execute on function public.email_require_admin(uuid), public.email_status(uuid), public.email_disconnect(uuid) to authenticated;

-- ---------- unsubscribing (unsubscribe.html, signed out) ----------
-- The link carries a random token from one email; it shows only the company's name and a masked address.
create or replace function public.email_unsubscribe_info(t uuid)
returns table(company text, email text, done boolean)
language sql stable security definer set search_path = '' as $$
  select c.name,
         left(s.email, 1) || '•••' || substr(s.email, position('@' in s.email)),
         exists(select 1 from public.email_unsubscribes u where u.company_id = s.company_id and u.email = lower(s.email))
  from public.email_sends s join public.companies c on c.id = s.company_id
  where s.token = t;
$$;

create or replace function public.email_unsubscribe(t uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare s public.email_sends;
begin
  select * into s from public.email_sends where token = t;
  if not found then return false; end if;
  insert into public.email_unsubscribes(company_id, email, campaign_id) values (s.company_id, lower(s.email), s.campaign_id)
    on conflict (company_id, email) do nothing;
  update public.email_sends set unsubscribed_at = coalesce(unsubscribed_at, now()) where id = s.id;
  return true;
end $$;

revoke execute on function public.email_unsubscribe_info(uuid), public.email_unsubscribe(uuid) from public;
grant execute on function public.email_unsubscribe_info(uuid), public.email_unsubscribe(uuid) to anon, authenticated, service_role;
