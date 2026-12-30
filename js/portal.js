// Customer order portal (order.html?shop=<key>): wholesale customers sign up, wait for approval, then see the
// items in stock with exact quantities and order-size prices, fill a cart and send orders. Every read and write
// goes through the portal_* database functions (supabase/migrations/20261206100000_portal.sql), which only let an
// approved customer see the catalog and their own orders. Orders wait in Stockroom for the business to invoice.
(function(){
'use strict';
const CFG = window.STOCKROOM_CONFIG || {};
const sb = window.supabase && CFG.supabaseUrl ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey) : null;
const KEY = (new URLSearchParams(location.search).get('shop') || '').trim().toLowerCase();
const ITEM = (new URLSearchParams(location.search).get('item') || '').trim();   // an item's own order link
const $ = s => document.querySelector(s);
const main = $('#main');

function h(tag, props, ...kids){
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})){
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)){ if (k == null || k === false) continue; e.append(k.nodeType ? k : document.createTextNode(String(k))); }
  return e;
}
const money = n => (Number(n) || 0).toLocaleString(undefined, {style:'currency', currency:'USD', minimumFractionDigits:2, maximumFractionDigits:2});
const fmtN = n => (Number(n) || 0).toLocaleString();
const int = v => { const n = parseInt(v, 10); return isFinite(n) ? n : 0; };
const round2 = n => Math.round(n * 100) / 100;
let toastT = null;
function toast(t){ document.querySelector('.toast')?.remove(); clearTimeout(toastT); const el = h('div', {class:'toast', role:'status'}, t); document.body.append(el); toastT = setTimeout(() => el.remove(), 2600); }
const errText = e => (e && (e.message || e.error_description)) ? String(e.message || e.error_description) : 'Something went wrong. Please try again.';

/* ---------- categories, prices and sizes (the same rules as Stockroom's index.html) ---------- */
const CATS = [['squishy','Squishy'],['sneakers','Sneakers'],['clothing','Clothing'],['other','Other products']];
function catKey(v){ const t = String(v || '').trim().toLowerCase(); const hit = CATS.find(([k, l]) => k === t || l.toLowerCase() === t || (k !== 'other' && t.startsWith(k.slice(0, 5)))); return hit ? hit[0] : 'other'; }
const isSized = it => !!it.sizes;
const SIZE_SHORT = {mens:"Men's", womens:"Women's", gs:'GS', ps:'PS', td:'TD', apparel:''};
const APP_ORD = ['XXXS','XXS','XS','S','M','L','XL','XXL','XXXL','XXXXL'];
const szRank = k => /C$/i.test(k) ? 0 : /Y$/i.test(k) ? 1 : 2;
function sizeCmp(a, b){
  if (a === 'Unsized') return 1; if (b === 'Unsized') return -1;
  const ia = APP_ORD.indexOf(String(a).toUpperCase()), ib = APP_ORD.indexOf(String(b).toUpperCase());
  if (ia >= 0 && ib >= 0) return ia - ib; if (ia >= 0) return -1; if (ib >= 0) return 1;
  const na = parseFloat(a), nb = parseFloat(b);
  if (isFinite(na) && isFinite(nb)){ const ra = szRank(a), rb = szRank(b); if (ra !== rb) return ra - rb; if (na !== nb) return na - nb; }
  return String(a).localeCompare(String(b), undefined, {numeric:true});
}
const sizeList = it => Object.entries(it.sizes || {}).map(([k, v]) => [k, int(v)]).filter(([, v]) => v > 0).sort((a, b) => sizeCmp(a[0], b[0]));
let OQ = {medium:1000, large:5000};
function tierPrices(it){
  const sm = Number(it.price) || 0; let md = it.priceMedium != null ? Number(it.priceMedium) : null; let lg = it.priceLarge != null ? Number(it.priceLarge) : null;
  const tiers = (Array.isArray(it.tiers) ? it.tiers : []).filter(t => t && Number(t.min) > 1 && Number(t.price) >= 0).sort((a, b) => a.min - b.min);
  if (md == null && lg == null && tiers.length){ const lp = q => { let p = sm; for (const t of tiers) if (q >= t.min) p = Number(t.price); return p; }; md = lp(OQ.medium); lg = lp(OQ.large); }
  if (md == null) md = sm; if (lg == null) lg = md;
  return {small:sm, medium:md, large:lg};
}
const tierOf = q => q >= OQ.large ? 'large' : q >= OQ.medium ? 'medium' : 'small';
const priceFor = (it, q) => tierPrices(it)[tierOf(q)];
const ranges = () => ({small:'1–' + fmtN(OQ.medium - 1), medium:fmtN(OQ.medium) + '–' + fmtN(OQ.large - 1), large:fmtN(OQ.large) + '+'});
const photoUrl = p => p && sb ? sb.storage.from('photos').getPublicUrl(p).data.publicUrl : '';

/* ---------- state ---------- */
const S = {info:null, session:null, me:null, items:[], tab:'shop', q:'', cat:'all', orders:null, item:null, itemOpened:false, sms:null};
const cartKey = () => 'portal_cart_' + KEY + '_' + (S.session ? S.session.user.id : '');
let cart = [];   // [{id, size, qty}]
function loadCart(){ try { const c = JSON.parse(localStorage.getItem(cartKey()) || '[]'); cart = Array.isArray(c) ? c.filter(l => l && l.id && int(l.qty) > 0) : []; } catch(e){ cart = []; } }
function saveCart(){ try { if (cart.length) localStorage.setItem(cartKey(), JSON.stringify(cart)); else localStorage.removeItem(cartKey()); } catch(e){} drawCartBar(); }
const itemOf = id => S.items.find(i => i.id === id);
const lineQty = (id, size) => cart.filter(l => l.id === id && (l.size || '') === (size || '')).reduce((a, l) => a + int(l.qty), 0);
const itemQty = id => cart.filter(l => l.id === id).reduce((a, l) => a + int(l.qty), 0);
const lineTotal = l => { const it = itemOf(l.id); return it ? round2(int(l.qty) * priceFor(it, int(l.qty))) : 0; };
const cartTotal = () => round2(cart.reduce((a, l) => a + lineTotal(l), 0));
const cartHasRequest = () => cart.some(l => { const it = itemOf(l.id); return it && it.onRequest; });
const cartUnits = () => cart.reduce((a, l) => a + int(l.qty), 0);
function haveOf(it, size){ return size ? int((it.sizes || {})[size]) : int(it.qty); }
function setLine(id, size, qty){
  const it = itemOf(id); if (!it) return false;
  qty = Math.max(0, int(qty));
  const have = haveOf(it, size);
  if (qty > have){ toast('Only ' + fmtN(have) + ' left' + (size && size !== 'Unsized' ? ' in size ' + size : '') + '.'); qty = have; }
  const ln = cart.find(l => l.id === id && (l.size || '') === (size || ''));
  if (ln){ if (qty > 0) ln.qty = qty; else cart.splice(cart.indexOf(ln), 1); }
  else if (qty > 0) cart.push({id, size:size || '', qty});
  saveCart(); return true;
}

