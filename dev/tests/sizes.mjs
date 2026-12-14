// Size categories for shoes: picking Toddler, Preschool, Grade School, Women's or Men's brings up that set of sizes.
// Run against the local server (node dev/server.mjs): node dev/tests/sizes.mjs
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const b = await browser();
const SHOTS = process.env.SHOTS;
try {
  const ctx = await context(b, SHOTS ? {deviceScaleFactor:2} : undefined), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`sizes-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Sizes Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});

  await P.getByRole('tab', {name:'Inventory'}).click();
  await P.getByRole('button', {name:'+ Receive item'}).click();
  const sheet = P.locator('.sheet');
  await sheet.getByLabel('Item name').fill('Kids Runner');
  await sheet.getByLabel(/^Category/).selectOption('sneakers');
  const cat = sheet.getByLabel(/^Size category/);
  const labels = () => sheet.locator('.sizegrid .szc span').allTextContents();
  const want = {
    td:['2C','3C','4C','5C','6C','7C','8C','9C','10C'],
    ps:['10.5C','11C','11.5C','12C','12.5C','13C','13.5C','1Y','1.5Y','2Y','2.5Y','3Y'],
    gs:['3.5Y','4Y','4.5Y','5Y','5.5Y','6Y','6.5Y','7Y'],
  };
  const adult = []; for (let x = 3.5; x <= 16; x += 0.5) adult.push(String(x));
  want.womens = adult; want.mens = adult;
  check(await cat.inputValue() === 'mens', "Men's is picked by default");
  for (const k of ['td','ps','gs','womens','mens']){
    await cat.selectOption(k);
    const got = await labels();
    check(JSON.stringify(got) === JSON.stringify(want[k]), k + ' shows ' + want[k][0] + ' to ' + want[k].at(-1) + ' (' + got.join(',') + ')');
  }

  // Save a toddler item with a few sizes.
  await cat.selectOption('td');
  const grid = sheet.locator('.sizegrid');
  await grid.locator('label', {hasText:/^4C$/}).locator('input').fill('2');
  await grid.locator('label', {hasText:/^7C$/}).locator('input').fill('3');
  check(await sheet.getByLabel('Quantity').inputValue() === '5', 'the quantity adds up the sizes');
  if (SHOTS) await P.screenshot({path:SHOTS + '/toddler-sizes.png'});
  await sheet.getByRole('button', {name:'Add to inventory'}).click();
  await P.locator('.sheet[aria-label="Added. Label it."]').waitFor({timeout:10000});
  await P.keyboard.press('Escape'); await P.locator('.sheet').waitFor({state:'detached', timeout:10000});
  const it = await P.evaluate(async () => { const db = await window.claude.use('db'); const s = await db.collection('items').get(); return s.docs.map(d => d.data()).find(x => x.name === 'Kids Runner'); });
  check(it && it.sizeType === 'td' && it.sizes['4C'] === 2 && it.sizes['7C'] === 3 && it.qty === 5, 'the item saves as Toddler with 4C x2 and 7C x3 (' + JSON.stringify(it && {t:it.sizeType, s:it.sizes, q:it.qty}) + ')');
  const card = await P.locator('body').textContent();
  check(card.includes('TD') && card.includes('Size 4C × 2'), 'the inventory card shows TD sizes');

  // Preschool sorts C before Y.
  await P.evaluate(async () => { const db = await window.claude.use('db'); const t = new Date().toISOString();
    await db.doc('items/ps1').set({sku:'SS-PS1', name:'Little Kid Low', category:'Sneakers', qty:3, cost:1, price:2, tiers:[], sizes:{'1Y':1,'12C':1,'2.5Y':1}, sizeType:'ps', createdAt:t}); });
  await P.locator('.szline', {hasText:'PS'}).first().waitFor({timeout:10000});
  const ps = await P.locator('.szline', {hasText:'PS'}).first().locator('.szchip:not(.tp)').allTextContents();
  check(JSON.stringify(ps) === JSON.stringify(['Size 12C × 1','Size 1Y × 1','Size 2.5Y × 1']), 'preschool sizes list C sizes before Y sizes (' + ps.join(', ') + ')');
} catch (e) { results.push('FAIL ' + e.message); }
await b.close();
console.log(results.join('\n'));
if (errs.length) console.log('Page errors:\n' + errs.join('\n'));
process.exit(results.some(r => r.startsWith('FAIL')) || errs.length ? 1 : 0);
