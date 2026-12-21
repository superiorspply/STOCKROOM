// "Sell to us", the business side in Stockroom: the owner turns the sell page on under the Sell to us tab, a seller
// sends an offer, the owner counters with their own price per line, the seller accepts, and Make purchase turns it
// into a purchase at the agreed prices that marks the offer bought. Staff never see it.
// Run against the local server (node dev/server.mjs): node dev/tests/sell-review.mjs [screenshot folder]
import fs from 'node:fs';
import path from 'node:path';
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const SHOTS = process.argv[2] || process.env.SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, {recursive:true});
const SELLER = {email:`seller-rv-${run}@shop.test`, password:'correct-horse-9'};

// Runs fn(sb, arg) in the page as the seller, with a separate Supabase client (signed up on the first call).
let sellerMade = false;
const asSeller = (P, fn, arg) => { const up = !sellerMade; sellerMade = true; return P.evaluate(async ([src, who, arg, up]) => {
  const c = window.STOCKROOM_CONFIG;
  const sb = window.supabase.createClient(c.supabaseUrl, c.supabaseAnonKey, {auth:{persistSession:false, autoRefreshToken:false, storageKey:'seller-test'}});
  const r = up ? await sb.auth.signUp(who) : await sb.auth.signInWithPassword(who);
  if (r.error) throw r.error;
  return await (0, eval)('(' + src + ')')(sb, arg);
}, [fn.toString(), SELLER, arg, up]); };

