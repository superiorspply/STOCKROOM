-- Selling at the same time from two devices (a live show and the warehouse, say) no longer loses a stock change
-- or gives two invoices the same number. Before, each device worked out the new stock count and the next invoice
-- number from what it had loaded, then wrote those; whichever wrote last won.

-- stock_take: takes units out of (qty > 0) or puts them back into (qty < 0) items, in one go, with each item's
-- row locked while it changes. takes = [{"id": "<item id>", "qty": 3, "size": "10"}]; size is the key in the item's
-- sizes map, or "" for an item without sizes. Taking more than there is fails, and then nothing changes.
-- Runs as the caller, so the usual rules decide who may change items (owners, admins, staff).
create or replace function public.stock_take(cid uuid, takes jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  t jsonb; d jsonb; q int; have int; sz text; szhave int; label text; out jsonb := '{}'::jsonb;
begin
  if jsonb_typeof(takes) <> 'array' then raise exception 'takes must be a list' using errcode = '22023'; end if;
  for t in select value from jsonb_array_elements(takes) loop
    q := coalesce((t->>'qty')::int, 0);
    sz := coalesce(t->>'size', '');
    select data into d from public.docs where company_id = cid and coll = 'items' and id = t->>'id' for update;
    if d is null then raise exception 'An item in this sale no longer exists.' using errcode = 'P0002'; end if;
    if out ? (t->>'id') then d := out->(t->>'id'); end if;   -- the same item twice in one sale
    label := coalesce(nullif(d->>'sku', ''), d->>'name', 'an item');
    have := coalesce((d->>'qty')::numeric, 0)::int;
    if q > 0 and q > have then
      raise exception 'Only % of % in stock.', have, label using errcode = 'P0001';
    end if;
    d := jsonb_set(d, '{qty}', to_jsonb(have - q));
    if sz <> '' then
      if jsonb_typeof(d->'sizes') is distinct from 'object' then d := jsonb_set(d, '{sizes}', '{}'::jsonb); end if;
      szhave := coalesce((d->'sizes'->>sz)::numeric, 0)::int;
      if q > 0 and q > szhave then
        raise exception 'Only % left in size % of %.', szhave, sz, label using errcode = 'P0001';
      end if;
      if szhave - q > 0 then d := jsonb_set(d, array['sizes', sz], to_jsonb(szhave - q), true);
      else d := jsonb_set(d, '{sizes}', coalesce(d->'sizes', '{}'::jsonb) - sz); end if;
    end if;
    if have - q <= 0 then d := jsonb_set(d, '{queued}', 'false'::jsonb); end if;
    -- The time after the row lock, so of two sales the later one has the later stamp (the page keeps the newer).
    d := jsonb_set(d, '{updatedAt}', to_jsonb(to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')));
    out := jsonb_set(out, array[t->>'id'], d);
  end loop;
  update public.docs x set data = o.value, updated_at = now()
    from jsonb_each(out) o where x.company_id = cid and x.coll = 'items' and x.id = o.key;
  return out;
end $$;

-- next_invoice_no: the company's next invoice number (INV-0001, ...), handed out once. It is one more than both
-- the highest INV- number on any sale and the last number handed out, so two devices never get the same one and a
-- deleted invoice's number is not given to a new invoice.
create table if not exists public.invoice_counters (
  company_id uuid primary key references public.companies(id) on delete cascade,
  n bigint not null default 0
);
alter table public.invoice_counters enable row level security;   -- no policies: only next_invoice_no touches it
revoke all on public.invoice_counters from anon, authenticated;

create or replace function public.next_invoice_no(cid uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare top bigint; n bigint;
begin
  if coalesce(public.my_role(cid), '') not in ('owner','admin','staff') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('invoice_no:' || cid::text, 0));
  select coalesce(max((substring(data->>'invoiceNo' from '^INV-(\d{1,12})$'))::bigint), 0) into top
    from public.docs where company_id = cid and coll = 'sales';
  insert into public.invoice_counters as c (company_id, n) values (cid, top + 1)
    on conflict (company_id) do update set n = greatest(c.n, top) + 1
    returning c.n into n;
  return 'INV-' || case when n < 10000 then lpad(n::text, 4, '0') else n::text end;
end $$;

revoke execute on function public.stock_take(uuid, jsonb), public.next_invoice_no(uuid) from public, anon;
grant execute on function public.stock_take(uuid, jsonb), public.next_invoice_no(uuid) to authenticated;
