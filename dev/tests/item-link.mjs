// Order links, end to end: the owner copies an item's link from Share, a new customer opens it, signs up on the way and
// the order arrives; the owner approves them and makes the invoice. Approved customers land on the item.
// Run against the local server (node dev/server.mjs): node dev/tests/item-link.mjs   (SHOTS=<dir> also saves pictures)
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [], SHOTS = process.env.SHOTS;
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36), key = 'link-' + run;
const b = await browser(), opts = SHOTS ? {deviceScaleFactor:2} : undefined;
const shot = async (p, n) => { if (SHOTS){ await p.waitForTimeout(400); await p.screenshot({path:`${SHOTS}/${n}.png`}); } };
const newCtx = async o => { const c = await context(b, Object.assign({}, opts, o)); if (SHOTS) await c.unroute(/fonts\.(googleapis|gstatic)\.com/); return c; };
const signUp = async (C, who) => {
  await C.getByLabel('Your name').fill(who); await C.getByLabel('Shop or business').fill(who + ' Shop');
  await C.getByLabel('What kind of business are you?').selectOption({label:'Retail store'}); await C.getByLabel('Phone').fill('(908) 555-0142');
  await C.getByPlaceholder('Street address, suite or unit').fill('12 Market St'); await C.getByPlaceholder('City').fill('Hackettstown');
  await C.getByPlaceholder('State').fill('NJ'); await C.getByPlaceholder('ZIP').fill('07840');
  await C.getByLabel('Email').fill(`${who.toLowerCase()}-${run}@shop.test`); await C.getByLabel(/password/i).fill('correct-horse-9');
  await C.getByRole('button', {name:'Create account and order'}).click();
};
try {
  const ctx = await newCtx({viewport:{width:1280, height:900}, permissions:['clipboard-read','clipboard-write']}), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`link-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Superiorspply'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), at = new Date().toISOString();
    await db.doc('items/toy').set({sku:'SQ-1', name:'Grinch Dumpling', category:'Squishy', qty:20, cost:1.11, price:5, priceMedium:4, priceLarge:3, tiers:[], notes:'secret note', createdAt:at});
    await db.doc('items/shoe').set({sku:'SN-1', name:'Retro Low', category:'Sneakers', qty:3, cost:50, price:0, sizeType:'mens', sizes:{'9':2, '10':1}, tiers:[], createdAt:at});
    await db.doc('items/other').set({sku:'SQ-2', name:'Private Bun', category:'Squishy', qty:9, price:7, tiers:[], createdAt:at});
  });
  const share = async name => { await P.getByRole('tab', {name:'Inventory'}).click(); await P.getByRole('button', {name:'Share a product card of ' + name}).click(); };
  await share('Grinch');
  await P.getByText('Turn on the order portal').waitFor({timeout:10000}); check(true, 'without the order portal, Share says how to get a link');
  await P.keyboard.press('Escape');
  await P.getByRole('tab', {name:/^Order portal/}).click();
  await P.getByLabel('Link name').fill(key); await P.getByRole('button', {name:'Turn on the order portal'}).click();
  await P.getByText('Your order page is on').waitFor({timeout:10000});

  // Before the link is made, the item stays closed.
  const toyUrl = SITE + 'order.html?shop=' + key + '&item=toy';
  const nctx = await newCtx(), N = await page(nctx, errs);
  await N.goto(toyUrl); await N.getByRole('heading', {name:'Wholesale account'}).waitFor({timeout:10000});
  check(!(await N.locator('#main').textContent()).includes('Grinch'), 'an item with no link shows nothing');

  const copy = async name => { await share(name); await P.getByRole('button', {name:'Copy order link'}).click(); await P.getByText('Order link copied').waitFor({timeout:10000}); const u = await P.evaluate(() => navigator.clipboard.readText()); return u; };
  const link = await copy('Grinch');
  check(link.endsWith('order.html?shop=' + key + '&item=toy'), 'Copy order link copies the link to that item (' + link + ')');
  await P.locator('.sheet .carrybox').scrollIntoViewIfNeeded(); await shot(P, 'share-link'); await P.keyboard.press('Escape');

  // A new customer opens it, picks how many, signs up, and the order is in.
  const cctx = await newCtx(), C = await page(cctx, errs);
  await C.goto(link); await C.getByRole('heading', {name:'Grinch Dumpling'}).waitFor({timeout:10000});
  let t = await C.locator('#main').textContent();
  check(t.includes('$5.00 each') && !/secret|1\.11|20 in stock/.test(t), 'the link opens on the item with its price, and no cost, notes or stock count');
  await shot(C, 'item-page');
  await C.getByLabel('How many').fill('3'); await C.getByRole('button', {name:'Order this item'}).click();
  await C.getByRole('heading', {name:'Create your account to order'}).waitFor({timeout:10000});
  check((await C.locator('.wanted').textContent()).includes('3 × Grinch Dumpling'), 'sign-up keeps what they picked in view');
  await shot(C, 'item-signup');
  await signUp(C, 'Jamie');
  await C.getByText('We have your order').waitFor({timeout:10000});
  check((await C.locator('#main').textContent()).includes('3 × Grinch Dumpling'), 'signing up sends the order');
  await shot(C, 'item-sent');
  await C.getByRole('button', {name:'Check again'}).click(); await C.waitForTimeout(800);
  await C.reload(); await C.getByRole('heading', {name:'Grinch Dumpling'}).waitFor({timeout:10000});

  // Shoes need a size; the price stays off when the item has none.
  const shoe = await copy('Retro'); await P.keyboard.press('Escape');
  await C.goto(shoe); await C.getByRole('heading', {name:'Retro Low'}).waitFor({timeout:10000});
  check((await C.locator('#main').textContent()).includes('Price on request'), 'an item with no price says price on request');
  await C.getByRole('button', {name:'Order this item'}).click();
  await C.getByText('Pick a size.').waitFor({timeout:5000}); check(true, 'shoes ask for a size');
  await C.getByRole('button', {name:'10', exact:true}).click(); await C.getByLabel('How many').fill('2'); await C.getByRole('button', {name:'Order this item'}).click();
  await C.getByText('We do not have that many left').waitFor({timeout:10000}); check(true, 'more than there is gets a clear answer');
  await C.getByLabel('How many').fill('1'); await C.getByRole('button', {name:'Order this item'}).click();
  await C.getByText('We have your order').waitFor({timeout:10000});
  check(await C.locator('.order').count() === 2, 'someone already waiting orders without signing up again');

  // When sign-up needs the emailed confirmation, the order goes in after they confirm, from a new tab.
  const ectx = await newCtx(), E = await page(ectx, errs);
  await E.route('**/auth/v1/signup*', async r => { const res = await r.fetch(), j = await res.json(); await r.fulfill({response:res, json:j.user || j}); });
  await E.goto(link); await E.getByRole('button', {name:'Order this item'}).click(); await signUp(E, 'Robin');
  await E.getByText('confirms your address and sends your order').waitFor({timeout:10000}); await E.close();
  const E2 = await page(ectx, errs); await E2.goto(link); await E2.getByRole('button', {name:'Already have an account? Sign in'}).click();
  await E2.getByLabel('Email').fill(`robin-${run}@shop.test`); await E2.getByLabel('Password').fill('correct-horse-9'); await E2.getByRole('button', {name:'Sign in'}).last().click();
  await E2.getByText('We have your order').waitFor({timeout:10000}); check(true, 'after confirming by email, the account and order go in by themselves');

  // The owner approves from the order, then makes the invoice.
  await P.getByRole('tab', {name:/^Order portal/}).click(); await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.billrow', {hasText:'Jamie Shop'}).filter({hasText:'3 units'}).click();
  check(await P.getByRole('button', {name:'Make invoice'}).count() === 0, 'an order from someone not approved asks to approve them first');
  await P.getByRole('button', {name:'Approve customer'}).click(); await P.getByRole('button', {name:'Approve', exact:true}).click();
  await P.getByRole('button', {name:'Make invoice'}).click({timeout:10000}); await P.getByRole('button', {name:'Create invoice'}).click(); await P.waitForTimeout(1500);
  const after = await P.evaluate(async () => { const db = await window.claude.use('db'); return {qty:(await db.doc('items/toy').get()).data().qty, names:(await db.collection('customers').get()).docs.map(d => d.data().name)}; });
  check(after.qty === 17 && after.names.filter(n => n === 'Jamie Shop').length === 1, 'approving and invoicing takes the stock and adds the customer once (' + JSON.stringify(after) + ')');

  // Approved: the link opens the item in the shop, ready to add.
  await C.goto(link); await C.locator('.sheet', {hasText:'Grinch Dumpling'}).waitFor({timeout:10000});
  check(await C.locator('.sheet article').count() === 1, 'an approved customer lands on the item in the shop');
  await C.locator('.sheet').getByLabel('Quantity of Grinch Dumpling').fill('2'); await C.locator('.sheet').getByRole('button', {name:'Add to cart'}).click();
  await C.locator('.sheet').getByRole('button', {name:'Review order'}).click(); await C.getByRole('button', {name:'Send order'}).click();
  await C.getByText('Order sent').waitFor({timeout:10000}); check(true, 'and orders it');

  // Turning the link off closes it.
  await P.keyboard.press('Escape'); await share('Grinch'); await P.getByRole('button', {name:'Turn off'}).click(); await P.getByText('Order link turned off').waitFor({timeout:10000});
  await N.goto(toyUrl); await N.getByRole('heading', {name:'Wholesale account'}).waitFor({timeout:10000}); check(true, 'turning the link off closes it');
} catch (e) { results.push('FAIL ' + e.message); }
await b.close();
const bad = errs.filter(e => !/We do not have that many left/.test(e));   // asked for on purpose above
console.log(results.join('\n'));
if (bad.length) console.log('Page errors:\n' + bad.join('\n'));
process.exit(results.some(r => r.startsWith('FAIL')) || bad.length ? 1 : 0);
