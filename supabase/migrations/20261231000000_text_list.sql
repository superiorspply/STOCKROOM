-- The text list: everyone who agreed to texts on the order portal and may be texted right now, one row per phone number.
-- Uses the same rule as sending (text_can), so a STOP takes someone off it. Read only. Safe to run more than once.
create index if not exists portal_sms_log_phone on public.portal_sms_log(company_id, public.text_phone(phone), id desc);

drop function if exists public.text_list(uuid);   -- a later migration changes what it returns
create or replace function public.text_list(cid uuid)
returns table(phone text, agreed_at timestamptz, name text, shop text, kind text, customer_id text)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.text_require(cid);
  return query
    select l.ph, c.since, coalesce(a.name, ''), coalesce(a.shop, ''), coalesce(a.kind, ''), coalesce(a.customer_id, '')
    from (select distinct on (public.text_phone(g.phone)) public.text_phone(g.phone) as ph, g.user_id, g.ok
          from public.portal_sms_log g where g.company_id = cid order by public.text_phone(g.phone), g.id desc) l
    join public.portal_accounts a on a.company_id = cid and a.user_id = l.user_id
    cross join lateral public.text_can(cid, l.ph) c
    where l.ok and l.ph <> '' and c.state = 'agreed';
end $$;
revoke execute on function public.text_list(uuid) from public, anon, authenticated;
grant execute on function public.text_list(uuid) to authenticated;