const b = await browser();
try {
  const ctx = await context(b, {viewport:{width:1280, height:900}}), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`sellrv-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Kicks Buyer '+run); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db');
    await db.doc('items/j1').set({sku:'DZ5485-612', name:'Jordan 1 Chicago', category:'Sneakers', qty:1, cost:100, price:220, sizes:{'9':1}, sizeType:'mens', tiers:[], createdAt:new Date().toISOString()});
  });

  // Turn the sell page on.
  check(await P.locator('.tabs [data-tab]').evaluateAll(bs => bs.slice(0, 3).map(b => b.dataset.tab).join()) === 'home,portal,sell', 'the sidebar has Order portal and then Sell to us right under Home');
  await P.getByRole('tab', {name:/^Sell to us/}).click();
  await P.getByRole('button', {name:'Turn on the sell page'}).click();
  await P.getByText('Your sell page is on', {exact:true}).first().waitFor({timeout:10000});
  const url = await P.locator('.hint', {hasText:'sell.html?shop='}).first().textContent();
  const key = new URL(url).searchParams.get('shop');
  check(/^kicks-buyer-[a-z0-9]+-buys$/.test(key), 'the owner turns the sell page on from the Sell to us tab (' + key + ')');

  // A seller sends an offer.
  await asSeller(P, async (sb, key) => {
    let r = await sb.rpc('sell_join', {key, name:'Riley Chen', phone:'(908) 555-0199', payout:'Zelle 908-555-0199', kind:'streamer'}); if (r.error) throw r.error;
    r = await sb.rpc('sell_submit', {key, lines:[
      {name:'Jordan 1 High Chicago', sku:'DZ5485-612', category:'sneakers', size:'10', condition:'new', qty:2, price:150},
      {name:'Squishy Cat 12"', category:'squishy', condition:'new_no_box', qty:6, price:12.5}], photos:[], note:'Can drop off Saturday.'});
    if (r.error) throw r.error;
  }, key);
  await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.tabs [data-tab="sell"] .tcount', {hasText:'1'}).waitFor({timeout:10000});
  check(true, 'a new offer shows its count on the Sell to us tab');
  if (SHOTS) await P.screenshot({path:path.join(SHOTS, 'stockroom-sell-tab.png')});
  await P.setViewportSize({width:390, height:844});
  await P.locator('#moreTab .tcount', {hasText:'1'}).waitFor({timeout:10000});
  check(!(await P.getByRole('tab', {name:/^Sell to us/}).isVisible()) && await P.locator('#moreTab').getAttribute('aria-selected') === 'true',
    'on a phone the bottom bar shows More (selected, with the count) in place of the portal tabs');
  if (SHOTS) await P.screenshot({path:path.join(SHOTS, 'stockroom-phone-bar.png')});
  await P.locator('#moreTab').click();
  const more = P.getByRole('dialog', {name:'More'});
  check((await more.locator('.att').allInnerTexts()).map(t => t.replace(/\s+/g, ' ').trim()).join(' | ').startsWith('Order portal › | Sell to us 1 ›'), 'More lists Order portal, then Sell to us with its count');
  if (SHOTS){ await P.waitForTimeout(3500); await P.screenshot({path:path.join(SHOTS, 'stockroom-phone-more.png')}); }
  await more.getByRole('button', {name:/Order portal/}).click();
  await P.getByText('Wholesale customers see your stock').waitFor({timeout:10000});
  check(true, 'More → Order portal opens the order portal on a phone');
  await P.locator('#moreTab').click();
  await P.getByRole('dialog', {name:'More'}).getByRole('button', {name:/Sell to us/}).click();
  await P.setViewportSize({width:1280, height:900});
  await P.getByRole('tab', {name:/^Sell to us/}).waitFor({timeout:10000});
  const row = P.locator('.billrow', {hasText:'Riley Chen'}).first();
  check((await row.textContent()).includes('$375.00') && (await row.textContent()).includes('New'), 'the offer is listed as new with the asking total');
  check(await row.locator('.tbadge').textContent() === 'Live streamer' && await P.locator('.tbadge', {hasText:'Live streamer'}).count() === 2, 'the offer and the seller list show the type the seller picked');

  // Counter: $120 for the shoes, keep their price on the squishies.
  await row.click();
  await P.getByRole('dialog').getByText('Their note').waitFor({timeout:5000});
  const sheet = P.getByRole('dialog');
  check(await sheet.locator('.tbadge').textContent() === 'Live streamer', 'the offer sheet shows the seller\'s type');
  check((await sheet.textContent()).includes('Zelle 908-555-0199'), 'the offer shows how the seller gets paid');
  await sheet.getByRole('button', {name:'Counter with your prices'}).click();
  await sheet.getByText('Those are their prices.').waitFor({timeout:3000});
  check(true, 'countering at their own prices points to Accept instead');
  await sheet.getByLabel('Your price each for Jordan 1 High Chicago').fill('120');
  check((await sheet.textContent()).includes('$315.00'), 'the sheet adds up your prices ($315.00)');
  await sheet.getByLabel('Note for the seller').fill('Best we can do on the Jordans.');
  if (SHOTS) await P.screenshot({path:path.join(SHOTS, 'stockroom-offer.png')});
  await sheet.getByRole('button', {name:'Counter with your prices'}).click();
  await P.getByText('Counter sent.').waitFor({timeout:10000});
  const mine = await asSeller(P, async (sb, key) => (await sb.rpc('sell_my_offers', {key})).data[0], key);
  check(mine.status === 'countered' && Number(mine.offer_total) === 315 && JSON.stringify(mine.offer) === '[120,12.5]' && mine.reply === 'Best we can do on the Jordans.', 'the seller gets the counter and the note');

  // The seller accepts; the owner makes the purchase.
  await asSeller(P, async (sb, [key, id]) => { const r = await sb.rpc('sell_answer', {key, offer_id:id, action:'accept'}); if (r.error) throw r.error; }, [key, mine.id]);
  await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.billrow', {hasText:'Agreed'}).first().waitFor({timeout:10000});
  await P.locator('.billrow', {hasText:'Riley Chen'}).first().click();
  await P.getByRole('dialog').getByRole('button', {name:'Make purchase'}).click();
  await P.getByRole('button', {name:'Save purchase'}).waitFor({timeout:5000});
  check(await P.getByLabel('Supplier', {exact:true}).inputValue() === 'Riley Chen', 'Make purchase fills in the seller as the supplier');
  if (SHOTS) await P.screenshot({path:path.join(SHOTS, 'stockroom-make-purchase.png')});
  await P.getByRole('button', {name:'Save purchase'}).click();
  await P.getByText(/Purchase PO-\d+ saved/).waitFor({timeout:10000});
  const pu = await P.evaluate(async () => { const db = await window.claude.use('db');
    for (let i = 0; i < 20; i++){ const p = (await db.collection('purchases').get()).docs.map(d => d.data())[0]; if (p && p.lines && p.lines.length === 2) return p; await new Promise(r => setTimeout(r, 250)); } });
  check(pu && pu.vendor === 'Riley Chen' && pu.lines.length === 2 && pu.lines[0].itemId === 'j1' && pu.lines[0].size === '10' && pu.lines[0].qty === 2 && pu.lines[0].cost === 120
    && pu.lines[1].cost === 12.5 && pu.lines[1].cat === 'squishy' && !pu.received, 'the purchase has the agreed prices and matches the shoe to the item with that SKU');
  const done = await asSeller(P, async (sb, key) => (await sb.rpc('sell_my_offers', {key})).data[0], key);
  check(done.status === 'bought', 'saving the purchase marks the offer bought (' + done.status + ')');
  const owner = await P.evaluate(async () => { const api = await window.claude.use('sell'); return (await api.offers())[0]; });
  check(owner.purchase_no === pu.no, 'the offer keeps the purchase number');
  check(!errs.some(e => /^pageerror/.test(e)), 'no page errors');
} catch(e){ results.push('FAIL ' + (e.message || e).toString().split('\n')[0]); }
await b.close();
for (const r of results) console.log(r);
for (const e of errs) console.log('  ' + e);
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(`${failed} failed of ${results.length}`);
process.exit(failed ? 1 : 0);
