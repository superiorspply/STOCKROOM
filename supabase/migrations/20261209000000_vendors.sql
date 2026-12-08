-- Saved suppliers for the Buying tab: vendors/<id> documents {name, contact, note}. Who you buy from is
-- private like purchases and bills: only owners and admins can read, change or hear live updates about
-- them. Safe to run more than once.

create or replace function public.is_private_doc(c text, i text) returns boolean
language sql immutable set search_path = '' as $$
  select (c = 'settings' and i = 'stockx') or c in ('bills','purchases','vendors')
$$;

drop policy if exists docs_insert on public.docs;
create policy docs_insert on public.docs for insert to authenticated
  with check (case when coll in ('settings','bills','purchases','vendors') then public.my_role(company_id) in ('owner','admin')
                   else public.my_role(company_id) in ('owner','admin','staff') end);
drop policy if exists docs_update on public.docs;
create policy docs_update on public.docs for update to authenticated
  using (case when coll in ('settings','bills','purchases','vendors') then public.my_role(company_id) in ('owner','admin')
              else public.my_role(company_id) in ('owner','admin','staff') end)
  with check (case when coll in ('settings','bills','purchases','vendors') then public.my_role(company_id) in ('owner','admin')
                   else public.my_role(company_id) in ('owner','admin','staff') end);
drop policy if exists docs_delete on public.docs;
create policy docs_delete on public.docs for delete to authenticated
  using (case when coll in ('settings','bills','purchases','vendors') then public.my_role(company_id) in ('owner','admin')
              else public.my_role(company_id) in ('owner','admin','staff') end);
