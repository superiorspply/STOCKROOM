// Applications: an owner turns on the website form, a signed-out visitor applies the way the public website
// does, and the owner sees it in Reports → Applications, marks it and writes a note.
// Run against the local server (node dev/server.mjs): node dev/tests/applications.mjs
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36), key = 'apply-' + run;
const b = await browser();
// What the website sends: the same call the mentorship site's form makes, with only the public key.
const apply = (P, body) => P.evaluate(async body => {
  const c = window.STOCKROOM_CONFIG;
  const r = await fetch(c.supabaseUrl + '/rest/v1/rpc/submit_application', {method:'POST',
    headers:{'Content-Type':'application/json', apikey:c.supabaseAnonKey, Authorization:'Bearer ' + c.supabaseAnonKey}, body:JSON.stringify(body)});
  return {status:r.status, body:await r.json().catch(() => null)};
}, body);
try {
  const ctx = await context(b, {viewport:{width:1280, height:900}}), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`apps-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Apps Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});

  await P.getByRole('tab', {name:'Reports'}).click();
  await P.getByRole('button', {name:'Applications', exact:true}).click();
  await P.getByText('No applications yet').waitFor({timeout:10000});
  check(true, 'Reports has an Applications page, empty at first');

  // A visitor on the website before the form is on.
  const vctx = await context(b), V = await page(vctx, []);
  await V.goto(SITE);
  const closed = await apply(V, {form_key:key, name:'Early', email:'early@shop.com'});
  check(closed.status >= 400 && /closed/i.test(JSON.stringify(closed.body)), 'applications are refused until the form is on');

  await P.getByLabel('Form name').fill(key);
  await P.getByRole('button', {name:'Turn on website applications'}).click();
  await P.getByText('Website form: ' + key).waitFor({timeout:10000});
  check(true, 'owner turns on the website form');

  const ok = await apply(V, {form_key:key, name:'Jo Seller', email:'jo@shop.com', phone:'555 0100', shop:'@joshop', sales:'$10,000 to $50,000', program:'Scale', goal:'Creators are not posting.', website:'', source:'mentorship site'});
  check(ok.status === 200 && ok.body === true, 'a signed-out visitor can apply');
  const bot = await apply(V, {form_key:key, name:'Bot', email:'bot@spam.com', website:'http://spam'});
  check(bot.status === 200, 'a bot is answered like anyone else');
  const bad = await apply(V, {form_key:key, name:'Al', email:'nope'});
  check(bad.status >= 400 && /valid email/i.test(JSON.stringify(bad.body)), 'a bad email gets a plain message');
  const peek = await V.evaluate(async () => {
    const c = window.STOCKROOM_CONFIG;
    const r = await fetch(c.supabaseUrl + '/rest/v1/applications?select=*', {headers:{apikey:c.supabaseAnonKey, Authorization:'Bearer ' + c.supabaseAnonKey}});
    return {status:r.status, body:await r.json().catch(() => null)};
  });
  check(peek.status >= 400 || (Array.isArray(peek.body) && peek.body.length === 0), 'a visitor cannot read applications');

  await P.getByRole('button', {name:'Refresh'}).click();
  const row = P.locator('.billrow', {hasText:'Jo Seller'});
  await row.waitFor({timeout:10000});
  check(await P.locator('.billrow').count() === 1, 'the application shows up once (the bot is dropped)');
  check(await P.locator('.stat', {hasText:'new, not contacted'}).locator('b').textContent() === '1', 'it counts as new');

  await row.click();
  await P.getByRole('link', {name:'jo@shop.com'}).waitFor({timeout:5000});
  check(await P.getByText('Creators are not posting.').isVisible(), 'the application opens with the answer');
  await P.locator('.sheet').getByRole('button', {name:'Call booked'}).click();
  await P.getByText('Marked call booked').waitFor({timeout:5000});
  await P.locator('.sheet textarea').fill('Call Tuesday 2pm');
  await P.getByText('Note saved').waitFor({timeout:5000});
  if (process.env.SHOT) await P.screenshot({path:process.env.SHOT});
  await P.locator('.sheet').getByRole('button', {name:'Close'}).click();
  await P.locator('.billrow', {hasText:'Call booked'}).waitFor({timeout:5000});
  const saved = await P.evaluate(async () => (await (await window.claude.use('applications')).list())[0]);
  check(saved.status === 'booked' && saved.note === 'Call Tuesday 2pm', 'status and note are saved');

  await P.getByRole('button', {name:'Switch off'}).click();
  await P.getByRole('button', {name:'Switch on'}).waitFor({timeout:5000});
  const off = await apply(V, {form_key:key, name:'Late', email:'late@shop.com'});
  check(off.status >= 400, 'switching the form off stops applications');

  // Delete.
  await P.locator('.billrow').first().click();
  await P.locator('.sheet').getByRole('button', {name:'Delete'}).click();
  await P.locator('.sheet').getByRole('button', {name:'Delete'}).click();
  await P.getByText('No applications yet').waitFor({timeout:10000});
  check(true, 'an application can be deleted');
  await P.waitForTimeout(400);
  // The expected refusals above are logged by the page as failed requests; they are not page errors.
  for (let i = errs.length - 1; i >= 0; i--) if (/submit_application|rest\/v1\/applications/.test(errs[i]) && errs[i].startsWith('http')) errs.splice(i, 1);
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
