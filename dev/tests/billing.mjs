// Billing: with sign-ups not free, a new company sees the $100/month paywall, subscribes through Stripe (no free trial)
// Checkout (the stand-in at /mock-stripe), and gets in; a cancelled subscription locks it again; a failed payment
// shows the warning bar. Run against the local server (node dev/server.mjs): node dev/tests/billing.mjs
import {execFileSync} from 'node:child_process';
import {browser, context, page, SITE} from './helpers.mjs';
const psql = sql => execFileSync('su', ['postgres', '-c', `psql -q -tA -d ${process.env.DEV_DB || 'stockroom_dev'} -c "${sql}"`]).toString().trim();

const API = 'http://localhost:54321';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36), email = `billing-${run}@shop.test`;
const subOf = () => psql(`select b.stripe_subscription from public.billing b join public.members m on m.company_id = b.company_id join auth.users u on u.id = m.user_id where u.email = '${email}'`);
const setSub = (status) => fetch(API + '/mock-stripe/set', {method:'POST', body:JSON.stringify({sub:subOf(), status})});
psql('update public.billing_config set new_companies_free = false');
const b = await browser();
try {
  const ctx = await context(b), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(email); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Paywall Co'); await P.getByRole('button', {name:'Create company'}).click();

  const gateEl = P.locator('#gate');
  await gateEl.getByText('Start using Stockroom').waitFor({timeout:10000});
  check(await gateEl.getByText('$100 / month').isVisible(), 'a new company sees the $100/month paywall');
  check(await P.locator('#status.live').count() === 0, 'the app does not open before paying');
  // (The database's own refusal is checked in supabase/tests/security_test.sql.)

  await gateEl.getByRole('button', {name:'Subscribe for $100 a month'}).click();
  await P.locator('#status.live').waitFor({timeout:15000});
  check(true, 'Checkout brings the owner back into the app');
  const calls = await (await fetch(API + '/mock-stripe/calls')).json();
  const co = calls.find(c => c.path === '/v1/checkout/sessions');
  check(co && co.params['line_items[0][price_data][unit_amount]'] === '10000' && co.params['line_items[0][price_data][recurring][interval]'] === 'month', 'Checkout charges $100 a month');
  check(co && !('subscription_data[trial_period_days]' in co.params), 'Checkout has no free trial');
  check(!new URL(P.url()).searchParams.has('billing'), 'the ?billing mark is cleared from the address');
  await P.locator('#acctBtn').click();
  await P.locator('.sheet').getByText(/Renews|\$100\/month/).waitFor({timeout:5000});
  check(await P.locator('.sheet').getByRole('button', {name:'Manage billing'}).isVisible(), 'the Account sheet shows the subscription and Manage billing');

  await setSub('canceled');
  await P.reload();
  await gateEl.getByText('Your Stockroom subscription has ended').waitFor({timeout:10000});
  check(await gateEl.getByRole('button', {name:'Subscribe for $100 a month'}).isVisible(), 'a cancelled company is locked again');

  await fetch(API + '/mock-stripe/late');   // Stripe's webhook arrives late: the app asks Stripe itself
  await gateEl.getByRole('button', {name:'Subscribe for $100 a month'}).click();
  await P.locator('#status.live').waitFor({timeout:20000});
  check(true, 'subscribing again opens the app even before the webhook arrives');
  const co2 = (await (await fetch(API + '/mock-stripe/calls')).json()).filter(c => c.path === '/v1/checkout/sessions').pop();
  check(!('subscription_data[trial_period_days]' in co2.params), 'subscribing again has no free trial either');

  await setSub('past_due');
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  check(await P.locator('#billBar').getByText(/payment didn.t go through/).isVisible(), 'a failed payment shows the warning bar but keeps the app open');
  if (process.env.SHOT) await P.screenshot({path:process.env.SHOT});
} catch(e){
  results.push('FAIL test crashed: ' + (e && e.stack || e));
} finally {
  await b.close();
  psql('update public.billing_config set new_companies_free = true');
}
if (errs.length) results.push('FAIL page errors: ' + errs.join(' | ')); else results.push('PASS no page errors');
console.log(results.join('\n'));
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(failed + ' failed of ' + results.length);
process.exit(failed ? 1 : 0);
