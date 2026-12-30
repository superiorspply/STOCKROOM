// Order portal, end to end: an owner turns it on, a wholesale customer signs up on order.html, the owner
// approves them, the customer orders, and the owner turns the order into an invoice that the customer then sees.
// Run against the local server (node dev/server.mjs): node dev/tests/portal.mjs
import {browser, context, page, SITE} from './helpers.mjs';
import {execFileSync} from 'node:child_process';

const SHOTS = process.env.SHOTS, results = [], errs = [];
const sql = q => execFileSync('su', ['postgres', '-c', 'psql -q -X -v ON_ERROR_STOP=1 -tA -d ' + (process.env.DEV_DB || 'stockroom_dev')], {input:q, encoding:'utf8'}).trim();
const WORDS = 'I agree to receive text messages from SOLESPPLY CORP about my orders and questions. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.';
const DEALS = 'I agree to receive marketing text messages from SOLESPPLY CORP about new stock and deals. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help.';
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36), key = 'shop-' + run;
const b = await browser();
try {
  const ctx = await context(b, {viewport:{width:1280, height:900}}), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`portal-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Portal Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db');
    const at = new Date().toISOString();
    await db.doc('items/w1').set({sku:'SS-0001', name:'Widget', category:'Other products', qty:20, cost:1, price:5, priceMedium:null, priceLarge:null, tiers:[], notes:'secret note', createdAt:at});
    await db.doc('items/g1').set({sku:'SS-0002', name:'Gadget', category:'Other products', qty:0, cost:2, price:8, tiers:[], createdAt:at});
    await db.doc('items/n1').set({sku:'SS-0003', name:'No Price', category:'Other products', qty:9, cost:2, price:0, tiers:[], createdAt:at});
  });

  await P.getByRole('tab', {name:/^Order portal/}).click();
  await P.getByText('Set up your order page').waitFor({timeout:10000});
  await P.getByLabel('Link name').fill(key);
  await P.getByRole('button', {name:'Turn on the order portal'}).click();
  await P.getByText('Your order page is on').waitFor({timeout:10000});
  const url = await P.locator('.hint', {hasText:'order.html?shop='}).first().textContent();
  check(url.includes('order.html?shop=' + key), 'owner turns on the order page and gets its link');

  // Texts are offered only once support sets the business's legal name.
  const X = await page(await context(b), errs);
  await X.goto(SITE + 'order.html?shop=' + key);
  await X.getByRole('heading', {name:'Wholesale account'}).waitFor({timeout:10000});
  check(await X.locator('.smsok').count() === 0 && !(await X.locator('body').textContent()).includes('SOLESPPLY'), 'another business\'s portal has no text messages box');
  sql(`update public.portal_settings set sms_business = 'SOLESPPLY CORP' where portal_key = '${key}'`);

  // A wholesale customer opens the link and signs up.
  const cctx = await context(b), C = await page(cctx, errs);
  await C.goto(SITE + 'order.html?shop=' + key);
  await C.getByRole('heading', {name:'Wholesale account'}).waitFor({timeout:10000});
  check(/come back to this page in about an hour/i.test(await C.locator('.checkback').first().textContent()), 'sign-up says to come back in about an hour to see stock');
  await C.getByLabel('Your name').fill('Jamie Rivera'); await C.getByLabel('Shop or business').fill('Corner Shop');
  await C.getByLabel('Email').fill(`buyer-${run}@shop.test`); await C.getByLabel(/password/i).fill('correct-horse-9');
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByText('Pick the one that fits you.').waitFor({timeout:5000}); check(true, 'sign-up asks what kind of business they are');
  await C.getByLabel('What kind of business are you?').selectOption({label:'Live streamer'});
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByText('Add your phone number.').waitFor({timeout:5000}); check(true, 'sign-up asks for a phone number');
  await C.getByLabel('Phone').fill('(908) 555-0142');
  const agree = C.getByRole('checkbox', {name:WORDS, exact:true});
  check(!(await agree.isChecked()) && !(await C.getByRole('checkbox', {name:DEALS, exact:true}).isChecked()) && await C.locator('.smsok input').count() === 2, 'order texts and deals are two boxes with their exact wording, both empty');
  check((await C.locator('footer#legal').innerText()).includes('is run by SOLESPPLY CORP'), 'the sign-up page shows the business\'s legal name in its small print');
  check((await C.locator('.smsok a').evaluateAll(l => l.map(a => a.getAttribute('href')))).join() === 'privacy.html,terms.html', 'the Privacy Policy and Terms are linked by the box');
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByText('Add your full shipping address.').waitFor({timeout:5000}); check(true, 'sign-up asks for a shipping address');
  await C.getByPlaceholder('Street address, suite or unit').fill('12 Market St'); await C.getByPlaceholder('City').fill('Hackettstown');
  await C.getByPlaceholder('State').fill('NJ'); await C.getByPlaceholder('ZIP').fill('07840');
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByText('waiting for approval').waitFor({timeout:10000});
  check(await C.getByText('Come back in about an hour').isVisible(), 'the waiting screen says to come back');
  check(true, 'a customer signs up and waits for approval');
  check((await C.locator('.smscard').textContent()).includes('Order texts: Off · New stock and deals: Off'), 'signing up without ticking the boxes works and saves no');

  // Someone who agrees, has to confirm their email first, and comes back on another device.
  const D = await page(await context(b, {viewport:{width:390, height:844}, deviceScaleFactor:2, isMobile:true}), errs), mail = `confirm-${run}@shop.test`;
  await D.goto(SITE + 'order.html?shop=' + key);
  await D.getByLabel('Your name').fill('Casey Lane'); await D.getByLabel('Shop or business').fill('Lane Toys');
  await D.getByLabel('What kind of business are you?').selectOption({label:'Retail store'}); await D.getByLabel('Phone').fill('(908) 555-0177');
  await D.getByPlaceholder('Street address, suite or unit').fill('5 Elm St'); await D.getByPlaceholder('City').fill('Dover');
  await D.getByPlaceholder('State').fill('NJ'); await D.getByPlaceholder('ZIP').fill('07801');
  await D.getByLabel('Email').fill(mail); await D.getByLabel(/password/i).fill('correct-horse-9');
  if (SHOTS){ await D.addStyleTag({content:'header.top{position:static!important}'}); await D.screenshot({path:SHOTS + '/signup.png', fullPage:true}); }
  await D.getByRole('checkbox', {name:WORDS}).check();
  await D.getByRole('button', {name:'Create account'}).click();
  await D.getByText('Check your email to confirm').waitFor({timeout:10000});
  const E = await page(await context(b), errs);
  await E.goto(SITE + 'order.html?shop=' + key);
  await E.getByRole('tab', {name:'Sign in'}).click();
  await E.getByLabel('Email').fill(mail); await E.getByLabel(/password/i).fill('correct-horse-9');
  await E.getByRole('button', {name:'Sign in', exact:true}).click();
  await E.getByText('waiting for approval').waitFor({timeout:10000});
  const row = sql(`select sms_ok, sms_at between now() - interval '1 minute' and now(), sms_wording from public.portal_accounts where email = '${mail}'`);
  check(sql(`select sms_deals_ok, sms_deals_wording from public.portal_accounts where email = '${mail}'`) === 'f|', 'agreeing to order texts leaves deals off');
  check(row === 't|t|' + WORDS, 'agreeing survives confirming the email on another device, with the time and exact wording (' + row.slice(0, 30) + ')');
  const peek = await C.evaluate(async () => {
    const c = window.STOCKROOM_CONFIG, sb = window.supabase.createClient(c.supabaseUrl, c.supabaseAnonKey);
    const r = await sb.rpc('portal_catalog', {key:new URLSearchParams(location.search).get('shop')});
    const d = await sb.from('docs').select('*');
    return {catalog:r.data, docs:d.data};
  });
  check(!(peek.catalog || []).length && !(peek.docs || []).length, 'a waiting customer sees no stock and no company data');

  // Owner approves them as a new wholesale customer.
  await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.billrow', {hasText:'Lane Toys'}).click();
  check(/TextsAgreed to texts/.test(await P.locator('.sheet').textContent()) && (await P.locator('.sheet').textContent()).includes(WORDS), 'the sign-up shows Agreed to texts, when and the wording');
  await P.keyboard.press('Escape');
  await P.locator('.billrow', {hasText:'Corner Shop'}).click();
  const sheet = await P.locator('.sheet').textContent();
  check(sheet.includes('12 Market St, Hackettstown, NJ 07840') && sheet.includes('(908) 555-0142'), 'owner sees the phone and shipping address');
  check(/TextsNo texts/.test(sheet), 'the sign-up shows No texts for someone who did not agree');
  check(await P.locator('.sheet').getByLabel('Customer type').inputValue() === 'streamer', 'the type the customer picked is filled in for the owner');
  await P.getByRole('button', {name:'Approve'}).click();
  await P.getByText('Approved. They can order now.').waitFor({timeout:10000});
  check(true, 'owner approves the customer');
  const cust = await P.evaluate(async () => { const db = await window.claude.use('db'); const s = await db.collection('customers').get(); return s.docs.map(d => d.data()).find(c => c.name === 'Corner Shop'); });
  check(cust && cust.phone === '(908) 555-0142' && /@shop\.test$/.test(cust.email) && cust.addresses[0].text === '12 Market St\nHackettstown, NJ 07840', 'approving adds the customer with phone, email and shipping address');
  check(cust && cust.type === 'streamer', 'the new customer gets the type they picked');

  await C.getByRole('button', {name:'Check again'}).click();
  await C.getByText('Widget').first().waitFor({timeout:10000});
  const shopText = await C.locator('#main').textContent();
  check(!shopText.includes('Gadget'), 'sold-out items are not shown');
  check(shopText.includes('No Price') && shopText.includes('Price on request'), 'items with no price show as price on request');
  check(!shopText.includes('secret note'), 'notes stay hidden');
  await C.getByLabel('Quantity of Widget').fill('25');
  await C.locator('article', {hasText:'Widget'}).getByRole('button', {name:'Add to cart'}).click();
  await C.locator('#cartbtn').click();
  const qty = C.locator('.sheet').getByLabel('Quantity');
  check(await qty.inputValue() === '20', 'the cart holds at most what is in stock (20)');
  await qty.fill('4'); await qty.dispatchEvent('change');
  await C.locator('.sheet .x').click();
  await C.getByLabel('Quantity of No Price').fill('2');
  await C.locator('article', {hasText:'No Price'}).getByRole('button', {name:'Add to cart'}).click();
  await C.locator('#cartbtn').click();
  check((await C.locator('.sheet').textContent()).includes('items priced on request'), 'the cart total notes items priced on request');
  await C.getByRole('button', {name:'Send order'}).click();
  await C.getByText('Order sent').waitFor({timeout:10000});
  check(true, 'the customer sends an order');

  // Owner turns it into an invoice.
  await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.billrow', {hasText:'Corner Shop'}).filter({hasText:'unit'}).click();
  const orderSheet = await P.locator('.sheet').textContent();
  check(orderSheet.includes('Price on request'), 'the owner sees which lines are price on request');
  check(orderSheet.includes('(908) 555-0142') && orderSheet.includes('12 Market St') && orderSheet.includes('Hackettstown, NJ 07840'), 'the order shows the customer phone and shipping address');
  await P.getByRole('button', {name:'Make invoice'}).click();
  await P.getByRole('button', {name:'Create invoice'}).click();
  await P.getByText(/Enter a price for No Price/).waitFor({timeout:5000});
  check(true, 'the invoice needs a price for the on-request item');
  await P.getByPlaceholder('Set price').fill('3.5');
  await P.getByRole('button', {name:'Create invoice'}).click();
  await P.waitForTimeout(1500);
  const stock = await P.evaluate(async () => { const db = await window.claude.use('db'); const s = await db.doc('items/w1').get(); return s.data().qty; });
  check(stock === 16, 'making the invoice takes 4 out of stock (now ' + stock + ')');
  const np = await P.evaluate(async () => { const db = await window.claude.use('db'); const s = await db.collection('sales').get(); return s.docs.map(d => d.data()).find(x => x.itemId === 'n1'); });
  check(np && np.qty === 2 && np.unitPrice === 3.5, 'the on-request item is invoiced at the price the owner set');

  await C.locator('#tabs .tab[data-tab="orders"]').click();
  await C.getByText(/INV-\d+/).first().waitFor({timeout:15000});
  check(true, 'the customer sees their order with its invoice number');

  // The customer turns texts on from My orders; their page in Stockroom follows.
  await C.locator('.smscard').getByRole('button', {name:'Change'}).click();
  await C.locator('.sheet').getByRole('checkbox', {name:DEALS}).check();
  await C.locator('.sheet').getByRole('button', {name:'Save'}).click();
  await C.locator('.smscard', {hasText:'Order texts: Off · New stock and deals: On'}).waitFor({timeout:10000}); check(true, 'a customer turns on deals alone');
  await C.locator('.smscard').getByRole('button', {name:'Change'}).click();
  await C.locator('.sheet').getByRole('checkbox', {name:WORDS}).check();
  await C.locator('.sheet').getByRole('button', {name:'Save'}).click();
  await C.locator('.smscard', {hasText:'Order texts: On · New stock and deals: On'}).waitFor({timeout:10000}); check(true, 'and order texts too');
  const custPage = async () => {
    await P.keyboard.press('Escape'); await P.getByRole('tab', {name:/^Order portal/}).click(); await P.getByRole('button', {name:'Refresh'}).click(); await P.waitForTimeout(1200);
    await P.getByRole('tab', {name:'Customers'}).click();
    const r = P.locator('.panel .row', {hasText:'Corner Shop'}); if (!(await r.locator('.det').count())) await r.locator('.r1').click();
    return r.locator('.det').textContent();
  };
  check(/Agreed to texts and deals/.test(await custPage()), 'the customer page in Stockroom shows both');
  if (SHOTS) await P.screenshot({path:SHOTS + '/customer.png'});
  await C.locator('.smscard').getByRole('button', {name:'Change'}).click();
  await C.locator('.sheet').getByRole('checkbox', {name:WORDS}).uncheck(); await C.locator('.sheet').getByRole('checkbox', {name:DEALS}).uncheck();
  await C.locator('.sheet').getByRole('button', {name:'Save'}).click();
  await C.locator('.smscard', {hasText:'Order texts: Off · New stock and deals: Off'}).waitFor({timeout:10000});
  check(/No texts/.test(await custPage()), 'and No texts after they turn it off');

  // The two public pages, signed out and on a phone.
  const W = await page(await context(b, {viewport:{width:390, height:844}, deviceScaleFactor:2, isMobile:true}), errs);
  await W.goto(SITE); await W.locator('#gate #bizinfo').waitFor({timeout:10000});
  const home = await W.locator('#gate').innerText();
  check(['About Superiorspply', 'Superiorspply is run by SOLESPPLY CORP', '999 Willow Grove Street, Hackettstown, NJ', '(862) 310-6969', 'Privacy Policy'].every(w => home.includes(w)), 'the home page says who runs it, signed out');
  check((await (await fetch(SITE)).text()).includes('Superiorspply is run by SOLESPPLY CORP'), 'and says so before anything loads');
  check(await W.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the home page fits a phone');
  if (SHOTS) await W.screenshot({path:SHOTS + '/home.png', fullPage:true});
  for (const [f, title, words] of [['privacy', 'Privacy Policy', ['SOLESPPLY CORP', 'We do not sell or share your SMS opt-in data or personal information with third parties for marketing purposes']],
    ['terms', 'Terms & Conditions', ['SOLESPPLY CORP', 'SMS Terms', 'Message frequency varies', 'Message and data rates may apply', 'STOP', 'HELP', 'superiorspply@gmail.com', '(862) 310-6969']]]){
    await W.goto(SITE + f + '.html');
    const t = await W.locator('body').innerText();
    check(await W.title() === title && words.every(w => t.includes(w)), title + ' opens signed out with the wording it needs');
    check(await W.evaluate(() => document.documentElement.scrollWidth <= innerWidth), title + ' fits a phone');
    if (SHOTS) await W.screenshot({path:`${SHOTS}/${f}.png`, fullPage:true});
  }
  check(!(await C.locator('.order .ship').count()), 'an order that has not shipped shows no tracking');

  // The owner ships it with UPS: the customer sees the tracking number and a Track package link.
  const invNo = (await C.locator('.order .badge', {hasText:/INV-\d+/}).first().textContent()).match(/INV-\d+/)[0];
  await P.evaluate(async no => {
    const db = await window.claude.use('db'), ref = db.doc('invoices/' + no), cur = (await ref.get()).data() || {};
    await ref.set(Object.assign(cur, {carrier:'UPS', tracking:'1ZA1B2C30312345678', shipStatus:'shipped', shippedAt:new Date().toISOString(), trackStatus:'In transit · arrives Thu, Dec 18'}));
  }, invNo);
  await C.locator('#tabs .tab[data-tab="shop"]').click().catch(() => {});
  await C.locator('#tabs .tab[data-tab="orders"]').click();
  const ship = C.locator('.order .ship').first();
  await ship.waitFor({timeout:15000});
  const shipText = await ship.textContent();
  check(shipText.includes('Shipped · UPS 1ZA1B2C30312345678') && shipText.includes('In transit · arrives Thu, Dec 18'), 'a shipped order shows the carrier, tracking number and status');
  check(await ship.getByRole('link', {name:'Track package'}).getAttribute('href') === 'https://www.ups.com/track?tracknum=1ZA1B2C30312345678', 'Track package links to UPS tracking');
  await P.evaluate(async no => {
    const db = await window.claude.use('db'), ref = db.doc('invoices/' + no), cur = (await ref.get()).data() || {};
    await ref.set(Object.assign(cur, {delivered:true, trackStatus:'Delivered Dec 18'}));
  }, invNo);
  await C.locator('#tabs .tab[data-tab="shop"]').click().catch(() => {});
  await C.locator('#tabs .tab[data-tab="orders"]').click();
  await C.locator('.order .ship', {hasText:'Delivered'}).first().waitFor({timeout:15000});
  check((await C.locator('.order .ship').first().textContent()).includes('Delivered · UPS 1ZA1B2C30312345678'), 'a delivered order says Delivered');
} catch(e){ results.push('FAIL ' + (e.message || e).toString().split('\n')[0]); }
await b.close();
for (const r of results) console.log(r);
for (const e of errs) console.log('  ' + e);
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(`${failed} failed of ${results.length}`);
process.exit(failed ? 1 : 0);
