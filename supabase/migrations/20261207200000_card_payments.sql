-- Card payments through Stripe: a company connects its own Stripe account (Settings → Invoicing), and each unpaid
-- invoice gets a "Pay by card" link (pay.html?t=<token>) that opens Stripe Checkout for what is owed. Stripe's
-- webhook (or the customer's return to pay.html) records the payment on the invoice. Safe to run more than once.
--
-- The edge function supabase/functions/pay does the Stripe calls with the service role. Members never read the Stripe
-- key; the app only sees pay_status(). The link's token is kept on the invoice (invoices/<key>.payToken), so anyone a
-- member gives the link to can pay that invoice, and nothing else.

create table if not exists public.pay_accounts (
  company_id uuid primary key references public.companies(id) on delete cascade,
  secret_key text not null,
  webhook_id text not null default '',
  webhook_secret text not null default '',
  account_name text not null default '',
  livemode boolean not null default false,
  connected_by uuid references auth.users(id) on delete set null,
  connected_at timestamptz not null default now()
);

create table if not exists public.pay_checkouts (
  session_id text primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  invoice_key text not null,
  plan jsonb not null,            -- [{key, amount}]: the invoices this payment covers, oldest first
  amount numeric not null,
  url text not null default '',
  status text not null default 'open' check (status in ('open','paid')),
  payment_intent text not null default '',
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index if not exists pay_checkouts_invoice_idx on public.pay_checkouts(company_id, invoice_key, created_at desc);

alter table public.pay_accounts enable row level security;
alter table public.pay_checkouts enable row level security;
revoke all on public.pay_accounts, public.pay_checkouts from anon, authenticated;

create index if not exists docs_pay_token_idx on public.docs ((data->>'payToken')) where coll = 'invoices';

-- A JSON number (or numeric text) as numeric, else 0; like the app's num().
create or replace function public.pay_num(v jsonb) returns numeric
language plpgsql immutable set search_path = '' as $$
begin
  if v is null then return 0; end if;
  if jsonb_typeof(v) = 'number' then return (v #>> '{}')::numeric; end if;
  if jsonb_typeof(v) = 'string' then return coalesce(nullif(btrim(v #>> '{}'), '')::numeric, 0); end if;
  return 0;
exception when others then
  return 0;
end $$;

-- Every invoice of a company with its total and balance, worked out the way the app does (invTotalOf, payInfo):
-- sales grouped by invoiceNo (or S-<id> for old single sales) plus invoices/<key>.shipping, minus its payments.
create or replace function public.pay_invoices(cid uuid)
returns table(key text, customer_id text, first_at text, total numeric, paid numeric, balance numeric, carry boolean, pay_token text)
language sql stable security definer set search_path = '' as $$
  with s as (
    select coalesce(nullif(d.data->>'invoiceNo', ''), 'S-' || d.id) k, d.data, coalesce(d.data->>'at', '') at
      from public.docs d where d.company_id = cid and d.coll = 'sales'
  ), g as (
    select s.k, round(sum(public.pay_num(s.data->'total')), 2) sub,
           (array_agg(s.data->>'customerId' order by s.at))[1] cust, min(s.at) first_at
      from s group by s.k
  ), m as (
    select g.*, i.data meta from g
      left join public.docs i on i.company_id = cid and i.coll = 'invoices' and i.id = g.k
  ), t as (
    select m.k, m.cust, m.first_at, m.meta, round(m.sub + public.pay_num(m.meta->'shipping'), 2) total from m
  ), p as (
    select t.*, case
      when jsonb_typeof(t.meta->'payments') = 'array' then round(coalesce((select sum(public.pay_num(x->'amount'))
             from jsonb_array_elements(t.meta->'payments') x where public.pay_num(x->'amount') > 0), 0), 2)
      when t.meta ? 'paid' and jsonb_typeof(t.meta->'paid') <> 'null' then case when (t.meta->>'paid') = 'true' then t.total else 0 end
      when t.k like 'S-%' then t.total else 0 end paid
      from t
  )
  select p.k, coalesce(p.cust, ''), p.first_at, p.total, p.paid, greatest(0, round(p.total - p.paid, 2)),
         coalesce(p.meta->>'carry', '') = 'true', coalesce(p.meta->>'payToken', '')
    from p
$$;

-- What a payment through invoice `k` covers: with "carry" on, the customer's earlier unpaid invoices first
-- (oldest first, like priorOpen), then this one. [{key, amount}], only those with something owed.
create or replace function public.pay_plan(cid uuid, k text) returns jsonb
language sql stable security definer set search_path = '' as $$
  with all_inv as (select * from public.pay_invoices(cid)),
  me as (select * from all_inv where key = k),
  prior as (
    select a.* from all_inv a, me
     where me.carry and me.customer_id <> '' and a.key <> me.key and a.customer_id = me.customer_id and a.balance > 0.004
       and (a.first_at < me.first_at or (a.first_at = me.first_at and a.key < me.key))
  )
  select coalesce(jsonb_agg(jsonb_build_object('key', x.key, 'amount', x.balance) order by x.ord, x.first_at, x.key), '[]'::jsonb)
    from (select key, balance, first_at, 0 ord from prior union all select key, balance, first_at, 1 from me where balance > 0.004) x
$$;

-- The invoice behind a payment link's token: company, invoice key, company name, customer name and what is owed now.
create or replace function public.pay_lookup(token text)
returns table(company_id uuid, invoice_key text, company_name text, customer_name text, plan jsonb, due numeric, connected boolean)
language plpgsql stable security definer set search_path = '' as $$
declare n int; c uuid; k text;
begin
  if token is null or token !~ '^[A-Za-z0-9_-]{24,80}$' then return; end if;
  select count(*), min(d.company_id::text)::uuid, min(d.id) into n, c, k
    from public.docs d where d.coll = 'invoices' and d.data->>'payToken' = token;
  if n <> 1 then return; end if;
  return query
    with pl as (select public.pay_plan(c, k) j)
    select c, k, co.name,
      coalesce((select cu.data->>'name' from public.pay_invoices(c) i join public.docs cu on cu.company_id = c and cu.coll = 'customers' and cu.id = i.customer_id where i.key = k), ''),
      pl.j, coalesce((select round(sum((x->>'amount')::numeric), 2) from jsonb_array_elements(pl.j) x), 0),
      exists(select 1 from public.pay_accounts a where a.company_id = c)
    from public.companies co, pl where co.id = c;
end $$;

-- Records a paid Checkout session on its invoices, once. Each invoice in the plan gets what it still owes, oldest first;
-- anything left (say the invoice changed after the link was opened) goes on the invoice the link was for.
create or replace function public.pay_apply(session text, intent text, paid_amount numeric) returns int
language plpgsql security definer set search_path = '' as $$
declare ck public.pay_checkouts; e jsonb; left_amt numeric; give numeric; bal numeric; tot numeric; pd numeric;
  now_iso text := to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'); n int := 0; no_txt text;
  gives jsonb := '{}'::jsonb; kk text;
begin
  select * into ck from public.pay_checkouts where session_id = session for update;
  if not found or ck.status <> 'open' then return 0; end if;
  left_amt := round(coalesce(paid_amount, ck.amount), 2);
  for e in select x from jsonb_array_elements(ck.plan) x loop
    exit when left_amt <= 0.004;
    select i.balance into bal from public.pay_invoices(ck.company_id) i where i.key = e->>'key';
    give := least(left_amt, coalesce(bal, 0));
    if give > 0.004 then gives := gives || jsonb_build_object(e->>'key', give); left_amt := round(left_amt - give, 2); end if;
  end loop;
  if left_amt > 0.004 then
    gives := gives || jsonb_build_object(ck.invoice_key, round(coalesce((gives->>ck.invoice_key)::numeric, 0) + left_amt, 2));
  end if;
  no_txt := case when ck.invoice_key like 'S-%' then 'OLD-' || upper(substr(ck.invoice_key, 3, 5)) else ck.invoice_key end;
  for kk, give in select g.key, g.value::numeric from jsonb_each_text(gives) g loop
    select i.total, i.paid into tot, pd from public.pay_invoices(ck.company_id) i where i.key = kk;
    insert into public.docs(company_id, coll, id, data) values (ck.company_id, 'invoices', kk, '{}'::jsonb)
      on conflict (company_id, coll, id) do nothing;
    update public.docs d set data = d.data || jsonb_build_object(
        'payments', (case when jsonb_typeof(d.data->'payments') = 'array' then d.data->'payments'
                          when coalesce(pd, 0) > 0.004 then jsonb_build_array(jsonb_build_object('method', 'Earlier payment', 'amount', pd, 'at', now_iso, 'note', ''))
                          else '[]'::jsonb end)
                    || jsonb_build_array(jsonb_build_object('method', 'Card (Stripe)', 'amount', give, 'at', now_iso,
                         'note', case when kk = ck.invoice_key then 'Stripe' else 'Stripe · paid with ' || no_txt end)),
        'paid', coalesce(pd, 0) + give >= coalesce(tot, 0) - 0.005,
        'paidAt', case when coalesce(pd, 0) + give >= coalesce(tot, 0) - 0.005 then to_jsonb(now_iso) else 'null'::jsonb end,
        'updatedAt', now_iso),
      updated_at = now()
     where d.company_id = ck.company_id and d.coll = 'invoices' and d.id = kk;
    n := n + 1;
  end loop;
  update public.pay_checkouts set status = 'paid', paid_at = now(), payment_intent = coalesce(intent, '') where session_id = session;
  return n;
end $$;

-- For members: is card payment switched on, and with which Stripe account.
create or replace function public.pay_status(cid uuid)
returns table(connected boolean, account_name text, livemode boolean, connected_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.my_role(cid) is null then raise exception 'Not a member of this company' using errcode = '42501'; end if;
  return query select true, a.account_name, a.livemode, a.connected_at from public.pay_accounts a where a.company_id = cid;
end $$;

-- For an approved portal customer: their unpaid invoices that have a card payment link.
create or replace function public.portal_my_payments(key text)
returns table(invoice_no text, first_at text, total numeric, due numeric, pay_token text)
language plpgsql stable security definer set search_path = '' as $$
declare cid uuid := public.portal_customer(key); cust text;
begin
  select a.customer_id into cust from public.portal_accounts a where a.company_id = cid and a.user_id = auth.uid();
  if coalesce(cust, '') = '' or not exists(select 1 from public.pay_accounts p where p.company_id = cid) then return; end if;
  return query select case when i.key like 'S-%' then 'OLD-' || upper(substr(i.key, 3, 5)) else i.key end, i.first_at, i.total, i.balance, i.pay_token
    from public.pay_invoices(cid) i
   where i.customer_id = cust and i.balance > 0.004 and i.pay_token ~ '^[A-Za-z0-9_-]{24,80}$'
   order by i.first_at desc limit 50;
end $$;

revoke execute on function public.pay_num(jsonb), public.pay_invoices(uuid), public.pay_plan(uuid, text), public.pay_lookup(text),
  public.pay_apply(text, text, numeric), public.pay_status(uuid), public.portal_my_payments(text) from public, anon, authenticated;
grant execute on function public.pay_num(jsonb), public.pay_invoices(uuid), public.pay_plan(uuid, text), public.pay_lookup(text),
  public.pay_apply(text, text, numeric) to service_role;
grant execute on function public.pay_status(uuid), public.portal_my_payments(text) to authenticated;
grant all on public.pay_accounts, public.pay_checkouts to service_role;
