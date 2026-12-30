-- An invoice's own web page (invoice.html?i=<token>), for the link in a text message. Stockroom puts a random viewToken on
-- the invoice (invoices/<key>.viewToken); whoever has the link sees that one invoice as the customer would, with what is
-- owed now and how to pay it, and nothing else: never cost, contact details, payment notes or other invoices, except the
-- earlier unpaid ones an invoice with "carry" already shows. Totals come from pay_invoices and pay_plan, so they match
-- the app and the pay page. Needs 20261222000000_card_fee.sql. Safe to run more than once.

create index if not exists docs_view_token_idx on public.docs ((data->>'viewToken')) where coll = 'invoices';

create or replace function public.invoice_view(token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  n int; c uuid; k text; m jsonb; co public.companies; inv record; pl jsonb; owed numeric;
  sub numeric; ship numeric; lines jsonb; pays jsonb; prev jsonb; who text; link text := ''; tok text := ''; shipped boolean;
begin
  if token is null or token !~ '^[A-Za-z0-9_-]{24,80}$' then return null; end if;
  select count(*), min(d.company_id::text)::uuid, min(d.id) into n, c, k
    from public.docs d where d.coll = 'invoices' and d.data->>'viewToken' = token;
  if n <> 1 then return null; end if;
  select * into inv from public.pay_invoices(c) i where i.key = k;
  if not found then return null; end if;                       -- its sales were deleted
  select * into co from public.companies x where x.id = c;
  select d.data into m from public.docs d where d.company_id = c and d.coll = 'invoices' and d.id = k;

  select round(sum(public.pay_num(s.data->'total')), 2),
      jsonb_agg(jsonb_build_object(
        'name', coalesce(s.data->>'name', ''), 'size', coalesce(s.data->>'size', ''), 'sizeType', coalesce(s.data->>'sizeType', ''),
        'sku', case when s.data->>'custom' = 'true' or s.data->>'sku' = 'CUSTOM' then '' else coalesce(s.data->>'sku', '') end,
        'qty', public.pay_num(s.data->'qty'), 'perCase', public.pay_num(s.data->'perCase'),
        'casePrice', case when jsonb_typeof(s.data->'casePrice') in ('number','string') and s.data->>'casePrice' <> '' then public.pay_num(s.data->'casePrice') end,
        'unitPrice', public.pay_num(s.data->'unitPrice'), 'total', public.pay_num(s.data->'total')) order by coalesce(s.data->>'at', ''), s.id),
      (array_agg(coalesce(s.data->>'customerName', '') order by coalesce(s.data->>'at', ''), s.id))[1]
    into sub, lines, who
    from public.docs s where s.company_id = c and s.coll = 'sales' and coalesce(nullif(s.data->>'invoiceNo', ''), 'S-' || s.id) = k;
  ship := public.pay_num(m->'shipping');
  who := coalesce((select nullif(cu.data->>'name', '') from public.docs cu where cu.company_id = c and cu.coll = 'customers' and cu.id = inv.customer_id), who, '');

  if jsonb_typeof(m->'payments') = 'array' then
    select jsonb_agg(jsonb_build_object('method', coalesce(p.x->>'method', ''), 'amount', public.pay_num(p.x->'amount'), 'at', coalesce(p.x->>'at', '')) order by p.o)
      into pays from jsonb_array_elements(m->'payments') with ordinality p(x, o) where public.pay_num(p.x->'amount') > 0;
  end if;

  pl := public.pay_plan(c, k);
  select coalesce(round(sum((e->>'amount')::numeric), 2), 0) into owed from jsonb_array_elements(pl) e;
  select jsonb_agg(jsonb_build_object('no', case when i.key like 'S-%' then 'OLD-' || upper(substr(i.key, 3, 5)) else i.key end,
      'at', i.first_at, 'balance', (p.x->>'amount')::numeric) order by p.o)
    into prev from jsonb_array_elements(pl) with ordinality p(x, o) join public.pay_invoices(c) i on i.key = p.x->>'key' where i.key <> k;

  -- How to pay, in the app's order (payLinkOf): the invoice's own link, the card page, the company's usual link.
  if owed > 0.004 then
    link := coalesce(m->>'payLink', '');
    if link !~* '^https?://\S+$' then
      link := '';
      if m->>'cardPay' = 'true' and m->>'payToken' ~ '^[A-Za-z0-9_-]{24,80}$' and exists (select 1 from public.pay_accounts a where a.company_id = c) then
        tok := m->>'payToken';
      else
        link := coalesce((select d.data->>'payLink' from public.docs d where d.company_id = c and d.coll = 'settings' and d.id = 'invoicing'), '');
        if link !~* '^https?://\S+$' then link := ''; end if;
      end if;
    end if;
  end if;

  shipped := coalesce(m->>'shipStatus', '') = 'shipped';
  return jsonb_build_object(
    'company', co.name, 'logo', coalesce(co.logo, ''),
    'business', coalesce((select d.data->>'text' from public.docs d where d.company_id = c and d.coll = 'settings' and d.id = 'business'), ''),
    'no', case when k like 'S-%' then 'OLD-' || upper(substr(k, 3, 5)) else k end, 'date', inv.first_at, 'customer', who,
    'lines', lines, 'subtotal', sub, 'shipping', ship,
    'cardFeePct', least(greatest(public.pay_num(m->'cardFeePct'), 0), 20), 'cardFee', round(inv.total - round(sub + ship, 2), 2),
    'total', inv.total, 'paid', inv.paid, 'balance', inv.balance,
    'payments', coalesce(pays, '[]'::jsonb), 'prev', coalesce(prev, '[]'::jsonb), 'due', owed, 'note', coalesce(m->>'note', ''),
    'carrier', case when shipped then coalesce(m->>'carrier', '') else '' end,
    'tracking', case when shipped then coalesce(m->>'tracking', '') else '' end,
    'trackStatus', case when shipped then coalesce(m->>'trackStatus', '') else '' end,
    'payLink', link, 'payToken', tok);
end $$;

revoke execute on function public.invoice_view(text) from public;
grant execute on function public.invoice_view(text) to anon, authenticated;
