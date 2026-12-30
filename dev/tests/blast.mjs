// The Text blast tab: who gets it, writing it with new stock and the order page link, sending, results, Stop and Finish sending.
// Twilio is the dev server's stand-in (/mock-twilio); no real text is ever sent.
// Run against the local server (node dev/server.mjs): node dev/tests/blast.mjs
// SHOTS=/some/folder also saves screenshots there.
import {execFileSync} from 'node:child_process';
import {browser, context, page, goTab, SITE} from './helpers.mjs';

const API = 'http://localhost:54321', SHOTS = process.env.SHOTS || '';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const mock = async (p, body) => (await fetch(API + '/mock-twilio' + p, body ? {method:'POST', body:JSON.stringify(body)} : {})).json();
const status = (m, st, code) => mock('/hook', {url:m.StatusCallback, params:{MessageSid:m.sid, MessageStatus:st, ...(code ? {ErrorCode:code} : {})}});
const sql = q => execFileSync('su', ['postgres', '-c', `psql -qtA -d ${process.env.DEV_DB || 'stockroom_dev'}`], {input:q}).toString().trim();
const hours = on => sql(`create or replace function public.text_deal_hours(t timestamptz default now()) returns boolean language sql stable set search_path = '' as 'select ${on}'`);

const b = await browser();
try {
  const ctx = await context(b, {deviceScaleFactor:SHOTS ? 2 : 1, viewport:{width:1280, height:900}}), P = await page(ctx, errs); P.setDefaultTimeout(8000);
  const shot = async (Q, n) => { if (!SHOTS) return; await Q.evaluate(() => { document.getElementById('toast').hidden = true; }); await Q.waitForTimeout(300); await Q.screenshot({path:SHOTS + '/' + n + '.png'}); };
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`blast-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Blast Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), at = new Date().toISOString();
    await db.doc('customers/lee').set({name:'Lee Park', type:'wholesale', handle:'', phone:'732-555-0111', email:'', addresses:[], createdAt:at});
    await db.doc('customers/dana').set({name:'Dana Ruiz', type:'wholesale', handle:'', phone:'(908) 555-7142', email:'', addresses:[], createdAt:at});
    const item = (id, sku, name, price, qty) => db.doc('items/' + id).set({sku, name, category:'Squishy', qty, cost:1, price, priceMedium:null, priceLarge:null, tiers:[], createdAt:at});
    await item('q1', 'SQ-1', 'Mochi squishy', 4, 200); await item('q2', 'SQ-2', 'Crunchy bun', 6.5, 80);
  });
  check(await P.locator('.tabs [data-tab="blast"]').isHidden(), 'the tab is hidden until texting is switched on');
  const cid = await P.evaluate(() => localStorage.getItem('stockroom_company')) || sql(`select id from public.companies where name = 'Blast Test Co' order by created_at desc limit 1`);
  const uid = sql(`select user_id from public.members where company_id = '${cid}'`), key = 'blast-' + run;
  // A person who signed up on the order page: agreed to order texts (always) and to deals or not.
  let n = 0;
  const person = (name, kind, phone, deals = true) => {
    const id = `00000000-0000-0000-0000-0000000002${String(++n).padStart(2, '0')}`;
    return `insert into auth.users(id, email) values ('${id}', 'b${n}-${run}@x.test') on conflict do nothing;
      insert into public.portal_accounts(company_id, user_id, email, name, phone, address, status, kind, sms_ok, sms_at, sms_deals_ok, sms_deals_at) values ('${cid}', '${id}', 'b${n}@x.test', '${name}', '${phone}', '1 Main Street', 'approved', '${kind}', true, now(), ${deals}, now());
      insert into public.portal_sms_log(company_id, user_id, phone, ok, wording, topic) values ('${cid}', '${id}', '${phone}', true, 'w', 'orders')${deals ? `, ('${cid}', '${id}', '${phone}', true, 'w', 'deals')` : ''};`;
  };
  hours(true); await mock('/texting', {});
  sql(`delete from public.text_settings; select public.support_set_texting('${cid}', true, '+18625550100', 'ACME CORP'); update public.text_settings set connected_at = now() where company_id = '${cid}';
    insert into public.call_people(company_id, user_id, name) values ('${cid}', '${uid}', 'Dom') on conflict (company_id, user_id) do update set name = 'Dom';
    insert into public.portal_settings(company_id, portal_key, enabled) values ('${cid}', '${key}', true) on conflict (company_id) do update set portal_key = excluded.portal_key, enabled = true;`
    + person('Lee', '', '732.555.0111') + person('Kai Stone', 'streamer', '201-555-0131') + person('Ana Bell', '', '201-555-0132') + person('Orders Only', 'retail', '201-555-0133', false));
  const open = async () => { await P.reload(); await P.locator('.tabs [data-tab="blast"]').waitFor(); await goTab(P, /^Text blast/); await P.locator('.blastCount').waitFor(); };
  const box = P.getByLabel('Your text blast'), prev = P.locator('.blastPrev'), count = P.locator('.blastCount'), past = P.locator('.blastPast .invrow'), sheet = P.locator('.sheet').last();
  const sendBtn = P.getByRole('button', {name:/^Send to \d+ (person|people)$/}), sent = async () => (await mock('/state')).sent.filter(m => /ACME CORP/.test(m.Body));
  const is = async (loc, text) => loc.filter({hasText:text}).first().waitFor();
  const who = l => P.getByRole('group', {name:'Who gets it'}).getByRole('button', {name:l, exact:true});
  const before = (await sent()).length, mine = async () => (await sent()).slice(before);

  // Before the carriers approve: everything can be prepared, nothing sent.
  await open();
  await P.getByText(/Sending is off until the phone carriers approve/).first().waitFor(); await is(count, '3 people'); await box.fill('Just landed:');
  check(await sendBtn.isDisabled(), 'while sending is off a blast can be written but not sent');
  const direct = await P.evaluate(async () => { try { const a = await window.claude.use('texts'); await a.blastStart(crypto.randomUUID(), 'Hi', [{phone:'+12015550131', name:'Kai'}]); return 'started'; } catch(e){ return e.message; } });
  check(/Sending is off/.test(direct) && (await mine()).length === 0, 'going around the page does not send either');
  sql(`select public.support_set_texting('${cid}', true, '+18625550100', 'ACME CORP', true)`); hours(false); await open();
  await P.getByText(/between 11 AM and 8 PM Eastern/).first().waitFor();
  check(await sendBtn.isDisabled(), 'and not at night either'); hours(true); await open();
  check(await box.inputValue() === 'Just landed:', 'the draft survives a refresh');

  // Who gets it: only people who agreed to new stock and deals.
  await is(count, '3 people');
  for (const l of ['Everyone 3', 'Wholesale 1', 'Live streamer 1', 'Not set 1']) await who(l).waitFor();
  check(true, 'only people who agreed to deals are counted, by customer type');
  await who('Live streamer 1').click(); await is(count, '1 person'); await P.getByRole('button', {name:'Send to 1 person'}).waitFor(); await who('Everyone 3').click(); await is(count, '3 people');
  await P.getByRole('button', {name:'Choose people'}).click(); const names = await P.locator('.blastList label').allTextContents();
  check(names.length === 3 && ['Lee Park', 'Kai Stone', 'Ana Bell'].every(x => names.some(y => y.includes(x))), 'the list shows each of them by name');
  await P.locator('.blastList').getByLabel(/Ana Bell/).uncheck(); await is(count, '2 people'); check(true, 'anyone can be left out');
  await P.locator('.blastList').getByLabel(/Ana Bell/).check(); await is(count, '3 people'); await P.getByRole('button', {name:'Hide list'}).click();

  // The text: new stock and the order page link.
  await P.getByRole('button', {name:'Add new stock'}).click(); const find = P.locator('.blastFind');
  await find.getByLabel('Search inventory').fill('mochi'); await find.locator('.invrow', {hasText:'Mochi squishy'}).click();
  await find.getByLabel('Search inventory').fill('crunchy'); await find.locator('.invrow', {hasText:'Crunchy bun'}).click();
  await P.getByRole('button', {name:'Add order page link'}).click();
  const words = await box.inputValue();
  check(/^Just landed:\n+Mochi squishy, \$4\nCrunchy bun, \$6\.50\n/.test(words) && words.includes('order.html?shop=' + key), 'new stock with prices and the order page link go into the text');
  const full = (words.trim() + '\n- Dom, ACME CORP\nReply STOP to opt out');
  check((await prev.innerText()).replace(/\s+/g, ' ').includes(full.replace(/\s+/g, ' ')), 'the preview shows it as a phone gets it, with the name and how to opt out');
  await shot(P, 'blast-desktop');
  // Something else changing in Stockroom doesn't disturb typing.
  await box.focus(); await P.evaluate(async () => (await window.claude.use('db')).doc('customers/zed').set({name:'Zed', phone:'', createdAt:new Date().toISOString()})); await P.waitForTimeout(500);
  check(await box.inputValue() === words && await box.evaluate(e => e === document.activeElement), 'typing is not interrupted when something else changes');

  // Send: a question first, then one text each.
  await sendBtn.click(); await sheet.getByRole('button', {name:'Send now'}).waitFor(); check((await mine()).length === 0, 'it asks before sending'); await shot(P, 'blast-confirm');
  await sheet.getByRole('button', {name:'Send now'}).dblclick().catch(() => {});
  await past.first().waitFor({state:'attached', timeout:15000}); for (let i = 0; i < 40 && (await mine()).length < 3; i++) await P.waitForTimeout(250);
  let out = await mine();
  check(out.length === 3 && out.map(m => m.To).sort().join() === '+12015550131,+12015550132,+17325550111', 'everyone gets it once, and nobody who only agreed to order texts');
  check(out.every(m => m.Body === full && m.From === '+18625550100' && +m.ValidityPeriod >= 60 && +m.ValidityPeriod <= 14400), 'signed, with how to opt out, and dropped rather than arriving late');
  await status(out[0], 'delivered'); await status(out[1], 'delivered'); await status(out[2], 'undelivered', 30006);
  const close = async () => { const x = P.locator('.sheet').last().getByRole('button', {name:'Close'}); if (await x.count()) await x.first().click(); };
  await P.waitForTimeout(1500); await close(); await is(past, 'Just landed'); await past.first().click(); await sheet.getByText(/Delivered/).first().waitFor();
  const res = await sheet.innerText();
  check(['Lee Park', 'Kai Stone', 'Ana Bell'].every(x => res.includes(x)) && /landline/.test(res), 'a past blast shows what happened to each person, and why one failed'); await shot(P, 'blast-result'); await close();
  check(await box.inputValue() === '', 'the page is ready for the next one');

  // The Inbox stays as it was until someone answers.
  await goTab(P, /^Inbox/); await P.getByRole('button', {name:'New text'}).waitFor(); check(await P.locator('.txlist .invrow').count() === 0, 'a blast does not fill the Inbox');
  await P.evaluate(async () => (await window.claude.use('texts')).connect());   // so texts to the number reach Stockroom
  await mock('/text', {from:'+12015550131', body:'I want two'}); await P.locator('.txlist .invrow', {hasText:'(201) 555-0131'}).click(); await P.locator('.txlog').getByText('Just landed:').waitFor();
  check(true, 'an answer shows up there, under the text they got');
  await mock('/text', {from:'+12015550132', body:'STOP'}); await goTab(P, /^Text blast/); await is(count, '2 people'); check(true, 'STOP takes someone off the next one');

  // Twilio stops answering: the rest wait, then Finish sending.
  sql(['0141','0142','0143','0144','0145','0146'].map((x, i) => person('Pal ' + (i + 1), 'retail', '201-555-' + x)).join('')); await open(); await is(count, '8 people');
  await box.fill('Round two'); await mock('/texting', {down:true}); await sendBtn.click(); await sheet.getByRole('button', {name:'Send now'}).click();
  await P.getByText(/Twilio is not answering/).first().waitFor({timeout:15000}); check((await mine()).length === 3, 'when Twilio does not answer it stops by itself and says so');
  await mock('/texting', {}); await close(); await past.filter({hasText:'Round two'}).first().click(); await shot(P, 'blast-waiting');
  const unsure = () => +sql(`select count(*) from public.texts where company_id = '${cid}' and body like 'Round two%' and status = 'unknown'`), lost = unsure();     // up to 4 go at once
  await sheet.getByRole('button', {name:/^Finish sending/}).click(); for (let i = 0; i < 40 && (await mine()).length < 11 - lost; i++) await P.waitForTimeout(250); await P.waitForTimeout(500);
  out = (await mine()).slice(3); check(lost >= 1 && lost <= 4 && out.length === 8 - lost && new Set(out.map(m => m.To)).size === 8 - lost && unsure() === lost,
    'Finish sending texts the ones who were waiting, and never the ones that may have gone out');

  // A refusal that has nothing to do with one person: nobody is lost.
  await close(); await box.fill('Round three'); await mock('/texting', {reject:30034}); await sendBtn.click(); await sheet.getByRole('button', {name:'Send now'}).click();
  await P.getByText(/Twilio refused to send/).first().waitFor(); await is(past, '8 waiting'); await mock('/texting', {}); await past.filter({hasText:'Round three'}).first().click();
  const had = (await mine()).length; await sheet.getByRole('button', {name:/^Finish sending/}).click(); await P.locator('.blastPast .invrow', {hasText:'Round three'}).filter({hasText:'8 people texted'}).waitFor();
  check((await mine()).length === had + 8, 'when Twilio refuses everything, everybody keeps waiting and gets it later');

  // On a phone, under More.
  await close(); const C2 = await context(b, {storageState:await ctx.storageState(), deviceScaleFactor:SHOTS ? 2 : 1, viewport:{width:390, height:844}}), Q = await page(C2, errs); Q.setDefaultTimeout(8000);
  await Q.goto(SITE); await Q.waitForFunction(() => { const t = document.querySelector('.tabs [data-tab="blast"]'); return t && !t.hidden; }); await goTab(Q, /^Text blast/); await is(Q.locator('.blastCount'), '8 people');
  await Q.getByLabel('Your text blast').fill('Fresh squishies just landed, $4 each'); check(await Q.evaluate(() => document.documentElement.scrollWidth) <= 390, 'it fits a phone'); await shot(Q, 'blast-phone');

  // Staff don't have it.
  sql(`update public.members set role = 'staff' where company_id = '${cid}' and user_id = '${uid}'`); await Q.reload(); await Q.waitForFunction(() => !document.querySelector('.tabs [data-tab="texts"]').hidden);
  check(await Q.evaluate(() => document.querySelector('.tabs [data-tab="blast"]').hidden), 'employees have the Inbox but not Text blast');
} catch(e){ results.push('FAIL stopped: ' + e.message.split('\n').slice(0, 4).join(' | ')); if (SHOTS) for (const p of b.contexts().flatMap(c => c.pages())) await p.screenshot({path:SHOTS + '/failed.png'}).catch(() => {}); }
await b.close();
const bad = errs.filter(e => !/favicon/.test(e) && !/http (409|403|400|500) .*(functions\/v1\/texts|rpc\/text_blast_start)/.test(e));
check(!bad.length, 'no page errors' + (bad.length ? ': ' + bad.slice(0, 4).join(' || ') : ''));
console.log(results.join('\n')); process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