/* ---------- screens ---------- */
function screen(...kids){ main.replaceChildren(...kids.flat(Infinity).filter(k => k != null && k !== false)); window.scrollTo(0, 0); }
function closed(text){
  $('#tabs').hidden = true; $('#cartbar').hidden = true;
  screen(h('div', {class:'card auth'}, h('h1', {}, 'Order page not open'), h('p', {}, text || 'This order link is not open right now. Ask the business for a new link.')));
}

// Shipping address as four boxes, saved as one block of text ("street\ncity, ST ZIP").
function addrFields(){
  const street = h('input', {type:'text', autocomplete:'shipping street-address', placeholder:'Street address, suite or unit'});
  const city = h('input', {type:'text', autocomplete:'shipping address-level2', placeholder:'City'});
  const st = h('input', {type:'text', autocomplete:'shipping address-level1', placeholder:'State', maxlength:'30', style:'max-width:110px'});
  const zip = h('input', {type:'text', autocomplete:'shipping postal-code', inputmode:'numeric', placeholder:'ZIP', maxlength:'12', style:'max-width:120px'});
  const node = h('label', {class:'f'}, h('span', {}, 'Shipping address'), street, h('div', {style:'display:flex;gap:8px;margin-top:8px'}, city, st, zip));
  const value = () => [street.value.trim(), [city.value.trim(), [st.value.trim(), zip.value.trim()].filter(Boolean).join(' ')].filter(Boolean).join(', ')].filter(Boolean).join('\n');
  const missing = () => !street.value.trim() ? street : !city.value.trim() ? city : !st.value.trim() ? st : !zip.value.trim() ? zip : null;
  return {node, value, missing};
}
const phoneOk = v => String(v || '').replace(/\D/g, '').length >= 7;

// The business's customer types (CTYPES in Stockroom's index.html). "None of these" is saved as no type.
const KINDS = [['wholesale','Wholesale'],['retail','Retail store'],['streamer','Live streamer']];
function kindField(label, current){
  const sel = h('select', {}, h('option', {value:'', disabled:true, hidden:true}, 'Choose one'),
    KINDS.map(([k, l]) => h('option', {value:k}, l)), h('option', {value:'none'}, 'None of these'));
  sel.value = current || '';
  return {node:h('label', {class:'f'}, h('span', {}, label), sel), sel, missing:() => !sel.value, value:() => sel.value === 'none' ? '' : sel.value};
}

/* ---------- agreeing to text messages ---------- */
// Two separate choices, as the phone carriers require: texts about orders and questions, and marketing texts about new
// stock and deals. Shown only for a business that offers texts. The wording comes from the database (portal_sms_words,
// portal_sms_deals_words), which keeps the exact words with a yes. Both are optional and must never start ticked.
const smsLinks = () => h('p', {}, 'Both are optional. ', h('a', {href:'privacy.html', target:'_blank', rel:'noopener'}, 'Privacy Policy'), ' · ', h('a', {href:'terms.html', target:'_blank', rel:'noopener'}, 'Terms & Conditions'));
function smsField(){
  const words = S.sms && S.sms.wording || '', dwords = S.sms && S.sms.deals_wording || '';
  const box = h('input', {type:'checkbox'}), deals = h('input', {type:'checkbox'});
  return {box, deals,
    node:words ? h('div', {class:'smsok'}, h('label', {}, box, h('span', {}, words)), dwords ? h('label', {}, deals, h('span', {}, dwords)) : null, smsLinks()) : null,
    value:() => words ? {ok:box.checked, wording:words, dealsOk:dwords ? deals.checked : null, dealsWording:dwords, at:new Date().toISOString()} : null};
}
async function loadSms(){
  const {data} = await sb.rpc('portal_sms', {key:KEY}); S.sms = data && data[0] || null;
  // The business's legal name, in small print at the bottom: the phone carriers check that it is on the page.
  const who = S.sms && S.sms.business, shop = $('#cname').textContent; $('#legal').hidden = !who;
  $('#legal').textContent = who ? '© ' + new Date().getFullYear() + ' ' + who + '. ' + shop + ' is run by ' + who + '.' : '';
}
// Where someone with an account sees their answers and changes them.
function smsCard(){
  if (!S.sms || !(S.sms.wording || S.sms.ok || S.sms.deals_ok)) return null;
  const on = v => h('b', {}, v ? 'On' : 'Off');
  return h('div', {class:'smscard'}, h('span', {}, 'Order texts: ', on(S.sms.ok), ' · New stock and deals: ', on(S.sms.deals_ok)),
    h('button', {class:'linkbtn', type:'button', onclick:openSms}, 'Change'));
}
function openSms(){
  const f = smsField(), msg = h('p', {class:'msg', role:'status'});
  f.box.checked = !!S.sms.ok; f.deals.checked = !!S.sms.deals_ok;     // what they chose before
  const go = h('button', {class:'btn primary', type:'button', style:'width:100%'}, 'Save');
  go.addEventListener('click', async () => {
    go.disabled = true; msg.className = 'msg'; msg.textContent = '';
    for (const [about, now, was, shown] of [['orders', f.box.checked, S.sms.ok, S.sms.wording], ['deals', f.deals.checked, S.sms.deals_ok, S.sms.deals_wording]]){
      if (now === !!was) continue;
      const {error} = await sb.rpc('portal_sms_set', {key:KEY, turn_on:now, shown:shown || '', about});
      if (error){ msg.className = 'msg bad'; msg.textContent = errText(error); go.disabled = false; return; }
    }
    await loadSms(); closeSheet(); document.querySelectorAll('.smscard').forEach(c => c.replaceWith(smsCard() || '')); toast('Saved');
  });
  openSheet('Text messages', h('div', {}, h('p', {class:'note'}, 'Texts go to ' + (S.me.phone || 'your phone') + '. Tick what you want, untick what you don\'t.'), f.node, go, msg));
}

