// The texting Inbox: connect the number, texts coming in, answering, who may be texted, STOP, photos, what a phone shows.
// Twilio is the dev server's stand-in (/mock-twilio); no real text is ever sent.
// Run against the local server (node dev/server.mjs): node dev/tests/texts.mjs
// SHOTS=/some/folder also saves screenshots there.
import {execFileSync} from 'node:child_process';
import {browser, context, page, goTab, SITE} from './helpers.mjs';

const API = 'http://localhost:54321', FN = API + '/functions/v1/texts', SHOTS = process.env.SHOTS || '';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const mock = async (p, body) => (await fetch(API + '/mock-twilio' + p, body ? {method:'POST', body:JSON.stringify(body)} : {})).json();
const text = (from, body, more) => mock('/text', {from, body, ...more});
const status = (m, st, code) => mock('/hook', {url:m.StatusCallback, params:{MessageSid:m.sid, MessageStatus:st, ...(code ? {ErrorCode:code} : {})}});
const sql = q => execFileSync('su', ['postgres', '-c', `psql -qtA -d ${process.env.DEV_DB || 'stockroom_dev'}`], {input:q}).toString().trim();
const DANA = '+19085557142', NEW = '+12015550188', LEE = '+17325550111';

const b = await browser();
try {
  const mk = opts => context(b, Object.assign({deviceScaleFactor:SHOTS ? 2 : 1}, opts));
  const signUp = async (P, email) => {
    await P.getByRole('tab', {name:'Create account'}).click();
    await P.getByLabel('Email').fill(email); await P.getByLabel('Password').fill('correct-horse-9');
    await P.getByRole('button', {name:'Create account'}).last().click();
  };
  const ctx = await mk({viewport:{width:1280, height:900}}), P = await page(ctx, errs); P.setDefaultTimeout(8000);
  const shot = async (Q, n) => { if (!SHOTS) return; await Q.evaluate(() => { document.getElementById('toast').hidden = true; }); await Q.screenshot({path:SHOTS + '/' + n + '.png'}); };
  await P.goto(SITE); await signUp(P, `texts-${run}@shop.test`);
  await P.getByLabel('Company name').fill('Texts Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), now = new Date().toISOString();
    const c = (id, name, phone) => db.doc('customers/' + id).set({name, type:'wholesale', handle:'', phone, email:'', addresses:[], createdAt:now});
    await c('dana', 'Dana Ruiz', '(908) 555-7142'); await c('lee', 'Lee Park', '732-555-0111'); await c('sam', 'Sam Ortiz', '');
    await db.doc('sales/s1').set({itemId:'', sku:'CUSTOM', name:'Squishy box', qty:2, size:'', sizeType:'', unitPrice:40, unitCost:10, total:80, customerId:'dana', customerName:'Dana Ruiz', invoiceNo:'INV-0001', note:'', custom:true, at:now});
  });
  check(await P.locator('.tabs [data-tab="texts"]').isHidden(), 'the Inbox is hidden until texting is switched on');
  const cid = await P.evaluate(() => localStorage.getItem('stockroom_company')) || sql(`select id from public.companies where name = 'Texts Test Co' order by created_at desc limit 1`);
  const uid = sql(`select user_id from public.members where company_id = '${cid}'`);
  sql(`delete from public.text_settings; select public.support_set_texting('${cid}', true, '+18625550100', 'ACME CORP')`);
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  const sheet = P.locator('.sheet').last(), log = P.locator('.txlog'), box = P.getByLabel('Your text'), send = P.getByRole('button', {name:'Send', exact:true});
  const convo = async name => P.locator('.txlist .invrow', {hasText:name}).click();
  const sent = async () => (await mock('/state')).sent;

  // Connect: only the texting settings change, on the number and on the Messaging Service it is in.
  await P.locator('.tabs [data-tab="texts"]').waitFor(); await goTab(P, /^Inbox/);
  const voice = (await mock('/state')).number.voice_url;
  await P.getByRole('button', {name:'Set up texting'}).click();
  await sheet.getByText('In review').waitFor(); check(true, 'the settings show that the carriers are still reviewing us');
  await sheet.getByRole('button', {name:'Connect the number', exact:true}).click();
  await sheet.getByText('Texts to (862) 555-0100 arrive in Stockroom').waitFor({timeout:15000});
  let st = await mock('/state');
  check(st.service.inbound_request_url === FN + '?hook=in' && st.number.sms_url === FN + '?hook=in', 'texts to the number come to Stockroom');
  check(st.number.voice_url === voice && !st.log.some(l => Object.keys(l.form).some(k => /voice/i.test(k))), 'call settings are never touched');
  await sheet.getByRole('button', {name:'Close'}).click();

  // Texts come in while sending is off.
  check((await text(DANA, 'x', {forge:true})).status === 403, 'a made-up text with a wrong signature is refused');
  const first = await text(DANA, 'Hey, do you have more squishies?'); await text(DANA, 'Hey, do you have more squishies?', {sid:first.sid});
  await P.locator('.txlist .invrow', {hasText:'Dana Ruiz'}).waitFor();
  check(await P.locator('.tabs [data-tab="texts"] .tcount').textContent() === '1' && await P.locator('.txlist .invrow').count() === 1, 'it shows up by itself under the customer\'s name, once, and is counted');
  await convo('Dana Ruiz');
  await P.getByText(/Sending is off until the phone carriers approve/).waitFor();
  check(await box.count() === 0 && await P.locator('.tabs [data-tab="texts"] .tcount').isHidden(), 'reading it clears the count, and nothing can be sent yet');
  const direct = await P.evaluate(async p => { try { await (await window.claude.use('texts')).send(crypto.randomUUID(), p, 'Hi', 'reply'); return 'sent'; } catch(e){ return e.message; } }, DANA);
  check(/Sending is off/.test(direct) && (await sent()).length === 0, 'going around the page does not send either');

  // Carriers approve: sending on. The first text asks for a name.
  sql(`select public.support_set_texting('${cid}', true, '+18625550100', 'ACME CORP', true)`);
  await P.reload(); await P.locator('.tabs [data-tab="texts"]').waitFor(); await goTab(P, /^Inbox/); await convo('Dana Ruiz');
  await P.locator('.txconv').getByRole('button', {name:'Add your name'}).click(); await sheet.getByLabel('Your name').fill('Mike'); await sheet.getByRole('button', {name:'Save'}).click();
  await box.fill('Yes, 3 cases left. Want me to hold one?');
  // Something else changing in Stockroom, or another text, doesn't disturb typing.
  await P.evaluate(async () => (await window.claude.use('db')).doc('customers/zed').set({name:'Zed', phone:'', createdAt:new Date().toISOString()})); await text(DANA, 'The blue ones');
  await log.getByText('The blue ones').waitFor();
  check(await box.inputValue() === 'Yes, 3 cases left. Want me to hold one?' && await box.evaluate(e => e === document.activeElement), 'typing is not interrupted when a text arrives');
  check(/Mike, ACME CORP\. Reply STOP to opt out/.test(await P.locator('.txconv').textContent()), 'you see how the text will end');
  await send.click(); await log.getByText('Sent', {exact:false}).waitFor();
  let out = await sent();
  check(out.length === 1 && out[0].To === DANA && out[0].From === '+18625550100' && out[0].MessagingServiceSid === st.service.sid && out[0].Body === 'Yes, 3 cases left. Want me to hold one?\n- Mike, ACME CORP\nReply STOP to opt out', 'an employee\'s text goes straight out, with their name and how to opt out');
  await status(out[0], 'delivered'); await log.getByText('Delivered').waitFor(); check(true, 'it turns to Delivered by itself');
  const twice = await P.evaluate(async p => { const a = await window.claude.use('texts'), id = crypto.randomUUID(); await Promise.all([a.send(id, p, 'Holding it', 'reply'), a.send(id, p, 'Holding it', 'reply')]); }, DANA);
  await log.getByText('Holding it').waitFor(); out = await sent();
  check(out.length === 2 && out[1].Body === 'Holding it\n- Mike, ACME CORP', 'the same text sent twice goes out once, and later texts only carry the name');
  check(await P.getByText('This is about new stock or a deal').count() === 0, 'no deals to someone who only texted first');

  // Failed, and no answer from Twilio.
  await mock('/texting', {reject:30034}); await box.fill('Try this'); await send.click(); await P.getByText(/did not go out. The carriers have not approved/).waitFor();
  check(await box.inputValue() === 'Try this', 'a text that fails says why and is kept to try again');
  await mock('/texting', {down:true}); await send.click(); await log.getByText(/Not sure it went out/).waitFor(); await mock('/texting', {});
  check((await sent()).length === 2, 'when Twilio does not answer, nothing is sent again by itself');

  // A photo, and a number nobody knows yet.
  await text(NEW, 'Is this still for sale?', {photo:true}); await convo('(201) 555-0188');
  await log.locator('img').waitFor(); await P.waitForFunction(() => document.querySelector('.txlog img').naturalWidth > 0); check(true, 'photos show in the conversation');
  await P.getByRole('button', {name:'Who is this?'}).click(); await sheet.getByLabel('Customer').selectOption('sam'); await sheet.getByRole('button', {name:'Link', exact:true}).click();
  await P.locator('.txhead b', {hasText:'Sam Ortiz'}).waitFor();
  check(sql(`select data->>'phone' from public.docs where company_id = '${cid}' and coll = 'customers' and id = 'sam'`) === '(201) 555-0188', 'an unknown number can be put on a customer');

  // Someone who never agreed; then they agree on the order portal.
  await goTab(P, 'Customers'); await P.locator('.row', {hasText:'Lee Park'}).locator('.r1').click(); await P.getByRole('button', {name:'Text', exact:true}).click();
  await P.getByText(/They have not agreed to texts/).waitFor(); check(await box.count() === 0, 'someone who never agreed or texted can\'t be texted, and it says why');
  sql(`insert into public.portal_accounts(company_id, user_id, email, name, phone, address, status, sms_ok, sms_at, sms_wording) values ('${cid}', '${uid}', 'lee@x.test', 'Lee', '732.555.0111', '1 Main Street', 'approved', true, now(), 'w');
    insert into public.portal_sms_log(company_id, user_id, phone, ok, wording) values ('${cid}', '${uid}', '732.555.0111', true, 'w');
    update public.portal_accounts set sms_deals_ok = true, sms_deals_at = now(), sms_deals_wording = 'w' where company_id = '${cid}' and user_id = '${uid}';
    insert into public.portal_sms_log(company_id, user_id, phone, ok, wording, topic) values ('${cid}', '${uid}', '732.555.0111', true, 'w', 'deals');
    create or replace function public.text_deal_hours(t timestamptz default now()) returns boolean language sql stable set search_path = '' as 'select false'`);
  await convo('Dana Ruiz'); await P.getByRole('button', {name:'New text'}).click(); await sheet.getByLabel('Name or phone number to text').fill('lee'); await sheet.locator('.invrow', {hasText:'Lee Park'}).click();
  await box.fill('New squishies just landed, $4 each'); await P.getByLabel('This is about new stock or a deal').check();
  check(await send.isDisabled() && await P.getByText('Deals can only be texted between 11 AM and 8 PM Eastern.').isVisible(), 'deals wait for the daytime');
  sql(`create or replace function public.text_deal_hours(t timestamptz default now()) returns boolean language sql stable set search_path = '' as 'select true'`);
  await P.reload(); await P.locator('.tabs [data-tab="texts"]').waitFor(); await goTab(P, /^Inbox/);
  await P.getByRole('button', {name:'New text'}).click(); await sheet.getByLabel('Name or phone number to text').fill('(732) 555-0111'); await sheet.locator('.invrow').click();
  await box.fill('New squishies just landed, $4 each'); await P.getByLabel('This is about new stock or a deal').check(); await send.click(); await log.getByText(/· deal ·/).waitFor();
  check((await sent()).at(-1).To === LEE, 'someone who agreed gets new stock and deals');

  // The text list: who agreed, by customer type.
  const person = (n, name, kind, phone) => `insert into auth.users(id, email) values ('00000000-0000-0000-0000-0000000001${n}', 'p${n}-${run}@x.test') on conflict do nothing;
    insert into public.portal_accounts(company_id, user_id, email, name, phone, address, status, kind, sms_ok, sms_at, sms_wording) values ('${cid}', '00000000-0000-0000-0000-0000000001${n}', 'p${n}@x.test', '${name}', '${phone}', '1 Main Street', 'pending', '${kind}', true, now(), 'w');
    insert into public.portal_sms_log(company_id, user_id, phone, ok, wording) values ('${cid}', '00000000-0000-0000-0000-0000000001${n}', '${phone}', true, 'w');`;
  sql(person('01', 'Kai Stone', 'streamer', '201-555-0131') + person('02', 'Ana Bell', '', '201-555-0132'));
  await P.locator('.txlist').getByRole('button', {name:'Text list', exact:true}).click(); await P.locator('.txlist .invrow', {hasText:'Kai Stone'}).waitFor();
  const names = () => P.locator('.txlist .invrow b').allTextContents(), type = n => P.getByRole('group', {name:'Customer type'}).getByRole('button', {name:n}).click();
  check((await names()).join() === 'Ana Bell,Kai Stone,Lee Park', 'the text list shows everyone who agreed, and not who only texted first');
  await shot(P, 'text-list'); await type('Live streamer 1'); const kai = await names(); await type('Wholesale 1'); const lee = await names(); await type('Not set 1');
  check(kai.join() === 'Kai Stone' && lee.join() === 'Lee Park' && (await names()).join() === 'Ana Bell', 'it can be narrowed by customer type');
  await type('Everyone 3'); await text('+12015550131', 'STOP'); await P.locator('.txlist .invrow', {hasText:'Kai Stone'}).waitFor({state:'detached'}); check(true, 'STOP takes someone off the list by itself');
  await convo('Ana Bell'); await box.waitFor(); check(true, 'tapping someone opens their conversation');
  await P.locator('.txlist').getByRole('button', {name:'All', exact:true}).click();

  // Asking to stop, in their own words and with STOP.
  await convo('Dana Ruiz'); await box.fill('Half typed'); await text(DANA, 'Please don\'t text me anymore');
  await P.getByText(/It sounds like they asked us to stop/).waitFor(); check(await box.count() === 0, 'asking to stop in other words pauses texts');
  await shot(P, 'paused');
  await P.getByRole('button', {name:'No, keep texting'}).click(); await box.waitFor(); check(await box.inputValue() === 'Half typed', 'an owner can say they did not mean it');
  const n = (await sent()).length; await text(LEE, 'STOP'); await convo('Lee Park'); await P.getByText(/They asked us to stop texting on/).waitFor();
  check(sql(`select sms_ok from public.portal_accounts where company_id = '${cid}' and user_id = '${uid}'`) === 'f' && (await sent()).length === n, 'STOP blocks the number, turns their portal answer off, and Stockroom sends nothing back');
  await text(LEE, 'start'); await box.waitFor(); check(await P.getByText('This is about new stock or a deal').count() === 0, 'START brings replies back, not deals');

  // The desktop and phone pictures.
  if (SHOTS) sql(`delete from public.texts where body like 'Try this%' or body like 'Please don%'; update public.text_threads set last_body = 'The blue ones' where phone = '${DANA}'; update public.text_threads set last_body = 'Got it, thank you!', unread = 2 where phone = '${LEE}'`);
  await convo('Dana Ruiz'); await log.getByText('Try this').first().waitFor({state:SHOTS ? 'detached' : 'attached'}); await box.fill('It ships tomorrow, I\'ll send the tracking'); await P.waitForTimeout(400); await shot(P, 'inbox-desktop');
  const C2 = await mk({storageState:await ctx.storageState(), viewport:{width:390, height:844}}), Q = await page(C2, errs); Q.setDefaultTimeout(8000);
  await Q.goto(SITE); await Q.locator('#moreTab').waitFor(); await Q.waitForFunction(() => !document.querySelector('.tabs [data-tab="texts"]').hidden); await goTab(Q, /^Inbox/); await Q.locator('.txlist .invrow').first().waitFor(); await shot(Q, 'inbox-phone-list');
  await Q.locator('.txlist').getByRole('button', {name:'Text list', exact:true}).click(); await Q.locator('.txlist .invrow', {hasText:'Ana Bell'}).waitFor(); await shot(Q, 'text-list-phone'); check(await Q.evaluate(() => document.documentElement.scrollWidth) <= 390, 'the text list fits a phone'); await Q.locator('.txlist').getByRole('button', {name:'All', exact:true}).click();
  await Q.locator('.txlist .invrow', {hasText:'Dana Ruiz'}).click(); await Q.getByLabel('Your text').waitFor(); await Q.waitForTimeout(300); await shot(Q, 'inbox-phone');
  check(await Q.locator('.txlist').isHidden() && await Q.evaluate(() => document.documentElement.scrollWidth) <= 390, 'on a phone the conversation has the screen to itself');
  await Q.getByRole('button', {name:/All texts/}).click(); check(await Q.locator('.txlist').isVisible(), 'and goes back to the list');

  // Give the number back.
  await P.locator('.txlist').getByRole('button', {name:'Texting settings'}).click(); await sheet.getByText('Receiving').waitFor(); await shot(P, 'settings'); P.once('dialog', d => d.accept());
  await sheet.getByRole('button', {name:'Disconnect the number'}).click(); await sheet.getByRole('button', {name:'Connect the number', exact:true}).waitFor({timeout:10000});
  st = await mock('/state'); check(st.service.inbound_request_url === 'https://texts.example/service' && st.number.sms_url === 'https://texts.example/inbox', 'disconnecting puts the number\'s own texting settings back');
} catch(e){ results.push('FAIL stopped: ' + e.message.split('\n').slice(0, 4).join(' | ')); if (SHOTS) for (const p of b.contexts().flatMap(c => c.pages())) await p.screenshot({path:SHOTS + '/failed.png'}).catch(() => {}); }
await b.close();
const bad = errs.filter(e => !/favicon/.test(e) && !/http (409|403)|functions\/v1\/texts/.test(e));
check(!bad.length, 'no page errors' + (bad.length ? ': ' + bad.slice(0, 4).join(' || ') : ''));
console.log(results.join('\n')); process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
