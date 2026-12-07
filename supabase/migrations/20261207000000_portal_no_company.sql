-- Wholesale customers who signed up through a company's order page (order.html) are there to order, not to run
-- their own Stockroom. They cannot create a company with that account. Anyone who is already a member of a
-- company keeps the usual right to create another. Safe to run more than once.
create or replace function public.create_company(company_name text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  if auth.uid() is null then raise exception 'Sign in first' using errcode = '42501'; end if;
  if exists (select 1 from public.portal_accounts a where a.user_id = auth.uid())
     and not exists (select 1 from public.members m where m.user_id = auth.uid()) then
    raise exception 'This account is for wholesale ordering. Use the order link the business sent you.' using errcode = '42501';
  end if;
  insert into public.companies(name, created_by) values (btrim(company_name), auth.uid()) returning id into cid;
  insert into public.members(company_id, user_id, role, email) values (cid, auth.uid(), 'owner', auth.jwt()->>'email');
  return cid;
end $$;
revoke execute on function public.create_company(text) from public, anon;
grant execute on function public.create_company(text) to authenticated;
