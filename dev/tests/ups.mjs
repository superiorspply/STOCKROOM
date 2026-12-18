// UPS: save the keys (bad ones are refused), set the ship-from address, get rates for an invoice, buy a label
// (charging the customer), download it as a 4x6 PDF, show tracking on the invoice, follow the status to Delivered,
// and void the label. Run against the local server (node dev/server.mjs): node dev/tests/ups.mjs
// SHOTS=/some/folder also saves screenshots of the label sheet and the invoice web page there.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {browser, context, page, goTab, SITE} from './helpers.mjs';

const API = 'http://localhost:54321';
const SHOTS = process.env.SHOTS || '';
const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const b = await browser();
const readDl = async d => fs.readFileSync(await d.path());
const psql = sql => execFileSync('su', ['postgres', '-c', `psql -q -d ${process.env.DEV_DB || 'stockroom_dev'} -c "${sql}"`]);
// Support switches UPS on per company (support_set_ups); the test does it straight in the dev database.
const enableUps = email => execFileSync('su', ['postgres', '-c', `psql -q -d ${process.env.DEV_DB || 'stockroom_dev'} -c "insert into public.ups_settings(company_id, enabled) select m.company_id, true from public.members m join auth.users u on u.id = m.user_id where u.email = '${email}' on conflict (company_id) do update set enabled = true"`]);
try {
  const ctx = await context(b, {viewport:{width:1280, height:900}, deviceScaleFactor:SHOTS ? 2 : 1}), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`ups-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('UPS Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});

  // A customer with an address and an unshipped invoice.
  await P.evaluate(async () => {
    const db = await window.claude.use('db'); const now = new Date().toISOString();
    await db.doc('customers/dana').set({name:'Dana Ruiz', type:'', handle:'', phone:'(908) 555-0142', email:'dana@shop.test', addresses:[{label:'Home', text:'12 Oak Ave, Apt 3, Denver, CO 80202'}], createdAt:now});
    await db.doc('sales/s1').set({itemId:'', sku:'CUSTOM', name:'Squishy box', qty:2, size:'', sizeType:'', unitPrice:40, unitCost:10, total:80, customerId:'dana', customerName:'Dana Ruiz', invoiceNo:'INV-0001', note:'', custom:true, at:now});
  });
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  const sheet = P.locator('.sheet').last();

  // UPS is off until support switches it on: no tab, no settings.
  await P.waitForTimeout(800);
  check(await P.locator('.tabs [data-tab="ups"]').isHidden(), 'the UPS tab is hidden until support switches UPS on');
  await P.locator('#exportBtn').click();
  await P.getByRole('heading', {name:/Backup|export/i}).first().waitFor({timeout:8000});
  check(await P.getByRole('button', {name:'UPS shipping settings'}).count() === 0, 'UPS settings are hidden until support switches UPS on');
  await P.keyboard.press('Escape');
  enableUps(`ups-${run}@shop.test`);
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});
  await P.locator('.tabs [data-tab="ups"]').waitFor({timeout:10000});
  check(true, 'the UPS tab shows once UPS is switched on');

  // Settings: bad keys are refused, good ones saved, then the ship-from address.
  await P.locator('#exportBtn').click();
  await P.getByRole('button', {name:'UPS shipping settings'}).click();
  await sheet.getByText('Not set up yet').waitFor({timeout:10000});
  check(true, 'UPS settings start as not set up');
  await sheet.getByLabel('Client ID').fill('wrong-client');
  await sheet.getByLabel('Client Secret').fill('wrong-secret');
  await sheet.getByLabel('UPS account number').fill('A1B2C3');
  await sheet.getByRole('button', {name:'Save keys'}).click();
  await sheet.getByText(/UPS did not accept these keys/).waitFor({timeout:15000});
  check(await sheet.getByText('Not set up yet').isVisible(), 'keys UPS refuses are not saved');
  await sheet.getByLabel('Client ID').fill('ups-client');
  await sheet.getByLabel('Client Secret').fill('ups-secret');
  await sheet.getByLabel('UPS account number').fill('A1B2C3');
  await sheet.getByLabel('Use UPS\'s test system (labels are not real)').check();
  await sheet.getByRole('button', {name:'Save keys'}).click();
  await sheet.getByText('UPS is ready').waitFor({timeout:15000});
  check(await sheet.getByText('Test mode', {exact:true}).isVisible(), 'the settings say the test system is used');
  check(await sheet.getByLabel('Client Secret').inputValue() === '', 'saved keys are not shown again');
  await sheet.getByLabel('Name', {exact:true}).fill('UPS Test Co');
  await sheet.getByLabel('Phone').fill('(908) 555-0100');
  await sheet.getByLabel('Street').fill('1 Warehouse Rd');
  await sheet.getByLabel('City').fill('Hackettstown');
  await sheet.getByLabel('State').fill('nj');
  await sheet.getByLabel('ZIP').fill('07840');
  await sheet.getByLabel('Weight (lb)').fill('3');
  await sheet.getByRole('button', {name:'Save ship-from'}).click();
  await P.getByText('Ship-from saved').waitFor({timeout:8000});
  const cfg = await P.evaluate(async () => (await (await window.claude.use('db')).doc('settings/ups').get()).data());
  check(cfg && cfg.from.state === 'NJ' && cfg.from.zip === '07840' && cfg.pkg.weight === 3 && cfg.service === '03', 'the ship-from address and default package are saved');
  await P.reload(); await P.locator('#status.live').waitFor({timeout:10000});

  // The invoice: Buy UPS label, prefilled from the customer.
  await goTab(P, 'Orders');
  await P.locator('.oline').first().click();
  await sheet.getByRole('button', {name:'Invoice'}).click();
  await P.getByRole('heading', {name:/^Invoice INV-0001/}).waitFor({timeout:8000});
  await sheet.getByRole('button', {name:'Buy UPS label'}).click();
  await P.getByRole('heading', {name:'UPS label'}).waitFor({timeout:8000});
  const pre = {name:await sheet.getByLabel('Name', {exact:true}).inputValue(), l1:await sheet.getByLabel('Street').inputValue(), l2:await sheet.getByLabel('Apt or suite').inputValue(),
    city:await sheet.getByLabel('City').inputValue(), st:await sheet.getByLabel('State').inputValue(), zip:await sheet.getByLabel('ZIP').inputValue(), w:await sheet.getByLabel('Weight per box (lb)').inputValue()};
  check(pre.name === 'Dana Ruiz' && pre.l1 === '12 Oak Ave' && pre.l2 === 'Apt 3' && pre.city === 'Denver' && pre.st === 'CO' && pre.zip === '80202' && pre.w === '3',
    'the ship-to address is read from the customer\'s one-line address and the package from the defaults (' + JSON.stringify(pre) + ')');
  check(!(await sheet.getByLabel('Residential address').isChecked()), 'Residential address starts unticked on an invoice label');

  // Too heavy: UPS's own error is shown.
  await sheet.getByLabel('Weight per box (lb)').fill('200');
  await sheet.getByRole('button', {name:'Get rates'}).click();
  await sheet.getByText(/maximum per package weight/).waitFor({timeout:15000});
  check(true, 'an error from UPS is shown');
  await sheet.getByLabel('Weight per box (lb)').fill('3');
  await sheet.getByRole('button', {name:/Get rates/}).click();
  await sheet.locator('.upsrate').first().waitFor({timeout:15000});
  const rates = await sheet.locator('.upsrate').allTextContents();
  check(rates.length === 3 && /Ground/.test(rates[0]) && rates[0].includes('$12.34') && rates.some(r => /Next Day Air/.test(r) && r.includes('$48.10')), 'the rates are listed, cheapest first (' + rates.join(' | ') + ')');
  check(await sheet.locator('.upsrate').first().getByRole('radio').isChecked(), 'the default service (Ground) is picked');
  await sheet.getByLabel('Charge the customer for this label (adds it as shipping)').check();
  await sheet.getByRole('button', {name:'Buy label · $12.34'}).click();
  check((await sheet.textContent()).includes('Buy UPS Ground for $12.34?'), 'buying asks first, with the price');
  await sheet.getByRole('button', {name:'Yes, buy it'}).click();
  await sheet.locator('.upslabel').waitFor({timeout:15000});
  const lab = await sheet.textContent();
  const tracking = (lab.match(/1Z[0-9A-Z]{16}/) || [''])[0];
  check(!!tracking, 'the label sheet shows the tracking number (' + tracking + ')');
  check(lab.includes('Test label'), 'a test label says so');
  if (SHOTS){ fs.mkdirSync(SHOTS, {recursive:true}); await P.waitForTimeout(400); await P.screenshot({path:SHOTS + '/ups-label-sheet.png'}); }
  await P.waitForTimeout(600);
  const meta = await P.evaluate(async () => (await (await window.claude.use('db')).doc('invoices/INV-0001').get()).data());
  check(meta.carrier === 'UPS' && meta.tracking === tracking && meta.shipStatus === 'shipped' && meta.upsLabelId && meta.shipping === 12.34 && meta.labelCost === 12.34 && meta.packedAt && meta.shippedAt,
    'the invoice is marked shipped with UPS, the tracking number and $12.34 shipping (' + JSON.stringify({c:meta.carrier, s:meta.shipStatus, sh:meta.shipping}) + ')');

  const [dl] = await Promise.all([P.waitForEvent('download'), sheet.getByRole('button', {name:'Download label'}).click()]);
  const pdf = await readDl(dl);
  check(dl.suggestedFilename() === 'UPS-label-' + tracking + '.pdf' && pdf.slice(0, 5).toString() === '%PDF-' && /\/MediaBox \[0 0 288\.?0* 432/.test(pdf.toString('latin1')),
    'Download label saves a 4x6 PDF (' + dl.suggestedFilename() + ' ' + (pdf.toString('latin1').match(/MediaBox[^\]]*/) || [''])[0] + ')');
  const mt = await P.evaluate(async () => (await (await window.claude.use('db')).doc('invoices/INV-0001').get()).data());
  check(mt.labelTest === true && !mt.trackedAt && mt.trackStatus === 'Label created', 'a test label is never tracked (its tracking number is made up) ' + JSON.stringify({t:mt.labelTest, a:mt.trackedAt, s:mt.trackStatus}));
  // From here on the label stands in for a real one: test mode off, as when the owner switches to real labels.
  psql(`update public.ups_links set test_mode = false where company_id = (select m.company_id from public.members m join auth.users u on u.id = m.user_id where u.email = 'ups-${run}@shop.test'); update public.ups_labels set test_mode = false where tracking = '${tracking}'`);
  await P.evaluate(async () => (await window.claude.use('db')).doc('invoices/INV-0001').update({labelTest:false}));

  // The invoice web page and PDF carry the Track package link and the status.
  await sheet.getByRole('button', {name:'Close'}).last().click();
  await goTab(P, 'Orders');
  await P.locator('.oline').first().click();
  await sheet.getByText(/In transit · arrives/).waitFor({timeout:15000});
  check(true, 'opening the order checks UPS for the status (in transit, with the arrival day)');
  await sheet.getByRole('button', {name:'Invoice'}).click();
  await P.getByRole('heading', {name:/^Invoice INV-0001/}).waitFor({timeout:8000});
  check((await P.locator('.invhero').textContent()).includes('$92.34'), 'the invoice total now includes the $12.34 label');
  const [wd] = await Promise.all([P.waitForEvent('download'), sheet.getByRole('button', {name:'Save printable web page'}).click()]);
  const html = (await readDl(wd)).toString();
  check(html.includes('Track package') && html.includes('https://www.ups.com/track?tracknum=' + tracking) && /In transit · arrives/.test(html) && html.includes('$12.34'),
    'the invoice web page has the Track package link, the status and the shipping');
  const [pd] = await Promise.all([P.waitForEvent('download'), sheet.getByRole('button', {name:'Save PDF to send'}).click()]);
  check((await readDl(pd)).toString('latin1').includes('ups.com/track?tracknum=' + tracking), 'the invoice PDF links to the tracking page');
  if (SHOTS){
    const W = await ctx.newPage(); await W.setViewportSize({width:1100, height:900});
    await W.setContent(html, {waitUntil:'load'}); await W.waitForTimeout(300);
    await W.screenshot({path:SHOTS + '/ups-invoice-web-page.png', fullPage:true}); await W.close();
  }
  await sheet.getByRole('button', {name:'Text tracking'}).click();
  const txt = await P.locator('.sheet textarea').inputValue();
  check(txt.startsWith('Hi Dana, your order INV-0001 from') && txt.includes('has shipped with UPS. Track it here: https://www.ups.com/track?tracknum=' + tracking), 'Text tracking writes the message (' + txt.slice(0, 60) + '…)');
  await sheet.getByRole('button', {name:'Close'}).first().click();

  // UPS says delivered: the next check shows it.
  await fetch(API + '/mock-ups/set-track', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({tracking, code:'D'})});
  await goTab(P, 'Orders');
  await P.evaluate(async () => { await (await window.claude.use('db')).doc('invoices/INV-0001').update({trackedAt:''}); });   // the hour is up
  await P.locator('.oline .badge', {hasText:'Delivered'}).waitFor({timeout:15000});
  const m2 = await P.evaluate(async () => (await (await window.claude.use('db')).doc('invoices/INV-0001').get()).data());
  check(m2.delivered === true && m2.trackCode === 'D' && /^Delivered/.test(m2.trackStatus), 'the order shows Delivered (' + m2.trackStatus + ')');
  const calls = await (await fetch(API + '/mock-ups/calls')).json();
  const tracks = calls.filter(c => /track/.test(JSON.stringify(c))).length;
  await P.locator('.oline').first().click(); await P.waitForTimeout(800);
  const calls2 = await (await fetch(API + '/mock-ups/calls')).json();
  check(calls2.filter(c => /track/.test(JSON.stringify(c))).length === tracks, 'a delivered parcel is not checked again');

  // The UPS tab in the sidebar shows the setup and the parcel.
  await P.locator('.sheet').last().getByRole('button', {name:'Close', exact:true}).locator('visible=true').first().click().catch(()=>{});
  await P.locator('.backdrop').waitFor({state:'detached', timeout:5000}).catch(()=>{});
  await P.getByRole('tab', {name:'UPS'}).click();
  await P.locator('#view').getByText('UPS is ready').waitFor({timeout:8000});
  const tabTxt = await P.locator('#view').textContent();
  check(tabTxt.includes('Invoices shipped with UPS') && tabTxt.includes(tracking) && tabTxt.includes('Delivered'), 'the UPS tab lists the delivered parcel');
  // A label to anyone, with no invoice.
  await P.locator('#view').getByRole('button', {name:'+ New label'}).click();
  const ns = P.locator('.sheet').last();
  check(!(await ns.getByLabel('Residential address').isChecked()), 'Residential address starts unticked on a new label');
  await ns.getByLabel('Name').fill('Sam Lee');
  await ns.getByLabel('Phone').fill('(212) 555-0100');
  await ns.getByLabel('Street').fill('400 Park Ave');
  await ns.getByLabel('City').fill('New York');
  await ns.getByLabel('State').fill('NY');
  await ns.getByLabel('ZIP').fill('10022');
  await ns.getByLabel('Reference').fill('Sample box');
  await ns.getByLabel('Boxes').fill('2');
  await ns.getByRole('button', {name:'Get rates'}).click();
  await ns.getByText('UPS Ground').first().waitFor({timeout:15000});
  await ns.getByRole('button', {name:/^Buy label/}).click();
  await ns.getByRole('button', {name:'Yes, buy it'}).click();
  await ns.locator('.upslabel').waitFor({timeout:15000});
  const anyTrack = (await ns.locator('.upslabel').textContent()).match(/1Z[0-9A-Z]{16}/)?.[0] || '';
  check(!!anyTrack && (await ns.textContent()).includes('Sam Lee'), 'a label can be bought for anyone, without an invoice (' + anyTrack + ')');
  check((await ns.textContent()).includes('2 boxes:'), 'two boxes give two tracking numbers');
  const [nd] = await Promise.all([P.waitForEvent('download'), ns.getByRole('button', {name:'Download all 2 labels'}).click()]);
  const npdf = (await readDl(nd)).toString('latin1');
  check(npdf.startsWith('%PDF-') && (npdf.match(/\/Type \/Page[^s]/g) || []).length === 2, 'both labels download in one PDF, a page each');
  const shipCall = (await (await fetch(API + '/mock-ups/calls')).json()).filter(c => /shipments\/v2409\/ship/.test(c.api || '')).pop();
  const pkgs = shipCall.body.ShipmentRequest.Shipment.Package;
  check(pkgs.length === 2 && !JSON.stringify(shipCall.body).includes('DeclaredValue') && pkgs.every(x => !x.PackageServiceOptions), 'UPS is asked for 2 boxes with no insurance (declared value)');
  const sdoc = await P.evaluate(async t => { const s = await (await window.claude.use('db')).collection('shipments').get(); return s.docs.map(d => d.data()).find(x => x.tracking === t) || null; }, anyTrack);
  check(sdoc && sdoc.ref === 'Sample box' && sdoc.to.city === 'New York' && sdoc.boxes.length === 2 && new Set(sdoc.boxes.map(x => x.id)).size === 2, 'the label is saved to the Labels to anyone list, each box with its own label');
  await ns.getByRole('button', {name:'Close', exact:true}).locator('visible=true').first().click();
  await P.locator('.backdrop').waitFor({state:'detached', timeout:5000}).catch(()=>{});
  await P.locator('#view').getByText(anyTrack).waitFor({timeout:8000});
  check((await P.locator('#view').textContent()).includes('Labels to anyone'), 'the UPS tab lists labels to anyone');
  await goTab(P, 'Orders');
  await P.locator('.oline').first().click(); await P.waitForTimeout(500);
  // Void the label.
  await sheet.getByRole('button', {name:'Tracking', exact:true}).click();
  await sheet.getByRole('button', {name:'UPS label'}).click();
  await sheet.locator('.upslabel').waitFor({timeout:8000});
  await sheet.getByRole('button', {name:'Void label'}).click();
  await P.getByRole('heading', {name:'Void UPS label'}).waitFor();
  await sheet.getByRole('button', {name:'Void label'}).click();
  await P.getByText('Label voided').waitFor({timeout:15000});
  await sheet.getByRole('button', {name:'Get rates'}).waitFor({timeout:8000});
  await P.waitForTimeout(500);
  const m3 = await P.evaluate(async () => (await (await window.claude.use('db')).doc('invoices/INV-0001').get()).data());
  check(!m3.upsLabelId && !m3.tracking && m3.shipStatus === 'packed' && !m3.shipping, 'voiding takes the label, tracking and charged shipping off the invoice');
  const vc = await (await fetch(API + '/mock-ups/calls')).json();
  check(vc.some(c => /void/i.test(JSON.stringify(c))), 'the label is voided with UPS');

  const real = errs.filter(e => !/http (400|502) .*functions\/v1\/ups/.test(e));
  check(real.length === 0, 'no page errors' + (real.length ? ': ' + real.join(' | ') : ''));
} catch(e){
  results.push('FAIL ' + (e.stack || e.message)); if (errs.length) results.push('  errors: ' + errs.join(' | '));
} finally { await b.close(); }
console.log(results.join('\n'));
const failed = results.filter(r => r.startsWith('FAIL')).length;
console.log(failed + ' failed of ' + results.length);
process.exit(failed ? 1 : 0);