/* ---------- one item from its own link ---------- */
// Someone who taps an item's link sees it, picks a size and quantity, and signs up (or in) to order it. What they
// picked is kept until it has been sent, so it survives the confirmation email opening a new tab.
const wantKey = 'portal_want_' + KEY;
function wanted(){ try { const w = JSON.parse(localStorage.getItem(wantKey) || 'null'); return w && w.id && S.item && w.id === S.item.id ? w : null; } catch(e){ return null; } }
function setWanted(w){ try { if (w) localStorage.setItem(wantKey, JSON.stringify(w)); else localStorage.removeItem(wantKey); } catch(e){} }
const itemPrice = it => it.price != null ? money(it.price) + ' each' : 'Price on request';
const sizeName = (it, z) => z === 'Unsized' ? 'Unsized' : (SIZE_SHORT[it.sizeType] ? SIZE_SHORT[it.sizeType] + ' ' : '') + 'size ' + z;
function wantedNote(){
  const w = wanted(); if (!w) return null;
  return h('div', {class:'wanted', role:'note'}, S.item.photo ? h('img', {src:photoUrl(S.item.photo), alt:''}) : null,
    h('div', {}, h('b', {}, fmtN(w.qty) + ' × ' + S.item.name), h('span', {}, [w.size ? sizeName(S.item, w.size) : '', itemPrice(S.item)].filter(Boolean).join(' · '))));
}
function itemScreen(problem){
  $('#tabs').hidden = true; $('#cartbar').hidden = true;
  const it = S.item, w = wanted() || {}, sizes = it.sizes ? it.sizes.slice().sort(sizeCmp) : null;
  let size = sizes ? (sizes.includes(w.size) ? w.size : sizes.length === 1 ? sizes[0] : '') : '';
  const msg = h('p', {class:'msg' + (problem ? ' bad' : ''), role:'status'}, problem || '');
  const qty = h('input', {type:'number', min:'1', step:'1', inputmode:'numeric', value:String(w.qty || 1)});
  const grid = h('div', {class:'szgrid', role:'group', 'aria-label':'Size'});
  const drawSizes = () => grid.replaceChildren(...sizes.map(z => h('button', {class:'szb' + (z === size ? ' on' : ''), type:'button', 'aria-pressed':String(z === size), onclick:() => { size = z; drawSizes(); }}, h('b', {}, z))));
  if (sizes) drawSizes();
  const go = h('button', {class:'btn primary', type:'button', style:'width:100%'}, 'Order this item');
  go.addEventListener('click', async () => {
    const q = int(qty.value); msg.className = 'msg bad';
    if (sizes && !size){ msg.textContent = 'Pick a size.'; return; }
    if (q < 1){ msg.textContent = 'Enter how many you want.'; qty.focus(); return; }
    msg.textContent = ''; setWanted({id:it.id, size, qty:q});
    if (!S.session){ authScreen('signup'); return; }
    go.disabled = true; await afterSignIn();
  });
  screen(h('div', {class:'card auth itemone'},
    it.photo ? h('div', {class:'ph'}, h('img', {src:photoUrl(it.photo), alt:it.name, onerror:e => e.target.parentNode.remove()})) : null,
    h('h1', {}, it.name), h('p', {class:'price'}, itemPrice(it)),
    !it.inStock || (sizes && !sizes.length) ? h('p', {class:'msg bad'}, 'This item is sold out right now.') : [
      sizes ? h('div', {style:'margin:0 0 14px'}, h('span', {class:'lbl'}, (SIZE_SHORT[it.sizeType] ? SIZE_SHORT[it.sizeType] + ' size' : 'Size')), grid) : null,
      h('label', {class:'f'}, h('span', {}, 'How many'), qty), go, msg],
    S.session ? null : h('button', {class:'linkbtn', type:'button', onclick:() => authScreen('signin')}, 'Already have an account? Sign in')));
}
// Sends what they picked, for someone still waiting for approval. True once it is in.
async function sendWanted(){
  const w = wanted(); if (!w) return true;
  const {error} = await sb.rpc('portal_request_item', {key:KEY, item:w.id, size:w.size || '', qty:int(w.qty)});
  if (error){ itemScreen(errText(error)); return false; }
  setWanted(null); S.itemOpened = true; return true;
}

