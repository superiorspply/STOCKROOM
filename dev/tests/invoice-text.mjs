// Texting an invoice: the link in the text opens the invoice as a web page with a Pay button, the text goes out from the
// company's number only when it may, and the phone's own Messages is there until then.
// Twilio and Stripe are the dev server's stand-ins; no real text is ever sent.
// Run against the local server (node dev/server.mjs): node dev/tests/invoice-text.mjs
// SHOTS=/some/folder also saves screenshots there.
import {execFileSync} from 'node:child_process';
import {browser, context, page, SITE} from './helpers.mjs';

const API = 'http://localhost:54321', SHOTS = process.env.SHOTS || '';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const mock = async (p, body) => (await fetch(API + '/mock-twilio' + p, body ? {method:'POST', body:JSON.stringify(body)} : {})).json();
const sql = q => execFileSync('su', ['postgres', '-c', `psql -qtA -d ${process.env.DEV_DB || 'stockroom_dev'}`], {input:q}).toString().trim();
const DANA = '+19085557142';
const sent0 = (await mock('/state')).sent.length;     // other tests may have run on this server
const b = await browser();
try {
  const ctx = await context(b, {viewport:{width:1280, height:900}, deviceScaleFactor:SHOTS ? 2 : 1}), P = await page(ctx, errs); P.setDefaultTimeout(8000);
  const sheet = P.locator('.sheet').last(), msg = sheet.getByLabel('Message'), sendBtn = sheet.getByRole('button', {name:'Send from (862) 555-0100'}), own = sheet.getByRole('link', {name:'Open in Messages'});
  const shot = async (Q, n) => { if (!SHOTS) return; await Q.evaluate(() => { const t = document.getElementById('toast'); if (t) t.hidden = true; }); await Q.screenshot({path:SHOTS + '/' + n + '.png'}); };
  const meta = k => JSON.parse(sql(`select data from public.docs where company_id = '${cid}' and coll = 'invoices' and id = '${k}'`) || '{}');
  const openInv = async no => {
    for (let i = 0; i < 4 && await P.locator('.backdrop').count(); i++) await P.locator('.backdrop .icon-btn').first().click();
    await P.getByRole('tab', {name:'Orders'}).click(); await P.locator('.oline', {hasText:no}).click();
    await P.getByRole('button', {name:'Invoice', exact:true}).click(); await P.getByRole('heading', {name:'Invoice ' + no}).waitFor();
  };
  const textIt = async no => { await openInv(no); await sheet.getByRole('button', {name:'Text invoice'}).click(); await P.getByRole('heading', {name:'Text invoice'}).waitFor(); };
  const ready = async () => { await P.reload(); await P.locator('.tabs [data-tab="texts"]').waitFor(); };
  await P.goto(SITE); await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`invtext-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9'); await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Invoice Text Co'); await P.getByRole('button', {name:'Create company'}).click(); await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), at = d => new Date(Date.now() - d * 864e5).toISOString();
    await db.doc('customers/dana').set({name:'Dana Ruiz', type:'wholesale', phone:'(908) 555-7142', email:'dana@shop.test', addresses:[], createdAt:at(9)});
    const sale = (id, no, name, qty, price, d) => db.doc('sales/' + id).set({itemId:'', sku:'SQ-' + id, name, qty, size:'', sizeType:'', unitPrice:price, unitCost:1.11, total:qty * price, customerId:'dana', customerName:'Dana Ruiz', invoiceNo:no, at:at(d)});
    await sale('1', 'INV-0001', 'Dumpling squishy', 24, 4, 3); await sale('2', 'INV-0001', 'Peach squishy', 12, 5, 3); await sale('3', 'INV-0002', 'Bear squishy', 2, 10, 1);
  });
  const cid = sql(`select id from public.companies where name = 'Invoice Text Co' order by created_at desc limit 1`), uid = sql(`select user_id from public.members where company_id = '${cid}'`);
  await P.waitForTimeout(600);

  // Texting not set up: from your own phone, with what was typed on the invoice saved first.
  await openInv('INV-0001'); await sheet.getByLabel('Shipping ($)').fill('12.5'); await sheet.getByRole('button', {name:'Text invoice'}).click(); await P.getByRole('heading', {name:'Text invoice'}).waitFor();
  const words = await msg.inputValue(), link = (words.match(/http\S+$/) || [''])[0];
  check(/^Hi Dana, this is Invoice Text Co\. Here is your invoice INV-0001 for \$168\.50\.\n\nSee it here: http\S+\/invoice\.html\?i=[A-Za-z0-9]{24}$/.test(words), 'the text names the invoice, the total and its link');
  check((await own.getAttribute('href')).startsWith('sms:9085557142?&body=' + encodeURIComponent('Hi Dana')) && await sendBtn.count() === 0, 'without texting set up it opens in the phone\'s own Messages');
  check(await sheet.getByText(/no payment link, so the page shows what they owe/).isVisible(), 'it says when there is nothing to pay with');
  const C = await page(await context(b, {viewport:{width:390, height:844}, deviceScaleFactor:SHOTS ? 2 : 1}), errs); C.setDefaultTimeout(8000);
  await C.goto(link); await C.getByText('Dumpling squishy').waitFor();
  const seen = await C.locator('body').innerText();
  check(/\$168\.50/.test(seen) && /Peach squishy/.test(seen) && /\$12\.50/.test(seen) && !/1\.11|555-7142|dana@shop/.test(seen), 'the customer sees items, shipping and total, never cost or contact details');
  await C.goto(link.replace(/.$/, c => c === 'A' ? 'B' : 'A')); await C.getByText(/not found/i).first().waitFor(); check(true, 'a wrong link shows nothing');

  // Stripe on: a tick adds the Pay button.
  await P.evaluate(async () => { await (await window.claude.use('payments')).connect('sk_test_good1234567890'); }); await P.reload(); await P.locator('#status.live').waitFor({timeout:10000}); await P.waitForTimeout(600);
  await textIt('INV-0001'); check((await msg.inputValue()).endsWith(link), 'the invoice keeps the same link');
  await sheet.getByText('Let them pay by card (Stripe)').click(); await P.waitForFunction(() => /See it and pay here/.test([...document.querySelectorAll('.sheet textarea')].pop().value));
  check(meta('INV-0001').cardPay === true && meta('INV-0001').shipping === 12.5, 'one tick adds card payment to the invoice');
  await C.goto(link); await C.getByText(/Pay \$168\.50 by card/).waitFor(); await C.waitForTimeout(300); await shot(C, 'customer-page');
  check(await C.evaluate(() => document.documentElement.scrollWidth) <= 390, 'the page fits a phone');
  await C.getByText(/Pay \$168\.50 by card/).click(); await C.getByRole('button', {name:'Pay $168.50 by card'}).click(); await C.getByText('Payment received. Thank you!').waitFor({timeout:15000});
  await C.goto(link); await C.getByText(/Paid in full/).first().waitFor(); check(true, 'they pay from it, and the page then says paid in full');

  // On the company's number. Carriers not done yet, then approved.
  sql(`delete from public.text_settings; select public.support_set_texting('${cid}', true, '+18625550100', 'ACME CORP')`);
  await P.evaluate(async () => { await (await window.claude.use('texts')).connect(); }); await ready();
  await textIt('INV-0002'); await sheet.getByText(/have not agreed to texts/).waitFor();
  check(await sendBtn.count() === 0 && await own.isVisible(), 'someone who never agreed is not texted from the company number');
  sql(`insert into public.portal_accounts(company_id, user_id, email, name, phone, address, status, sms_ok, sms_at, sms_wording) values ('${cid}', '${uid}', 'dana@shop.test', 'Dana', '908.555.7142', '1 Main Street', 'approved', true, now(), 'w');
    insert into public.portal_sms_log(company_id, user_id, phone, ok, wording) values ('${cid}', '${uid}', '908.555.7142', true, 'w')`);
  await textIt('INV-0002'); await sheet.getByText(/is off until the phone carriers approve/).waitFor(); await shot(P, 'before-approval');
  check(await sendBtn.count() === 0 && await own.isVisible() && (await mock('/state')).sent.length === sent0, 'nothing goes out before the carriers approve');
  sql(`select public.support_set_texting('${cid}', true, '+18625550100', 'ACME CORP', true)`); await ready();
  await textIt('INV-0002'); await sheet.getByRole('button', {name:'Add your name to text from Stockroom'}).click(); await sheet.getByLabel('Your name').fill('Mike'); await sheet.getByRole('button', {name:'Save'}).click();
  await sendBtn.waitFor(); await sheet.getByText('Let them pay by card (Stripe)').click(); await P.waitForFunction(() => /See it and pay here/.test([...document.querySelectorAll('.sheet textarea')].pop().value)); await shot(P, 'text-invoice');
  await mock('/texting', {reject:30034}); await sendBtn.click(); await sheet.getByText(/did not go out. The carriers have not approved/).waitFor(); check(!meta('INV-0002').textedAt, 'a text that fails says why and is not marked as sent'); await mock('/texting', {});
  const before = (await mock('/state')).sent.length, body = await msg.inputValue();
  await sendBtn.dblclick(); await P.getByText('Texted to Dana Ruiz').waitFor();
  const out = (await mock('/state')).sent.slice(before);
  check(out.length === 1 && out[0].To === DANA && out[0].Body.startsWith(body + '\n- Mike, ACME CORP'), 'it goes out once, from the company number, signed');
  await P.waitForTimeout(600); await openInv('INV-0002'); check(await sheet.getByText(/^Texted /).isVisible(), 'the invoice shows when it was texted');
  await sheet.getByRole('button', {name:'Text payment link'}).click(); await P.getByRole('heading', {name:'Payment reminder'}).waitFor(); await sendBtn.waitFor(); check(true, 'payment reminders can go from the company number too');

  // STOP.
  await mock('/text', {from:DANA, body:'STOP'}); await textIt('INV-0002'); await sheet.getByText(/asked us to stop texting/).waitFor();
  check(await sendBtn.count() === 0 && await own.isHidden(), 'after STOP there is no way to text them from here');
} catch(e){ results.push('FAIL stopped: ' + e.message.split('\n').slice(0, 4).join(' | ')); if (SHOTS) for (const p of b.contexts().flatMap(c => c.pages())) await p.screenshot({path:SHOTS + '/failed.png'}).catch(() => {}); }
await b.close();
const bad = errs.filter(e => !/favicon/.test(e));
check(!bad.length, 'no page errors' + (bad.length ? ': ' + bad.slice(0, 4).join(' || ') : ''));
console.log(results.join('\n')); process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
