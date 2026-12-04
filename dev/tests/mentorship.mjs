// The mentorship website (mentorship/): the home page loads cleanly on a phone and a desktop, the Apply
// buttons carry the chosen program, the three-step form checks each step, and a sent application arrives in
// Stockroom → Reports → Applications. Run against the local server (node dev/server.mjs):
//   node dev/tests/mentorship.mjs          (SHOTS=/some/dir also saves screenshots)
import {browser, context, page, SITE} from './helpers.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
const API = process.env.API || 'http://localhost:54321';
const enableTikTok = email => execFileSync('su', ['postgres', '-c', `psql -q -d ${process.env.DEV_DB || 'stockroom_dev'} -c "insert into public.tiktok_settings(company_id, enabled) select m.company_id, true from public.members m join auth.users u on u.id = m.user_id where u.email = '${email}' on conflict (company_id) do update set enabled = true"`]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../mentorship');
const SHOTS = process.env.SHOTS || '';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const TYPES = {'.html':'text/html', '.css':'text/css', '.js':'text/javascript', '.jpg':'image/jpeg', '.svg':'image/svg+xml', '.txt':'text/plain'};

// The site as a static host would serve it.
const srv = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const f = path.join(ROOT, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()){ res.writeHead(404, {'Content-Type':'text/html'}); res.end(fs.readFileSync(path.join(ROOT, '404.html'))); return; }
  res.writeHead(200, {'Content-Type':TYPES[path.extname(f)] || 'application/octet-stream'}); res.end(fs.readFileSync(f));
});
await new Promise(r => srv.listen(0, '127.0.0.1', r));
const MSITE = 'http://127.0.0.1:' + srv.address().port + '/';