function authScreen(mode){
  $('#tabs').hidden = true; $('#signout').hidden = true; $('#cartbar').hidden = true;
  mode = mode || 'signup';
  const msg = h('p', {class:'msg', role:'status'});
  const email = h('input', {type:'email', autocomplete:'email', required:true, placeholder:'you@yourshop.com'});
  const pass = h('input', {type:'password', autocomplete:mode === 'signup' ? 'new-password' : 'current-password', required:true, minlength:'8'});
  const name = h('input', {type:'text', autocomplete:'name', placeholder:'Your name'});
  const shop = h('input', {type:'text', autocomplete:'organization', placeholder:'Shop or business name'});
  const phone = h('input', {type:'tel', autocomplete:'tel', placeholder:'Phone number'});
  const addr = addrFields(), kind = kindField('What kind of business are you?'), sms = smsField();
  const go = h('button', {class:'btn primary', type:'submit', style:'width:100%'}, mode === 'signup' ? (wanted() ? 'Create account and order' : 'Create account') : 'Sign in');
  const form = h('form', {novalidate:true},
    mode === 'signup' ? [h('label', {class:'f'}, h('span', {}, 'Your name'), name), h('label', {class:'f'}, h('span', {}, 'Shop or business'), shop), kind.node, h('label', {class:'f'}, h('span', {}, 'Phone'), phone), sms.node, addr.node] : null,
    h('label', {class:'f'}, h('span', {}, 'Email'), email),
    h('label', {class:'f'}, h('span', {}, mode === 'signup' ? 'Choose a password (8 or more characters)' : 'Password'), pass),
    go, msg,
    mode === 'signin' ? h('button', {class:'linkbtn', type:'button', onclick:() => forgot(email.value)}, 'Forgot your password?') : null);
  form.addEventListener('submit', async e => {
    e.preventDefault(); msg.className = 'msg'; msg.textContent = '';
    const em = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)){ msg.className = 'msg bad'; msg.textContent = 'Enter your email.'; email.focus(); return; }
    if (pass.value.length < 8){ msg.className = 'msg bad'; msg.textContent = 'The password needs 8 or more characters.'; pass.focus(); return; }
    if (mode === 'signup' && !name.value.trim()){ msg.className = 'msg bad'; msg.textContent = 'Add your name.'; name.focus(); return; }
    if (mode === 'signup' && kind.missing()){ msg.className = 'msg bad'; msg.textContent = 'Pick the one that fits you.'; kind.sel.focus(); return; }
    if (mode === 'signup' && !phoneOk(phone.value)){ msg.className = 'msg bad'; msg.textContent = 'Add your phone number.'; phone.focus(); return; }
    if (mode === 'signup' && addr.missing()){ msg.className = 'msg bad'; msg.textContent = 'Add your full shipping address.'; addr.missing().focus(); return; }
    go.disabled = true;
    try {
      if (mode === 'signup'){
        // Kept with the new sign-in too, so nothing is lost when they confirm their email on another device or tab.
        const details = {name:name.value.trim(), shop:shop.value.trim(), phone:phone.value.trim(), address:addr.value(), kind:kind.value(), sms:sms.value()};
        const {data, error} = await sb.auth.signUp({email:em, password:pass.value, options:{emailRedirectTo:location.href, data:{portal_join:{[KEY]:details}}}});
        if (error) throw error;
        try { (wanted() ? localStorage : sessionStorage).setItem('portal_join_' + KEY, JSON.stringify(details)); } catch(e){}
        if (!data.session){ msg.className = 'msg ok'; msg.textContent = wanted() ? 'Check your email and tap the link in it. That confirms your address and sends your order.' : 'Check your email to confirm your address. Then come back to this page in about an hour (at most 24 hours) and sign in to see our stock once we have approved you.'; go.disabled = false; return; }
        S.session = data.session; await afterSignIn();
      } else {
        const {data, error} = await sb.auth.signInWithPassword({email:em, password:pass.value});
        if (error) throw error;
        S.session = data.session; await afterSignIn();
      }
    } catch(err){ msg.className = 'msg bad'; msg.textContent = /invalid login/i.test(err.message || '') ? 'That email and password do not match.' : /already registered/i.test(err.message || '') ? 'That email already has an account. Sign in instead.' : errText(err); go.disabled = false; }
  });
  const seg = h('div', {class:'seg', role:'tablist'},
    h('button', {type:'button', role:'tab', 'aria-selected':String(mode === 'signup'), onclick:() => authScreen('signup')}, 'New customer'),
    h('button', {type:'button', role:'tab', 'aria-selected':String(mode === 'signin'), onclick:() => authScreen('signin')}, 'Sign in'));
  screen(h('div', {class:'card auth'},
    wantedNote() || (mode === 'signup' ? checkBack() : null),
    S.item ? h('button', {class:'linkbtn', type:'button', style:'margin:0 0 10px', onclick:() => itemScreen()}, 'Back to the item') : null,
    h('h1', {}, mode === 'signup' ? (wanted() ? 'Create your account to order' : 'Wholesale account') : 'Welcome back'),
    h('p', {}, mode === 'signup' && wanted() ? 'We look over every new account, then confirm your order. You only sign up once.' : mode === 'signup' ? 'Create an account to see our stock and wholesale prices.' : 'Sign in to see stock and place orders.'),
    seg, form,
    S.info && S.info.welcome ? h('div', {class:'welcome'}, S.info.welcome) : null));
}
// Sign-up is not instant: say so plainly, at the top, so people know to come back once approved.
function checkBack(){
  return h('div', {class:'checkback', role:'note'},
    h('b', {}, 'Signing up does not show stock right away'),
    h('span', {}, 'We look over every new account by hand. Come back to this page in about an hour (at most 24 hours) and sign in to see our stock and wholesale prices. Bookmark this page so you can find it again.'));
}
async function forgot(em){
  em = String(em || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)){ toast('Type your email above first.'); return; }
  const {error} = await sb.auth.resetPasswordForEmail(em, {redirectTo:location.href});
  toast(error ? errText(error) : 'Check your email for a link to set a new password.');
}
function newPasswordScreen(){
  const pass = h('input', {type:'password', autocomplete:'new-password', minlength:'8'});
  const msg = h('p', {class:'msg'});
  const go = h('button', {class:'btn primary', type:'submit', style:'width:100%'}, 'Save new password');
  const form = h('form', {}, h('label', {class:'f'}, h('span', {}, 'New password (8 or more characters)'), pass), go, msg);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (pass.value.length < 8){ msg.className = 'msg bad'; msg.textContent = 'The password needs 8 or more characters.'; return; }
    go.disabled = true;
    const {error} = await sb.auth.updateUser({password:pass.value});
    if (error){ msg.className = 'msg bad'; msg.textContent = errText(error); go.disabled = false; return; }
    toast('Password saved'); afterSignIn();
  });
  screen(h('div', {class:'card auth'}, h('h1', {}, 'Set a new password'), form));
}

