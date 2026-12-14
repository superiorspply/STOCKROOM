-- The AI accountant: every morning the TikTok function (action "accountant", run by a scheduled job, see
-- supabase/setup/tiktok_accountant.sql) checks the day's TikTok money and saves a report:
--   * each TikTok statement against its order lines (sales, fees, labels, refunds, reserve), to the cent;
--   * what TikTok still owes (statements not paid yet) and each bank deposit against its statements;
--   * the day's fees, labels, refunds and reserve against the 28 days before, new fee types, orders with
--     more than one shipping label, the biggest refunds.
-- tiktok_accountant_facts works the figures out here; Claude then writes a short note on top of them.
-- Bank deposits (TikTok's payments) are pulled by the sync into tiktok_payments.
-- Owners and admins can read the reports and deposits; only the server writes them. Safe to run more than once.

create table if not exists public.tiktok_payments (
  company_id uuid not null references public.companies(id) on delete cascade,
  id text not null,
  create_time timestamptz,
  paid_time timestamptz,
  status text,
  amount numeric,            -- what reached the bank
  settlement numeric,        -- the statements' total it pays
  reserve numeric,           -- held back from it
  data jsonb not null default '{}'::jsonb,
  primary key (company_id, id)
);
create index if not exists tiktok_payments_time on public.tiktok_payments(company_id, create_time);

create table if not exists public.tiktok_accountant_reports (
  company_id uuid not null references public.companies(id) on delete cascade,
  day date not null,                     -- the report's own date (Eastern); it covers the TikTok day before
  covers date not null,                  -- the TikTok (UTC) day it checks
  facts jsonb not null default '{}'::jsonb,
  headline text,
  note text,                             -- Claude's note; empty when Claude was not reachable
  needs_you boolean not null default false,
  made_at timestamptz not null default now(),
  emailed_at timestamptz,
  primary key (company_id, day)
);

alter table public.tiktok_payments enable row level security;
alter table public.tiktok_accountant_reports enable row level security;
drop policy if exists tiktok_payments_read on public.tiktok_payments;
create policy tiktok_payments_read on public.tiktok_payments for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
drop policy if exists tiktok_accountant_read on public.tiktok_accountant_reports;
create policy tiktok_accountant_read on public.tiktok_accountant_reports for select to authenticated
  using (public.my_role(company_id) in ('owner','admin'));
revoke all on public.tiktok_payments, public.tiktok_accountant_reports from anon, authenticated;
grant select on public.tiktok_payments, public.tiktok_accountant_reports to authenticated;
grant all on public.tiktok_payments, public.tiktok_accountant_reports to service_role;

-- The figures for one TikTok day `d` (UTC, as TikTok dates statements). Server only: the function calls it
-- with the service role after checking who asked.
create or replace function public.tiktok_accountant_facts(cid uuid, d date) returns jsonb
language plpgsql stable security definer set search_path = '' set statement_timeout = '120s' as $$
declare
  t0 timestamptz := (d::timestamp at time zone 'UTC');
  t1 timestamptz := t0 + interval '1 day';
  n0 timestamptz := t0 - interval '28 days';
  day_k jsonb; norm_k jsonb; norm_days int; r jsonb;
  m_keys text[] := array['|revenue_amount', 'revenue_breakdown|subtotal_before_discount_amount',
    'revenue_breakdown|refund_subtotal_before_discount_amount', '|fee_tax_amount',
    'shipping_cost_breakdown|actual_shipping_fee_amount', 'shipping_cost_breakdown|customer_paid_shipping_fee_amount',
    'shipping_cost_breakdown|return_shipping_fee_amount', 'shipping_cost_breakdown|return_shipping_label_fee_amount',
    '|shipping_cost_amount', '|adjustment_amount', '|reserve_amount', '|settlement_amount',
    'fee_tax_breakdown.fee|refund_administration_fee_amount'];
begin
  -- The day's totals and the 28 days before, from the hourly totals (every amount field, already added up).
  select coalesce(jsonb_object_agg(k, jsonb_build_object('v', v, 'n', n)), '{}') into day_k from (
    select k, round(sum(total), 2) v, sum(n)::int n from public.tiktok_hourly
    where company_id = cid and hour >= t0 and hour < t1 group by k having sum(total) <> 0) x;
  select count(distinct (hour at time zone 'UTC')::date) into norm_days from public.tiktok_hourly
    where company_id = cid and hour >= n0 and hour < t0 and k = '|revenue_amount' and total <> 0;
  select coalesce(jsonb_object_agg(k, jsonb_build_object('v', v, 'n', n)), '{}') into norm_k from (
    select k, round(sum(total) / greatest(norm_days, 1), 2) v, round(sum(n)::numeric / greatest(norm_days, 1), 1) n
    from public.tiktok_hourly where company_id = cid and hour >= n0 and hour < t0 group by k having sum(total) <> 0) x;

  with
  st as (
    select s.id, s.statement_time, s.data, s.transactions_synced_at,
      public.tiktok_statement_day(s.statement_time, s.data)::date as sday,
      coalesce((s.data ->> 'settlement_amount')::numeric, 0) as settle,
      coalesce(l.paid, 0) as lpaid, coalesce(l.reserve, 0) as lres, coalesce(l.n, 0) as ln,
      nullif((s.data ->> 'payment_time')::bigint, 0) as pt
    from public.tiktok_statements s left join public.tiktok_statement_lines l on l.company_id = s.company_id and l.statement_id = s.id
    where s.company_id = cid and s.statement_time >= t0 - interval '90 days' and s.statement_time < t1 + interval '2 days'
  ),
  lag as (
    select percentile_cont(0.5) within group (order by extract(epoch from (to_timestamp(pt) - statement_time)) / 86400) as days
    from st where data ->> 'payment_status' = 'PAID' and pt is not null and statement_time >= t0 - interval '60 days'
  ),
  -- Lines of the day (statements dated d): reserve held and released, labels per order, refunds.
  tx as (
    select t.order_id, t.data ->> 'type' as typ, t.amounts from public.tiktok_transactions t
    where t.company_id = cid and t.at >= t0 and t.at < t1
  ),
  lab as (
    select order_id from tx
    where order_id is not null and coalesce((amounts ->> 'shipping_cost_breakdown|actual_shipping_fee_amount')::numeric, 0) < 0
  ),
  multi as (
    select t.order_id, count(*) as labels, round(sum((t.amounts ->> 'shipping_cost_breakdown|actual_shipping_fee_amount')::numeric), 2) as cost
    from public.tiktok_transactions t
    where t.company_id = cid and t.order_id in (select order_id from lab)
      and coalesce((t.amounts ->> 'shipping_cost_breakdown|actual_shipping_fee_amount')::numeric, 0) < 0
    group by t.order_id having count(*) > 1
  ),
  refunds as (
    select order_id, round(sum((amounts ->> 'revenue_breakdown|refund_subtotal_before_discount_amount')::numeric), 2) as v
    from tx where coalesce((amounts ->> 'revenue_breakdown|refund_subtotal_before_discount_amount')::numeric, 0) < 0
    group by order_id order by 2 limit 5
  ),
  types as (
    select typ, count(*) as n, round(sum(coalesce((amounts ->> '|settlement_amount')::numeric, 0)), 2) as v from tx group by typ
  ),
  -- Fee and adjustment types seen on the day that never appeared in the 60 days before.
  fresh as (
    select f.k from jsonb_object_keys(day_k) as f(k)
    where (f.k like 'fee\_tax\_breakdown.%' or f.k like 'adjustment\_by\_type.%')
      and not exists (select 1 from public.tiktok_hourly h where h.company_id = cid and h.k = f.k and h.total <> 0
                      and h.hour >= t0 - interval '60 days' and h.hour < t0)
  ),
  pay as (
    select p.*, (select round(sum(settle + lres), 2) from st where st.data ->> 'payment_id' = p.id) as stmts_payable,
      (select round(sum(settle), 2) from st where st.data ->> 'payment_id' = p.id) as stmts_settlement,
      (select count(*) from st where st.data ->> 'payment_id' = p.id) as stmts
    from public.tiktok_payments p where p.company_id = cid and p.create_time >= t0 - interval '10 days' and p.create_time < t1 + interval '2 days'
  )
  select jsonb_build_object(
    'covers', d,
    'day', day_k,
    'normal', jsonb_build_object('days', norm_days, 'per_day', norm_k),
    'keys', to_jsonb(m_keys),
    'statements_of_day', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'status', data ->> 'payment_status',
        'settlement', settle, 'reserve', lres, 'payable', round(settle + lres, 2), 'revenue', (data ->> 'revenue_amount')::numeric,
        'lines', ln, 'lines_pulled', transactions_synced_at is not null) order by settle desc) from st where sday = d), '[]'),
    'check', jsonb_build_object(
      'checked', (select count(*) from st where transactions_synced_at is not null and ln > 0),
      'off', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'day', sday, 'settlement', settle, 'lines_total', round(lpaid - lres, 2),
          'diff', round(settle - (lpaid - lres), 2)) order by statement_time desc)
        from st where transactions_synced_at is not null and ln > 0 and abs(settle - (lpaid - lres)) > 0.01), '[]'),
      -- TikTok sends no order lines for some payouts (a fee or charge on its own): nothing to check them against.
      'no_lines', (select count(*) from st where transactions_synced_at is not null and ln = 0),
      'not_pulled', (select count(*) from st where transactions_synced_at is null)),
    'owed', jsonb_build_object(
      'statements', (select count(*) from st where coalesce(data ->> 'payment_status', '') <> 'PAID'),
      'payable', coalesce((select round(sum(settle + lres), 2) from st where coalesce(data ->> 'payment_status', '') <> 'PAID'), 0),
      'oldest', (select min(sday) from st where coalesce(data ->> 'payment_status', '') <> 'PAID'),
      'typical_days_to_pay', (select round(days::numeric, 1) from lag),
      'late', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'day', sday, 'payable', round(settle + lres, 2), 'status', data ->> 'payment_status') order by statement_time)
        from st where coalesce(data ->> 'payment_status', '') <> 'PAID' and abs(settle + lres) >= 1
          and statement_time < t1 - make_interval(days => 3 + ceil(coalesce((select days from lag), 2))::int)), '[]')),
    'deposits', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'created', create_time, 'paid', paid_time, 'status', status,
        'amount', amount, 'reserve', reserve, 'statements', stmts, 'statements_payable', stmts_payable,
        -- A deposit matches when it equals its statements' payable amount (settlement less reserve) or, as some
        -- shops are paid, their settlement; the smaller difference is kept.
        'diff', case when stmts > 0 then (array[round(coalesce(amount, 0) - stmts_payable, 2), round(coalesce(amount, 0) - stmts_settlement, 2)])
          [case when abs(coalesce(amount, 0) - stmts_payable) <= abs(coalesce(amount, 0) - stmts_settlement) then 1 else 2 end] end)
        order by create_time desc) from pay), '[]'),
    'deposits_by_statement', coalesce((select jsonb_agg(x order by x ->> 'paid' desc) from (
        select jsonb_build_object('payment_id', data ->> 'payment_id', 'paid', to_timestamp(max(pt)), 'statements', count(*), 'payable', round(sum(settle + lres), 2)) x
        from st where data ->> 'payment_status' = 'PAID' and pt is not null and to_timestamp(pt) >= t0 - interval '7 days'
        group by data ->> 'payment_id') y), '[]'),
    'reserve', jsonb_build_object(
      'held', coalesce((select round(-sum(least((amounts ->> '|reserve_amount')::numeric, 0)), 2) from tx), 0),
      'released', coalesce((select round(sum(greatest((amounts ->> '|reserve_amount')::numeric, 0)), 2) from tx), 0),
      'held_now', coalesce((select round(-sum(reserve), 2) from public.tiktok_statement_lines where company_id = cid), 0)),
    'line_types', coalesce((select jsonb_object_agg(coalesce(typ, 'OTHER'), jsonb_build_object('n', n, 'settlement', v)) from types), '{}'),
    'multi_label_orders', jsonb_build_object('count', (select count(*) from multi),
      'extra_cost', coalesce((select round(sum(cost * (labels - 1) / labels), 2) from multi), 0),
      'list', coalesce((select jsonb_agg(jsonb_build_object('order_id', order_id, 'labels', labels, 'cost', cost)) from (select * from multi order by cost limit 20) m), '[]')),
    'biggest_refunds', coalesce((select jsonb_agg(jsonb_build_object('order_id', order_id, 'refund', v)) from refunds), '[]'),
    'new_types', coalesce((select jsonb_agg(k) from fresh), '[]'),
    'sync', (select jsonb_build_object('synced_at', synced_at, 'error', sync_error) from public.tiktok_links where company_id = cid),
    'lines_waiting', (select count(*) from public.tiktok_transactions where company_id = cid and not rolled_up)
  ) into r;
  return r;
end $$;
revoke execute on function public.tiktok_accountant_facts(uuid, date) from public, anon, authenticated;
grant execute on function public.tiktok_accountant_facts(uuid, date) to service_role;
