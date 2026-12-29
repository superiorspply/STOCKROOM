// Phone calls: connect the number, call a customer, answer a call, voicemail, link an unknown number, notes, and what
// staff on a phone see. Twilio is the dev server's stand-in (/mock-twilio) and the browser phone is a small fake of
// Twilio's Voice SDK. Run against the local server (node dev/server.mjs): node dev/tests/calls.mjs
// SHOTS=/some/folder also saves screenshots there.
import {execFileSync} from 'node:child_process';
import {browser, context, page, goTab, SITE} from './helpers.mjs';

const API = 'http://localhost:54321', FN = API + '/functions/v1/calls', SHOTS = process.env.SHOTS || '';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const mock = async (p, body) => (await fetch(API + '/mock-twilio' + p, body ? {method:'POST', body:JSON.stringify(body)} : {})).json();
const hook = (q, params, forge) => mock('/hook', {url:FN + '?hook=' + q, params, forge});
const sql = q => execFileSync('su', ['postgres', '-c', `psql -qtA -d ${process.env.DEV_DB || 'stockroom_dev'}`], {input:q}).toString().trim();

const FAKE_SDK = `(()=>{
  class Emitter { constructor(){ this.h = {}; } on(e, f){ (this.h[e] = this.h[e] || []).push(f); return this; } emit(e, ...a){ (this.h[e] || []).forEach(f=>f(...a)); } }
  class Call extends Emitter {
    constructor(from, id){ super(); this.parameters = {From:from}; this.customParameters = new Map(id ? [['callId', id]] : []); this.m = false; this.digits = ''; }
    accept(){ this.emit('accept', this); } ignore(){ this.ignored = true; } reject(){ this.emit('reject'); } disconnect(){ this.emit('disconnect', this); }
    mute(v){ this.m = v; } isMuted(){ return this.m; } sendDigits(d){ this.digits += d; }
  }
  class Device extends Emitter {
    constructor(t){ super(); this.t = t; this.state = 'unregistered'; window.__dev = this; window.__devs = (window.__devs || 0) + 1; }
    static get audioContext(){ return window.__audio = window.__audio || {state:'suspended', async resume(){ this.state = 'running'; }}; }
    async register(){ this.state = 'registered'; this.emit('registered'); } destroy(){ this.state = 'destroyed'; if (window.__dev===this) window.__dev = null; } updateToken(t){ this.t = t; }
    async connect(o){ const r = await (await fetch('${API}/mock-twilio/connect', {method:'POST', body:JSON.stringify({token:this.t, params:o.params})})).json(); const c = new Call(''); window.__call = c; window.__out = r; return c; }
    ring(from, id){ const c = new Call(from, id); window.__call = c; this.emit('incoming', c); }
  }
  window.Twilio = {Device};
})();`;

