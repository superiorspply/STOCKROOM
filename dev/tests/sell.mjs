// "Sell to us" page, end to end: an owner turns the sell page on, a seller signs up on sell.html, lists two items
// with a photo and sends the offer, the owner counters, and the seller accepts the counter.
// Run against the local server (node dev/server.mjs): node dev/tests/sell.mjs [screenshot folder]
import fs from 'node:fs';
import path from 'node:path';
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36), key = 'sell-' + run;
const SHOTS = process.argv[2] || process.env.SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, {recursive:true});
const OWNER = {email:`sell-owner-${run}@shop.test`, password:'correct-horse-9'};

// Runs fn(sb, arg) in the page with a fresh Supabase client signed in as the owner (signed up on the first call).
let ownerMade = false;
const asOwner = (P, fn, arg) => { const up = !ownerMade; ownerMade = true; return P.evaluate(async ([src, owner, arg, up]) => {
  const c = window.STOCKROOM_CONFIG;
  const sb = window.supabase.createClient(c.supabaseUrl, c.supabaseAnonKey, {auth:{persistSession:false, autoRefreshToken:false, storageKey:'owner-test'}});
  const r = up ? await sb.auth.signUp(owner) : await sb.auth.signInWithPassword(owner);
  if (r.error) throw r.error;
  return await (0, eval)('(' + src + ')')(sb, arg);
}, [fn.toString(), OWNER, arg, up]); };