const b = await browser();
try {
  // The owner turns on the website form in Stockroom.
  const ctx = await context(b, {viewport:{width:1280, height:900}}), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`site-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Superior'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  const key = 'superior-' + run;
  await P.evaluate(async k => (await window.claude.use('applications')).setForm(k, true), key);
  // The order map: connect the stand-in TikTok Shop (150 orders today in 8 cities), let the function add up
  // the days by area, and switch the map on from Reports -> Applications.
  await fetch(API + '/mock-tiktok/add-order', {method:'POST', body:JSON.stringify({reset:true})});
  enableTikTok(`site-${run}@shop.test`);
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  await P.getByRole('tab', {name:'Reports'}).click();
  await P.getByRole('button', {name:'TikTok Shop'}).click();
  await P.getByRole('button', {name:'Connect TikTok Shop'}).click();
  await P.getByText('Mock TikTok Shop').first().waitFor({timeout:15000});
  const left = await P.evaluate(async () => { const tt = await window.claude.use('tiktok'); let r; for (let i = 0; i < 10; i++){ r = await tt.city(30); if (!r.missing) break; } return r.missing; });
  check(left === 0, 'the TikTok job adds up the last 30 days');
  await P.getByRole('button', {name:'Applications', exact:true}).click();
  await P.getByRole('button', {name:'Show on website'}).click();
  await P.getByText(/shows 150 orders to 8 states/).waitFor({timeout:10000});
  check(true, 'the owner switches the order map on and sees what the website will show');
  const local = await P.evaluate(() => window.STOCKROOM_CONFIG);

  // Visitors get the site with its config pointed at the local server.
  const visit = async opts => {
    const c = await context(b, opts);
    await c.route('**/config.js', r => r.request().url().startsWith(MSITE) ? r.fulfill({contentType:'text/javascript',
      body:`window.SUPERIOR = ${JSON.stringify({supabaseUrl:local.supabaseUrl, supabaseAnonKey:local.supabaseAnonKey, formKey:key, bookingUrl:'https://cal.example.com/superior/strategy', announcement:'Now taking applications for Q1 2027.'})};`}) : r.continue());
    await c.route(/analytics\.tiktok|connect\.facebook|googletagmanager/, r => r.abort());
    return c;
  };

  // Desktop home page.
  const dctx = await visit({viewport:{width:1440, height:900}}), D = await page(dctx, errs);
  await D.goto(MSITE);
  await D.getByRole('heading', {level:1}).waitFor();
  check(/\$846K/.test(await D.getByRole('heading', {level:1}).textContent()), 'home page leads with the proof');
  check(await D.locator('#announce').isVisible(), 'the announcement bar shows the line from config.js');
  await D.waitForTimeout(2600);
  check(await D.locator('.chip.a b').textContent() === '$846,373', 'the hero number counts up to $846,373');
  const imgs = await D.evaluate(async () => { const all = [...document.images]; all.forEach(i => { i.loading = 'eager'; }); await Promise.all(all.map(i => Promise.race([i.decode().catch(() => null), new Promise(r => setTimeout(r, 8000))]))); return all.filter(i => !i.naturalWidth).map(i => i.src); });
  check(!imgs.length, 'every image loads' + (imgs.length ? ': ' + imgs.join(', ') : ''));
  if (SHOTS) await D.screenshot({path:path.join(SHOTS, 'home-desktop.png')});
  // The order map section.
  await D.locator('#map').scrollIntoViewIfNeeded();
  await D.locator('#globe canvas').waitFor({timeout:20000});
  check(await D.locator('#mOrders').textContent() === '150' && await D.locator('#mStates').textContent() === '8', 'the website map shows 150 orders to 8 states');
  check(await D.locator('#mTop li').count() === 5, 'the top states are listed');
  const pub = await D.evaluate(async () => { const c = window.SUPERIOR; const r = await fetch(c.supabaseUrl + '/rest/v1/rpc/public_order_map', {method:'POST', headers:{'Content-Type':'application/json', apikey:c.supabaseAnonKey, Authorization:'Bearer ' + c.supabaseAnonKey}, body:JSON.stringify({form_key:c.formKey})}); return r.text(); });
  check(!/Houston|Chicago|5770|recipient|name/.test(pub), 'the public data has no cities, order ids or names');
  await D.waitForTimeout(3500);
  if (SHOTS) await D.screenshot({path:path.join(SHOTS, 'map.png')});
  // Scroll the film to its middle and to the proof scene.
  const film = await D.evaluate(() => { const f = document.getElementById('build'); return {top:f.offsetTop, h:f.offsetHeight}; });
  await D.evaluate(y => window.scrollTo(0, y), film.top + (film.h - 900)*0.78); await D.waitForTimeout(500);
  check(await D.locator('#hStage').textContent() === 'Scale', 'the scroll film reaches the Scale chapter');
  if (SHOTS) await D.screenshot({path:path.join(SHOTS, 'film.png')});
  if (SHOTS){ await D.evaluate(() => document.getElementById('programs').scrollIntoView()); await D.waitForTimeout(1200); await D.screenshot({path:path.join(SHOTS, 'programs.png')}); }
  await D.evaluate(() => document.getElementById('programs').scrollIntoView()); await D.waitForTimeout(400);
  await D.locator('.tier.hot').getByRole('link', {name:/Apply/}).click();
  await D.waitForURL(/apply\.html\?program=Scale/);
  check(await D.locator('input[name=program][value=Scale]').isChecked(), 'the Scale Apply button opens the form with Scale chosen');

  // Step checks.
  await D.getByRole('button', {name:/Continue/}).first().click();
  check(/shop name/.test(await D.locator('.step.on .err').textContent()), 'step 1 asks for what is missing');
  await D.getByLabel('TikTok Shop name or TikTok handle').fill('@squishyhq');
  await D.getByText('$10,000 to $50,000').click();
  if (SHOTS) await D.screenshot({path:path.join(SHOTS, 'apply-desktop.png')});
  await D.locator('.step.on').getByRole('button', {name:/Continue/}).click();
  await D.locator('.step.on textarea').fill('Creators post once and stop. Not sure GMV Max pays after fees.');
  await D.reload();
  check(await D.locator('input[name=shop]').inputValue() === '@squishyhq' && (await D.locator('textarea').inputValue()).startsWith('Creators'), 'answers survive a refresh');
  await D.locator('.step.on').getByRole('button', {name:/Continue/}).click();
  await D.locator('.step.on').getByRole('button', {name:/Continue/}).click();
  await D.getByLabel('Full name').fill('Jordan Rivers');
  await D.getByLabel('Email').fill('not-an-email');
  await D.getByRole('button', {name:/Submit application/}).click();
  check(/valid email/.test(await D.locator('.step.on .err').textContent()), 'a bad email is caught before sending');
  await D.getByLabel('Email').fill('jordan@squishyhq.com');
  await D.getByLabel(/Phone/).fill('(555) 010-2030');
  await D.getByRole('button', {name:/Submit application/}).click();
  await D.locator('#done.on').waitFor({timeout:10000});
  check((await D.locator('#dName').textContent()) === 'Jordan', 'the thank-you screen greets them by first name');
  const book = await D.locator('#bookBtn').getAttribute('href');
  check(await D.locator('#bookBtn').isVisible() && book.includes('email=jordan%40squishyhq.com'), 'the booking link is offered, filled in with their details');
  if (SHOTS) await D.screenshot({path:path.join(SHOTS, 'apply-done.png')});

  // Phone: home page and a quick application from a TikTok bio link.
  const mctx = await visit({viewport:{width:390, height:844}, deviceScaleFactor:2, isMobile:true, hasTouch:true}), M = await page(mctx, errs);
  await M.goto(MSITE + '?utm_source=tiktok&utm_medium=bio');
  await M.getByRole('heading', {level:1}).waitFor(); await M.waitForTimeout(800);
  const wide = await M.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  check(wide <= 1, 'nothing runs off the side on a phone');
  if (SHOTS) await M.screenshot({path:path.join(SHOTS, 'home-phone.png')});
  await M.evaluate(() => window.scrollTo(0, 1400)); await M.waitForTimeout(700);
  check(await M.locator('#dock.on').isVisible(), 'the Apply dock appears on a phone once past the hero');
  await M.locator('#dock').getByRole('link').click();
  await M.waitForURL(/apply\.html/);
  await M.getByLabel('TikTok Shop name or TikTok handle').fill('@newbrand');
  await M.getByText('No TikTok Shop yet').click(); await M.getByText('Launch Program').click();
  await M.locator('.step.on').getByRole('button', {name:/Continue/}).click();
  await M.locator('.step.on textarea').fill('We have a product but have never sold on TikTok.');
  await M.locator('.step.on').getByRole('button', {name:/Continue/}).click();
  await M.getByLabel('Full name').fill('Sam Lee'); await M.getByLabel('Email').fill('sam@newbrand.co');
  if (SHOTS) await M.screenshot({path:path.join(SHOTS, 'apply-phone.png')});
  await M.getByRole('button', {name:/Submit application/}).click();
  await M.locator('#done.on').waitFor({timeout:10000});
  check(true, 'a phone visitor can apply');

  // Both arrive in Stockroom.
  await P.getByRole('tab', {name:'Reports'}).click();
  await P.getByRole('button', {name:'Applications', exact:true}).click();
  await P.getByRole('button', {name:'Refresh'}).click();
  await P.locator('.billrow', {hasText:'Jordan Rivers'}).waitFor({timeout:10000});
  const list = await P.evaluate(async () => (await window.claude.use('applications')).list());
  const j = list.find(a => a.name === 'Jordan Rivers'), s = list.find(a => a.name === 'Sam Lee');
  check(list.length === 2, 'both applications arrive in Stockroom');
  check(j && j.program === 'Scale' && j.sales === '$10,000 to $50,000' && j.shop === '@squishyhq' && j.phone === '(555) 010-2030' && /GMV Max/.test(j.goal), 'every answer arrives as typed');
  check(s && /utm_source=tiktok/.test(s.source) && s.program === 'Launch Program', 'the application notes it came from the TikTok bio link');
  if (SHOTS) await P.screenshot({path:path.join(SHOTS, 'stockroom-applications.png')});

  // A missing page.
  const r404 = await D.goto(MSITE + 'nope');
  check(r404.status() === 404 && /doesn't exist/.test(await D.locator('h1').textContent()), 'a missing page shows the 404 page');
  for (let i = errs.length - 1; i >= 0; i--) if (/\/nope /.test(errs[i]) || /http 404 GET http:\/\/127\.0\.0\.1:\d+\/nope/.test(errs[i])) errs.splice(i, 1);
} catch(e){
  results.push('FAIL test crashed: ' + (e && e.stack || e));
} finally {
  await b.close(); srv.close();
}
if (errs.length) results.push('FAIL page errors: ' + errs.join(' | ')); else results.push('PASS no page errors');
console.log(results.join('\n'));
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(failed + ' failed of ' + results.length);
process.exit(failed ? 1 : 0);