function joinScreen(){
  $('#tabs').hidden = true; $('#cartbar').hidden = true; $('#signout').hidden = false;
  const em = S.session.user.email || '';
  const name = h('input', {type:'text', autocomplete:'name'}), shop = h('input', {type:'text', autocomplete:'organization'}), phone = h('input', {type:'tel', autocomplete:'tel'});
  const addr = addrFields(), kind = kindField('What kind of business are you?'), sms = smsField();
  const msg = h('p', {class:'msg'});
  const go = h('button', {class:'btn primary', type:'submit', style:'width:100%'}, 'Ask for access');
  const form = h('form', {}, h('label', {class:'f'}, h('span', {}, 'Your name'), name), h('label', {class:'f'}, h('span', {}, 'Shop or business'), shop), kind.node, h('label', {class:'f'}, h('span', {}, 'Phone'), phone), sms.node, addr.node, go, msg);
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!name.value.trim()){ msg.className = 'msg bad'; msg.textContent = 'Add your name.'; return; }
    if (kind.missing()){ msg.className = 'msg bad'; msg.textContent = 'Pick the one that fits you.'; kind.sel.focus(); return; }
    if (!phoneOk(phone.value)){ msg.className = 'msg bad'; msg.textContent = 'Add your phone number.'; phone.focus(); return; }
    if (addr.missing()){ msg.className = 'msg bad'; msg.textContent = 'Add your full shipping address.'; addr.missing().focus(); return; }
    go.disabled = true;
    try { await join({name:name.value.trim(), shop:shop.value.trim(), phone:phone.value.trim(), address:addr.value(), kind:kind.value(), sms:sms.value()}); await afterSignIn(); }
    catch(err){ msg.className = 'msg bad'; msg.textContent = errText(err); go.disabled = false; }
  });
  screen(h('div', {class:'card auth'}, wantedNote() || checkBack(), h('h1', {}, 'Ask for a wholesale account'), h('p', {}, 'Signed in as ' + em + '. Tell us who you are and we will approve your account.'), form));
}
async function join(d){
  const {error} = await sb.rpc('portal_join', {key:KEY, name:d.name, shop:d.shop || '', phone:d.phone || '', address:d.address || '', kind:d.kind || '',
    sms_ok:d.sms ? d.sms.ok : null, sms_wording:d.sms ? d.sms.wording : '', sms_agreed_at:d.sms ? d.sms.at : null,
    ...(d.sms && d.sms.dealsOk != null ? {deals_ok:d.sms.dealsOk, deals_wording:d.sms.dealsWording} : {})});
  if (error) throw error;
  try { sessionStorage.removeItem('portal_join_' + KEY); localStorage.removeItem('portal_join_' + KEY); } catch(e){}
  const m = S.session && S.session.user.user_metadata;
  if (m && m.portal_join) await sb.auth.updateUser({data:{portal_join:null}}).catch(() => {});
}
async function pendingScreen(){
  // Orders sent from an item's link while waiting (none before that database update).
  const {data} = await sb.rpc('portal_my_requests', {key:KEY}), sent = data || [], waiting = sent.some(o => o.status === 'new');
  $('#tabs').hidden = true; $('#cartbar').hidden = true; $('#signout').hidden = false;
  screen(h('div', {class:'card auth'}, h('h1', {}, 'Thanks, ' + (S.me.name || 'there') + '!'),
    waiting ? h('p', {}, 'We have your order. We look over new accounts by hand, then confirm it. Your account is waiting for approval.')
      : h('p', {}, 'Your account is waiting for approval. Once it is approved, this page will show our stock and wholesale prices.'),
    sent.map(o => h('div', {class:'order', style:'margin:0 0 12px'},
      h('div', {class:'hd'}, h('b', {}, 'Your order'), h('span', {class:'badge ' + (STATUS[o.status] || ['', 'b-cancelled'])[1]}, (STATUS[o.status] || [o.status])[0])),
      h('ul', {}, (o.lines || []).map(l => h('li', {}, fmtN(l.qty) + ' × ' + l.name + (l.size ? ' (size ' + l.size + ')' : '') + ' · ' + (l.on_request ? 'price on request' : money(l.price) + ' each')))),
      o.reply ? h('p', {style:'margin:8px 0 0'}, h('b', {}, 'From us: '), o.reply) : null)),
    h('div', {class:'checkback', role:'note'}, h('b', {}, 'Come back in about an hour'),
      h('span', {}, 'Approval can take up to 24 hours. Bookmark this page, then come back and sign in with the same email and password to see our stock.')),
    h('button', {class:'btn', type:'button', onclick:() => afterSignIn()}, 'Check again'), smsCard()));
}