const b = await browser();
try {
  const mk = async opts => { const c = await context(b, Object.assign({deviceScaleFactor:SHOTS ? 2 : 1}, opts)); await c.route('https://cdn.jsdelivr.net/npm/@twilio/voice-sdk@*/dist/twilio.min.js', r => r.fulfill({body:FAKE_SDK, contentType:'text/javascript'})); return c; };
  const signUp = async (P, email) => {
    await P.getByRole('tab', {name:'Create account'}).click();
    await P.getByLabel('Email').fill(email); await P.getByLabel('Password').fill('correct-horse-9');
    await P.getByRole('button', {name:'Create account'}).last().click();
  };
  const ctx = await mk({viewport:{width:1280, height:900}}), P = await page(ctx, errs); P.setDefaultTimeout(8000);
  const shot = async (Q, n) => { if (SHOTS) await Q.evaluate(() => { document.getElementById('toast').hidden = true; }); if (SHOTS) await Q.screenshot({path:SHOTS + '/' + n + '.png'}); };
  await P.goto(SITE); await signUp(P, `calls-${run}@shop.test`);
  await P.getByLabel('Company name').fill('Calls Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), now = new Date().toISOString();
    await db.doc('customers/dana').set({name:'Dana Ruiz', type:'wholesale', handle:'', phone:'(908) 555-7142', email:'', addresses:[], createdAt:now});
    await db.doc('customers/lee').set({name:'Lee Park', type:'', handle:'', phone:'', email:'', addresses:[], createdAt:now});
    await db.doc('sales/s1').set({itemId:'', sku:'CUSTOM', name:'Squishy box', qty:2, size:'', sizeType:'', unitPrice:40, unitCost:10, total:80, customerId:'dana', customerName:'Dana Ruiz', invoiceNo:'INV-0001', note:'', custom:true, at:now});
  });
  check(await P.locator('.tabs [data-tab="calls"]').isHidden(), 'Calls is hidden until calling is switched on');
  const cid = await P.evaluate(() => localStorage.getItem('stockroom_company')) || sql(`select id from public.companies where name = 'Calls Test Co' order by created_at desc limit 1`);
  sql(`delete from public.call_settings; select public.support_set_calls('${cid}', true, '+18625550100')`);
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  const sheet = P.locator('.sheet').last(), box = P.locator('#phoneBox');

  // Connect the number. (The texting test may have run before, so only what is asked from here on counts.)
  const before = (await mock('/state')).log.length;
  await P.locator('.tabs [data-tab="calls"]').waitFor();
  await goTab(P, /^Calls/);
  const C0 = await mk({storageState:await ctx.storageState(), viewport:{width:1280, height:900}}), early = await page(C0, errs); early.setDefaultTimeout(8000);
  await early.goto(SITE); await early.locator('#status.live').waitFor({timeout:10000}); await early.locator('.tabs [data-tab="calls"]').waitFor();
  await P.getByRole('button', {name:'Set up calling'}).click();
  await sheet.getByRole('button', {name:'Connect the number', exact:true}).click();
  await sheet.getByText('(862) 555-0100 rings in Stockroom').waitFor({timeout:15000});
  const st = await mock('/state');
  check(st.number.voice_url === FN + '?hook=in' && st.number.status_callback === FN + '?hook=end' && st.app.VoiceUrl === FN + '?hook=out', 'the number and the app point at Stockroom');
  check(st.number.sms_url === 'https://texts.example/inbox' && !st.log.slice(before).some(l => Object.keys(l.form).some(k => /sms|message/i.test(k))), 'texting settings are never touched');
  await early.evaluate(() => window.dispatchEvent(new Event('online')));
  await early.waitForFunction(() => window.__dev && window.__dev.state === 'registered', null, {timeout:8000});
  check(true, 'a screen opened before the number was connected starts ringing without a reload');
  await C0.close();
  await sheet.getByRole('button', {name:'Close'}).click();
  await P.locator('#phoneState').getByText('Ready').waitFor({timeout:8000});
  check(true, 'the phone is ready');

  // Call out from the customer's page; the first call asks for a name.
  await goTab(P, 'Customers');
  await P.locator('.row', {hasText:'Dana Ruiz'}).locator('.r1').click();
  await P.getByRole('button', {name:'Call', exact:true}).click();
  await sheet.getByLabel('Your name').fill('Mike'); await sheet.getByRole('button', {name:'Save'}).click();
  await box.getByText('Calling…').waitFor({timeout:8000});
  await P.waitForFunction(() => window.__out);
  const out = await P.evaluate(() => window.__out);
  check(/callerId="\+18625550100"/.test(out.body) && />\+19085557142<\/Number>/.test(out.body), 'the customer is called from the company number');
  await hook('leg', {ParentCallSid:out.sid, CallStatus:'in-progress'}); await P.evaluate(() => window.__call.emit('accept'));
  check(/owes \$80\.00/.test(await box.textContent()), 'the call shows who it is and what they owe');
  await box.getByRole('button', {name:'Mute'}).click(); check(await P.evaluate(() => window.__call.m) && await box.getByRole('button', {name:'Unmute'}).isVisible(), 'mute works');
  await box.getByRole('button', {name:'Keypad'}).click(); await box.getByRole('button', {name:'Key 5'}).click(); check(await P.evaluate(() => window.__call.digits) === '5', 'the keypad sends keys');
  await box.getByRole('button', {name:'Keypad'}).click();
  await box.getByRole('button', {name:'Hang up'}).click();
  check(await box.count() === 0, 'hanging up closes the phone');
  await hook('dialed&dir=out', {CallSid:out.sid, DialCallStatus:'completed', DialCallDuration:134}); await hook('end', {CallSid:out.sid, CallStatus:'completed'});
  await P.locator('.callrow', {hasText:'We called'}).getByText('2:14').waitFor({timeout:8000});
  check(/Mike/.test(await P.locator('.callrow').first().textContent()), 'the call is on the customer\'s page with who made it and how long, without a reload');

  // Forged notices and numbers abroad.
  check((await hook('end', {CallSid:out.sid}, true)).status === 403, 'a notice with a wrong signature is refused');
  const uid = await P.evaluate(async () => window.__out.identity);
  const jam = await hook('out', {CallSid:'CAjam', From:'client:' + uid, To:'+18765550123', Company:cid});
  check(!/<Dial/.test(jam.body) && sql(`select count(*) from public.calls where call_sid = 'CAjam'`) === '0', 'numbers outside the US and Canada are not called');
  await goTab(P, /^Calls/);
  await P.getByLabel('Name or phone number to call').fill('911'); await P.getByRole('button', {name:'Call', exact:true}).click();
  check(await P.getByText(/can't call 911/).isVisible(), '911 is refused with a reason');
  await P.getByLabel('Name or phone number to call').fill('');

  // Someone calls in and is answered.
  const inc = await mock('/incoming', {from:'+19085557142'});
  check(/<Dial timeout="15"/.test(inc.body) && inc.body.includes(uid), 'a call in rings the person whose Stockroom is open');
  await P.evaluate(() => window.__dev.ring('+19085557142', 'x'));
  await box.getByText('Incoming call').waitFor(); check(/Dana Ruiz/.test(await box.textContent()), 'the ringing phone shows the customer');
  await shot(P, 'incoming-call');
  await box.getByRole('button', {name:'Answer'}).click();
  const u = uid.slice(2).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
  await hook('leg&u=' + u, {ParentCallSid:inc.sid, CallStatus:'in-progress'}); await P.evaluate(() => window.__call.emit('disconnect'));
  check(/<Hangup\/>/.test((await hook('dialed&dir=in', {CallSid:inc.sid, DialCallStatus:'completed', DialCallDuration:61})).body), 'after an answered call there is no voicemail');
  await hook('end', {CallSid:inc.sid});

  // Nobody answers: voicemail from a new number.
  const vm = await mock('/incoming', {from:'+12015550188'}); await P.evaluate(() => window.__dev.ring('+12015550188')); await P.evaluate(() => window.__call.emit('cancel'));
  const act = vm.body.match(/action="([^"]+)"/)[1].replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
  const rec = await mock('/hook', {url:act, params:{CallSid:vm.sid, DialCallStatus:'no-answer'}});
  check(/You&#39;ve reached Calls Test Co/.test(rec.body) && /<Record/.test(rec.body), 'an unanswered call gets the greeting and voicemail');
  await hook('voicemail', {CallSid:vm.sid, RecordingSid:'RE' + 'e'.repeat(32), RecordingDuration:12}); await hook('end', {CallSid:vm.sid});
  const row = P.locator('.callrow', {hasText:'(201) 555-0188'}); await row.getByText('Voicemail').waitFor({timeout:8000});
  check(await P.locator('.tabs [data-tab="calls"] .tcount').textContent() === '1', 'the Calls tab counts the new voicemail');
  await P.waitForTimeout(400); await shot(P, 'calls-tab');
  await row.click();
  await sheet.getByRole('button', {name:'Play voicemail'}).click(); await sheet.locator('audio').waitFor({timeout:8000});
  check(await P.evaluate(async () => (await (await fetch(document.querySelector('.sheet audio').src)).text())) === 'ID3-mock-voicemail', 'the voicemail plays through Stockroom');
  check(await P.locator('.tabs [data-tab="calls"] .tcount').isHidden(), 'opening it clears the count');
  await shot(P, 'voicemail');
  await sheet.getByLabel('Whose number is this?').selectOption('lee'); await sheet.getByRole('button', {name:'Link', exact:true}).click();
  await P.getByRole('heading', {name:'Lee Park'}).waitFor({timeout:8000});
  await sheet.getByLabel('Note').fill('Wants 3 cases of squishies'); await sheet.getByRole('button', {name:'Save note'}).click();
  await P.getByText('Note saved').waitFor();
  check(sql(`select data->>'phone' from public.docs where company_id = '${cid}' and coll = 'customers' and id = 'lee'`) === '(201) 555-0188', 'linking saves the number on a customer who had none');
  check(sql(`select customer_id || note || note_by from public.calls where call_sid = '${vm.sid}'`) === 'leeWants 3 cases of squishiesMike', 'the call moves to the customer and keeps the note');
  await goTab(P, 'Customers'); if (!await P.locator('.callrow').count()) await P.locator('.row', {hasText:'Dana Ruiz'}).locator('.r1').click();
  await P.locator('.callrow').nth(1).waitFor(); await P.locator('.row', {hasText:'Dana Ruiz'}).scrollIntoViewIfNeeded(); await shot(P, 'customer-page');
  check(await P.locator('.callrow').count() === 2, 'both of Dana\'s calls are on their page');

  // On a phone, the same person: Calls is under More, and the phone box fits.
  const C2 = await mk({storageState:await ctx.storageState(), viewport:{width:390, height:844}}), Q = await page(C2, errs);
  await Q.goto(SITE); await Q.locator('#status.live').waitFor({timeout:10000}); await Q.waitForFunction(() => window.__dev);
  const bar = Q.locator('#ringBar');
  await bar.waitFor({timeout:8000}); check(true, 'a page nobody has tapped says calls can\'t ring out loud yet');
  await bar.getByRole('button', {name:'Turn on sound'}).click(); await bar.waitFor({state:'detached', timeout:5000});
  check(await Q.evaluate(() => window.__audio.state) === 'running', 'one tap turns the ringer on');
  // The phone drops off (the computer slept): it reconnects by itself, without a reload.
  await Q.evaluate(() => { window.__dev.state = 'unregistered'; window.__dev.emit('unregistered'); window.dispatchEvent(new Event('online')); });
  await Q.waitForFunction(() => window.__devs === 2 && window.__dev && window.__dev.state === 'registered', null, {timeout:8000});
  check(true, 'a phone that dropped off reconnects without a reload');
  check(await P.evaluate(() => window.__dev.state) === 'registered', 'the same person\'s other screen stays connected too');
  await goTab(Q, /^Calls/); await Q.evaluate(() => window.__dev.ring('+19085557142')); await Q.locator('#phoneBox').waitFor(); await shot(Q, 'phone');
  const r = await Q.locator('#phoneBox').boundingBox(); check(r.x >= 0 && r.x + r.width <= 390 && await Q.evaluate(() => document.documentElement.scrollWidth) <= 390, 'the phone fits a small screen');

  // Nobody has Stockroom open: straight to voicemail. Then give the number back.
  sql(`update public.call_people set seen_at = now() - interval '2 hours'`);
  check(/<Record/.test((await mock('/incoming', {from:'+19085557142'})).body), 'with nobody there, callers go straight to voicemail');
  await goTab(P, /^Calls/); await P.getByRole('button', {name:'Calling settings'}).click(); P.once('dialog', d => d.accept());
  await sheet.getByRole('button', {name:'Disconnect the number'}).click(); await sheet.getByRole('button', {name:'Connect the number', exact:true}).waitFor({timeout:10000});
  check((await mock('/state')).number.voice_url === 'https://demo.twilio.com/welcome/voice/', 'disconnecting puts the number\'s own settings back');
} catch(e){ results.push('FAIL stopped: ' + e.message.split('\n').slice(0, 4).join(' | ')); if (SHOTS) for (const p of b.contexts().flatMap(c => c.pages())) await p.screenshot({path:SHOTS + '/failed.png'}).catch(() => {}); }
await b.close();
const bad = errs.filter(e => !/favicon/.test(e));
check(!bad.length, 'no page errors' + (bad.length ? ': ' + bad.slice(0, 4).join(' || ') : ''));
console.log(results.join('\n')); process.exit(results.some(r => r.startsWith('FAIL')) ? 1 : 0);
