// The joke "pay your bill" screen: only for the Superiorspply company, can't be closed
// with the × or Escape, goes away for good after 5 taps on the amount or ?paid=1.
// Run against the local server (node dev/server.mjs): node dev/tests/prank.mjs
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const SHOTS = process.env.SHOTS, PAY = process.env.PRANK_PAY || 'Send it by Zelle to: TEST PERSON';
const b = await browser();
async function signUp(P, who, company){
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`${who}-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill(company); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
}
try {
  // Another company never sees it.
  const c1 = await context(b), P1 = await page(c1, errs);
  await signUp(P1, 'other', 'Other Shop');
  await P1.waitForTimeout(2500);
  check(await P1.locator('#prankBill').count() === 0, 'another company sees no bill');
  await c1.close();

  const ctx = await context(b, SHOTS ? {deviceScaleFactor:2, viewport:{width:1280, height:800}} : undefined), P = await page(ctx, errs);
  await signUp(P, 'sup', 'Superiorspply');
  await P.evaluate(async pay => { const db = await window.claude.use('db'); await db.doc('settings/prank').set({pay}); }, PAY);
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  const bill = P.locator('#prankBill');
  await bill.waitFor({timeout:5000});
  check(true, 'Superiorspply sees the bill');
  await bill.locator('.pb-zelle').waitFor({timeout:5000});
  check((await bill.locator('.pb-zelle').textContent()) === PAY, 'the pay line comes from settings/prank');
  check(await bill.locator('input, form, a').count() === 0, 'the bill has no inputs, forms or links');
  if (SHOTS) await P.screenshot({path:SHOTS + '/prank-desktop.png'});
  await bill.locator('.pb-x').click();
  await P.keyboard.press('Escape');
  await P.waitForTimeout(300);
  check(await bill.count() === 1, 'the × and Escape do not close it');
  check(((await bill.locator('.pb-msg').textContent()) || '').length > 0, 'the × answers with a joke');
  for (let i = 0; i < 5; i++) await bill.locator('.pb-amt').click();
  await bill.getByText('Gotcha').waitFor({timeout:3000});
  check(true, '5 taps on the amount shows Gotcha');
  await bill.waitFor({state:'detached', timeout:5000});
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000}); await P.waitForTimeout(2500);
  check(await P.locator('#prankBill').count() === 0, 'it stays gone after a reload');
  await P.goto(SITE + '?prank=1'); await P.locator('#prankBill').waitFor({timeout:10000});
  check(true, '?prank=1 brings it back');
  await P.goto(SITE + '?paid=1'); await P.locator('#status.live').waitFor({timeout:10000}); await P.waitForTimeout(2500);
  check(await P.locator('#prankBill').count() === 0, '?paid=1 turns it off');

  if (SHOTS){
    const m = await context(b, {viewport:{width:390, height:844}, deviceScaleFactor:2, isMobile:true, hasTouch:true}), PM = await page(m, errs);
    await PM.goto(SITE + '?prank=1');
    await PM.getByRole('tab', {name:'Sign in'}).click().catch(()=>{});
    await PM.getByLabel('Email').fill(`sup-${run}@shop.test`); await PM.getByLabel('Password').fill('correct-horse-9');
    await PM.getByRole('button', {name:'Sign in'}).last().click();
    await PM.locator('#prankBill .pb-zelle').waitFor({timeout:15000});
    await PM.screenshot({path:SHOTS + '/prank-phone.png'});
  }
} catch(e){ results.push('FAIL ' + e.message); }
await b.close();
console.log(results.join('\n'));
if (errs.length) console.log('page errors:\n' + errs.join('\n'));
process.exit(results.some(r => r.startsWith('FAIL')) || errs.length ? 1 : 0);
