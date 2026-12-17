// Email blasts: set up Resend (bad keys and unverified domains are refused), pick customers, write an email with an
// item and a button, preview it, send a test, send it to everyone, unsubscribe from the email's link (and with a mail
// app's one-click POST), and see that unsubscribed people are skipped next time. A used-up Resend quota stops the
// send, and Finish sending carries on. Run against the local server (node dev/server.mjs): node dev/tests/email.mjs
// SHOTS=/some/folder also saves screenshots of the compose sheet and the preview there.
import {browser, context, page, goTab, SITE} from './helpers.mjs';

const API = 'http://localhost:54321';
const SHOTS = process.env.SHOTS || '';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const mock = async (p, body) => (await fetch(API + '/mock-resend' + p, body ? {method:'POST', body:JSON.stringify(body)} : {})).json();
const b = await browser();
try {
  await mock('/reset', {});
  const ctx = await context(b, {viewport:{width:1280, height:900}, deviceScaleFactor:SHOTS ? 2 : 1}), P = await page(ctx, errs);
  const me = `email-${run}@owner.test`;
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(me); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Email Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});

  await P.evaluate(async () => {
    const db = await window.claude.use('db'); const now = new Date().toISOString();
    await db.doc('customers/dana').set({name:'Dana Ruiz', type:'wholesale', handle:'', phone:'', email:'dana@shop.test', createdAt:now});
    await db.doc('customers/eli').set({name:'Eli Park', type:'retail', handle:'', phone:'', email:' ELI@Shop.test ', createdAt:now});
    await db.doc('customers/fay').set({name:'Fay No Email', type:'retail', handle:'', phone:'', email:'', createdAt:now});
    await db.doc('customers/gus').set({name:'Gus Same Email', type:'wholesale', handle:'', phone:'', email:'dana@shop.test', createdAt:now});
    await db.doc('items/i1').set({sku:'SQ-1', name:'Cloud Squishy', category:'other', qty:40, cost:2, price:6, priceMedium:5, priceLarge:4, createdAt:now});
    await db.doc('settings/business').set({text:'Email Test Co\n9 Main St\nHackettstown, NJ 07840'});
  });
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  const sheet = P.locator('.sheet').last();

  // Not set up yet: the compose sheet says so and opens the settings.
  await goTab(P, 'Customers');
  await P.getByRole('button', {name:'Email customers'}).click();
  await sheet.getByRole('button', {name:'Set up email'}).waitFor({timeout:10000});
  check(true, 'the compose sheet asks to set up email first');
  await sheet.getByRole('button', {name:'Set up email'}).click();
  await sheet.getByText('Not set up yet').waitFor({timeout:10000});
  check((await sheet.getByLabel('Mailing address').inputValue()).includes('Hackettstown'), 'the mailing address starts from Your business details');
  await sheet.getByLabel('Resend API key').fill('re_wrong');
  await sheet.getByLabel('Send from').fill('hello@shop.test');
  await sheet.getByRole('button', {name:'Save'}).click();
  await sheet.getByText(/Resend did not accept this API key/).waitFor({timeout:15000});
  check(await sheet.getByText('Not set up yet').isVisible(), 'a key Resend refuses is not saved');
  await sheet.getByLabel('Resend API key').fill('re_test_key');
  await sheet.getByLabel('Send from').fill('hello@pending.test');
  await sheet.getByRole('button', {name:'Save'}).click();
  await sheet.getByText(/Resend has not verified pending.test yet/).waitFor({timeout:15000});
  check(true, 'a sender on a domain Resend has not verified is refused');
  await sheet.getByLabel('Send from').fill('hello@other.test');
  await sheet.getByRole('button', {name:'Save'}).click();
  await sheet.getByText(/other.test is not added in Resend yet/).waitFor({timeout:15000});
  check(true, 'a sender on a domain missing from Resend is refused');
  await sheet.getByLabel('Send from').fill('Hello@Shop.test');
  await sheet.getByLabel('Reply-to').fill('dom@shop.test');
  await sheet.getByRole('button', {name:'Save'}).click();
  await sheet.getByText('Email is ready').waitFor({timeout:15000});
  check(await sheet.getByLabel('Resend API key').inputValue() === '' && await sheet.getByText(/saved \(…_key\)/).isVisible(), 'the saved key is not shown again, only its end');
  await sheet.getByRole('button', {name:'Back'}).click();

  // Compose: two people (Fay has no email, Gus shares Dana's address), one wholesale.
  await P.getByRole('heading', {name:'Email customers'}).waitFor();
  const count = sheet.locator('.emailCount');
  await P.waitForFunction(() => document.querySelector('.emailCount') && /^2 people$/.test(document.querySelector('.emailCount').textContent), null, {timeout:8000});
  check(true, 'customers with an email address are picked, one per address');
  check(await sheet.getByText(/1 customer has no email address/).isVisible(), 'customers with no email address are counted');
  await sheet.getByRole('button', {name:'Wholesale', exact:true}).click();
  check(await count.textContent() === '1 person', 'the customer type chips narrow it down');
  await sheet.getByRole('button', {name:'All customers'}).click();
  await sheet.getByRole('button', {name:'Choose people'}).click();
  check(await sheet.locator('.emailList input[type=checkbox]').count() === 2, 'Choose people lists everyone who can get it');
  await sheet.locator('.emailList label', {hasText:'Eli Park'}).locator('input').uncheck();
  check(await count.textContent() === '1 person', 'unticking someone leaves them out');
  await sheet.locator('.emailList label', {hasText:'Eli Park'}).locator('input').check();

  await sheet.getByLabel('Subject').fill('Hi {first name}, new stock is in');
  await sheet.getByLabel('Message').fill('Hi {first name},\n\nCloud Squishies are back. See https://shop.test/new for more.');
  await sheet.getByRole('button', {name:'Add items from inventory'}).click();
  await sheet.locator('.invrow', {hasText:'Cloud Squishy'}).click();
  await sheet.getByLabel('Prices shown').selectOption('medium');
  await sheet.getByLabel('Button text').fill('Order now');
  await sheet.getByLabel('Button link').fill('https://shop.test/order');
  const draft = await P.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('stockroom_email_')))));
  check(draft.subject.startsWith('Hi {first name}') && draft.items.length === 1 && draft.btnUrl === 'https://shop.test/order', 'the draft is kept in the browser');

  if (SHOTS){ await sheet.evaluate(e => e.scrollTop = 0); await P.waitForTimeout(300); await sheet.screenshot({path:SHOTS + '/email-to.png'}); }
  await sheet.getByRole('button', {name:'Preview'}).click();
  const frame = sheet.locator('iframe.emailPreview');
  await frame.waitFor({timeout:10000});
  const html = await frame.getAttribute('srcdoc');
  check(/Hi Dana,/.test(html) && /Cloud Squishy/.test(html) && /\$5\.00/.test(html) && /href="https:\/\/shop.test\/order"/.test(html) && /Hackettstown/.test(html) && /Unsubscribe/.test(html),
    'the preview greets the first person by name, shows the item at the medium price, the button, the address and an unsubscribe link');
  check(/<a href="https:\/\/shop.test\/new"/.test(html), 'links in the message are clickable');
  if (SHOTS){ await sheet.screenshot({path:SHOTS + '/email-compose.png'}); await frame.screenshot({path:SHOTS + '/email-preview.png'}); }

  await sheet.getByRole('button', {name:'Send me a test'}).click();
  await P.getByText('Test sent to ' + me).waitFor({timeout:10000});
  let sent = await mock('/sent');
  check(sent.length === 1 && sent[0].to[0] === me && sent[0].subject.startsWith('[Test] Hi Dana') && sent[0].from === '"Email Test Co" <hello@shop.test>' && sent[0].reply_to[0] === 'dom@shop.test',
    'a test goes to the signed-in owner, from the saved sender (' + JSON.stringify(sent[0] && {to:sent[0].to, subject:sent[0].subject, from:sent[0].from}) + ')');

  await sheet.getByRole('button', {name:'Send to 2 people'}).click();
  await sheet.getByText(/Once sent, it can't be taken back/).waitFor();
  await sheet.getByRole('button', {name:'Send now'}).click();
  await P.getByText('Email sent to 2 people').waitFor({timeout:20000});
  await sheet.getByText('2 sent · 0 failed · 0 skipped').waitFor({timeout:10000});
  check(true, 'the email goes to both and the result is shown');
  sent = (await mock('/sent')).slice(1);
  const dana = sent.find(e => e.to[0] === 'dana@shop.test'), eli = sent.find(e => e.to[0] === 'eli@shop.test');
  check(sent.length === 2 && dana && eli && dana.subject === 'Hi Dana, new stock is in' && eli.subject === 'Hi Eli, new stock is in', 'each person gets their own email with their first name');
  check(/^<http:\/\/localhost:54321\/functions\/v1\/email\?u=[0-9a-f-]{36}>$/.test(dana.headers['List-Unsubscribe']) && dana.headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click',
    'each email has one-click unsubscribe headers');
  check(/Unsubscribe: http:\/\/localhost:8080\/unsubscribe\.html\?t=/.test(dana.text) && /Cloud Squishy \$5\.00/.test(dana.text), 'the plain-text part has the item and the unsubscribe link');
  check(sent.every(e => e.idempotency.startsWith('stockroom-')), 'batches are sent with an idempotency key, so a retry never sends twice');
  const draft2 = await P.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('stockroom_email_')))));
  check(draft2.subject === '' && draft2.items.length === 0, 'the draft is cleared once sent');

  // Dana unsubscribes from the link in her email (signed out); Eli's mail app uses one-click.
  const link = /href="(http:\/\/localhost:8080\/unsubscribe\.html\?t=[^"]+)"/.exec(dana.html)[1];
  const anon = await context(b), U = await page(anon, errs);
  await U.goto(link);
  await U.getByRole('heading', {name:'Unsubscribe from Email Test Co'}).waitFor({timeout:10000});
  check(await U.getByText('d•••@shop.test').isVisible(), 'the unsubscribe page names the company and a masked address');
  await U.getByRole('button', {name:'Unsubscribe'}).click();
  await U.getByRole('heading', {name:'You are unsubscribed'}).waitFor({timeout:10000});
  await U.reload();
  await U.getByRole('heading', {name:'You are unsubscribed'}).waitFor({timeout:10000});
  check(true, 'unsubscribing from the page works and stays done');
  await anon.close();
  const oneClick = await fetch(eli.headers['List-Unsubscribe'].slice(1, -1), {method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'}, body:'List-Unsubscribe=One-Click'});
  check(oneClick.status === 200, 'one-click unsubscribe answers 200');
  const viaGet = await fetch(eli.headers['List-Unsubscribe'].slice(1, -1), {redirect:'manual'});
  check(viaGet.status === 302 && /unsubscribe\.html\?t=/.test(viaGet.headers.get('location')), 'opening the one-click link goes to the unsubscribe page');

  await sheet.getByRole('button', {name:'Past emails'}).click();
  await sheet.locator('.invrow', {hasText:'Hi {first name}, new stock is in'}).click();
  await sheet.getByText(/2 unsubscribed since/).waitFor({timeout:10000});
  check(await sheet.getByText('Unsubscribed', {exact:true}).count() === 2, 'the email shows who unsubscribed since');

  // Next email: both are skipped; a typed address still gets it. A used-up quota stops; Finish sending carries on.
  await P.evaluate(async () => { const db = await window.claude.use('db'); await db.doc('customers/hal').set({name:'Hal Moss', type:'wholesale', email:'hal@shop.test', createdAt:new Date().toISOString()}); });
  await sheet.getByRole('button', {name:'New email', exact:true}).click();
  await P.waitForFunction(() => document.querySelector('.emailCount') && /^1 person$/.test(document.querySelector('.emailCount').textContent), null, {timeout:8000});
  check(true, 'people who unsubscribed are not counted');
  await sheet.getByLabel('More addresses').fill('zed@shop.test, not-an-email');
  check(await count.textContent() === '2 people', 'typed addresses are added and bad ones ignored');
  await sheet.getByRole('button', {name:'Choose people'}).click();
  check(await sheet.locator('.emailList label', {hasText:'Dana Ruiz'}).getByText('Unsubscribed').isVisible(), 'the list marks unsubscribed people');
  await sheet.getByLabel('Subject').fill('Holiday hours');
  await sheet.getByLabel('Message').fill('We close at noon on Friday.');
  await mock('/config', {quota:4});
  await sheet.getByRole('button', {name:'Send to 2 people'}).click();
  await sheet.getByRole('button', {name:'Send now'}).click();
  await P.getByText(/monthly email sending quota/).first().waitFor({timeout:20000});
  await sheet.getByRole('button', {name:'Finish sending (2 left)'}).waitFor({timeout:10000});
  check(true, 'a used-up Resend quota stops the send and says so');
  await mock('/config', {quota:0});
  await sheet.getByRole('button', {name:'Finish sending (2 left)'}).click();
  await sheet.getByText('2 sent · 0 failed · 0 skipped').waitFor({timeout:20000});
  sent = (await mock('/sent')).slice(3);
  check(sent.length === 2 && sent.map(e => e.to[0]).sort().join() === 'hal@shop.test,zed@shop.test', 'Finish sending sends the rest, and unsubscribed people get nothing');
  check(sent.find(e => e.to[0] === 'zed@shop.test').subject === 'Holiday hours', 'a typed address with no name still gets the email');

} catch(e){ results.push('FAIL ' + (e.stack || e.message || e)); }
await b.close();
for (const r of results) console.log(r);
const bad = errs.filter(e => !/favicon|\/mock-resend|api key is invalid|not verified|not added in Resend|monthly/i.test(e) && !/http 4\d\d POST http:\/\/localhost:54321\/functions\/v1\/email/.test(e));
for (const e of bad) console.log('ERR ' + e);
const fails = results.filter(r => r.startsWith('FAIL')).length + bad.length;
console.log(fails ? fails + ' failed' : 'all passed');
process.exit(fails ? 1 : 0);