/* ---------- shop ---------- */
function setTab(t){
  S.tab = t;
  document.querySelectorAll('#tabs .tab').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === t)));
  if (t === 'orders') drawOrders(); else drawShop();
}
function priceGrid(it, q){
  if (it.onRequest) return h('div', {class:'meta'}, h('b', {style:'font-size:18px;color:var(--ink)'}, 'Price on request'), 'we confirm it with your order');
  const t = tierPrices(it), r = ranges(), cur = q > 0 ? tierOf(q) : '';
  if (t.small === t.medium && t.medium === t.large) return h('div', {class:'meta'}, h('b', {style:'font-size:18px;color:var(--ink)'}, money(t.small)), 'each');
  return h('div', {class:'p3'}, [['small','Small'],['medium','Medium'],['large','Large']].map(([k, l]) =>
    h('div', {class:cur === k ? 'on' : null}, h('span', {}, l + ' · ' + r[k]), h('b', {}, money(t[k])))));
}
function itemCard(it){
  const photo = photoUrl(it.photo);
  const card = h('article', {class:'item'});
  const draw = () => {
    const inCart = itemQty(it.id);
    const head = photo ? [h('div', {class:'ph'}, h('img', {src:photo, alt:'', loading:'lazy', onerror:e => e.target.parentNode.remove()}))] : [];
    const body = h('div', {class:'bd'},
      h('h3', {}, it.name),
      h('div', {class:'meta'}, it.sku ? h('span', {class:'sku'}, it.sku) : null,
        h('span', {class:'stock' + (it.qty <= 5 ? ' low' : '')}, fmtN(it.qty) + ' in stock'),
        it.caseQty > 1 ? h('span', {}, 'Case of ' + fmtN(it.caseQty)) : null,
        inCart ? h('span', {style:'color:var(--accent-text);font-weight:600'}, fmtN(inCart) + ' in cart') : null),
      priceGrid(it, isSized(it) ? 0 : lineQty(it.id, '')));
    if (isSized(it)){
      const tp = SIZE_SHORT[it.sizeType];
      body.append(h('div', {class:'meta'}, (tp ? tp + ' sizes' : 'Sizes') + ' · tap to add one, tap again for more'));
      body.append(h('div', {class:'szgrid'}, sizeList(it).map(([k, v]) => {
        const n = lineQty(it.id, k);
        return h('button', {class:'szb' + (n ? ' on' : ''), type:'button', disabled:n >= v ? true : null, 'aria-label':(k === 'Unsized' ? 'Unsized' : 'Size ' + k) + ', ' + v + ' left' + (n ? ', ' + n + ' in cart' : ''),
          onclick:() => { setLine(it.id, k, n + 1); draw(); }}, h('b', {}, k), h('span', {}, n ? n + ' of ' + v : v + ' left'));
      })));
    } else {
      const cur = lineQty(it.id, '');
      const qty = h('input', {type:'number', min:'1', step:it.caseQty > 1 ? String(it.caseQty) : '1', inputmode:'numeric', value:String(cur || (it.caseQty > 1 ? it.caseQty : 1)), 'aria-label':'Quantity of ' + it.name});
      body.append(h('div', {class:'addrow'}, qty, h('button', {class:'btn primary', type:'button', onclick:() => { const q = int(qty.value); if (q < 1){ toast('Enter a quantity.'); return; } setLine(it.id, '', q); toast(cur ? 'Cart updated' : 'Added to cart'); draw(); }}, cur ? 'Update cart' : 'Add to cart')));
    }
    card.replaceChildren(...head, body);
  };
  draw();
  return card;
}
function drawShop(){
  const cats = CATS.filter(([k]) => S.items.some(i => catKey(i.category) === k));
  const search = h('input', {type:'search', placeholder:'Search by name or SKU', value:S.q, 'aria-label':'Search items', autocomplete:'off'});
  let st = null;
  search.addEventListener('input', () => { clearTimeout(st); st = setTimeout(() => { S.q = search.value; grid.replaceChildren(...cards()); }, 150); });
  const cards = () => { const tt = S.q.trim().toLowerCase(); const l = S.items.filter(i => (S.cat === 'all' || catKey(i.category) === S.cat) && (!tt || [i.name, i.sku].some(v => String(v || '').toLowerCase().includes(tt)))); return l.length ? l.map(itemCard) : [h('p', {class:'empty'}, tt ? 'No items match "' + S.q.trim() + '".' : 'Nothing in stock here right now.')]; };
  const grid = h('div', {class:'grid'}, cards());
  screen(
    S.info.welcome ? h('div', {class:'welcome'}, S.info.welcome) : null,
    h('div', {class:'toolbar'}, search),
    cats.length > 1 ? h('div', {class:'chips'}, [['all', 'All']].concat(cats).map(([k, l]) => h('button', {class:'chip', type:'button', 'aria-pressed':String(S.cat === k), onclick:() => { S.cat = k; drawShop(); }}, l))) : null,
    h('p', {class:'note'}, 'Prices are each, by how many units of an item (and size) you order: Small ' + ranges().small + ', Medium ' + ranges().medium + ', Large ' + ranges().large + ' units.'),
    grid, smsCard());
  drawCartBar();
}
function drawCartBar(){
  const bar = $('#cartbar'); const n = cartUnits();
  bar.hidden = !(S.me && S.me.status === 'approved') || !n;
  $('#cartbtn').replaceChildren(h('span', {class:'n'}, fmtN(n)), h('span', {}, 'Review order'), h('span', {}, money(cartTotal())));
}

/* ---------- cart sheet ---------- */
let sheetEl = null;
function openSheet(title, body){
  closeSheet();
  sheetEl = h('div', {class:'sheet-bg', onclick:e => { if (e.target === sheetEl) closeSheet(); }},
    h('div', {class:'sheet', role:'dialog', 'aria-modal':'true', 'aria-label':title},
      h('div', {class:'sheet-h'}, h('h2', {}, title), h('button', {class:'x', type:'button', 'aria-label':'Close', onclick:closeSheet}, '×')), body));
  document.body.append(sheetEl); document.body.style.overflow = 'hidden';
}
function closeSheet(){ if (sheetEl){ sheetEl.remove(); sheetEl = null; document.body.style.overflow = ''; } }
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });

