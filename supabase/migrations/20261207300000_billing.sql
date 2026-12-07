-- Billing: other businesses pay for Stockroom ($100/month through Stripe, paid from sign-up; a free trial only if TRIAL_DAYS is set on the function).
-- A company's inventory, customers, sales and settings (everything in docs) can only be read or changed while it is paid
-- up: on a trial, active, a week of grace after a failed payment, or "free" (comped). Platform admins (support) always can.
-- The billing edge function writes this table from Stripe's webhooks; the app only reads it through billing_status().
-- Every company that exists when this first runs is made free, so SuperiorSpply and current companies keep working.
-- Safe to run more than once.

do $$ begin
  if to_regclass('public.billing') is null then
    create table public.billing (
      company_id uuid primary key references public.companies(id) on delete cascade,
      comped boolean not null default false,             -- free: set by support, or by billing_config for new companies
      status text not null default 'none',                -- Stripe subscription status, or 'none' before checkout
      stripe_customer text unique,
      stripe_subscription text,
      trial_used boolean not null default false,          -- one free trial per company
      trial_end timestamptz,
      period_end timestamptz,
      cancel_at_period_end boolean not null default false,
      updated_at timestamptz not null default now()
    );
    insert into public.billing(company_id, comped) select id, true from public.companies;
  end if;
end $$;
alter table public.billing enable row level security;   -- no policies: read through billing_status(), written by the edge function
grant select, insert, update on public.billing to service_role;

-- One row of settings, changed only from the SQL editor. new_companies_free = true makes new sign-ups free (no paywall).
create table if not exists public.billing_config (
  id boolean primary key default true check (id),
  new_companies_free boolean not null default false
);
insert into public.billing_config(id) values (true) on conflict do nothing;
alter table public.billing_config enable row level security;
grant select on public.billing_config to service_role;

-- Every new company gets a billing row.
create or replace function public.billing_new_company() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.billing(company_id, comped)
  values (new.id, coalesce((select c.new_companies_free from public.billing_config c), false))
  on conflict do nothing;
  return new;
end $$;
drop trigger if exists billing_new_company on public.companies;
create trigger billing_new_company after insert on public.companies for each row execute function public.billing_new_company();

-- Whether a company may use the app right now.
create or replace function public.company_paid(cid uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select public.is_platform_admin() or exists (
    select 1 from public.billing b where b.company_id = cid and (
      b.comped
      or b.status in ('trialing', 'active')
      or (b.status = 'past_due' and coalesce(b.period_end, b.updated_at) > now() - interval '7 days')))
$$;

-- The paywall itself: on top of the role rules, docs need a paid-up company.
drop policy if exists docs_paid on public.docs;
create policy docs_paid on public.docs as restrictive for all to authenticated
  using (public.company_paid(company_id)) with check (public.company_paid(company_id));

-- What the app shows: members only.
create or replace function public.billing_status(cid uuid)
returns table(paid boolean, comped boolean, status text, trial_end timestamptz, period_end timestamptz,
              cancel_at_period_end boolean, has_customer boolean, trial_available boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null then raise exception 'Not a member of this company' using errcode = '42501'; end if;
  return query
    select public.company_paid(cid), coalesce(b.comped, false), coalesce(b.status, 'none'), b.trial_end, b.period_end,
           coalesce(b.cancel_at_period_end, false), b.stripe_customer is not null, not coalesce(b.trial_used, false)
    from (select 1) one left join public.billing b on b.company_id = cid;
end $$;

-- Support can make a company free (or take that away).
create or replace function public.support_set_billing(cid uuid, free boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception 'Support access only' using errcode = '42501'; end if;
  insert into public.billing(company_id, comped, updated_at) values (cid, free, now())
  on conflict (company_id) do update set comped = excluded.comped, updated_at = now();
end $$;

revoke execute on function public.billing_new_company(), public.company_paid(uuid), public.billing_status(uuid),
  public.support_set_billing(uuid, boolean) from public, anon;
grant execute on function public.company_paid(uuid), public.billing_status(uuid), public.support_set_billing(uuid, boolean) to authenticated;
grant execute on function public.company_paid(uuid), public.is_platform_admin() to service_role;
