-- Run after stubs.sql and the migration. Prints PASS/FAIL lines; any FAIL is a bug.
create schema t; grant usage on schema t to authenticated, anon;
create table t.results (n serial, ok boolean, msg text); grant insert, select on t.results to authenticated, anon; grant usage on sequence t.results_n_seq to authenticated, anon;
create function t.ok(c boolean, msg text) returns void language sql as $$ insert into t.results(ok, msg) values (coalesce(c, false), msg) $$;
create function t.fails(q text, msg text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then insert into t.results(ok, msg) values (true, msg); return; end;
  insert into t.results(ok, msg) values (false, msg || ' (expected an error)');
end $$;
create function t.works(q text, msg text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then insert into t.results(ok, msg) values (false, msg || ': ' || sqlerrm); return; end;
  insert into t.results(ok, msg) values (true, msg);
end $$;
create function t.count(q text) returns bigint language plpgsql as $$ declare n bigint; begin execute 'select count(*) from (' || q || ') x' into n; return n; end $$;
create function t.as_user(u text, email text) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', u, false);
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'email', email)::text, false);
end $$;
-- TikTok revenue in the hourly totals the caller can see.
create function t.revenue() returns numeric language sql as $$ select coalesce(sum(total), 0) from public.tiktok_hourly where k = '|revenue_amount' $$;
grant execute on all functions in schema t to authenticated, anon;

insert into auth.users values
 ('00000000-0000-0000-0000-00000000000a', 'owner@a.com'), ('00000000-0000-0000-0000-00000000000b', 'owner@b.com'),
 ('00000000-0000-0000-0000-0000000000a1', 'staff@a.com'), ('00000000-0000-0000-0000-0000000000a2', 'viewer@a.com'),
 ('00000000-0000-0000-0000-0000000000a3', 'admin@a.com'), ('00000000-0000-0000-0000-0000000000ff', 'support@stockroom.test');

-- The companies made for these tests are free (no paywall); the billing checks at the end switch this off.
update public.billing_config set new_companies_free = true;

set role authenticated;
-- Owner A creates company A; owner B creates company B.
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
create temp table ids(k text primary key, v text); grant select on ids to anon;
insert into ids select 'A', public.create_company('Acme')::text;
select t.ok((select role from public.members where user_id = auth.uid()) = 'owner', 'creator becomes owner');
select t.ok((select email from public.members where user_id = auth.uid()) = 'owner@a.com', 'owner email recorded');
insert into public.docs(company_id, coll, id, data) select v::uuid, 'items', 'i1', '{"sku":"A-1","qty":5}' from ids where k = 'A';
insert into public.docs(company_id, coll, id, data) select v::uuid, 'settings', 'stockx', '{"token":"secret"}' from ids where k = 'A';
insert into public.docs(company_id, coll, id, data) select v::uuid, 'settings', 'brackets', '{"medium":100}' from ids where k = 'A';
select public.doc_patch((select v::uuid from ids where k='A'), 'items', 'i1', '{"qty":7}');
select t.ok((select data from public.docs where id = 'i1') = '{"sku":"A-1","qty":7}', 'doc_patch merges top-level fields');
select t.fails($$select public.doc_patch((select v::uuid from ids where k='A'), 'items', 'nope', '{"qty":1}')$$, 'doc_patch on missing doc errors');
insert into ids select 'inv_staff', public.create_invite((select v::uuid from ids where k='A'), 'staff');
insert into ids select 'inv_viewer', public.create_invite((select v::uuid from ids where k='A'), 'viewer');
insert into ids select 'inv_admin', public.create_invite((select v::uuid from ids where k='A'), 'admin');
select t.fails($$select public.create_invite((select v::uuid from ids where k='A'), 'owner')$$, 'cannot invite as owner');
select set_config('realtime.topic', 'company:' || (select v from ids where k='A'), false);
select t.ok(exists(select 1 from realtime.messages where topic like 'company:%' and payload->>'id' = 'i1' and payload->'data'->>'qty' = '7'), 'changes are broadcast with data');
select t.ok(exists(select 1 from realtime.messages where payload->>'id' = 'stockx' and payload->'data' = 'null'::jsonb), 'private doc broadcast has no data');

