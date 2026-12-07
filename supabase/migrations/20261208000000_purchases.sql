-- Purchasing: purchases/<id> documents record what the company bought from its suppliers (supplier, lines,
-- costs, shipping, paid or not, received into inventory or not). Costs are money-side data, so, like bills,
-- only owners and admins can read, change or hear live updates about them. Safe to run more than once.

create or replace function public.is_private_doc(c text, i text) returns boolean
language sql immutable set search_path = '' as $$
  select (c = 'settings' and i = 'stockx') or c in ('bills','purchases')
$$;

drop policy if exists docs_insert on public.docs;
create policy docs_insert on public.docs for insert to authenticated
  with check (case when coll in ('settings','bills','purchases') then public.my_role(company_id) in ('owner','admin')
                   else public.my_role(company_id) in ('owner','admin','staff') end);
drop policy if exists docs_update on public.docs;
create policy docs_update on public.docs for update to authenticated
  using (case when coll in ('settings','bills','purchases') then public.my_role(company_id) in ('owner','admin')
              else public.my_role(company_id) in ('owner','admin','staff') end)
  with check (case when coll in ('settings','bills','purchases') then public.my_role(company_id) in ('owner','admin')
                   else public.my_role(company_id) in ('owner','admin','staff') end);
drop policy if exists docs_delete on public.docs;
create policy docs_delete on public.docs for delete to authenticated
  using (case when coll in ('settings','bills','purchases') then public.my_role(company_id) in ('owner','admin')
              else public.my_role(company_id) in ('owner','admin','staff') end);