function openCart(){
  const box = h('div', {});
  const note = h('textarea', {rows:'3', maxlength:'1000', placeholder:'Anything we should know (delivery, timing, substitutions)'});
  try { note.value = sessionStorage.getItem('portal_note_' + KEY) || ''; } catch(e){}
  note.addEventListener('input', () => { try { sessionStorage.setItem('portal_note_' + KEY, note.value); } catch(e){} });
  const msg = h('p', {class:'msg', role:'status'});
  const send = h('button', {class:'btn primary', type:'button', style:'width:100%;margin-top:10px'}, 'Send order');
  const draw = () => {
    cart = cart.filter(l => itemOf(l.id));
    if (!cart.length){ box.replaceChildren(h('p', {class:'empty'}, 'Your cart is empty.')); send.hidden = true; return; }
    send.hidden = false;
    box.replaceChildren(...cart.map(l => {
      const it = itemOf(l.id); const q = int(l.qty); const p = priceFor(it, q);
      const qty = h('input', {type:'number', min:'0', inputmode:'numeric', value:String(q), 'aria-label':'Quantity'});
      qty.addEventListener('change', () => { setLine(l.id, l.size, int(qty.value)); draw(); });
      const nextTier = tierOf(q) === 'small' ? OQ.medium : tierOf(q) === 'medium' ? OQ.large : 0;
      const better = !it.onRequest && nextTier && tierPrices(it)[tierOf(nextTier)] < p ? 'Order ' + fmtN(nextTier) + '+ for ' + money(tierPrices(it)[tierOf(nextTier)]) + ' each' : '';
      return h('div', {class:'cline'},
        h('div', {}, h('div', {class:'nm'}, it.name + (l.size ? ' · ' + (l.size === 'Unsized' ? 'Unsized' : (SIZE_SHORT[it.sizeType] ? SIZE_SHORT[it.sizeType] + ' ' : '') + 'Size ' + l.size) : '')),
          h('div', {class:'sub'}, (it.sku ? it.sku + ' · ' : '') + (it.onRequest ? 'Price on request' : money(p) + ' each') + (better ? ' · ' + better : ''))),
        h('div', {class:'amt'}, it.onRequest ? '—' : money(round2(q * p))),
        h('div', {class:'qtyrow'},
          h('button', {type:'button', 'aria-label':'One less', onclick:() => { setLine(l.id, l.size, q - 1); draw(); }}, '−'), qty,
          h('button', {type:'button', 'aria-label':'One more', onclick:() => { setLine(l.id, l.size, q + 1); draw(); }}, '+'),
          h('button', {type:'button', 'aria-label':'Remove', style:'width:auto;padding:0 10px;font-size:13px', onclick:() => { setLine(l.id, l.size, 0); draw(); }}, 'Remove')),
        h('div', {}));
    }), h('div', {class:'tot'}, h('span', {}, fmtN(cartUnits()) + ' units'), h('span', {}, money(cartTotal()) + (cartHasRequest() ? ' + items priced on request' : ''))),
      h('p', {class:'note', style:'margin:0 0 12px'}, 'We confirm every order and send the invoice. Prices and stock are checked again when we confirm.'),
      h('label', {class:'f'}, h('span', {}, 'Note (optional)'), note));
  };
  send.addEventListener('click', async () => {
    msg.className = 'msg'; msg.textContent = ''; send.disabled = true; send.textContent = 'Sending…';
    const {error} = await sb.rpc('portal_place_order', {key:KEY, lines:cart.map(l => ({id:l.id, size:l.size || '', qty:int(l.qty)})), note:note.value.trim()});
    if (error){
      msg.className = 'msg bad'; msg.textContent = errText(error); send.disabled = false; send.textContent = 'Send order';
      await loadCatalog(); draw(); return;
    }
    cart = []; saveCart(); try { sessionStorage.removeItem('portal_note_' + KEY); } catch(e){}
    closeSheet(); S.orders = null; toast('Order sent. We will confirm it soon.');
    await loadCatalog(); setTab('orders');
  });
  draw();
  openSheet('Your order', h('div', {}, box, send, msg));
}

