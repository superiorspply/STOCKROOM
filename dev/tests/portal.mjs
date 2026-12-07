// Order portal, end to end: an owner turns it on, a wholesale customer signs up on order.html, the owner
// approves them, the customer orders, and the owner turns the order into an invoice that the customer then sees.
// Run against the local server (node dev/server.mjs): node dev/tests/portal.mjs
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [];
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

  await P.getByRole('tab', {name:'Reports'}).click();
  await P.getByRole('button', {name:'Order portal', exact:true}).click();
  await P.getByText('Set up your order page').waitFor({timeout:10000});
  await P.getByLabel('Link name').fill(key);
  await P.getByRole('button', {name:'Turn on the order portal'}).click();
  await P.getByText('Your order page is on').waitFor({timeout:10000});
  const url = await P.locator('.hint', {hasText:'order.html?shop='}).first().textContent();
  check(url.includes('order.html?shop=' + key), 'owner turns on the order page and gets its link');

  // A wholesale customer opens the link and signs up.
  const cctx = await context(b), C = await page(cctx, errs);
  await C.goto(SITE + 'order.html?shop=' + key);
  await C.getByRole('heading', {name:'Wholesale account'}).waitFor({timeout:10000});
  await C.getByLabel('Your name').fill('Jamie Rivera'); await C.getByLabel('Shop or business').fill('Corner Shop');
  await C.getByLabel('Email').fill(`buyer-${run}@shop.test`); await C.getByLabel(/password/i).fill('correct-horse-9');
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByText('waiting for approval').waitFor({timeout:10000});
  check(true, 'a customer signs up and waits for approval');
  const peek = await C.evaluate(async () => {
    const c = window.STOCKROOM_CONFIG, sb = window.supabase.createClient(c.supabaseUrl, c.supabaseAnonKey);
    const r = await sb.rpc('portal_catalog', {key:new URLSearchParams(location.search).get('shop')});
    const d = await sb.from('docs').select('*');
    return {catalog:r.data, docs:d.data};
  });
  check(!(peek.catalog || []).length && !(peek.docs || []).length, 'a waiting customer sees no stock and no company data');

  // Owner approves them as a new wholesale customer.
  await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.billrow', {hasText:'Corner Shop'}).click();
  await P.getByRole('button', {name:'Approve'}).click();
  await P.getByText('Approved. They can order now.').waitFor({timeout:10000});
  check(true, 'owner approves the customer');

  await C.getByRole('button', {name:'Check again'}).click();
  await C.getByText('Widget').first().waitFor({timeout:10000});
  const shopText = await C.locator('#main').textContent();
  check(!shopText.includes('Gadget') && !shopText.includes('No Price'), 'only items in stock with a price are shown');
  check(!shopText.includes('secret note'), 'notes stay hidden');
  await C.getByLabel('Quantity of Widget').fill('25');
  await C.getByRole('button', {name:'Add to cart'}).first().click();
  await C.locator('#cartbtn').click();
  const qty = C.locator('.sheet').getByLabel('Quantity');
  check(await qty.inputValue() === '20', 'the cart holds at most what is in stock (20)');
  await qty.fill('4'); await qty.dispatchEvent('change');
  await C.getByRole('button', {name:'Send order'}).click();
  await C.getByText('Order sent').waitFor({timeout:10000});
  check(true, 'the customer sends an order');

  // Owner turns it into an invoice.
  await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.billrow', {hasText:'Corner Shop'}).filter({hasText:'unit'}).click();
  await P.getByRole('button', {name:'Make invoice'}).click();
  await P.getByRole('button', {name:'Create invoice'}).click();
  await P.waitForTimeout(1500);
  const stock = await P.evaluate(async () => { const db = await window.claude.use('db'); const s = await db.doc('items/w1').get(); return s.data().qty; });
  check(stock === 16, 'making the invoice takes 4 out of stock (now ' + stock + ')');

  await C.locator('#tabs .tab[data-tab="orders"]').click();
  await C.getByText(/INV-\d+/).first().waitFor({timeout:15000});
  check(true, 'the customer sees their order with its invoice number');
} catch(e){ results.push('FAIL ' + (e.message || e).toString().split('\n')[0]); }
await b.close();
for (const r of results) console.log(r);
for (const e of errs) console.log('  ' + e);
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(`${failed} failed of ${results.length}`);
process.exit(failed ? 1 : 0);
