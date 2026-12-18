// Card payments through Stripe, end to end against the stand-in Stripe (/mock-stripe-pay): the owner connects a key,
// an invoice gets its Pay by card link, a customer pays on pay.html, and the payment lands on the invoice (by the
// webhook, and with the webhook held back, by the return to pay.html). A previous balance is paid oldest first.
// Run against the local server (node dev/server.mjs): node dev/tests/payments.mjs
import {browser, context, page, SITE} from './helpers.mjs';

const API = SITE.replace(/:\d+\/$/, ':54321');
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const b = await browser();
let P;
const closeAll = async () => { for (let i = 0; i < 4 && await P.locator('.backdrop').count(); i++){ await P.keyboard.press('Escape'); await P.waitForTimeout(150); if (await P.locator('.backdrop').count()) await P.locator('.backdrop .icon-btn').first().click().catch(() => {}); } };
async function openInv(no){
  await closeAll();
  await P.getByRole('tab', {name:'Orders'}).click();
  await P.locator('.oline', {hasText:no}).click();
  await P.getByRole('button', {name:'Invoice', exact:true}).click();
  await P.getByRole('heading', {name:new RegExp('^Invoice ' + no)}).waitFor({timeout:10000});
}
const meta = k => P.evaluate(async k => { const db = await window.claude.use('db'); const d = await db.doc('invoices/' + k).get(); return d.exists ? d.data() : {}; }, k);
try {
  const ctx = await context(b, {viewport:{width:1280, height:900}}); P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`pay-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Card Pay Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), at = d => new Date(Date.now() - d * 864e5).toISOString();
    await db.doc('customers/c1').set({name:'Jamie Rivera', phone:'9085550142', email:'jamie@shop.test', createdAt:at(30)});
    await db.doc('sales/s0').set({itemId:'x', sku:'SS-1', name:'Widget', qty:2, unitPrice:5, unitCost:1, total:10, customerId:'c1', customerName:'Jamie Rivera', invoiceNo:'INV-0001', at:at(20)});
    await db.doc('sales/s1').set({itemId:'x', sku:'SS-1', name:'Widget', qty:4, unitPrice:5, unitCost:1, total:20, customerId:'c1', customerName:'Jamie Rivera', invoiceNo:'INV-0002', at:at(2)});
    await db.doc('sales/s2').set({itemId:'y', sku:'SS-2', name:'Gadget', qty:2, unitPrice:10, unitCost:2, total:20, customerId:'c1', customerName:'Jamie Rivera', invoiceNo:'INV-0002', at:at(2)});
    await db.doc('invoices/INV-0002').set({shipping:7.5});
  });
  await P.waitForTimeout(800);

  // Connect Stripe from the invoice.
  await openInv('INV-0002');
  await P.getByRole('button', {name:'Take card payments with Stripe'}).first().click();
  await P.getByLabel('Stripe secret key').fill('pk_live_nope');
  await P.getByRole('button', {name:'Connect Stripe'}).click();
  await P.getByText(/doesn't look like a Stripe secret key/).waitFor({timeout:5000}); check(true, 'a publishable key is refused');
  await P.getByLabel('Stripe secret key').fill('sk_test_wrong1234567890');
  await P.getByRole('button', {name:'Connect Stripe'}).click();
  await P.getByText(/Stripe did not accept that key/).waitFor({timeout:10000}); check(true, 'a key Stripe rejects is refused');
  await P.getByLabel('Stripe secret key').fill('sk_test_good1234567890');
  await P.getByRole('button', {name:'Connect Stripe'}).click();
  await P.getByText('Card payments are on').first().waitFor({timeout:10000});
  const mock = async () => (await fetch(API + '/mock-stripe-pay/calls')).json();
  let m = await mock();
  const hook = m.hooks[m.hooks.length - 1];
  check(hook.url.includes('/functions/v1/pay?company=') && hook.events.includes('checkout.session.completed'), 'connecting makes the Stripe webhook');
  const st = await P.evaluate(async () => (await window.claude.use('payments')).status());
  check(st.connected && st.account === 'Mock Shop Payments' && !st.live, 'the app sees the connected Stripe account (test mode)');
  const leak = await P.evaluate(async () => { const c = window.STOCKROOM_CONFIG; const sb = window.supabase.createClient(c.supabaseUrl, c.supabaseAnonKey); return (await sb.from('pay_accounts').select('*')).data; });
  check(!(leak || []).length, 'the browser cannot read the Stripe key');

  // The invoice gets its own Pay by card link.
  await P.waitForTimeout(1200);
  await openInv('INV-0002');
  const link = await P.locator('.sheet').getByRole('link', {name:'Open link'}).getAttribute('href', {timeout:10000});
  check(/\/pay\.html\?t=p[0-9a-f]{48}$/.test(link), 'the invoice gets a Pay by card link: ' + link);
  await P.locator('.sheet').getByRole('button', {name:'Text payment link'}).click();
  await P.getByRole('heading', {name:'Payment reminder'}).waitFor({timeout:5000});
  const remind = await P.locator('.sheet textarea').last().inputValue();
  check(remind.includes('Pay here: ' + link), 'the payment reminder text carries the link');

  // A customer pays it (the webhook records it).
  const cctx = await context(b), C = await page(cctx, errs);
  await C.goto(link);
  await C.getByText('$47.50').first().waitFor({timeout:10000});
  check(await C.locator('.co', {hasText:'Card Pay Co'}).isVisible(), 'the pay page shows the company and what is owed');
  await C.getByRole('button', {name:'Pay $47.50 by card'}).click();
  await C.getByText('Payment received. Thank you!').waitFor({timeout:15000});
  check(C.url().includes('&s=cs_test_'), 'Stripe sends the customer back to the pay page');
  m = await mock();
  const ses = m.sessions[m.sessions.length - 1];
  check(ses.amount_total === 4750 && /Invoice INV-0002/.test(ses.name), 'Checkout charges $47.50 for INV-0002');
  await P.waitForTimeout(1500);
  const paid = await meta('INV-0002'), pays = paid.payments || [];
  check(paid.paid === true && pays.length === 1 && pays[0].method === 'Card (Stripe)' && pays[0].amount === 47.5, 'the invoice is marked paid by card in Stockroom');
  await C.reload(); await C.getByText(/Payment received|This invoice is paid/).waitFor({timeout:10000});
  await C.goto(link); await C.getByText('This invoice is paid.').waitFor({timeout:10000}); check(true, 'opening the link again says it is paid');

  // A forged webhook is refused.
  const cid = hook.url.split('company=')[1];
  const forged = await fetch(API + '/functions/v1/pay?company=' + cid, {method:'POST', headers:{'stripe-signature':'t=' + Math.floor(Date.now() / 1000) + ',v1=00ff', 'content-type':'application/json'},
    body:JSON.stringify({type:'checkout.session.completed', data:{object:{id:ses.id, object:'checkout.session', payment_status:'paid', amount_total:999999}}})});
  check(forged.status === 400, 'a webhook without Stripe\'s signature is refused');

  // A new invoice that carries the earlier balance; the webhook is held back, so the return to pay.html records it.
  await P.evaluate(async () => {
    const db = await window.claude.use('db');
    await db.doc('sales/s3').set({itemId:'x', sku:'SS-1', name:'Widget', qty:1, unitPrice:5, unitCost:1, total:5, customerId:'c1', customerName:'Jamie Rivera', invoiceNo:'INV-0003', at:new Date().toISOString()});
    await db.doc('invoices/INV-0003').set({carry:true});
  });
  await P.waitForTimeout(800);
  await openInv('INV-0003');
  const link3 = await P.locator('.sheet').getByRole('link', {name:'Open link'}).getAttribute('href', {timeout:10000});
  await fetch(API + '/mock-stripe-pay/late', {method:'POST', body:JSON.stringify({on:true})});
  await C.goto(link3);
  await C.getByText('Earlier balance INV-0001').waitFor({timeout:10000});
  await C.getByRole('button', {name:'Pay $15.00 by card'}).click();
  await C.getByText('Payment received. Thank you!').waitFor({timeout:15000});
  check(true, 'with no webhook, coming back from Stripe records the payment');
  await P.waitForTimeout(1500);
  const both = [await meta('INV-0001'), await meta('INV-0003')].map(m => ({paid:m.paid, pays:m.payments || []}));
  check(both.every(x => x.paid === true) && both[0].pays[0].amount === 10 && /paid with INV-0003/.test(both[0].pays[0].note) && both[1].pays[0].amount === 5, 'the earlier balance is paid first, then the new invoice');
  await fetch(API + '/mock-stripe-pay/late', {method:'POST', body:JSON.stringify({on:false})});

  // Turning it off removes the webhook and the links.
  await openInv('INV-0003');
  await P.locator('.sheet').getByText('Your business details on invoices').click();
  await P.getByRole('button', {name:'Card payments (Stripe): on'}).click();
  await P.getByRole('button', {name:'Turn off card payments'}).click();
  await P.locator('.sheet').getByRole('button', {name:'Turn off'}).last().click();
  await P.waitForTimeout(1500);
  m = await mock();
  check(m.hooks.find(x => x.id === hook.id).deleted && !(await P.evaluate(async () => (await window.claude.use('payments')).status())).connected, 'turning card payments off removes the Stripe webhook');
} catch(e){ results.push('FAIL ' + (e.message || e).toString().split('\n')[0]); }
await b.close();
for (const r of results) console.log(r);
for (const e of errs) console.log('  ' + e);
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(`${failed} failed of ${results.length}`);
process.exit(failed ? 1 : 0);
