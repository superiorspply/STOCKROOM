// StockX: save the app keys, connect through the stand-in StockX sign-in, look up a price on the shoe box
// scan, refresh an expired token on its own, and disconnect.
// Run against the local server (node dev/server.mjs): node dev/tests/stockx.mjs
import {browser, context, page, SITE} from './helpers.mjs';

const API = 'http://localhost:54321';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const b = await browser();
try {
  const ctx = await context(b), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`stockx-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('StockX Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});

  const sheet = P.locator('.sheet').last();
  await P.locator('#exportBtn').click();
  await P.getByRole('button', {name:'StockX settings'}).click();
  await sheet.getByText('Not set up yet').waitFor({timeout:10000});
  check(await sheet.getByRole('button', {name:'Connect StockX'}).isDisabled(), 'Connect StockX waits until the keys are saved');
  check((await sheet.textContent()).includes(new URL(SITE).origin + '/'), 'the settings show the callback URL to use');
  await sheet.getByLabel('Client ID').fill('sx-client');
  await sheet.getByLabel('Client Secret').fill('sx-secret');
  await sheet.getByLabel('API key').fill('sx-api-key');
  await sheet.getByRole('button', {name:'Save keys'}).click();
  await sheet.getByText('Keys saved. Next: Connect StockX').waitFor({timeout:10000});
  check(await sheet.getByLabel('Client Secret').inputValue() === '', 'saved keys are not shown again');

  await sheet.getByRole('button', {name:'Connect StockX'}).click();
  // The stand-in StockX sends the browser straight back to the site with ?code=…&state=…
  await P.locator('.sheet').last().getByText('StockX is connected').waitFor({timeout:15000});
  check(true, 'connecting through StockX comes back connected');
  check(!/code=|state=/.test(P.url()), 'the code from StockX is removed from the address bar');
  const calls = await (await fetch(API + '/mock-stockx/calls')).json();
  const auth = calls.find(c => c.authorize);
  check(auth && auth.authorize.audience === 'gateway.stockx.com' && auth.authorize.scope === 'offline_access openid' && auth.authorize.client_id === 'sx-client',
    'the sign-in link asks StockX for the right audience and scope');
  await P.locator('.sheet').last().getByRole('button', {name:'Close', exact:true}).locator('visible=true').filter({hasText:'Close'}).click();

  // Price lookup on the shoe box scan.
  await P.getByRole('tab', {name:'Inventory'}).click();
  await P.locator('#fab').click();
  await P.getByRole('button', {name:'Scan a shoe box instead'}).click();
  const scan = P.locator('.sheet').last();
  await scan.getByLabel('Style code').fill('DD1391-100');
  await scan.getByLabel('Shoe type').selectOption('mens');
  await scan.getByLabel('US size').selectOption('10');
  await scan.getByRole('button', {name:'Check StockX price'}).click();
  await scan.getByText(/Lowest ask/).waitFor({timeout:15000});
  const hit = await scan.textContent();
  check(hit.includes('Nike Dunk Low Retro White Black Panda') && hit.includes('Lowest ask $118.00') && hit.includes('Highest bid $101.00'), 'the scan shows StockX\'s lowest ask and highest bid (' + hit.slice(hit.indexOf('Nike'), hit.indexOf('Nike') + 120) + ')');

  // An expired access token is refreshed on its own.
  await fetch(API + '/mock-stockx/expire', {method:'POST'});
  await scan.getByLabel('Style code').fill('DD1391-100');
  await scan.getByRole('button', {name:'Check StockX price'}).click();
  await scan.getByText(/Lowest ask \$118/).waitFor({timeout:15000});
  const calls2 = await (await fetch(API + '/mock-stockx/calls')).json();
  check(calls2.some(c => c.token === 'refresh_token'), 'an expired StockX sign-in is refreshed without asking');

  await scan.getByLabel('Style code').fill('NOPE-000');
  await scan.getByRole('button', {name:'Check StockX price'}).click();
  await scan.getByText('StockX found no shoe with that style code.').waitFor({timeout:15000});
  check(true, 'an unknown style code says so');

  // Calls outside the read-only catalog are refused.
  const bad = await P.evaluate(async () => { try { await (await window.claude.use('stockx')).get('/v2/selling/orders'); return 'allowed'; } catch(e){ return e.message; } });
  check(/not allowed/.test(bad), 'only catalog lookups can be made through Stockroom (' + bad + ')');

  await P.locator('.sheet').last().getByRole('button', {name:'Cancel'}).click();
  await P.locator('#exportBtn').click();
  await P.getByRole('button', {name:'StockX settings'}).click();
  await P.locator('.sheet').last().getByRole('button', {name:'Disconnect'}).click();
  await P.locator('.sheet').last().getByText('Keys saved. Next: Connect StockX').waitFor({timeout:10000});
  check(true, 'disconnecting keeps the keys and asks to connect again');

  const real = errs.filter(e => !/http 400 .*stockx/.test(e));
  check(real.length === 0, 'no page errors' + (real.length ? ': ' + real.join(' | ') : ''));
} catch(e){
  results.push('FAIL ' + (e.stack || e.message)); if (errs.length) results.push('  errors: ' + errs.join(' | '));
} finally { await b.close(); }
console.log(results.join('\n'));
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(failed + ' failed of ' + results.length);
process.exit(failed ? 1 : 0);
