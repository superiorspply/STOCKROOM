// Items sold by the case (Units per case): the cart sells whole cases, invoices show cases, stock counts pieces.
// Run against the local server (node dev/server.mjs): node dev/tests/cases.mjs
import {browser, context, page, SITE} from './helpers.mjs';
import fs from 'node:fs';

const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const b = await browser();
const SHOTS = process.env.SHOTS;   // a folder: save screenshots of the cart and the invoice there
const shot = async (P, name) => { if (SHOTS) await P.screenshot({path:SHOTS + '/' + name + '.png'}); };
const sales = P => P.evaluate(async () => { const db = await window.claude.use('db'); const s = await db.collection('sales').get(); return s.docs.map(d => Object.assign({id:d.id}, d.data())); });
const item = (P, id) => P.evaluate(async id => { const db = await window.claude.use('db'); return (await db.doc('items/' + id).get()).data(); }, id);
try {
  const ctx = await context(b, SHOTS ? {deviceScaleFactor:2} : undefined), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`cases-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Cases Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});

  // 60 squishies in cases of 12, priced $3 a piece; no customer yet.
  await P.evaluate(async () => {
    const db = await window.claude.use('db'); const t = new Date().toISOString();
    await db.doc('items/sq').set({sku:'SQ-0001', name:'Squishy Butter', category:'Other products', qty:60, cost:1, price:3, priceMedium:null, priceLarge:null, tiers:[], caseQty:12, createdAt:t});
    await db.doc('customers/dom').set({name:'Dom', type:'', handle:'', createdAt:t});
  });
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});

  await P.getByRole('tab', {name:'Inventory'}).click();
  const add = P.locator('[data-cartid="sq"]').first();
  await add.click(); await add.click();
  await P.locator('#cartBar').click();
  const sheet = P.locator('.sheet');
  await sheet.locator('select').first().selectOption({label:'Dom'});
  check(await sheet.getByRole('button', {name:'By the case (12)'}).getAttribute('aria-pressed') === 'true', 'a case item goes in the cart by the case');
  check(await sheet.getByLabel('Cases').inputValue() === '2', 'tapping Add to cart twice adds 2 cases');
  check(await sheet.getByLabel('Price per case ($)').inputValue() === '36', 'the price shown is per case ($3 x 12)');
  check((await sheet.textContent()).includes('24 pieces'), 'the cart says how many pieces that is');
  await sheet.getByLabel('Price per case ($)').fill('35');
  await sheet.getByLabel('Cases').fill('3');
  check((await sheet.textContent()).includes('$105.00'), 'the line total is cases x price per case');
  await sheet.getByRole('button', {name:'By the case (12)'}).scrollIntoViewIfNeeded(); await shot(P, 'cart-cases');
  await sheet.getByRole('button', {name:'Create invoice'}).click();
  await P.getByRole('heading', {name:/^Invoice INV-0001/}).waitFor({timeout:10000});
  const inv = await P.locator('.sheet').textContent();
  check(inv.includes('3 cases × Squishy Butter') && inv.includes('36 pcs') && inv.includes('$35.00 per case') && inv.includes('$105.00'), 'the invoice shows 3 cases at $35 per case');
  await shot(P, 'invoice-cases');
  const s1 = (await sales(P)).find(s => s.invoiceNo === 'INV-0001');
  check(s1 && s1.qty === 36 && s1.perCase === 12 && s1.casePrice === 35 && s1.total === 105, 'the sale keeps 36 pieces, 12 per case, $35 per case, $105 (' + JSON.stringify(s1 && {q:s1.qty, p:s1.perCase, c:s1.casePrice, t:s1.total}) + ')');
  check((await item(P, 'sq')).qty === 24, 'stock goes down by 36 pieces');

  const [dl] = await Promise.all([P.waitForEvent('download'), P.getByRole('button', {name:'Save printable web page'}).click()]);
  const html = fs.readFileSync(await dl.path(), 'utf8');
  check(html.includes('3 cases<div class="k">36 pcs</div>') && html.includes('$35.00<div class="k">per case</div>'), 'the printed invoice shows cases and the price per case');

  const [pdf] = await Promise.all([P.waitForEvent('download'), P.getByRole('button', {name:'Save PDF to send'}).click()]);
  check(fs.readFileSync(await pdf.path()).subarray(0, 5).toString() === '%PDF-', 'the PDF invoice is made');
  const [slip] = await Promise.all([P.waitForEvent('download'), P.getByRole('button', {name:'Save packing slip'}).click()]);
  check(fs.readFileSync(await slip.path()).subarray(0, 5).toString() === '%PDF-', 'the packing slip is made');

  // Edit the invoice in cases: 3 -> 2 cases puts 12 pieces back.
  await P.locator('.sheet').getByRole('button', {name:'Edit items'}).click();
  await P.locator('.sheet').getByLabel('Cases (of 12)').fill('2');
  await P.locator('.sheet').getByRole('button', {name:'Save changes'}).click();
  await P.getByRole('heading', {name:/^Invoice INV-0001/}).waitFor({timeout:10000});
  await P.waitForTimeout(500);
  const s2 = (await sales(P)).find(s => s.id === s1.id);
  check(s2.qty === 24 && s2.total === 70 && (await item(P, 'sq')).qty === 36, 'editing to 2 cases keeps $35 a case and puts 12 pieces back (' + JSON.stringify({q:s2.qty, t:s2.total}) + ')');
  check((await P.locator('.sheet').textContent()).includes('2 cases × Squishy Butter'), 'the edited invoice shows 2 cases');
  await P.keyboard.press('Escape');

  // By the piece still works: 5 loose pieces at $3.
  await P.getByRole('tab', {name:'Inventory'}).click();
  await add.click();
  await P.locator('#cartBar').click();
  await sheet.locator('select').first().selectOption({label:'Dom'});
  await sheet.getByRole('button', {name:'By the piece'}).click();
  check(await sheet.getByLabel('Quantity').inputValue() === '12' && await sheet.getByLabel('Price each ($)').inputValue() === '3', 'switching to by the piece keeps 12 pieces at $3 each');
  await sheet.getByLabel('Quantity').fill('5');
  await sheet.getByRole('button', {name:'Create invoice'}).click();
  await P.getByRole('heading', {name:/^Invoice INV-0002/}).waitFor({timeout:10000});
  const s3 = (await sales(P)).find(s => s.invoiceNo === 'INV-0002');
  check(s3.qty === 5 && !s3.perCase && s3.total === 15 && (await P.locator('.sheet').textContent()).includes('5 × Squishy Butter'), 'a by-the-piece sale is in pieces');
} catch(e){
  results.push('FAIL test crashed: ' + (e && e.stack || e));
} finally {
  await b.close();
}
if (errs.length) results.push('FAIL page errors: ' + errs.join(' | ')); else results.push('PASS no page errors');
console.log(results.join('\n'));
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(failed + ' failed of ' + results.length);
process.exit(failed ? 1 : 0);
