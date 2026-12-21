// Product cards: Share on an item (and ticked items on the price list) makes a branded picture for Instagram.
// Run against the local server (node dev/server.mjs): node dev/tests/cards.mjs   (SHOTS=<dir> also saves pictures, with the real fonts)
import fs from 'node:fs';
import {browser, context, page, SITE} from './helpers.mjs';

const results = [], errs = [], SHOTS = process.env.SHOTS;
const check = (ok, msg) => { results.push((ok ? 'PASS ' : 'FAIL ') + msg); };
const b = await browser();
// Width and height from a JPEG's frame header.
const jpegSize = f => { const d = fs.readFileSync(f); let i = 2; while (i < d.length){ const m = d[i+1], n = d.readUInt16BE(i+2); if (m >= 0xC0 && m <= 0xC3) return [d.readUInt16BE(i+7), d.readUInt16BE(i+5)]; i += 2 + n; } return null; };
try {
  const ctx = await context(b, SHOTS ? {deviceScaleFactor:2} : undefined), P = await page(ctx, errs);
  if (SHOTS) await ctx.unroute(/fonts\.(googleapis|gstatic)\.com/);
  // Stands in for a phone's share sheet, and keeps what was drawn on the canvas.
  await P.addInitScript(() => {
    window.shared = []; window.canShareFiles = false; window.drawn = [];
    navigator.canShare = d => window.canShareFiles && !!(d && d.files && d.files.length);
    navigator.share = async d => { window.shared.push(d.files.map(f => ({name:f.name, type:f.type, size:f.size}))); };
    const ft = CanvasRenderingContext2D.prototype.fillText; CanvasRenderingContext2D.prototype.fillText = function(t, ...a){ window.drawn.push(String(t)); return ft.call(this, t, ...a); };
  });
  await P.goto(SITE);
  await P.getByRole('tab', {name:'Create account'}).click();
  await P.getByLabel('Email').fill(`cards-${Date.now().toString(36)}@shop.test`); await P.getByLabel('Password').fill('correct-horse-9');
  await P.getByRole('button', {name:'Create account'}).last().click();
  await P.getByLabel('Company name').fill('Superiorspply'); await P.getByRole('button', {name:'Create company'}).click();
  await P.locator('#status.live').waitFor({timeout:10000});
  await P.evaluate(async () => {
    const db = await window.claude.use('db'), t = new Date().toISOString();
    // Drawn stand-ins for product photos: one on plain white, one on a busy background.
    const pic = (w, h, paint) => { const c = document.createElement('canvas'); c.width = w; c.height = h; paint(c.getContext('2d'), w, h); return c.toDataURL('image/jpeg', 0.9); };
    const blob = (g, x, y, r, col) => { const gr = g.createRadialGradient(x-r*.35, y-r*.4, r*.1, x, y, r*1.15); gr.addColorStop(0, '#fff'); gr.addColorStop(.35, col); gr.addColorStop(1, '#3f7a35'); g.fillStyle = gr; g.beginPath(); g.ellipse(x, y, r, r*.82, 0, 0, 7); g.fill();
      g.fillStyle = '#1b1b1b'; for (const s of [-1,1]){ g.beginPath(); g.arc(x+s*r*.3, y, r*.07, 0, 7); g.fill(); } g.strokeStyle = '#1b1b1b'; g.lineWidth = r*.04; g.beginPath(); g.arc(x, y+r*.08, r*.14, .3, 2.8); g.stroke(); };
    const plain = pic(900, 900, (g,w,h) => { g.fillStyle = '#fff'; g.fillRect(0,0,w,h); blob(g, w/2, h/2, 330, '#8fd67c'); });
    const shoe = pic(1000, 700, (g,w,h) => { g.fillStyle = '#fff'; g.fillRect(0,0,w,h); g.fillStyle = '#e9b8c4'; g.beginPath(); g.moveTo(140,470); g.quadraticCurveTo(150,250,260,240); g.quadraticCurveTo(360,330,470,270); g.quadraticCurveTo(620,400,800,410); g.quadraticCurveTo(880,430,870,480); g.closePath(); g.fill(); g.fillStyle = '#f4efe4'; g.fillRect(130,470,750,50); });
    const busy = pic(750, 1000, (g,w,h) => { for (let i=0;i<60;i++){ g.fillStyle = `hsl(${i*37%360} 45% 35%)`; g.fillRect((i%6)*125, Math.floor(i/6)*100, 125, 100); } blob(g, w/2, h/2, 260, '#f3a6c8'); });
    const put = (id, d) => db.doc('items/' + id).set(Object.assign({priceMedium:null, priceLarge:null, tiers:[], cost:4.77, location:'SECRETBIN', notes:'secret note', createdAt:t}, d));
    await put('i1', {sku:'SQ-1', name:'GREEN (GRINCH) DUMPLING MINI 12PCS/BOX 240PCS/CASE', category:'Squishy', qty:4321, price:12, priceMedium:9.5, priceLarge:8, photoId:plain});
    await put('i2', {sku:'SN-1', name:'Jordan 1 Retro Low OG SP Travis Scott Sail Tropical Pink', category:'Sneakers', qty:30, price:0, sizeType:'mens', sizes:Object.fromEntries(['7','7.5','8','8.5','9','9.5','10','10.5','11','11.5','12','12.5','13','14','15'].map(s => [s, 2])), photoId:shoe});
    await put('i3', {sku:'SQ-2', name:'Crunchy Bun', category:'Squishy', qty:0, price:6.25, photoId:busy});
    await put('i4', {sku:'OT-1', name:'Supercalifragilisticexpialidociousantidisestablishmentarianism', category:'Other products', qty:5, price:1234.5});
  });
  await P.getByRole('tab', {name:'Inventory'}).click();
  const ready = () => P.locator('.sheet .foot .btn', {hasText:/^Save picture/}).and(P.locator(':enabled')).waitFor({timeout:15000});
  const open = async name => { await P.evaluate(() => { window.drawn = []; }); await P.getByRole('button', {name:'Share a product card of ' + name}).click(); await ready(); };
  const save = async (as) => { const [d] = await Promise.all([P.waitForEvent('download'), P.getByRole('button', {name:/^Save picture/}).click()]); const f = `${SHOTS || '/tmp'}/${as}.jpg`; await d.saveAs(f); return {f, name:d.suggestedFilename()}; };
  const drawn = () => P.evaluate(() => window.drawn.join(' | '));
  const redraw = async act => { await P.evaluate(() => { window.drawn = []; }); await act(); await P.waitForTimeout(500); await ready(); };

  await open('GREEN (GRINCH)');
  if (SHOTS) await P.screenshot({path:SHOTS + '/sheet-phone.png'});
  let t = await drawn();
  check(['Stockroom', 'In stock', 'Squishy', '$12.00', 'Send us a message', 'Superiorspply', 'stockroominc.com'].every(x => t.includes(x)), 'the card carries the Stockroom branding, price and company (' + t + ')');
  check(!/4\.77|SECRETBIN|secret note|4,?321/.test(t), 'cost, bin, notes and stock count stay off the card');
  check(await P.getByRole('button', {name:'Share card'}).isHidden(), 'no Share button where the browser cannot share pictures');
  let s = await save('card-squishy');
  check(String(jpegSize(s.f)) === '1080,1350' && /\.jpg$/.test(s.name), 'a post is a 1080 × 1350 JPEG (' + s.name + ')');
  await redraw(() => P.getByRole('button', {name:'Story'}).click());
  s = await save('card-story'); check(String(jpegSize(s.f)) === '1080,1920', 'a story is 1080 × 1920');
  await redraw(() => P.getByLabel('Price on the card').selectOption('none'));
  t = await drawn(); check(t.includes('On request') && !t.includes('$'), 'On request takes the price off');
  await redraw(() => P.getByLabel('How to order').fill('Link in bio'));
  t = await drawn(); check(t.includes('Link in bio') && !t.includes('Send us a message'), 'the order line can be changed');
  await redraw(() => P.getByLabel('Price on the card').selectOption('large')); t = await drawn(); check(t.includes('$8'), 'the large order price can be shown instead');
  await P.keyboard.press('Escape');
  await open('GREEN (GRINCH)');
  check(await P.getByLabel('How to order').inputValue() === 'Link in bio' && await P.getByRole('button', {name:'Story'}).getAttribute('aria-pressed') === 'true', 'the choices are remembered');
  await redraw(async () => { await P.getByRole('button', {name:'Post'}).click(); await P.getByLabel('Price on the card').selectOption('small'); await P.getByLabel('How to order').fill('Send us a message'); });
  await P.keyboard.press('Escape');

  await open('Jordan 1'); t = await drawn();
  check(t.includes("Men's sizes") && t.includes('On request') && t.includes('10.5') && !t.includes('$'), 'shoes show their sizes, and no price when none is set');
  await save('card-shoe');
  await redraw(() => P.getByLabel('Show sizes in stock').uncheck()); check(!(await drawn()).includes('10.5'), 'sizes can be left off');
  await redraw(() => P.getByLabel('Show sizes in stock').check()); await P.keyboard.press('Escape');
  await open('Crunchy Bun'); check((await drawn()).includes('Sold out') && (await drawn()).includes('$6.25'), 'a sold out item says so'); await save('card-soldout'); await P.keyboard.press('Escape');
  await open('Supercali'); check(/no photo/.test(await P.locator('.sheet').textContent()), 'an item with no photo still gets a card, and says so'); await save('card-nophoto'); await P.keyboard.press('Escape');

  // Phone share sheet, with several items from the price list.
  await P.evaluate(() => { window.canShareFiles = true; });
  await P.locator('.chips').getByRole('button', {name:/^Squishy/}).click(); await P.getByRole('button', {name:'Make price list for Squishy'}).click(); await P.locator('.sheet').getByRole('button', {name:'All products'}).click();
  await P.getByRole('button', {name:'Make Instagram cards'}).click();
  check(await P.locator('.sheet[aria-label="Price list"]').isVisible(), 'the price list asks for ticked items first');
  await P.getByLabel('Put GREEN (GRINCH)').check(); await P.getByLabel('Put Jordan 1').check();
  await P.getByRole('button', {name:'Make Instagram cards (2)'}).click();
  const sh = P.getByRole('button', {name:'Share 2 cards'}); await sh.and(P.locator(':enabled')).waitFor({timeout:15000});
  check(await P.locator('.cardstage img').count() === 2, 'two ticked items make two cards');
  if (SHOTS) await P.screenshot({path:SHOTS + '/sheet-many.png'});
  await sh.click();
  const got = await P.evaluate(() => window.shared);
  check(got.length === 1 && got[0].length === 2 && got[0].every(f => f.type === 'image/jpeg' && f.size > 10000), 'Share hands both pictures to the share sheet (' + JSON.stringify(got) + ')');
  if (SHOTS){ await P.keyboard.press('Escape'); await P.setViewportSize({width:1440, height:900}); await open('GREEN (GRINCH)'); await P.screenshot({path:SHOTS + '/sheet-desktop.png'}); }
} catch (e) { results.push('FAIL ' + e.message); }
await b.close();
console.log(results.join('\n'));
if (errs.length) console.log('Page errors:\n' + errs.join('\n'));
process.exit(results.some(r => r.startsWith('FAIL')) || errs.length ? 1 : 0);
