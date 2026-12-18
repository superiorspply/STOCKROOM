-- Card fee and Pay by card per invoice. An invoice with cardFeePct (3 when "Add a 3% card fee" is ticked) adds that
-- percent of items + shipping to its total, so what Stripe charges matches the invoice. Pay by card is switched on per
-- invoice (invoices/<key>.cardPay = true); a link of an invoice without it finds nothing. Safe to run more than once.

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
  ), b as (
    select m.k, m.cust, m.first_at, m.meta, round(m.sub + public.pay_num(m.meta->'shipping'), 2) base from m
  ), t as (
    select b.k, b.cust, b.first_at, b.meta,
           round(b.base + round(b.base * least(greatest(public.pay_num(b.meta->'cardFeePct'), 0), 20) / 100, 2), 2) total from b
  ), p as (
    select t.*, case
      when jsonb_typeof(t.meta->'payments') = 'array' then round(coalesce((select sum(public.pay_num(x->'amount'))
             from jsonb_array_elements(t.meta->'payments') x where public.pay_num(x->'amount') > 0), 0), 2)
      when t.meta ? 'paid' and jsonb_typeof(t.meta->'paid') <> 'null' then case when (t.meta->>'paid') = 'true' then t.total else 0 end
      when t.k like 'S-%' then t.total else 0 end paid
      from t
  )
  select p.k, coalesce(p.cust, ''), p.first_at, p.total, p.paid, greatest(0, round(p.total - p.paid, 2)),
         coalesce(p.meta->>'carry', '') = 'true', case when p.meta->>'cardPay' = 'true' then coalesce(p.meta->>'payToken', '') else '' end
    from p
$$;

create or replace function public.pay_lookup(token text)
returns table(company_id uuid, invoice_key text, company_name text, customer_name text, plan jsonb, due numeric, connected boolean)
language plpgsql stable security definer set search_path = '' as $$
declare n int; c uuid; k text;
begin
  if token is null or token !~ '^[A-Za-z0-9_-]{24,80}$' then return; end if;
  select count(*), min(d.company_id::text)::uuid, min(d.id) into n, c, k
    from public.docs d where d.coll = 'invoices' and d.data->>'payToken' = token and d.data->>'cardPay' = 'true';
  if n <> 1 then return; end if;
  return query
    with pl as (select public.pay_plan(c, k) j)
    select c, k, co.name,
      coalesce((select cu.data->>'name' from public.pay_invoices(c) i join public.docs cu on cu.company_id = c and cu.coll = 'customers' and cu.id = i.customer_id where i.key = k), ''),
      pl.j, coalesce((select round(sum((x->>'amount')::numeric), 2) from jsonb_array_elements(pl.j) x), 0),
      exists(select 1 from public.pay_accounts a where a.company_id = c)
    from public.companies co, pl where co.id = c;
end $$;
