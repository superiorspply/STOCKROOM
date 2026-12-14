// Screenshots for a look check: node dev/tests/look.mjs <out dir> [theme.css ...]
// Seeds a small shop, then shoots Home and Inventory on desktop and a phone, once per stylesheet given (or once as-is).
import fs from 'node:fs';
import {browser, context, page, SITE} from './helpers.mjs';
const out = process.argv[2] || '/tmp', themes = process.argv.slice(3), errs = [], b = await browser();
const ctx = await context(b, {viewport:{width:1440, height:900}});
await ctx.unroute(/fonts\.(googleapis|gstatic)\.com/);
const p = await page(ctx, errs);
await p.goto(SITE);
await p.getByRole('tab', {name:'Create account'}).click();
await p.screenshot({path:`${out}/gate.png`});
await p.getByLabel('Email').fill('look' + Date.now() + '@x.test'); await p.getByLabel('Password').fill('correct-horse-9');
await p.getByRole('button', {name:'Create account'}).last().click();
await p.getByLabel('Company name').fill('Superior Supply Co'); await p.getByRole('button', {name:'Create company'}).click();
await p.locator('#status.live').waitFor();
await p.evaluate(async () => {
  const db = await window.claude.use('db'), now = Date.now(), iso = d => new Date(d).toISOString();
  const items = [
    ['i1','SQ-101','Squishy Cat Plush','Squishy',480,4.1,12,9.5,8],
    ['i2','SQ-102','Jumbo Peach Squishy','Squishy',36,2.2,6,5,4.5],
    ['i3','SQ-118','Butter Bear Squishy','Squishy',0,3,9,8,7],
    ['i4','SN-220','Runner 2 Low','Sneakers',14,62,129,null,null],
    ['i5','OT-031','Gift box, large','Other products',220,0.8,2.5,2,1.75],
  ];
  for (const [id,sku,name,category,qty,cost,price,pm,pl] of items)
    await db.doc('items/'+id).set({sku,name,category,qty,cost,price,priceMedium:pm,priceLarge:pl,tiers:[],createdAt:iso(now)});
  await db.doc('customers/c1').set({name:'Kids Corner Toys', phone:'', email:'', createdAt:iso(now)});
  let n = 1;
  for (let d = 29; d >= 0; d--){
    const k = 1 + (d * 7 % 4);
    for (let j = 0; j < k; j++){
      const [id,sku,name,,,cost,price] = items[(d + j) % 5], q = 6 + ((d * 13 + j * 5) % 30);
      await db.collection('sales').doc().set({itemId:id, sku, name, qty:q, size:'', sizeType:'', unitPrice:price, unitCost:cost, total:Math.round(q*price*100)/100, customerId:'c1', customerName:'Kids Corner Toys', invoiceNo:'INV-' + String(n++).padStart(4,'0'), note:'', at:iso(now - d*864e5 - j*3600e3)});
    }
  }
});
await p.waitForTimeout(1500);
for (const t of themes.length ? themes : ['']){
  const name = t ? t.split('/').pop().replace('.css','') : 'now';
  await p.evaluate(css => { let s = document.getElementById('lookcss'); if (!s){ s = document.createElement('style'); s.id = 'lookcss'; document.head.append(s); } s.textContent = css; }, t ? fs.readFileSync(t, 'utf8') : '');
  await p.setViewportSize({width:1440, height:900});
  await p.locator('nav.tabs [data-tab=home]').click(); await p.waitForTimeout(700);
  await p.screenshot({path:`${out}/${name}-home.png`});
  await p.locator('.widebtn').click(); await p.waitForTimeout(600); await p.screenshot({path:`${out}/${name}-home-wide.png`}); await p.locator('.widebtn').click(); await p.waitForTimeout(300);
  await p.locator('nav.tabs [data-tab=inventory]').click(); await p.waitForTimeout(700);
  await p.screenshot({path:`${out}/${name}-inventory.png`});
  for (const t of ['customers','sales','reports']){ await p.locator(`nav.tabs [data-tab=${t}]`).click(); await p.waitForTimeout(600); await p.screenshot({path:`${out}/${name}-${t}.png`}); }
  await p.locator('nav.tabs [data-tab=inventory]').click(); await p.getByRole('button', {name:'Add to cart'}).first().click(); await p.waitForTimeout(400); await p.screenshot({path:`${out}/${name}-cart.png`});
  await p.locator('#acctBtn').click(); await p.waitForTimeout(500); await p.screenshot({path:`${out}/${name}-account.png`}); await p.reload(); await p.locator('#status.live').waitFor();
  await p.setViewportSize({width:390, height:844});
  await p.locator('nav.tabs [data-tab=home]').click(); await p.waitForTimeout(700);
  await p.screenshot({path:`${out}/${name}-phone.png`});
}
console.log(errs.join('\n') || 'no errors'); await b.close();
