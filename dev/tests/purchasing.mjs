// Purchasing: record what you bought from a supplier, save its purchase order PDF and web page, mark it paid,
// receive it into inventory (existing item, a shoe size, and a new item), and keep a purchase when bringing in
// stock from a spreadsheet. Staff never see it. Run against the local server (node dev/server.mjs):
// node dev/tests/purchasing.mjs
import {browser, context, page, SITE} from './helpers.mjs';
import fs from 'node:fs';

const results = [], errs = [];
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const run = Date.now().toString(36);
const b = await browser();
try {
  const ctx = await context(b), P = await page(ctx, errs);
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`buy-${run}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Buying Test Co'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), t = new Date().toISOString();
    await db.doc('items/w1').set({sku:'SS-0001', name:'Widget', category:'Other products', qty:10, cost:2, price:5, tiers:[], createdAt:t});
    await db.doc('items/s1').set({sku:'SNK-0001', name:'Runner', category:'Sneakers', qty:2, cost:50, price:120, sizes:{'10':2}, sizeType:'mens', tiers:[], createdAt:t});
  });
  const items = () => P.evaluate(async () => { const db = await window.claude.use('db'); return Object.fromEntries((await db.collection('items').get()).docs.map(d => [d.data().name, d.data()])); });
  const purchases = () => P.evaluate(async () => { const db = await window.claude.use('db'); return (await db.collection('purchases').get()).docs.map(d => Object.assign({id:d.id}, d.data())); });

  await P.getByRole('tab', {name:'Buying'}).click();
  await P.getByText('No purchases yet').waitFor({timeout:8000});
  check(true, 'the Buying tab is there and empty at first');
  await P.screenshot({path:'/tmp/purchasing-empty.png'});

  // A purchase: an existing item, a shoe size, a new item; shipping and fees.
  await P.getByRole('button', {name:'+ New purchase'}).first().click();
  await P.getByLabel('Supplier', {exact:true}).fill('Plug Wholesale');
  await P.getByLabel('Supplier contact').fill('555-0100\nplug@example.com');
  await P.getByLabel("Their invoice #").fill('A-77');
  const line = n => P.locator('.poline').nth(n);
  await line(0).getByLabel('Item').fill('SS-0001 · Widget'); await line(0).getByLabel('Item').dispatchEvent('change');
  await line(0).getByLabel('Quantity').fill('20'); await line(0).getByLabel('Cost each ($)').fill('3');
  await P.getByRole('button', {name:'+ Add another item'}).click();
  await line(1).getByLabel('Item').fill('SNK-0001 · Runner'); await line(1).getByLabel('Item').dispatchEvent('change');
  await line(1).getByLabel('Size').fill('11'); await line(1).getByLabel('Quantity').fill('4'); await line(1).getByLabel('Cost each ($)').fill('60');
  await P.getByRole('button', {name:'+ Add another item'}).click();
  await line(2).getByLabel('Item').fill('Squishy pallet'); await line(2).getByLabel('Item').dispatchEvent('change');
  await line(2).getByLabel('Category').selectOption('squishy');
  await line(2).getByText('For TikTok').click();
  await line(2).getByLabel('Quantity').fill('100'); await line(2).getByLabel('Cost each ($)').fill('1.5');
  await P.getByLabel('Shipping ($)').fill('40'); await P.getByLabel('Other fees ($)').fill('10');
  await P.getByLabel('Cash amount').fill('100');
  check((await P.locator('.sheet .paysum').textContent()).includes('$400.00 still owed'), 'the form shows what is still owed after a cash payment up front');
  check((await P.locator('.sheet .stickyfoot').textContent()).includes('total $500.00'), 'the form adds up the total (60 + 240 + 150 + 40 + 10)');
  await line(2).scrollIntoViewIfNeeded(); await P.screenshot({path:'/tmp/purchasing-form.png'});
  await P.getByRole('button', {name:'Save purchase'}).click();
  await P.getByRole('heading', {name:'PO-0001'}).waitFor({timeout:8000});
  let [po] = await purchases();
  check(po && po.no === 'PO-0001' && po.vendor === 'Plug Wholesale' && po.lines.length === 3 && !po.paid && !po.received && po.payments.length === 1 && po.payments[0].method === 'Cash' && po.payments[0].amount === 100, 'the purchase is saved as PO-0001 with $100 cash paid, not received');
  check((await P.locator('.sheet').textContent()).includes('Partly paid · $400.00 left'), 'the purchase shows partly paid with what is left');
  check((await items()).Widget.qty === 10, 'saving a purchase does not change inventory');
  const vend = await P.evaluate(async () => { const db = await window.claude.use('db'); return (await db.collection('vendors').get()).docs.map(d => Object.assign({id:d.id}, d.data())); });
  check(vend.length === 1 && vend[0].name === 'Plug Wholesale' && vend[0].contact.includes('plug@example.com') && po.vendorId === vend[0].id, 'a new supplier is saved with their contact and linked to the purchase');
  check(po.lines[2].tiktok === true && po.lines[2].cat === 'squishy' && po.lines[0].cat === 'other' && !po.lines[0].tiktok, 'each line keeps its category and whether it is for TikTok');
  await P.waitForTimeout(400); await P.screenshot({path:'/tmp/purchasing-view.png'});

  // The purchase order as a web page and a PDF.
  const [dl] = await Promise.all([P.waitForEvent('download'), P.getByRole('button', {name:'Printable page'}).click()]);
  const html = fs.readFileSync(await dl.path(), 'utf8');
  check(/Purchase order/.test(html) && html.includes('PO-0001') && html.includes('Plug Wholesale') && html.includes('Cost each') && html.includes('Other fees') && html.includes('$500.00') && html.includes('Runner (Men&#39;s Size 11)'), 'the web page is a purchase order with the supplier, lines, fees and total');
  const [dl2] = await Promise.all([P.waitForEvent('download'), P.getByRole('button', {name:'Save PDF'}).click()]);
  const pdf = fs.readFileSync(await dl2.path());
  check(pdf.slice(0, 5).toString() === '%PDF-' && dl2.suggestedFilename() === 'po-0001-plug-wholesale.pdf', 'the PDF is saved as po-0001-plug-wholesale.pdf');
  fs.writeFileSync('/tmp/purchasing-po.html', html); fs.writeFileSync('/tmp/purchasing-po.pdf', pdf);

  // Pay the rest split across Zelle and a wire.
  await P.getByRole('button', {name:'Record payment'}).click();
  await P.getByLabel('Zelle amount').fill('250');
  await P.locator('.payrow', {hasText:'Wire'}).getByRole('button', {name:'Rest'}).click();
  check(await P.getByLabel('Wire amount').inputValue() === '150', 'Rest fills in what is left');
  await P.getByRole('button', {name:'Save payment'}).click();
  await P.getByRole('heading', {name:'PO-0001'}).waitFor();
  [po] = await purchases();
  check(po.paid && po.payments.map(x => x.method + ' ' + x.amount).join(', ') === 'Cash 100, Zelle 250, Wire 150', 'the payments are kept by method and the purchase is paid');
  const [dl3] = await Promise.all([P.waitForEvent('download'), P.getByRole('button', {name:'Printable page'}).click()]);
  const html2 = fs.readFileSync(await dl3.path(), 'utf8');
  check(html2.includes('Paid · Zelle') && html2.includes('Paid · Wire') && html2.includes('Paid in full'), 'the purchase order lists each payment');
  // Remove one: back to partly paid.
  await P.locator('.payline', {hasText:'Wire'}).getByRole('button', {name:'Remove'}).click();
  await P.getByRole('button', {name:'Remove', exact:true}).last().click();
  await P.getByText('Partly paid · $150.00 left').waitFor({timeout:8000});
  check(!(await purchases())[0].paid, 'removing a payment makes it partly paid again');
  await P.waitForTimeout(400); await P.screenshot({path:'/tmp/purchasing-paid.png'});
  await P.getByRole('button', {name:'Record payment'}).click();
  await P.waitForTimeout(300); await P.screenshot({path:'/tmp/purchasing-pay.png'});
  await P.locator('.payrow', {hasText:'Check'}).getByRole('button', {name:'Rest'}).click();
  await P.getByRole('button', {name:'Save payment'}).click();
  await P.getByRole('heading', {name:'PO-0001'}).waitFor();

  // Receive, spreading shipping and fees over the costs.
  await P.getByRole('button', {name:'Receive into inventory'}).click();
  await P.getByText('Spread the $50.00 shipping and fees').click();
  await P.getByRole('button', {name:'Add to inventory'}).click();
  await P.getByText('Added 124 units to inventory').waitFor({timeout:10000});
  const it = await items(); [po] = await purchases();
  // Each line gets 50 * line total / 450 spread over its units: widget 3 + 50*60/450/20 = 3.3333.
  check(it.Widget.qty === 30 && Math.abs(it.Widget.cost - (10*2 + 20*(3 + 50*60/450/20)) / 30) < 0.001, 'the existing item gets the stock and an average landed cost');
  check(it.Runner.qty === 6 && it.Runner.sizes['11'] === 4 && it.Runner.sizes['10'] === 2, 'the shoe gets 4 pairs in size 11');
  const sq = it['Squishy pallet'];
  check(sq && sq.tiktok === true && !it.Widget.tiktok, 'receiving marks the TikTok item as For TikTok in inventory');
  check(sq && sq.qty === 100 && sq.category === 'Squishy' && sq.source === 'invoice' && Math.abs(sq.cost - (1.5 + 50*150/450/100)) < 0.0001 && /Plug Wholesale/.test(sq.notes), 'the new item is created with its landed cost and supplier');
  check(po.received && po.lines.every(l => l.in && l.itemId), 'the purchase is marked received and linked to the items');
  check(!(await P.getByRole('button', {name:'Receive into inventory'}).count()), 'a received purchase cannot be received twice');

  // Buy again copies the lines into a new purchase.
  await P.getByRole('button', {name:'Buy again'}).click();
  check(!(await P.getByText('Save as a new supplier').isVisible()), 'a saved supplier is not offered to be saved again');
  await P.getByLabel('Quantity').first().fill('5');
  await P.getByRole('button', {name:'Save purchase'}).click();
  await P.getByRole('heading', {name:'PO-0002'}).waitFor({timeout:8000});
  check((await purchases()).length === 2, 'Buy again makes PO-0002');
  await P.keyboard.press('Escape');

  // The list, filters and the suppliers view.
  await P.waitForTimeout(300);
  check(await P.locator('.billrow').count() === 2, 'the list shows both purchases');
  await P.getByRole('button', {name:'Not received', exact:true}).click();
  check(await P.locator('.billrow').count() === 1 && (await P.locator('.billrow').textContent()).includes('PO-0002'), 'Not received shows only PO-0002');
  await P.getByRole('button', {name:'All', exact:true}).click();
  await P.getByRole('button', {name:'Suppliers', exact:true}).click();
  const sup = await P.locator('.billrow').textContent();
  check(await P.locator('.billrow').count() === 1 && sup.includes('Plug Wholesale') && sup.includes('2 purchases'), 'the suppliers view groups by supplier');
  await P.getByRole('button', {name:'+ Add supplier'}).click();
  await P.getByLabel('Name', {exact:true}).fill('Shoe Plug'); await P.getByLabel('Contact').fill('@shoeplug');
  await P.getByRole('button', {name:'Save supplier'}).click();
  await P.getByRole('button', {name:'New purchase from Shoe Plug'}).waitFor({timeout:8000});
  check(true, 'a supplier can be added on its own');
  await P.getByRole('button', {name:'New purchase from Shoe Plug'}).click();
  check(await P.getByLabel('Supplier', {exact:true}).inputValue() === 'Shoe Plug' && await P.getByLabel('Supplier contact').inputValue() === '@shoeplug', 'a new purchase from a saved supplier starts with their name and contact');
  await P.keyboard.press('Escape'); await P.waitForTimeout(300);
  check(await P.locator('.billrow').count() === 2, 'the saved supplier is listed');
  await P.getByRole('button', {name:'Categories', exact:true}).click();
  const cats = await P.locator('#view').textContent();
  check(cats.includes('for TikTok · 200 units') && cats.includes('Squishy'), 'the categories view splits what was bought for TikTok');
  await P.screenshot({path:'/tmp/purchasing-cats.png'});
  await P.screenshot({path:'/tmp/purchasing-suppliers.png'});
  await P.getByRole('button', {name:'Purchases', exact:true}).click();

  // Bring in stock from a spreadsheet also saves a received purchase.
  fs.writeFileSync('/tmp/purchasing-stock.csv', 'Item,Qty,Cost\nWidget,5,4\nBlue Thing,3,2\n');
  await P.getByRole('tab', {name:'Inventory'}).click();
  await P.getByRole('button', {name:'Bring in stock'}).click();
  await P.locator('.sheet input[type=file][accept*=csv]').setInputFiles('/tmp/purchasing-stock.csv');
  await P.getByRole('button', {name:'Review lines'}).click();
  await P.locator('.sheet').getByLabel('Supplier', {exact:true}).fill('Box Co');
  await P.getByRole('button', {name:'Add to inventory'}).click();
  await P.getByText('saved it in Buying').waitFor({timeout:10000});
  const p3 = (await purchases()).find(x => x.no === 'PO-0003');
  await P.getByRole('tab', {name:'Inventory'}).click();
  await P.getByRole('button', {name:/^For TikTok 1/}).click();
  check(await P.locator('.row', {hasText:'Squishy pallet'}).count() === 1 && !(await P.locator('.row', {hasText:'Widget'}).count()), 'inventory can show only the items for TikTok');
  await P.getByRole('button', {name:/^All \d+/}).click();
  check(p3 && p3.vendor === 'Box Co' && p3.received && p3.lines.length === 2 && p3.lines.every(l => l.itemId && l.in), 'bringing in stock saves a received purchase linked to the items');

  // Delete.
  await P.getByRole('tab', {name:'Buying'}).click();
  await P.locator('.billrow', {hasText:'PO-0002'}).click();
  await P.getByRole('button', {name:'Delete purchase'}).click();
  await P.getByRole('button', {name:'Delete', exact:true}).click();
  await P.waitForTimeout(500);
  check((await purchases()).length === 2 && (await items()).Widget.qty === 35, 'deleting a purchase leaves inventory alone');

  // Desktop layout screenshot.
  await P.setViewportSize({width:1280, height:900}); await P.waitForTimeout(300);
  await P.screenshot({path:'/tmp/purchasing-desktop.png'});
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