const b = await browser();
try {
  // The owner makes a company and turns the sell page on.
  const octx = await context(b), O = await page(octx, errs);
  await O.goto(SITE + 'sell.html?shop=' + key);
  await O.getByRole('heading', {name:'Sell page not open'}).waitFor({timeout:10000});
  check(true, 'a sell link that is not on shows "Sell page not open"');
  const cid = await asOwner(O, async (sb, key) => {
    const c = await sb.rpc('create_company', {company_name:'Sneaker Barn'}); if (c.error) throw c.error;
    const s = await sb.rpc('sell_set', {cid:c.data, key, on_off:true, welcome_text:'We buy Jordans, Dunks and Squishmallows.'}); if (s.error) throw s.error;
    return c.data;
  }, key);
  check(!!cid, 'owner turns the sell page on with sell_set');

  // A seller signs up on a phone.
  const cctx = await context(b, {viewport:{width:390, height:844}, deviceScaleFactor:2, isMobile:true, hasTouch:true}), C = await page(cctx, errs);
  await C.goto(SITE + 'sell.html?shop=' + key);
  await C.getByRole('heading', {name:'Sell to us'}).waitFor({timeout:10000});
  check(await C.title() === 'Sneaker Barn · Sell to us', 'the page title has the company name');
  check((await C.locator('#main').textContent()).includes('We buy Jordans'), 'the welcome message is shown');
  await C.getByLabel('Your name').fill('Riley Chen');
  await C.getByLabel('Email').fill(`seller-${run}@shop.test`); await C.getByLabel(/password/i).fill('correct-horse-9');
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByText('Add your phone number.').waitFor({timeout:5000}); check(true, 'sign-up asks for a phone number');
  await C.getByLabel('Phone').fill('(908) 555-0199');
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByText('Pick the one that fits you.').waitFor({timeout:5000}); check(true, 'sign-up asks which kind of business they are');
  await C.getByLabel('Which one are you?').selectOption({label:'Retail store'});
  await C.getByLabel(/How you want to be paid/).fill('Zelle 908-555-0199');
  check(!(await C.getByLabel('OK to text me offers').isChecked()), 'the text offers box starts empty');
  if (SHOTS) await C.locator('.textok').screenshot({path:path.join(SHOTS, 'sell-signup.png')});
  await C.getByRole('button', {name:'Create account'}).click();
  await C.getByRole('heading', {name:'What do you have?'}).waitFor({timeout:10000});
  check((await C.locator('.who').textContent()).includes('Riley Chen'), 'the seller is signed up and sees the Sell tab');

  await C.getByRole('button', {name:'Your details'}).click();
  check(await C.locator('.sheet').getByLabel('Which one are you?').inputValue() === 'retail', 'the seller sees their business type in their details');
  const texts = C.locator('.sheet').getByLabel('OK to text me offers');
  check(!(await texts.isChecked()), 'leaving the box empty is saved as no');
  await texts.check(); await C.locator('.sheet').getByRole('button', {name:'Save'}).click();
  await C.getByText('Details saved').waitFor({timeout:10000});
  await C.getByRole('button', {name:'Your details'}).click();
  check(await C.locator('.sheet').getByLabel('OK to text me offers').isChecked(), 'a seller can say yes to text offers later');
  await C.locator('.sheet .x').click();

  // Two items and a photo.
  const it1 = C.locator('.sitem').nth(0);
  await it1.getByLabel('Item name').fill('Jordan 1 Retro High OG Chicago');
  await it1.getByLabel('Style code / SKU (optional)').fill('DZ5485-612');
  await it1.getByLabel('Size').fill('10');
  await it1.getByLabel('Quantity').fill('2');
  await it1.getByLabel('Your price each ($)').fill('150');
  await C.getByRole('button', {name:'+ Add another item'}).click();
  const it2 = C.locator('.sitem').nth(1);
  await it2.getByLabel('Category').selectOption('squishy');
  check(await it2.getByLabel('Size').isHidden(), 'size is hidden for squishies');
  await it2.getByLabel('Item name').fill('Squishmallow Cam the Cat 12"');
  await it2.getByLabel('Condition').selectOption('new_no_box');
  await it2.getByLabel('Quantity').fill('6');
  await it2.getByLabel('Your price each ($)').fill('12.5');
  check((await C.locator('.tot').textContent()).includes('$375.00'), 'the running total adds up qty × price ($375.00)');
  const png = await C.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 2400; c.height = 1800; const g = c.getContext('2d');
    const gr = g.createLinearGradient(0, 0, 2400, 1800); gr.addColorStop(0, '#b3121f'); gr.addColorStop(1, '#f2f2f2');
    g.fillStyle = gr; g.fillRect(0, 0, 2400, 1800); g.fillStyle = '#111'; g.fillRect(500, 900, 1400, 450);
    return c.toDataURL('image/png').split(',')[1];
  });
  await C.locator('input[type=file]').setInputFiles({name:'shoe.png', mimeType:'image/png', buffer:Buffer.from(png, 'base64')});
  await C.locator('.thumb:not(.busy) img').first().waitFor({timeout:10000});
  check(await C.locator('.thumb').count() === 1, 'one photo is uploaded and shown');
  await C.getByLabel('Note (optional)').fill('Can drop off Saturday.');

  // A refresh keeps the draft.
  await C.reload();
  await C.getByRole('heading', {name:'What do you have?'}).waitFor({timeout:10000});
  check(await C.locator('.sitem').nth(1).getByLabel('Item name').inputValue() === 'Squishmallow Cam the Cat 12"' && await C.locator('.thumb').count() === 1,
    'a refresh keeps the items and photo');
  await C.locator('.thumb img').first().waitFor({timeout:10000});
  await C.waitForFunction(() => { const i = document.querySelector('.thumb img'); return i && i.complete && i.naturalWidth > 0; }, null, {timeout:10000});
  if (SHOTS) await C.screenshot({path:path.join(SHOTS, 'sell-tab.png')});

  // Validation: an item with no price is caught before sending.
  await C.getByRole('button', {name:'+ Add another item'}).click();
  await C.locator('.sitem').nth(2).getByLabel('Item name').fill('Mystery box');
  await C.getByRole('button', {name:'Send offer'}).click();
  await C.getByText('Item 3 needs your price each.').waitFor({timeout:5000});
  check(true, 'an item with no price is caught');
  await C.locator('.sitem').nth(2).getByRole('button', {name:'Remove item'}).click();

  await C.getByRole('button', {name:'Send offer'}).click();
  await C.getByText("Offer sent. We'll answer here.").waitFor({timeout:10000});
  await C.locator('.order').first().waitFor({timeout:10000});
  const o1 = await C.locator('.order').first().textContent();
  check(o1.includes('Waiting for an answer') && o1.includes('2 × Jordan 1 Retro High OG Chicago · size 10 · New — $150.00 each') && o1.includes('You asked $375.00'),
    'the offer shows under My offers as waiting');
  check(await C.getByRole('button', {name:'Withdraw'}).count() === 1, 'a waiting offer can be withdrawn');

  // The owner counters.
  const offer = await asOwner(O, async (sb, cid) => {
    const r = await sb.from('sell_offers').select('*').eq('company_id', cid); if (r.error) throw r.error;
    const o = r.data[0];
    const s = await sb.rpc('sell_offer_set', {cid, offer_id:o.id, action:'counter', prices:[120, 8], reply_text:'Best we can do on these.', purchase:''});
    if (s.error) throw s.error;
    return {o, status:s.data};
  }, cid);
  check(offer.o.lines.length === 2 && offer.o.photos.length === 1 && /\.jpg$/.test(offer.o.photos[0]) && offer.o.note === 'Can drop off Saturday.' && Number(offer.o.ask_total) === 375,
    'the owner sees both lines, the photo and the note');
  check(offer.status === 'countered', 'the owner counters');
  const ph = await asOwner(O, async (sb, p) => { const r = await sb.storage.from('offers').download(p); if (r.error) throw r.error; const bm = await createImageBitmap(r.data); return {type:r.data.type, w:bm.width, h:bm.height}; }, offer.o.photos[0]);
  check(ph.w === 1600 && ph.h === 1200, 'the photo was shrunk to 1600 px on its long side (' + ph.w + '×' + ph.h + ')');

  // The seller sees the counter and accepts it.
  await C.reload();
  await C.getByRole('heading', {name:'What do you have?'}).waitFor({timeout:10000});
  check(await C.locator('.sitem').count() === 1 && await C.locator('.sitem').first().getByLabel('Item name').inputValue() === '' && await C.locator('.thumb').count() === 0,
    'sending cleared the form and the draft');
  await C.locator('#tabs .tab[data-tab="offers"]').click();
  await C.getByText('They made you an offer').waitFor({timeout:10000});
  const o2 = await C.locator('.order').first().textContent();
  check(o2.includes('our price $120.00 each') && o2.includes('our price $8.00 each') && o2.includes('Our offer $288.00') && o2.includes('From us: Best we can do on these.'),
    'the counter shows our price per line, the total and the reply');
  await C.waitForFunction(() => { const i = document.querySelector('.oph img'); return i && i.complete && i.naturalWidth > 0; }, null, {timeout:10000});
  check(true, 'the offer photo loads from the private bucket');
  if (SHOTS) await C.screenshot({path:path.join(SHOTS, 'my-offers-counter.png'), fullPage:true});
  await C.getByRole('button', {name:'Accept $288.00'}).click();
  await C.getByText("Deal agreed. We'll be in touch to arrange drop-off or shipping and payment.").waitFor({timeout:10000});
  const st = await C.evaluate(async key => {
    const c = window.STOCKROOM_CONFIG, sb = window.supabase.createClient(c.supabaseUrl, c.supabaseAnonKey);
    const r = await sb.rpc('sell_my_offers', {key}); return r.data && r.data[0] && r.data[0].status;
  }, key);
  check(st === 'accepted', 'the offer is accepted (' + st + ')');
  const peek = await C.evaluate(async () => {
    const c = window.STOCKROOM_CONFIG, sb = window.supabase.createClient(c.supabaseUrl, c.supabaseAnonKey);
    const a = await sb.from('sell_offers').select('*'), d = await sb.from('docs').select('*');
    return (a.data || []).length + (d.data || []).length;
  });
  check(peek === 0, 'the seller cannot read the tables directly');
  check(!errs.some(e => /^pageerror/.test(e)), 'no page errors');
} catch(e){ results.push('FAIL ' + (e.message || e).toString().split('\n')[0]); }
await b.close();
for (const r of results) console.log(r);
for (const e of errs) console.log('  ' + e);
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(`${failed} failed of ${results.length}`);
process.exit(failed ? 1 : 0);