/* ---------- my orders ---------- */
// Carrier tracking pages (the same as trackUrl in index.html).
function trackUrl(carrier, n){
  const t = encodeURIComponent(n);
  return carrier === 'USPS' ? 'https://tools.usps.com/go/TrackConfirmAction?tLabels=' + t
    : carrier === 'UPS' ? 'https://www.ups.com/track?tracknum=' + t
    : carrier === 'FedEx' ? 'https://www.fedex.com/fedextrack/?trknbr=' + t
    : carrier === 'DHL' ? 'https://www.dhl.com/en/express/tracking.html?AWB=' + t : '';
}
// A shipped order: "Shipped · UPS 1Z…", the last tracking status, and a link to the carrier's page.
function shipLine(o){
  if (!o.tracking && !o.carrier) return null;
  const url = o.tracking ? trackUrl(o.carrier, o.tracking) : '';
  const status = o.track_status || (o.delivered ? 'Delivered' : '');
  return h('div', {class:'ship', style:'margin:10px 0 0;padding:10px 12px;border-radius:12px;background:var(--bg);border:1px solid var(--line);font-size:14px'},
    h('div', {}, h('b', {}, o.delivered ? 'Delivered' : 'Shipped'), ' · ', [o.carrier, o.tracking].filter(Boolean).join(' ')),
    status && status !== 'Delivered' ? h('div', {class:'track-status', style:'color:var(--muted);margin-top:2px'}, status) : null,
    url ? h('a', {class:'btn sm track', href:url, target:'_blank', rel:'noopener', style:'margin-top:8px;display:inline-flex;text-decoration:none'}, 'Track package') : null);
}
const STATUS = {new:['Waiting for confirmation', 'b-new'], invoiced:['Confirmed', 'b-invoiced'], declined:['Declined', 'b-declined'], cancelled:['Cancelled', 'b-cancelled']};
async function drawOrders(){
  $('#cartbar').hidden = true;
  if (!S.orders) screen(h('p', {class:'empty'}, 'Loading your orders…'));
  const {data, error} = await sb.rpc('portal_my_orders', {key:KEY});
  if (S.tab !== 'orders') return;
  if (error){ screen(h('p', {class:'empty'}, errText(error))); return; }
  S.orders = data || [];
  // Invoices still owed that can be paid by card (when the seller takes card payments).
  const pay = await sb.rpc('portal_my_payments', {key:KEY});
  if (S.tab !== 'orders') return;
  const owed = !pay.error && pay.data || [];
  const payUrl = t => new URL('pay.html?t=' + encodeURIComponent(t), location.href.split(/[?#]/)[0]).href;
  screen(owed.length ? h('div', {class:'order', style:'margin-top:20px'},
      h('div', {class:'hd'}, h('b', {}, 'To pay'), h('span', {class:'badge b-new'}, money(owed.reduce((a, v) => a + Number(v.due || 0), 0)) + ' owed')),
      owed.map(v => h('div', {class:'meta', style:'display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:8px'},
        h('span', {}, 'Invoice ' + v.invoice_no + ' · ' + money(v.due) + (Number(v.due) < Number(v.total) - 0.004 ? ' of ' + money(v.total) : '')),
        h('a', {class:'btn sm primary', href:payUrl(v.pay_token), style:'text-decoration:none'}, 'Pay by card')))) : null,
    smsCard(), h('h2', {style:'margin:20px 0 12px'}, 'My orders'),
    S.orders.length ? S.orders.map(o => {
      const [label, cls] = STATUS[o.status] || [o.status, 'b-cancelled'];
      return h('div', {class:'order'},
        h('div', {class:'hd'}, h('b', {}, new Date(o.created_at).toLocaleString(undefined, {month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit'})),
          h('span', {class:'badge ' + cls}, label + (o.status === 'invoiced' && o.invoice_no ? ' · ' + o.invoice_no : ''))),
        h('ul', {}, (o.lines || []).map(l => h('li', {}, fmtN(l.qty) + ' × ' + l.name + (l.size ? ' (size ' + l.size + ')' : '') + ' · ' + (l.on_request ? 'price on request' : money(l.price) + ' each')))),
        h('div', {class:'meta'}, 'Estimated total ' + money(o.est_total) + ((o.lines || []).some(l => l.on_request) ? ' plus items priced on request' : ''), o.note ? ' · Note: ' + o.note : ''),
        o.reply ? h('p', {style:'margin:8px 0 0'}, h('b', {}, 'From us: '), o.reply) : null,
        shipLine(o),
        o.status === 'new' ? h('button', {class:'btn sm', type:'button', style:'margin-top:10px', onclick:async e => {
          e.currentTarget.disabled = true;
          const {error} = await sb.rpc('portal_cancel', {key:KEY, order_id:o.id});
          toast(error ? errText(error) : 'Order cancelled'); drawOrders();
        }}, 'Cancel this order') : null);
    }) : h('p', {class:'empty'}, 'No orders yet.'));
}

/* ---------- start ---------- */
async function loadCatalog(){
  const {data, error} = await sb.rpc('portal_catalog', {key:KEY});
  if (error) throw error;
  OQ = data.order_sizes || OQ; S.items = data.items || [];
  // Keep the cart within what is in stock now.
  cart = cart.filter(l => { const it = itemOf(l.id); if (!it) return false; const have = haveOf(it, l.size); if (int(l.qty) > have) l.qty = have; return int(l.qty) > 0; });
  saveCart();
}
async function afterSignIn(){
  const {data:{session}} = await sb.auth.getSession(); S.session = session;
  if (!session){ authScreen('signup'); return; }
  $('#signout').hidden = false;
  let {data, error} = await sb.rpc('portal_me', {key:KEY});
  if (error){ closed(errText(error)); return; }
  S.me = data && data[0] || null;
  if (!S.me){
    let pend = null; try { pend = JSON.parse(sessionStorage.getItem('portal_join_' + KEY) || localStorage.getItem('portal_join_' + KEY) || 'null'); } catch(e){}
    const kept = (session.user.user_metadata || {}).portal_join;
    pend = pend || kept && kept[KEY] || null;
    if (pend && pend.name){
      try { await join(pend); ({data} = await sb.rpc('portal_me', {key:KEY})); S.me = data && data[0] || null; } catch(e){}
    }
  }
  await loadSms();
  if (!S.me){ joinScreen(); return; }
  if (S.me.status !== 'approved'){
    if (S.item && !S.itemOpened && !wanted()){ S.itemOpened = true; itemScreen(); return; }
    if (await sendWanted()) await pendingScreen();
    return;
  }
  loadCart();
  try { await loadCatalog(); } catch(e){ closed(errText(e)); return; }
  $('#tabs').hidden = false;
  setTab(S.tab);
  if (ITEM && !S.itemOpened) openLinked();
}
// An approved customer who came from an item's link: what they picked goes in the cart, else the item opens on its own.
function openLinked(){
  S.itemOpened = true;
  const it = itemOf(ITEM), w = wanted(); setWanted(null);
  if (!it){ toast('That item is not in stock right now.'); return; }
  if (w && setLine(it.id, w.size || '', Math.max(w.qty, lineQty(it.id, w.size)))){ drawShop(); openCart(); return; }
  openSheet('Order this item', h('div', {}, itemCard(it), h('button', {class:'btn', type:'button', style:'width:100%;margin-top:10px', onclick:() => { if (cart.length) openCart(); else toast('Add it to your cart first.'); }}, 'Review order')));
}
async function start(){
  if (!sb){ closed('This page is not set up yet.'); return; }
  if (!KEY){ closed('This link is missing the shop name. Ask the business for the full link.'); return; }
  $('#tabs').addEventListener('click', e => { const b = e.target.closest('.tab'); if (b) setTab(b.dataset.tab); });
  $('#cartbtn').addEventListener('click', openCart);
  $('#signout').addEventListener('click', async () => { await sb.auth.signOut(); S.session = null; S.me = null; S.items = []; S.orders = null; cart = []; authScreen('signin'); });
  const {data, error} = await sb.rpc('portal_info', {key:KEY});
  S.info = data && data[0];
  if (error || !S.info){ closed(); return; }
  document.title = S.info.company_name + ' · Wholesale orders';
  $('#cname').textContent = S.info.company_name;
  if (S.info.logo){ $('#logo').src = S.info.logo; $('#logo').hidden = false; }
  await loadSms();
  if (ITEM){ const r = await sb.rpc('portal_item', {key:KEY, item:ITEM}); S.item = r.data || null; }
  let recovering = /type=recovery/.test(location.hash);
  sb.auth.onAuthStateChange(ev => { if (ev === 'PASSWORD_RECOVERY'){ recovering = true; newPasswordScreen(); } });
  if (recovering) return;
  const {data:{session}} = await sb.auth.getSession();
  if (session) afterSignIn(); else if (S.item) itemScreen(); else authScreen('signup');
}
start();
})();
