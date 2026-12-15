// Shared Playwright setup: serves CDN libraries from node_modules so tests run offline.
import {chromium} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const NM = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../node_modules');
export const SITE = process.env.SITE || 'http://localhost:8080/';
export async function browser(){
  // The pre-installed Chromium in cloud sessions, if there is one; otherwise Playwright's own.
  const exe = ['/opt/pw-browsers/chromium', '/opt/pw-browsers/chromium-1194/chrome-linux/chrome'].find(f => fs.existsSync(f));
  return chromium.launch({executablePath:exe});
}
export async function context(b, opts){
  const ctx = await b.newContext(Object.assign({viewport:{width:430, height:900}, acceptDownloads:true}, opts || {}));
  await ctx.route('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@*/dist/umd/supabase.js', r =>
    r.fulfill({body:fs.readFileSync(path.join(NM, '@supabase/supabase-js/dist/umd/supabase.js')), contentType:'text/javascript'}));
  await ctx.route('https://cdnjs.cloudflare.com/ajax/libs/jspdf/**', r =>
    r.fulfill({body:fs.readFileSync(path.join(NM, 'jspdf/dist/jspdf.umd.min.js')), contentType:'text/javascript'}));
  await ctx.route('https://cdnjs.cloudflare.com/ajax/libs/xlsx/**', r =>
    r.fulfill({body:fs.readFileSync(path.join(NM, 'xlsx/dist/xlsx.full.min.js')), contentType:'text/javascript'}));
  await ctx.route('https://cdnjs.cloudflare.com/ajax/libs/three.js/**', r =>
    r.fulfill({body:fs.readFileSync(path.join(NM, 'three/build/three.min.js')), contentType:'text/javascript'}));
  await ctx.route('https://cdn.jsdelivr.net/npm/globe.gl@*/dist/globe.gl.min.js', r =>
    r.fulfill({body:fs.readFileSync(path.join(NM, 'globe.gl/dist/globe.gl.min.js')), contentType:'text/javascript'}));
  await ctx.route('https://cdn.jsdelivr.net/npm/three-globe@*/example/img/*', r =>
    r.fulfill({body:fs.readFileSync(['three-globe', 'globe.gl/node_modules/three-globe'].map(d => path.join(NM, d, 'example/img/earth-night.jpg')).find(f => fs.existsSync(f))), contentType:'image/jpeg'}));
  await ctx.route('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/**', r =>
    r.fulfill({body:fs.readFileSync(path.join(NM, 'pdfjs-dist/build', r.request().url().split('/').pop())), contentType:'text/javascript'}));
  await ctx.route('https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/**', r =>
    r.fulfill({body:fs.readFileSync(path.join(NM, 'pdf-lib/dist/pdf-lib.min.js')), contentType:'text/javascript'}));
  await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.fulfill({body:'', contentType:'text/css'}));
  return ctx;
}
export async function page(ctx, errors){
  const p = await ctx.newPage();
  p.on('pageerror', e => errors.push('pageerror: ' + e.message));
  p.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  p.on('response', async r => { if (r.status() >= 400) errors.push('http ' + r.status() + ' ' + r.request().method() + ' ' + r.url() + ' ' + (await r.text().catch(() => '')).slice(0, 160)); });
  return p;
}

// Opens one of the app's main tabs. On a phone, Order portal, Sell to us, Buying, Accountant and Reports sit under More.
export async function goTab(P, name){
  const tab = P.locator('.tabs').getByRole('tab', {name});
  if (await tab.isVisible()) return tab.click();
  await P.locator('#moreTab').click();
  await P.getByRole('dialog', {name:'More'}).getByRole('button', {name}).click();
}
