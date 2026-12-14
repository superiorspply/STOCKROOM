-- Support picker: how many records each company holds, so the list can show the
-- businesses that actually use Stockroom and tuck away empty sign-ups (accounts
-- that never added anything, e.g. wholesale customers who made a company before
-- portal accounts were stopped from doing so). Safe to run more than once.
create or replace function public.support_company_records()
returns table(id uuid, records bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.is_platform_admin() then raise exception 'Support access only' using errcode = '42501'; end if;
  return query
    select c.id, (select count(*) from public.docs d where d.company_id = c.id) from public.companies c;
end $$;

revoke execute on function public.support_company_records() from public, anon;
grant execute on function public.support_company_records() to authenticated;