select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
insert into ids select 'B', public.create_company('Bolt')::text;
select t.ok(t.count('select * from public.docs') = 0, 'B cannot see A docs');
select t.ok(t.count('select * from public.companies') = 1, 'B sees only own company');
select t.ok(t.count('select * from public.members') = 1, 'B sees only own members');
select t.ok(t.count('select * from public.invites') = 0, 'B cannot see A invites');
select t.fails($$select public.accept_invite('bogus')$$, 'bogus invite code is rejected');
select t.fails($$insert into public.docs(company_id, coll, id) values ((select v::uuid from ids where k='A'), 'items', 'x')$$, 'B cannot write into A');
update public.docs set data = '{}' where coll = 'items';
delete from public.docs where coll = 'items';
select t.fails($$select public.create_invite((select v::uuid from ids where k='A'), 'staff')$$, 'B cannot invite to A');
select t.fails($$select public.set_member_role((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-00000000000a', 'viewer')$$, 'B cannot change A roles');
select t.fails($$update public.companies set name = 'hacked' where id = (select v::uuid from ids where k='A') returning 1$$, 'noop') where false;
update public.companies set name = 'hacked' where id = (select v::uuid from ids where k='A');
select t.fails($$select public.doc_patch((select v::uuid from ids where k='A'), 'items', 'i1', '{"qty":0}')$$, 'B cannot patch A doc');
insert into storage.objects(bucket_id, name) select 'photos', v || '/b.jpg' from ids where k = 'B';
select t.fails($$insert into storage.objects(bucket_id, name) select 'photos', v || '/x.jpg' from ids where k = 'A'$$, 'B cannot upload into A photos');
select t.fails($$insert into storage.objects(bucket_id, name) values ('photos', 'not-a-uuid/x.jpg')$$, 'bad photo folder is denied');
set realtime.topic = 'x'; select set_config('realtime.topic', 'company:' || (select v from ids where k='A'), false);
select t.ok(t.count('select * from realtime.messages') = 0, 'B cannot listen to A topic');
select set_config('realtime.topic', 'company:not-a-uuid', false);
select t.ok(t.count('select * from realtime.messages') = 0, 'bad topic is denied without error');
select set_config('realtime.topic', 'company:' || (select v from ids where k='B'), false);
select t.ok(t.count('select * from realtime.messages') > 0, 'B can listen to own topic');

-- Staff joins A.
select t.as_user('00000000-0000-0000-0000-0000000000a1', 'staff@a.com');
select t.ok(t.count('select * from public.docs') = 0, 'non-member sees nothing before joining');
select t.ok(public.accept_invite((select v from ids where k='inv_staff'))::text = (select v from ids where k='A'), 'staff accepts invite');
select t.ok(public.accept_invite((select v from ids where k='inv_staff'))::text = (select v from ids where k='A'), 'accepting again is harmless');
select t.ok(t.count('select * from public.docs where coll = ''items''') = 1, 'staff sees items');
select t.ok(t.count($$select * from public.docs where coll = 'settings' and id = 'stockx'$$) = 0, 'staff cannot read StockX token');
select t.ok(t.count($$select * from public.docs where coll = 'settings' and id = 'brackets'$$) = 1, 'staff can read normal settings');
insert into public.docs(company_id, coll, id, data) select v::uuid, 'sales', 's1', '{"qty":1}' from ids where k = 'A';
select t.ok(t.count($$select * from public.docs where id = 's1'$$) = 1, 'staff can record a sale');
select t.fails($$insert into public.docs(company_id, coll, id) select v::uuid, 'settings', 'orders' from ids where k = 'A'$$, 'staff cannot write settings');
update public.docs set data = '{}' where coll = 'settings';
select t.fails($$select public.create_invite((select v::uuid from ids where k='A'), 'viewer')$$, 'staff cannot invite');
select t.fails($$select public.set_member_role((select v::uuid from ids where k='A'), auth.uid(), 'admin')$$, 'staff cannot promote self');
select t.ok(t.count('select * from public.invites') = 0, 'staff cannot list invites');
select t.works($$insert into storage.objects(bucket_id, name) select 'photos', v || '/s.jpg' from ids where k = 'A'$$, 'staff can upload photos');

-- Viewer joins A.
select t.as_user('00000000-0000-0000-0000-0000000000a2', 'viewer@a.com');
select public.accept_invite((select v from ids where k='inv_viewer'));
select t.ok(t.count('select * from public.docs where coll = ''items''') = 1, 'viewer sees items');
select t.fails($$insert into public.docs(company_id, coll, id) select v::uuid, 'sales', 's2' from ids where k = 'A'$$, 'viewer cannot write');
select t.fails($$select public.doc_patch((select v::uuid from ids where k='A'), 'items', 'i1', '{"qty":0}')$$, 'viewer cannot patch');
select t.fails($$insert into storage.objects(bucket_id, name) select 'photos', v || '/v.jpg' from ids where k = 'A'$$, 'viewer cannot upload');

select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.fails($$select public.accept_invite((select v from ids where k='inv_staff'))$$, 'used invite cannot be reused by someone else');

-- Admin joins A.
select t.as_user('00000000-0000-0000-0000-0000000000a3', 'admin@a.com');
select public.accept_invite((select v from ids where k='inv_admin'));
select t.ok(t.count($$select * from public.docs where id = 'stockx'$$) = 1, 'admin can read StockX token');
select t.fails($$select public.create_invite((select v::uuid from ids where k='A'), 'admin')$$, 'admin cannot invite admins');
select public.set_member_role((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-0000000000a2', 'staff');
select t.ok((select role from public.members where user_id = '00000000-0000-0000-0000-0000000000a2') = 'staff', 'admin can promote viewer to staff');
select t.fails($$select public.set_member_role((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-00000000000a', 'staff')$$, 'admin cannot demote owner');
select t.fails($$select public.remove_member((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-00000000000a')$$, 'owner cannot be removed');
select t.fails($$delete from public.companies where id = (select v::uuid from ids where k='A') returning 1$$, 'noop') where false;
delete from public.companies;
select t.ok(t.count('select * from public.companies') = 1, 'admin cannot delete company');
select public.remove_member((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-0000000000a2');
select t.ok(t.count('select * from public.members') = 3, 'admin can remove staff');

-- Owner back.
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
-- Bills: supplier invoices are for owners and admins only, the documents and the files.
insert into public.docs(company_id, coll, id, data) select v::uuid, 'bills', 'b1', '{"vendor":"Supplier","paid":false}' from ids where k = 'A';
select t.works($$insert into storage.objects(bucket_id, name) select 'bills', v || '/b1.pdf' from ids where k = 'A'$$, 'owner can upload a bill');
select t.ok(t.count($$select * from storage.objects where bucket_id = 'bills'$$) = 1, 'owner can open bill files');
select t.ok(public.is_private_doc('bills', 'b1'), 'bills are kept out of the live updates other roles hear');
select t.as_user('00000000-0000-0000-0000-0000000000a1', 'staff@a.com');
select t.ok(t.count($$select * from public.docs where coll = 'bills'$$) = 0, 'staff cannot see bills');
select t.fails($$insert into public.docs(company_id, coll, id) select v::uuid, 'bills', 'b2' from ids where k = 'A'$$, 'staff cannot add bills');
select t.ok(t.count($$select * from storage.objects where bucket_id = 'bills'$$) = 0, 'staff cannot open bill files');
select t.fails($$insert into storage.objects(bucket_id, name) select 'bills', v || '/s.pdf' from ids where k = 'A'$$, 'staff cannot upload bills');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.ok(t.count($$select * from public.docs where coll = 'bills'$$) = 0 and t.count($$select * from storage.objects where bucket_id = 'bills'$$) = 0, 'another company cannot see A''s bills');
select t.fails($$insert into storage.objects(bucket_id, name) select 'bills', v || '/x.pdf' from ids where k = 'A'$$, 'another company cannot upload into A''s bills');
select t.as_user('00000000-0000-0000-0000-0000000000a3', 'admin@a.com');
select t.ok(t.count($$select * from public.docs where coll = 'bills'$$) = 1, 'admin can see bills');
select t.works($$update public.docs set data = data || '{"paid":true}' where coll = 'bills' and id = 'b1'$$, 'admin can mark a bill paid');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok((select name from public.companies) = 'Acme', 'company name unchanged by outsiders');
select t.ok((select data->>'qty' from public.docs where id = 'i1') = '7', 'item unchanged by outsiders');
select t.ok((select data from public.docs where id = 'brackets') = '{"medium":100}', 'settings unchanged by staff');
select public.set_member_role((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-0000000000a3', 'viewer');
select t.ok((select role from public.members where user_id = '00000000-0000-0000-0000-0000000000a3') = 'viewer', 'owner can demote admin');
update public.companies set name = 'Acme Co' where id = (select v::uuid from ids where k='A');
select t.ok((select name from public.companies) = 'Acme Co', 'owner can rename company');
select t.fails($$update public.companies set logo = 'javascript:alert(1)'$$, 'logo must be an image');

-- Support access.
select t.as_user('00000000-0000-0000-0000-0000000000ff', 'support@stockroom.test');
select t.ok(not public.is_platform_admin(), 'a normal user is not support');
select t.fails($$select * from public.support_companies()$$, 'a normal user cannot list all companies');
select t.fails($$select * from public.support_open((select v::uuid from ids where k='A'))$$, 'a normal user cannot open a company as support');
select t.fails($$insert into public.platform_admins values (auth.uid())$$, 'nobody can make themselves support');
select t.ok(t.count('select * from public.docs') = 0, 'before being made support, sees no data');
reset role;
insert into public.platform_admins values ('00000000-0000-0000-0000-0000000000ff');
set role authenticated;
select t.as_user('00000000-0000-0000-0000-0000000000ff', 'support@stockroom.test');
select t.ok(public.is_platform_admin(), 'support is recognised');
select t.ok(t.count('select * from public.support_companies()') = 2, 'support lists every company');
select t.ok((select name from public.support_open((select v::uuid from ids where k='A'))) = 'Acme Co', 'support can open a company');
select t.ok(public.my_role((select v::uuid from ids where k='A')) = 'admin', 'support acts as admin');
select t.ok(t.count($$select * from public.docs where company_id = (select v::uuid from ids where k='A')$$) >= 3, 'support sees the company data, StockX settings included');
select t.works($$select public.doc_patch((select v::uuid from ids where k='A'), 'items', 'i1', '{"qty":8}')$$, 'support can fix an item');
select t.works($$insert into public.docs(company_id, coll, id, data) select v::uuid, 'settings', 'orders', '{"medium":5}' from ids where k = 'A'$$, 'support can fix settings');
select t.ok(t.count('select * from public.members') >= 3, 'support can see the team');
select t.fails($$select public.set_member_role((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-00000000000a', 'staff')$$, 'support cannot demote the owner');
select t.fails($$select public.create_invite((select v::uuid from ids where k='A'), 'admin')$$, 'support cannot invite admins');
delete from public.companies where id = (select v::uuid from ids where k='A');
select t.ok(t.count($$select * from public.companies where id = (select v::uuid from ids where k='A')$$) = 1, 'support cannot delete a company');
select t.ok(t.count($$select * from public.members where user_id = auth.uid()$$) = 0, 'support does not appear in any team');
select t.works($$insert into storage.objects(bucket_id, name) select 'photos', v || '/support.jpg' from ids where k = 'A'$$, 'support can upload photos');
select set_config('realtime.topic', 'company:' || (select v from ids where k='A'), false);
select t.ok(t.count('select * from realtime.messages') > 0, 'support can listen to live updates');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok(t.count($$select * from public.support_log where admin_email = 'support@stockroom.test'$$) = 1, 'owner can see that support opened their company');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.ok(t.count('select * from public.support_log') = 0, 'other companies cannot see that log');
select t.ok(t.count('select * from public.docs') = 0, 'B still sees none of A after all this');

-- Invoice scanning.
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok((select not enabled from public.scan_status((select v::uuid from ids where k='A'))), 'scanning starts switched off');
select t.fails($$select public.scan_begin((select v::uuid from ids where k='A'))$$, 'cannot scan while switched off');
select t.fails($$select public.support_set_scan((select v::uuid from ids where k='A'), true, 2)$$, 'owners cannot switch scanning on themselves');
select t.fails($$insert into public.scan_settings values ((select v::uuid from ids where k='A'), true, 999)$$, 'scan settings cannot be written directly');
select t.as_user('00000000-0000-0000-0000-0000000000ff', 'support@stockroom.test');
select public.support_set_scan((select v::uuid from ids where k='A'), true, 2);
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok((select enabled and monthly_limit = 2 and used = 0 from public.scan_status((select v::uuid from ids where k='A'))), 'support can switch scanning on with a limit');
create temp table scans(n bigint); grant all on scans to authenticated;
insert into scans select public.scan_begin((select v::uuid from ids where k='A'));
select public.scan_finish((select max(n) from scans), false, 10, 0);
select t.ok((select used = 0 from public.scan_status((select v::uuid from ids where k='A'))), 'a failed scan does not count');
insert into scans select public.scan_begin((select v::uuid from ids where k='A'));
select public.scan_finish((select max(n) from scans), true, 1500, 900);
insert into scans select public.scan_begin((select v::uuid from ids where k='A'));
select t.ok((select used = 2 from public.scan_status((select v::uuid from ids where k='A'))), 'scans are counted');
select t.fails($$select public.scan_begin((select v::uuid from ids where k='A'))$$, 'the monthly limit is enforced');
select t.ok(t.count('select * from public.scan_log') = 3, 'owner can see the scan log');
select t.as_user('00000000-0000-0000-0000-0000000000a3', 'admin@a.com');
select public.scan_finish((select max(n) from scans), false, 0, 0);
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok((select status from public.scan_log where id = (select max(n) from scans)) = 'started', 'only the person who started a scan can finish it');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.fails($$select * from public.scan_status((select v::uuid from ids where k='A'))$$, 'another company cannot see scan status');
select t.fails($$select public.scan_begin((select v::uuid from ids where k='A'))$$, 'another company cannot scan as A');
select t.ok(t.count('select * from public.scan_log') = 0, 'another company cannot see the scan log');
select t.fails($$select public.scan_begin((select v::uuid from ids where k='B'))$$, 'B is still switched off');

-- TikTok Shop finance.
reset role;
insert into public.tiktok_links(company_id, shop_name, access_token, refresh_token) select v::uuid, 'A Shop', 'SECRET-ACCESS', 'SECRET-REFRESH' from ids where k = 'A';
insert into public.tiktok_statements(company_id, id, statement_time, data) select v::uuid, 'S1', now(), '{"settlement_amount":"10"}' from ids where k = 'A';
insert into public.tiktok_transactions(company_id, id, statement_id, at, data) select v::uuid, 'T1', 'S1', now(), '{"revenue_amount":"20"}' from ids where k = 'A';
set role authenticated;
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select public.set_member_role((select v::uuid from ids where k='A'), '00000000-0000-0000-0000-0000000000a3', 'admin');
select t.ok((select connected and shop_name = 'A Shop' from public.tiktok_status((select v::uuid from ids where k='A'))), 'owner sees the TikTok connection');
select t.fails($$select * from public.tiktok_links$$, 'TikTok tokens cannot be read, even by the owner');
select t.fails($$select * from public.tiktok_states$$, 'TikTok connection states cannot be read');
select t.ok(t.count('select * from public.tiktok_statements') = 1 and t.count('select * from public.tiktok_transactions') = 1, 'owner can read TikTok payouts and orders');
select t.fails($$insert into public.tiktok_transactions(company_id, id) select v::uuid, 'X' from ids where k = 'A'$$, 'TikTok data cannot be written from the app');
create temp table tt(st text); grant all on tt to authenticated;
select t.ok((select not enabled from public.tiktok_status((select v::uuid from ids where k='A'))), 'TikTok Shop starts switched off');
select t.fails($$select public.tiktok_begin((select v::uuid from ids where k='A'))$$, 'cannot connect TikTok while switched off');
select t.fails($$select public.support_set_tiktok((select v::uuid from ids where k='A'), true)$$, 'owners cannot switch TikTok Shop on themselves');
select t.fails($$insert into public.tiktok_settings values ((select v::uuid from ids where k='A'), true)$$, 'TikTok settings cannot be written directly');
select t.as_user('00000000-0000-0000-0000-0000000000ff', 'support@stockroom.test');
select public.support_set_tiktok((select v::uuid from ids where k='A'), true);
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok((select enabled from public.tiktok_status((select v::uuid from ids where k='A'))), 'support can switch TikTok Shop on');
insert into tt select public.tiktok_begin((select v::uuid from ids where k='A'));
select t.ok((select st like 'tt%' and length(st) > 20 from tt), 'connecting gives a one-time state');
select t.as_user('00000000-0000-0000-0000-0000000000a3', 'admin@a.com');
select t.fails($$select public.tiktok_take_state((select st from tt))$$, 'someone else cannot use that state');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok(public.tiktok_take_state((select st from tt)) = (select v::uuid from ids where k='A'), 'the person who started can finish connecting');
select t.fails($$select public.tiktok_take_state((select st from tt))$$, 'a state works only once');
select t.as_user('00000000-0000-0000-0000-0000000000a3', 'admin@a.com');
select t.ok(t.count('select * from public.tiktok_transactions') = 1, 'admins can read TikTok orders');
select t.as_user('00000000-0000-0000-0000-0000000000a2', 'viewer@a.com');
select t.ok(t.count('select * from public.tiktok_transactions') = 0 and t.count('select * from public.tiktok_statements') = 0, 'viewers cannot see TikTok finances');
select t.fails($$select * from public.tiktok_status((select v::uuid from ids where k='A'))$$, 'viewers cannot see the TikTok connection');
select t.fails($$select public.tiktok_begin((select v::uuid from ids where k='A'))$$, 'viewers cannot connect TikTok');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.ok(t.count('select * from public.tiktok_transactions') = 0, 'another company cannot see TikTok orders');
select t.fails($$select public.tiktok_disconnect((select v::uuid from ids where k='A'))$$, 'another company cannot disconnect TikTok');
select t.ok((select not connected from public.tiktok_status((select v::uuid from ids where k='B'))), 'B is not connected');
select t.ok((select not enabled from public.tiktok_status((select v::uuid from ids where k='B'))), 'TikTok Shop stays off for other companies');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select public.tiktok_disconnect((select v::uuid from ids where k='A'));
select t.ok((select not connected from public.tiktok_status((select v::uuid from ids where k='A'))), 'owner can disconnect TikTok');
select t.ok(t.count('select * from public.tiktok_transactions') = 1, 'disconnecting keeps the data already pulled');
reset role; update public.tiktok_transactions set amounts = null; set role authenticated;
select t.as_user('00000000-0000-0000-0000-0000000000a2', 'viewer@a.com');
select t.fails($$select public.tiktok_prepare((select v::uuid from ids where k='A'))$$, 'viewers cannot prepare TikTok data');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok(public.tiktok_prepare((select v::uuid from ids where k='A')) = 0, 'preparing fills older TikTok lines');
reset role; select t.ok((select amounts is not null from public.tiktok_transactions where id = 'T1'), 'TikTok amounts are filled'); set role authenticated;
select t.ok((select (r->>'count')::int = 1 and jsonb_array_length(r->'list') = 1 and (r->'totals'->>'settlement_amount')::numeric = 10
  and (r->'list'->0->>'lines')::int = 1 and r->'list'->0 ? 'lines_reserve' from public.tiktok_payouts((select v::uuid from ids where k='A'), null, null) r), 'owner can load TikTok payouts with TikTok''s totals and each payout''s order lines');
select t.ok((select (r->>'order_count')::int = 1 and r->'lines' @> '[{"path":"","key":"revenue_amount","total":20}]' from public.tiktok_report((select v::uuid from ids where k='A'), null, null) r), 'the TikTok report adds up the order lines');
select t.ok((select (r->0->>'sales')::numeric = 20 from public.tiktok_daily_sales((select v::uuid from ids where k='A'), null, null) r), 'the TikTok goal tracker gets net sales per day');
reset role; update public.tiktok_transactions set data = data where id = 'T1'; set role authenticated;
select public.tiktok_prepare((select v::uuid from ids where k='A'));
select t.ok(t.revenue() = 20, 'TikTok sending a line again unchanged keeps the totals');
reset role; update public.tiktok_transactions set data = data || '{"note":"sent again, stored slim"}' where id = 'T1';
select t.ok((select rolled_up from public.tiktok_transactions where id = 'T1'), 'a line sent again with the same amounts stays in the totals (so syncs stay quick)');
set role authenticated;
select t.ok(t.revenue() = 20, 'and the totals are unchanged');
reset role; update public.tiktok_transactions set data = '{"revenue_amount":"25"}' where id = 'T1'; set role authenticated;
select t.ok(t.revenue() = 0, 'a changed line is taken out of the totals');
select public.tiktok_prepare((select v::uuid from ids where k='A'));
select t.ok(t.revenue() = 25, 'and added back with its new amounts');
reset role; insert into public.tiktok_transactions(company_id, id, at, data) select v::uuid, 'T2', now(), '{"revenue_amount":"5"}' from ids where k = 'A'; set role authenticated;
select public.tiktok_prepare((select v::uuid from ids where k='A'));
reset role; delete from public.tiktok_transactions where id = 'T2'; set role authenticated;
select t.ok(t.revenue() = 25, 'a deleted line is taken out of the totals');
reset role; update public.tiktok_transactions set data = '{"revenue_amount":"20"}' where id = 'T1'; set role authenticated;
select public.tiktok_prepare((select v::uuid from ids where k='A'));
reset role;
insert into public.tiktok_statements(company_id, id, statement_time, data) select v::uuid, 'S9', '2026-01-02 10:00+00', '{}' from ids where k = 'A';
insert into public.tiktok_transactions(company_id, id, statement_id, at, data) select v::uuid, 'T9', 'S9', '2025-12-01 10:00+00', '{"type":"Early Settlement recovery","adjustment_amount":"-7","settlement_amount":"-7"}' from ids where k = 'A';
select t.ok((select at = '2026-01-01 10:00+00' from public.tiktok_transactions where id = 'T9'), 'a line of a payout with no sales (early settlement) counts the day before its statement, like Seller Center');
-- A line pulled before statement dates were used is moved to its statement date by tiktok_prepare.
alter table public.tiktok_transactions disable trigger tiktok_fill_amounts;
update public.tiktok_transactions set at = '2025-12-01 10:00+00', stamped = false, rolled_up = false where id = 'T9';
alter table public.tiktok_transactions enable trigger tiktok_fill_amounts;
set role authenticated;
select t.ok(public.tiktok_prepare((select v::uuid from ids where k='A')) = 0, 'preparing moves older TikTok lines to their statement date');
reset role;
select t.ok((select at = '2026-01-01 10:00+00' and stamped from public.tiktok_transactions where id = 'T9'), 'the older line now has its statement date');
select t.ok((select sum(total) = -7 from public.tiktok_hourly where k = 'adjustment_by_type.early_settlement_recovery|adjustment_amount' and hour = '2026-01-01 10:00+00'), 'adjustments are added up by their type');
insert into public.tiktok_statements(company_id, id, statement_time, data) select v::uuid, 'S8', '2026-01-02 10:00+00', '{"revenue_amount":"50"}' from ids where k = 'A';
insert into public.tiktok_transactions(company_id, id, statement_id, at, data) select v::uuid, 'T8', 'S8', '2025-12-01 10:00+00', '{"revenue_amount":"50"}' from ids where k = 'A';
select t.ok((select at = '2026-01-02 10:00+00' from public.tiktok_transactions where id = 'T8'), 'a line of a payout from orders counts on its statement date');
delete from public.tiktok_transactions where id in ('T8', 'T9'); delete from public.tiktok_statements where id in ('S8', 'S9');
select t.ok((select n = 1 from public.tiktok_statement_lines where statement_id = 'S1') and not exists (select 1 from public.tiktok_statement_lines where statement_id in ('S8', 'S9') and n <> 0),
  'each payout keeps a running count of its order lines through changes and deletes');
select t.ok(not exists (select 1 from public.tiktok_hourly where k like 'adjustment_by_type%' and total <> 0), 'a deleted adjustment is taken out of the totals');
set role authenticated;
select t.fails($$select public.tiktok_prepare_lines((select v::uuid from ids where k='A'), 10)$$, 'people cannot run the hourly TikTok job''s totals step directly');
select t.fails($$select * from public.tiktok_cron$$, 'people cannot read the hourly TikTok job''s secret');
select t.fails($$select public.tiktok_sync_begin((select v::uuid from ids where k='A'))$$, 'people cannot take or release the TikTok sync directly');
select t.as_user('00000000-0000-0000-0000-0000000000a2', 'viewer@a.com');
select t.fails($$select public.tiktok_report((select v::uuid from ids where k='A'), null, null)$$, 'viewers cannot load the TikTok report');
select t.fails($$select public.tiktok_daily_sales((select v::uuid from ids where k='A'), null, null)$$, 'viewers cannot load TikTok daily sales');
select t.fails($$select public.tiktok_payouts((select v::uuid from ids where k='A'), null, null)$$, 'viewers cannot load TikTok payouts');
select t.ok(t.count('select * from public.tiktok_hourly') = 0, 'viewers cannot read TikTok totals');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.fails($$select public.tiktok_report((select v::uuid from ids where k='A'), null, null)$$, 'another company cannot load the TikTok report for A');
select t.fails($$select public.tiktok_daily_sales((select v::uuid from ids where k='A'), null, null)$$, 'another company cannot load TikTok daily sales for A');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');

-- Squishy City: TikTok units per product per day.
reset role;
insert into public.tiktok_product_days(company_id, day, product, units, gmv) select v::uuid, current_date, 'Squishy Butter', 40, 400 from ids where k = 'A';
insert into public.tiktok_city_days(company_id, day, orders) select v::uuid, current_date, 38 from ids where k = 'A';
set role authenticated;
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok((select (r->'products'->0->>'units')::int = 40 and (r->>'days_filled')::int = 1 and (r->>'orders')::int = 38 from public.tiktok_city((select v::uuid from ids where k='A'), current_date - 7, current_date) r), 'owners can load the city''s product totals');
select t.ok((select (r->'products'->0->>'first_day')::date = current_date and (r->'products'->0->>'last_day')::date = current_date and (r->>'filled_from')::date = current_date from public.tiktok_city((select v::uuid from ids where k='A'), current_date - 7, current_date) r), 'the city knows each product''s first and last day with sales');
select t.fails($$insert into public.tiktok_product_days(company_id, day, product) select v::uuid, current_date, 'X' from ids where k = 'A'$$, 'city totals cannot be written from the app');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.fails($$select public.tiktok_city((select v::uuid from ids where k='A'), current_date - 7, current_date)$$, 'another company cannot load A''s city');
select t.ok(t.count('select * from public.tiktok_product_days') = 0, 'another company cannot read A''s city totals');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');

-- Stockroom Operator (AI assistant).
select t.ok((select not enabled and used = 0 from public.operator_status((select v::uuid from ids where k='A'))), 'the Operator starts switched off');
select t.fails($$select public.operator_begin((select v::uuid from ids where k='A'))$$, 'the Operator cannot be used while switched off');
select t.fails($$select public.support_set_operator((select v::uuid from ids where k='A'), true, 2)$$, 'owners cannot switch the Operator on themselves');
select t.fails($$insert into public.operator_settings(company_id, enabled) values ((select v::uuid from ids where k='A'), true)$$, 'Operator settings cannot be written directly');
select t.as_user('00000000-0000-0000-0000-0000000000ff', 'support@stockroom.test');
select public.support_set_operator((select v::uuid from ids where k='A'), true, 2);
select t.as_user('00000000-0000-0000-0000-0000000000a3', 'admin@a.com');
create temp table opreq(n bigint); grant all on opreq to authenticated;
insert into opreq select public.operator_begin((select v::uuid from ids where k='A'));
select t.ok((select count(*) = 1 from opreq), 'a member can use the Operator once support turns it on');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select public.operator_finish((select max(n) from opreq), true, 10, 5);
select t.ok((select status = 'started' from public.operator_log where id = (select max(n) from opreq)), 'only the person who made a request can finish it');
insert into opreq select public.operator_begin((select v::uuid from ids where k='A'));
select t.ok((select used = 2 from public.operator_status((select v::uuid from ids where k='A'))), 'Operator requests are counted');
select t.fails($$select public.operator_begin((select v::uuid from ids where k='A'))$$, 'the monthly Operator limit is enforced');
select public.operator_finish((select max(n) from opreq), false, 0, 0);
select t.ok((select used = 1 from public.operator_status((select v::uuid from ids where k='A'))), 'a failed request does not count');
select t.ok(t.count('select * from public.operator_log') = 2, 'owners can read the Operator log');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.fails($$select public.operator_begin((select v::uuid from ids where k='A'))$$, 'another company cannot use A''s Operator');
select t.fails($$select * from public.operator_status((select v::uuid from ids where k='A'))$$, 'another company cannot see A''s Operator status');
select t.ok(t.count('select * from public.operator_log') = 0, 'another company cannot read A''s Operator log');
select t.fails($$select public.operator_begin((select v::uuid from ids where k='B'))$$, 'the Operator stays off for other companies');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');

-- Applications: the website form, set up by an owner.
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.works($$select public.apply_form_set((select v::uuid from ids where k='A'), 'Acme-Apply')$$, 'owner can turn on the website form');
select t.ok((select form_key = 'acme-apply' from public.apply_forms), 'form key is stored in lowercase');
select t.fails($$select public.apply_form_set((select v::uuid from ids where k='A'), 'no spaces!')$$, 'a bad form key is refused');
select t.as_user('00000000-0000-0000-0000-0000000000a1', 'staff@a.com');
select t.fails($$select public.apply_form_set((select v::uuid from ids where k='A'), 'staff-form')$$, 'staff cannot set up the website form');
select t.ok(t.count('select * from public.apply_forms') = 0, 'staff cannot see the website form');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.fails($$select public.apply_form_set((select v::uuid from ids where k='B'), 'acme-apply')$$, 'another company cannot take a form key in use');
select t.fails($$insert into public.applications(company_id, name, email) select v::uuid, 'x', 'x@y.z' from ids where k = 'A'$$, 'members cannot add applications directly');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');

-- Signed out.
reset role; set role anon;
select t.ok(t.count('select 1 from information_schema.role_table_grants where grantee = ''anon'' and table_schema = ''public''') = 0, 'anon has no table access');
select t.fails($$select public.create_company('x')$$, 'anon cannot create company');
select t.ok((select company_name from public.invite_info((select v from ids where k='inv_admin'))) = 'Acme Co', 'anon can see which company an invite is for');
select t.ok((select not valid from public.invite_info((select v from ids where k='inv_staff'))), 'used invite shows as not valid');
select t.ok(t.count($$select * from public.invite_info('bogus')$$) = 0, 'bogus invite shows nothing');
select t.fails($$select * from public.invites$$, 'anon cannot list invites');
select t.fails($$select * from public.support_companies()$$, 'anon cannot list companies');
select t.ok(public.submit_application('acme-apply', 'Jo Seller', 'Jo@Shop.com', '', '@joshop', 'Under $10,000', 'Scale', 'Creators'), 'anon can submit an application');
select t.ok(public.submit_application('acme-apply', 'Jo Seller', 'jo@shop.com', '', '@joshop', '', '', 'again'), 'a repeat within minutes is accepted quietly');
select t.ok(public.submit_application('acme-apply', 'Bot', 'bot@spam.com', '', '', '', '', '', 'http://spam'), 'a bot filling the hidden field is accepted quietly');
select t.fails($$select public.submit_application('acme-apply', 'Al', 'not-an-email')$$, 'a bad email is refused');
select t.fails($$select public.submit_application('acme-apply', '', 'al@shop.com')$$, 'a missing name is refused');
select t.fails($$select public.submit_application('nobody-here', 'Al', 'al@shop.com')$$, 'an unknown form is refused');
select t.fails($$select * from public.applications$$, 'anon cannot read applications');
select t.fails($$select * from public.apply_forms$$, 'anon cannot read website forms');
select t.fails($$select public.apply_form_set((select v::uuid from ids where k='A'), 'anon-form')$$, 'anon cannot set up a website form');
reset role;

-- Applications as the company sees them.
set role authenticated;
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.ok(t.count('select * from public.applications') = 1, 'owner sees the application once (no repeat, no bot)');
select t.ok((select email = 'jo@shop.com' and status = 'new' from public.applications), 'application arrives as new with its email');
update public.applications set status = 'booked', note = 'Call Tue', name = 'Changed', email = 'x@x.com';
select t.ok((select status = 'booked' and note = 'Call Tue' and name = 'Jo Seller' and email = 'jo@shop.com' from public.applications), 'only status and note can change');
select t.as_user('00000000-0000-0000-0000-0000000000a3', 'admin@a.com');
select t.ok(t.count('select * from public.applications') = 1, 'admin sees applications');
select t.as_user('00000000-0000-0000-0000-0000000000a1', 'staff@a.com');
select t.ok(t.count('select * from public.applications') = 0, 'staff cannot see applications');
select t.as_user('00000000-0000-0000-0000-00000000000b', 'owner@b.com');
select t.ok(t.count('select * from public.applications') = 0, 'another company cannot see A''s applications');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.works($$select public.apply_form_set((select v::uuid from ids where k='A'), 'acme-apply', false)$$, 'owner can switch the website form off');
reset role; set role anon;
select t.fails($$select public.submit_application('acme-apply', 'Al', 'al@shop.com')$$, 'a switched-off form takes no applications');
reset role;

-- Billing: a new company can't use the app until it is paid up.
update public.billing_config set new_companies_free = false;
insert into auth.users values ('00000000-0000-0000-0000-00000000000c', 'owner@c.com');
set role authenticated;
select t.as_user('00000000-0000-0000-0000-00000000000c', 'owner@c.com');
insert into ids select 'C', public.create_company('Cash Co')::text;
select t.ok((select not paid and status = 'none' and trial_available from public.billing_status((select v::uuid from ids where k='C'))), 'a new company starts unpaid with a trial available');
select t.fails($$insert into public.docs(company_id, coll, id) values ((select v::uuid from ids where k='C'), 'items', 'c1')$$, 'an unpaid company cannot add items');
select t.ok(t.count('select * from public.companies') = 1, 'an unpaid owner still sees the company (to pay for it)');
select t.fails($$select * from public.billing$$, 'members cannot read the billing table directly');
select t.fails($$select * from public.billing_config$$, 'members cannot read billing settings');
select t.fails($$update public.billing set comped = true$$, 'members cannot make themselves free');
select t.fails($$select public.support_set_billing((select v::uuid from ids where k='C'), true)$$, 'members cannot use the support billing switch');
select t.as_user('00000000-0000-0000-0000-00000000000a', 'owner@a.com');
select t.fails($$select * from public.billing_status((select v::uuid from ids where k='C'))$$, 'another company cannot see C''s billing');
select t.ok((select paid and comped from public.billing_status((select v::uuid from ids where k='A'))), 'companies made while sign-ups were free stay free');
reset role;
update public.billing set status = 'trialing', trial_used = true, trial_end = now() + interval '7 days' where company_id = (select v::uuid from ids where k='C');
set role authenticated;
select t.as_user('00000000-0000-0000-0000-00000000000c', 'owner@c.com');
select t.works($$insert into public.docs(company_id, coll, id) values ((select v::uuid from ids where k='C'), 'items', 'c1')$$, 'a company on its trial can add items');
select t.ok((select paid and not trial_available from public.billing_status((select v::uuid from ids where k='C'))), 'the trial counts as paid and is used up');
reset role;
update public.billing set status = 'past_due', period_end = now() - interval '2 days' where company_id = (select v::uuid from ids where k='C');
set role authenticated;
select t.ok(t.count('select * from public.docs where id = ''c1''') = 1, 'a failed payment leaves a week of grace');
reset role;
update public.billing set status = 'canceled', period_end = now() - interval '2 days' where company_id = (select v::uuid from ids where k='C');
set role authenticated;
select t.ok(t.count('select * from public.docs where id = ''c1''') = 0, 'a cancelled company cannot read its items');
update public.docs set data = '{"x":1}' where id = 'c1';
reset role;
select t.ok((select data = '{}'::jsonb from public.docs where id = 'c1'), 'a cancelled company''s update changes nothing');
set role authenticated;
select t.as_user('00000000-0000-0000-0000-0000000000ff', 'support@stockroom.test');
select t.ok(t.count('select * from public.docs where id = ''c1''') = 1, 'support can still open an unpaid company');
select t.works($$select public.support_set_billing((select v::uuid from ids where k='C'), true)$$, 'support can make a company free');
select t.as_user('00000000-0000-0000-0000-00000000000c', 'owner@c.com');
select t.ok(t.count('select * from public.docs where id = ''c1''') = 1, 'a company support made free can use the app');
reset role;
-- New companies get a billing row even when made without the app.
insert into public.companies(name) values ('Direct Co');
select t.ok((select not comped and status = 'none' from public.billing b join public.companies c on c.id = b.company_id where c.name = 'Direct Co'), 'every new company gets an unpaid billing row');
select case when ok then 'PASS ' else 'FAIL ' end || msg from t.results order by n;
select count(*) filter (where not ok) || ' failed of ' || count(*) from t.results;
