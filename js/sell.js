// "Sell to us" page (sell.html?shop=<key>): people who want to sell stock to the business make an account, list
// their items with their price each, add photos and a note, and send it as an offer. The business answers in
// Stockroom (accept, counter with its own prices, or decline) and the seller sees the answer here, where they can
// accept or turn down a counter. Every read and write goes through the sell_* database functions
// (supabase/migrations/20261218000000_sell_portal.sql), which only show a seller their own account and offers.
// Photos go to the private "offers" bucket in the seller's own folder (<company id>/<user id>/<random>.jpg).
(function(){
'use strict';
const CFG = window.STOCKROOM_CONFIG || {};
const sb = window.supabase && CFG.supabaseUrl ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey) : null;
const KEY = (new URLSearchParams(location.search).get('shop') || '').trim().toLowerCase();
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
const round2 = n => Math.round(n * 100) / 100;
let toastT = null;
function toast(t){ document.querySelector('.toast')?.remove(); clearTimeout(toastT); const el = h('div', {class:'toast', role:'status'}, t); document.body.append(el); toastT = setTimeout(() => el.remove(), 2600); }
const errText = e => (e && (e.message || e.error_description)) ? String(e.message || e.error_description) : 'Something went wrong. Please try again.';
const phoneOk = v => String(v || '').replace(/\D/g, '').length >= 7;

/* ---------- what can be sold ---------- */
const CATS = [['sneakers','Sneakers'],['squishy','Squishy'],['clothing','Clothing'],['other','Other']];
const CONDS = [['new','New'],['new_no_box','New, no box'],['used','Used']];
const catLabel = k => (CATS.find(c => c[0] === k) || CATS[3])[1];
const condLabel = k => (CONDS.find(c => c[0] === k) || CONDS[0])[1];
const hasSize = cat => cat === 'sneakers' || cat === 'clothing';
const MAX_PHOTOS = 12, MAX_ITEMS = 100;
const STATUS = {
  new:['Waiting for an answer', 'b-new'], countered:['They made you an offer', 'b-counter'], accepted:['Deal agreed', 'b-ok'],
  bought:['Bought – thank you', 'b-ok'], declined:['Declined', 'b-bad'], passed:['You said no', 'b-off'], withdrawn:['Withdrawn', 'b-off']};

/* ---------- state ---------- */
const S = {info:null, session:null, me:null, tab:'sell', offers:null};
const blankItem = () => ({name:'', sku:'', category:'sneakers', size:'', condition:'new', qty:'1', price:''});
let draft = {items:[blankItem()], photos:[], note:''};
let uploading = 0;
const draftKey = () => 'sell_draft_' + KEY + '_' + (S.session ? S.session.user.id : '');
function loadDraft(){
  try {
    const d = JSON.parse(localStorage.getItem(draftKey()) || 'null');
    if (d && Array.isArray(d.items) && d.items.length){
      draft = {items:d.items.slice(0, MAX_ITEMS).map(i => Object.assign(blankItem(), i)),
        photos:(Array.isArray(d.photos) ? d.photos : []).filter(p => typeof p === 'string' && S.me && p.startsWith(S.me.folder + '/')).slice(0, MAX_PHOTOS),
        note:String(d.note || '')};
      return;
    }
  } catch(e){}
  draft = {items:[blankItem()], photos:[], note:''};
}
function saveDraft(){
  try {
    const empty = draft.items.every(i => !i.name.trim() && !i.sku.trim() && !String(i.price).trim()) && !draft.photos.length && !draft.note.trim();
    if (empty) localStorage.removeItem(draftKey()); else localStorage.setItem(draftKey(), JSON.stringify(draft));
  } catch(e){}
}
function clearDraft(){ draft = {items:[blankItem()], photos:[], note:''}; try { localStorage.removeItem(draftKey()); } catch(e){} }

/* ---------- photos (private bucket: download through the signed-in session) ---------- */
const photoCache = new Map();   // path -> Promise<object URL>
function photoURL(path){
  if (!photoCache.has(path)){
    photoCache.set(path, sb.storage.from('offers').download(path).then(({data, error}) => {
      if (error || !data) throw error || new Error('missing');
      return URL.createObjectURL(data);
    }).catch(e => { photoCache.delete(path); throw e; }));
  }
  return photoCache.get(path);
}
function photoImg(path, alt){
  const img = h('img', {alt:alt || '', loading:'lazy'});
  photoURL(path).then(u => { img.src = u; }).catch(() => { img.alt = 'Photo not available'; });
  return img;
}
const randomName = () => (window.crypto && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)).replace(/[^A-Za-z0-9-]/g, '');
// A photo as a JPEG at most 1600 px on its long side.
function shrink(file){
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const sc = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * sc)), ht = Math.max(1, Math.round(img.naturalHeight * sc));
      const c = document.createElement('canvas'); c.width = w; c.height = ht;
      const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, ht); g.drawImage(img, 0, 0, w, ht);
      c.toBlob(b => b ? resolve(b) : reject(new Error('That photo could not be read.')), 'image/jpeg', 0.85);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That photo could not be read. Try a JPEG or PNG.')); };
    img.src = url;
  });
}

/* ---------- screens ---------- */
function screen(...kids){ main.replaceChildren(...kids.flat(Infinity).filter(k => k != null && k !== false)); window.scrollTo(0, 0); }
function closed(text){
  $('#tabs').hidden = true;
  screen(h('div', {class:'card auth'}, h('h1', {}, 'Sell page not open'), h('p', {}, text || 'This sell link is not open right now. Ask the business for a new link.')));
}

// The business's customer types (CTYPES in Stockroom's index.html). "None of these" is saved as no type.
const KINDS = [['wholesale','Wholesale'],['retail','Retail store'],['streamer','Live streamer']];
function kindField(label, current){
  const sel = h('select', {}, h('option', {value:'', disabled:true, hidden:true}, 'Choose one'),
    KINDS.map(([k, l]) => h('option', {value:k}, l)), h('option', {value:'none'}, 'None of these'));
  sel.value = current || '';
  return {node:h('label', {class:'f'}, h('span', {}, label), sel), sel, missing:() => !sel.value, value:() => sel.value === 'none' ? '' : sel.value};
}

// Leave to text offers. Never ticked for them and never needed (US marketing-text rules); the answer is saved with the
// sign-up. If this wording changes, keep: who texts, that it is marketing and may be automated, optional, rates, STOP.
function textField(why, current){
  const box = h('input', {type:'checkbox', 'aria-describedby':'textfine'}); box.checked = !!current;
  return {node:h('div', {class:'textok'}, h('label', {}, box, h('span', {}, 'OK to text me offers')),
    h('p', {id:'textfine'}, 'Optional. ' + S.info.company_name + ' can send recurring marketing texts, some of them automated, to the phone number above. ' + why + ' Message frequency varies. Message and data rates may apply. Reply STOP to stop.')), value:() => box.checked};
}

function authScreen(mode){
  $('#tabs').hidden = true; $('#signout').hidden = true;
  mode = mode || 'signup';
  const msg = h('p', {class:'msg', role:'status'});
  const email = h('input', {type:'email', autocomplete:'email', required:true, placeholder:'you@example.com'});
  const pass = h('input', {type:'password', autocomplete:mode === 'signup' ? 'new-password' : 'current-password', required:true, minlength:'8'});
  const name = h('input', {type:'text', autocomplete:'name', placeholder:'Your name'});
  const phone = h('input', {type:'tel', autocomplete:'tel', placeholder:'Phone number'});
  const payout = h('input', {type:'text', maxlength:'200', placeholder:'e.g. Zelle, Cash App, PayPal, check'});
  const kind = kindField('Which one are you?'), texts = textField('You can sell to us without it.');
  const go = h('button', {class:'btn primary', type:'submit', style:'width:100%'}, mode === 'signup' ? 'Create account' : 'Sign in');
  const form = h('form', {novalidate:true},
    mode === 'signup' ? [h('label', {class:'f'}, h('span', {}, 'Your name'), name), h('label', {class:'f'}, h('span', {}, 'Phone'), phone), texts.node, kind.node,
      h('label', {class:'f'}, h('span', {}, 'How you want to be paid (optional)'), payout)] : null,
    h('label', {class:'f'}, h('span', {}, 'Email'), email),
    h('label', {class:'f'}, h('span', {}, mode === 'signup' ? 'Choose a password (8 or more characters)' : 'Password'), pass),
    go, msg,
    mode === 'signin' ? h('button', {class:'linkbtn', type:'button', onclick:() => forgot(email.value)}, 'Forgot your password?') : null);
  form.addEventListener('submit', async e => {
    e.preventDefault(); msg.className = 'msg'; msg.textContent = '';
    const em = email.value.trim();
    if (mode === 'signup' && !name.value.trim()){ msg.className = 'msg bad'; msg.textContent = 'Add your name.'; name.focus(); return; }
    if (mode === 'signup' && !phoneOk(phone.value)){ msg.className = 'msg bad'; msg.textContent = 'Add your phone number.'; phone.focus(); return; }
    if (mode === 'signup' && kind.missing()){ msg.className = 'msg bad'; msg.textContent = 'Pick the one that fits you.'; kind.sel.focus(); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)){ msg.className = 'msg bad'; msg.textContent = 'Enter your email.'; email.focus(); return; }
    if (pass.value.length < 8){ msg.className = 'msg bad'; msg.textContent = 'The password needs 8 or more characters.'; pass.focus(); return; }
    go.disabled = true;
    try {
      if (mode === 'signup'){
        try { sessionStorage.setItem('sell_join_' + KEY, JSON.stringify({name:name.value.trim(), phone:phone.value.trim(), payout:payout.value.trim(), kind:kind.value(), textOk:texts.value()})); } catch(e){}
        const {data, error} = await sb.auth.signUp({email:em, password:pass.value, options:{emailRedirectTo:location.href}});
        if (error) throw error;
        if (!data.session){ msg.className = 'msg ok'; msg.textContent = 'Check your email to confirm your address, then come back to this page and sign in.'; go.disabled = false; return; }
        S.session = data.session; await afterSignIn();
      } else {
        const {data, error} = await sb.auth.signInWithPassword({email:em, password:pass.value});
        if (error) throw error;
        S.session = data.session; await afterSignIn();
      }
    } catch(err){ msg.className = 'msg bad'; msg.textContent = /invalid login/i.test(err.message || '') ? 'That email and password do not match.' : /already registered/i.test(err.message || '') ? 'That email already has an account. Sign in instead.' : errText(err); go.disabled = false; }
  });
  const seg = h('div', {class:'seg', role:'tablist'},
    h('button', {type:'button', role:'tab', 'aria-selected':String(mode === 'signup'), onclick:() => authScreen('signup')}, 'New seller'),
    h('button', {type:'button', role:'tab', 'aria-selected':String(mode === 'signin'), onclick:() => authScreen('signin')}, 'Sign in'));
  screen(h('div', {class:'card auth'},
    h('h1', {}, mode === 'signup' ? 'Sell to us' : 'Welcome back'),
    h('p', {}, mode === 'signup' ? "Have sneakers, squishies or other stock to sell? Make an account, tell us what you have and your price, and we'll get back to you." : 'Sign in to send an offer or see our answers.'),
    seg, form,
    S.info && S.info.welcome ? h('div', {class:'welcome'}, S.info.welcome) : null));
}
async function forgot(em){
  em = String(em || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)){ toast('Type your email above first.'); return; }
  const {error} = await sb.auth.resetPasswordForEmail(em, {redirectTo:location.href});
  toast(error ? errText(error) : 'Check your email for a link to set a new password.');
}
function newPasswordScreen(){
  $('#tabs').hidden = true;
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

// Name, phone, business type and how to be paid: the first time (a screen) or later (a sheet).
function detailsForm(label, done){
  const me = S.me || {};
  const name = h('input', {type:'text', autocomplete:'name', value:me.name || ''});
  const phone = h('input', {type:'tel', autocomplete:'tel', value:me.phone || ''});
  const payout = h('input', {type:'text', maxlength:'200', value:me.payout || '', placeholder:'e.g. Zelle, Cash App, PayPal, check'});
  const kind = kindField('Which one are you?', S.me ? me.kind || 'none' : ''), texts = textField('You can sell to us without it.', me.text_ok);
  const msg = h('p', {class:'msg'});
  const go = h('button', {class:'btn primary', type:'submit', style:'width:100%'}, label);
  const form = h('form', {novalidate:true}, h('label', {class:'f'}, h('span', {}, 'Your name'), name), h('label', {class:'f'}, h('span', {}, 'Phone'), phone), texts.node, kind.node,
    h('label', {class:'f'}, h('span', {}, 'How you want to be paid (optional)'), payout), go, msg);
  form.addEventListener('submit', async e => {
    e.preventDefault(); msg.className = 'msg'; msg.textContent = '';
    if (!name.value.trim()){ msg.className = 'msg bad'; msg.textContent = 'Add your name.'; name.focus(); return; }
    if (!phoneOk(phone.value)){ msg.className = 'msg bad'; msg.textContent = 'Add your phone number.'; phone.focus(); return; }
    if (kind.missing()){ msg.className = 'msg bad'; msg.textContent = 'Pick the one that fits you.'; kind.sel.focus(); return; }
    go.disabled = true;
    try { await join({name:name.value.trim(), phone:phone.value.trim(), payout:payout.value.trim(), kind:kind.value(), textOk:texts.value()}); await done(); }
    catch(err){ msg.className = 'msg bad'; msg.textContent = errText(err); go.disabled = false; }
  });
  return form;
}
function joinScreen(){
  $('#tabs').hidden = true; $('#signout').hidden = false;
  const em = S.session.user.email || '';
  screen(h('div', {class:'card auth'}, h('h1', {}, 'Your details'),
    h('p', {}, 'Signed in as ' + em + '. Tell us who you are and how to reach you, then you can send your first offer.'),
    detailsForm('Continue', afterSignIn)));
}
async function join(d){
  const {error} = await sb.rpc('sell_join', {key:KEY, name:d.name, phone:d.phone || '', payout:d.payout || '', kind:d.kind == null ? null : d.kind, text_ok:d.textOk == null ? null : d.textOk});
  if (error) throw error;
  try { sessionStorage.removeItem('sell_join_' + KEY); } catch(e){}
}
function blockedScreen(){
  $('#tabs').hidden = true; $('#signout').hidden = false;
  screen(h('div', {class:'card auth'}, h('h1', {}, 'Offers are paused'),
    h('p', {}, "This account can't send offers right now. If you think this is a mistake, contact the business directly.")));
}
function openDetails(){
  openSheet('Your details', h('div', {},
    h('p', {class:'note'}, 'Signed in as ' + (S.me.email || S.session.user.email || '') + '.'),
    detailsForm('Save', async () => { await loadMe(); closeSheet(); toast('Details saved'); if (S.tab === 'sell') drawSell(); })));
}

/* ---------- sheet ---------- */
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

/* ---------- tabs ---------- */
function setTab(t){
  S.tab = t;
  document.querySelectorAll('#tabs .tab').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tab === t)));
  if (t === 'offers') drawOffers(); else drawSell();
}
const whoLine = () => h('div', {class:'who'}, h('span', {}, 'Selling as ', h('b', {}, S.me.name || '')), h('button', {class:'linkbtn', type:'button', onclick:openDetails}, 'Your details'));

/* ---------- sell: the offer form ---------- */
const askTotal = () => round2(draft.items.reduce((a, i) => { const q = Number(i.qty), p = Number(i.price); return a + (q > 0 && p >= 0 && String(i.price).trim() !== '' ? q * p : 0); }, 0));
function drawSell(){
  const totalEl = h('b', {}, money(askTotal()));
  const refreshTotal = () => { totalEl.textContent = money(askTotal()); };
  const list = h('div', {});
  const msg = h('p', {class:'msg', role:'status'});
  const send = h('button', {class:'btn primary', type:'button', style:'width:100%'}, 'Send offer');
  const syncSend = () => { send.disabled = uploading > 0; send.textContent = uploading > 0 ? 'Uploading photos…' : 'Send offer'; };

  const itemCard = (it, idx) => {
    const fld = (label, input) => h('label', {class:'f'}, h('span', {}, label), input);
    const bind = (el, k, after) => { el.addEventListener('input', () => { it[k] = el.value; saveDraft(); if (after) after(); }); el.addEventListener('change', () => { it[k] = el.value; saveDraft(); if (after) after(); }); return el; };
    const name = bind(h('input', {type:'text', maxlength:'200', value:it.name, placeholder:'e.g. Jordan 1 Retro High OG Chicago'}), 'name');
    const sku = bind(h('input', {type:'text', maxlength:'60', value:it.sku, placeholder:'Optional', autocapitalize:'characters'}), 'sku');
    const cat = h('select', {}, CATS.map(([k, l]) => h('option', {value:k, selected:it.category === k ? true : null}, l)));
    const size = bind(h('input', {type:'text', maxlength:'20', value:it.size, placeholder:'e.g. 10 or M'}), 'size');
    const sizeF = fld('Size', size);
    sizeF.hidden = !hasSize(it.category);
    bind(cat, 'category', () => { sizeF.hidden = !hasSize(it.category); });
    const cond = bind(h('select', {}, CONDS.map(([k, l]) => h('option', {value:k, selected:it.condition === k ? true : null}, l))), 'condition');
    const qty = bind(h('input', {type:'number', min:'1', step:'1', inputmode:'numeric', value:String(it.qty)}), 'qty', refreshTotal);
    const price = bind(h('input', {type:'number', min:'0', step:'0.01', inputmode:'decimal', value:String(it.price), placeholder:'0.00'}), 'price', refreshTotal);
    return h('section', {class:'sitem', 'aria-label':'Item ' + (idx + 1)},
      h('div', {class:'hd'}, h('b', {}, 'Item ' + (idx + 1)),
        draft.items.length > 1 ? h('button', {class:'linkbtn', type:'button', onclick:() => { draft.items.splice(idx, 1); saveDraft(); drawItems(); refreshTotal(); }}, 'Remove item') : null),
      fld('Item name', name),
      fld('Style code / SKU (optional)', sku),
      h('div', {class:'row2'}, fld('Category', cat), sizeF),
      h('div', {class:'row2'}, fld('Condition', cond), fld('Quantity', qty)),
      fld('Your price each ($)', price));
  };
  const drawItems = () => list.replaceChildren(...draft.items.map(itemCard));
  drawItems();
  const addItem = h('button', {class:'btn', type:'button', style:'width:100%', onclick:() => {
    if (draft.items.length >= MAX_ITEMS){ toast('An offer can have up to ' + MAX_ITEMS + ' items.'); return; }
    const last = draft.items[draft.items.length - 1];
    draft.items.push(Object.assign(blankItem(), last ? {category:last.category} : {})); saveDraft(); drawItems();
    const cards = list.querySelectorAll('.sitem'); const c = cards[cards.length - 1];
    if (c){ c.scrollIntoView({behavior:'smooth', block:'start'}); c.querySelector('input')?.focus({preventScroll:true}); }
  }}, '+ Add another item');

  // Photos
  const phGrid = h('div', {class:'photos'});
  const file = h('input', {type:'file', accept:'image/*', multiple:true, class:'vh', 'aria-label':'Add photos'});
  const pending = [];   // tiles still uploading
  const drawPhotos = () => {
    const tiles = draft.photos.map(p => h('div', {class:'thumb'}, photoImg(p, 'Photo'),
      h('button', {class:'rm', type:'button', 'aria-label':'Remove photo', onclick:() => { draft.photos = draft.photos.filter(x => x !== p); saveDraft(); drawPhotos(); }}, '×')));
    const full = draft.photos.length + pending.length >= MAX_PHOTOS;
    const add = h('label', {class:'addph' + (full ? ' off' : '')}, h('b', {}, '+'), full ? 'Photo limit reached' : 'Add photos', full ? null : file);
    phGrid.replaceChildren(...tiles, ...pending, add);
  };
  file.addEventListener('change', async () => {
    const files = Array.from(file.files || []); file.value = '';
    const room = MAX_PHOTOS - draft.photos.length - pending.length;
    if (files.length > room) toast('Up to ' + MAX_PHOTOS + ' photos. Only the first ' + Math.max(0, room) + ' were added.');
    const take = files.slice(0, Math.max(0, room));
    if (!take.length) return;
    uploading += take.length; syncSend();
    const tiles = take.map(f => { const u = URL.createObjectURL(f); const t = h('div', {class:'thumb busy'}, h('img', {src:u, alt:'Uploading'})); t._u = u; return t; });
    pending.push(...tiles); drawPhotos();
    for (let i = 0; i < take.length; i++){
      try {
        const blob = await shrink(take[i]);
        const path = S.me.folder + '/' + randomName() + '.jpg';
        const {error} = await sb.storage.from('offers').upload(path, blob, {contentType:'image/jpeg', upsert:false});
        if (error) throw error;
        photoCache.set(path, Promise.resolve(URL.createObjectURL(blob)));
        draft.photos.push(path); saveDraft();
      } catch(err){ toast(errText(err)); }
      pending.splice(pending.indexOf(tiles[i]), 1); URL.revokeObjectURL(tiles[i]._u);
      uploading--; syncSend(); drawPhotos();
    }
  });
  drawPhotos();

  const note = h('textarea', {rows:'3', maxlength:'1000', placeholder:'Anything we should know: where you are, how many more you have, when you can drop off'});
  note.value = draft.note;
  note.addEventListener('input', () => { draft.note = note.value; saveDraft(); });

  send.addEventListener('click', async () => {
    msg.className = 'msg'; msg.textContent = '';
    const bad = (t, i, sel) => { msg.className = 'msg bad'; msg.textContent = t; const c = list.querySelectorAll('.sitem')[i]; const el = c && c.querySelectorAll('input')[sel]; if (el){ el.focus(); } };
    for (let i = 0; i < draft.items.length; i++){
      const it = draft.items[i], q = Number(it.qty), p = String(it.price).trim();
      if (!it.name.trim()) return bad('Item ' + (i + 1) + ' needs a name.', i, 0);
      if (!(q >= 1) || q !== Math.floor(q)) return bad('Item ' + (i + 1) + ' needs a whole number for how many (1 or more).', i, 3);
      if (p === '' || !(Number(p) >= 0)) return bad('Item ' + (i + 1) + ' needs your price each.', i, 4);
    }
    if (uploading) return;
    send.disabled = true; send.textContent = 'Sending…';
    const lines = draft.items.map(it => ({name:it.name.trim(), sku:it.sku.trim(), category:it.category, size:hasSize(it.category) ? it.size.trim() : '',
      condition:it.condition, qty:Number(it.qty), price:round2(Number(it.price))}));
    const {error} = await sb.rpc('sell_submit', {key:KEY, lines, photos:draft.photos, note:draft.note.trim()});
    if (error){ msg.className = 'msg bad'; msg.textContent = errText(error); syncSend(); return; }
    clearDraft(); S.offers = null;
    toast("Offer sent. We'll answer here.");
    setTab('offers');
  });
  syncSend();

  screen(whoLine(),
    S.info.welcome ? h('div', {class:'welcome', style:'margin-top:8px'}, S.info.welcome) : null,
    h('h2', {class:'sec'}, 'What do you have?'),
    h('p', {class:'note'}, 'Add each item with your price each. Different sizes can go on separate items.'),
    list, addItem,
    h('h2', {class:'sec'}, 'Photos'),
    h('p', {class:'note'}, 'Up to ' + MAX_PHOTOS + ' photos. Clear shots of the items, boxes and labels help us answer faster.'),
    phGrid,
    h('label', {class:'f', style:'margin-top:16px'}, h('span', {}, 'Note (optional)'), note),
    h('div', {class:'sendbar'}, h('div', {class:'tot'}, h('span', {}, 'Your total'), totalEl), send, msg));
}

/* ---------- my offers ---------- */
function lineText(l, i, o){
  const bits = [fmtN(l.qty) + ' × ' + l.name];
  if (l.size) bits.push('size ' + l.size);
  bits.push(condLabel(l.condition));
  const showOur = Array.isArray(o.offer) && ['countered','accepted','bought'].includes(o.status) && o.offer[i] != null;
  return h('li', {}, bits.join(' · ') + ' — ' + money(l.price) + ' each',
    l.sku ? [' ', h('span', {class:'sku'}, l.sku)] : null,
    showOur ? [h('br'), h('span', {class:'our'}, 'our price ' + money(o.offer[i]) + ' each')] : null);
}
async function answer(o, action, btn){
  if (action === 'withdraw' && !confirm('Withdraw this offer?')) return;
  btn.disabled = true;
  const {data, error} = await sb.rpc('sell_answer', {key:KEY, offer_id:o.id, action});
  if (error){ toast(errText(error)); btn.disabled = false; drawOffers(true); return; }
  toast(data === 'accepted' ? "Deal agreed. We'll be in touch." : data === 'passed' ? 'You said no to our offer.' : 'Offer withdrawn.');
  drawOffers(true);
}
function offerCard(o){
  const [label, cls] = STATUS[o.status] || [o.status, 'b-off'];
  const hasOffer = o.offer_total != null && ['countered','accepted','bought'].includes(o.status);
  const photos = Array.isArray(o.photos) ? o.photos : [];
  return h('div', {class:'order'},
    h('div', {class:'hd'}, h('b', {}, new Date(o.created_at).toLocaleString(undefined, {month:'short', day:'numeric', year:'numeric', hour:'numeric', minute:'2-digit'})),
      h('span', {class:'badge ' + cls}, label)),
    h('ul', {}, (o.lines || []).map((l, i) => lineText(l, i, o))),
    h('div', {class:'sums'}, h('span', {}, 'You asked ', h('b', {}, money(o.ask_total))),
      hasOffer ? h('span', {class:'our'}, 'Our offer ', h('b', {}, money(o.offer_total))) : null),
    o.note ? h('p', {class:'meta', style:'margin:8px 0 0'}, 'Your note: ' + o.note) : null,
    o.reply ? h('p', {style:'margin:8px 0 0'}, h('b', {}, 'From us: '), o.reply) : null,
    photos.length ? h('div', {class:'oph'}, photos.map(p => {
      const a = h('a', {href:'#', 'aria-label':'Open photo'}, photoImg(p, ''));
      a.addEventListener('click', async e => { e.preventDefault(); try { const u = await photoURL(p); openSheet('Photo', h('img', {src:u, alt:'', style:'width:100%;border-radius:14px;display:block'})); } catch(err){ toast('Photo not available.'); } });
      return a;
    })) : null,
    o.status === 'countered' ? h('div', {class:'acts'},
      h('button', {class:'btn primary', type:'button', onclick:e => answer(o, 'accept', e.currentTarget)}, 'Accept ' + money(o.offer_total)),
      h('button', {class:'btn', type:'button', onclick:e => answer(o, 'pass', e.currentTarget)}, 'No thanks')) : null,
    o.status === 'accepted' ? h('p', {class:'deal'}, "Deal agreed. We'll be in touch to arrange drop-off or shipping and payment.") : null,
    o.status === 'new' ? h('div', {class:'acts'}, h('button', {class:'linkbtn', type:'button', style:'padding:0', onclick:e => answer(o, 'withdraw', e.currentTarget)}, 'Withdraw')) : null);
}
async function drawOffers(keep){
  if (!S.offers) screen(h('p', {class:'empty'}, 'Loading your offers…'));
  const {data, error} = await sb.rpc('sell_my_offers', {key:KEY});
  if (S.tab !== 'offers') return;
  if (error){ screen(h('p', {class:'empty'}, errText(error))); return; }
  S.offers = data || [];
  const y = keep ? window.scrollY : 0;
  screen(whoLine(),
    h('div', {style:'display:flex;justify-content:space-between;align-items:center;gap:10px;margin:14px 0 12px'},
      h('h2', {style:'margin:0'}, 'My offers'),
      h('button', {class:'btn sm', type:'button', onclick:e => { e.currentTarget.disabled = true; drawOffers(true); }}, 'Refresh')),
    S.offers.length ? S.offers.map(offerCard)
      : h('div', {class:'empty'}, h('p', {}, 'No offers yet.'), h('button', {class:'btn primary', type:'button', onclick:() => setTab('sell')}, 'Make an offer')));
  window.scrollTo(0, y);
}

/* ---------- start ---------- */
async function loadMe(){
  const {data, error} = await sb.rpc('sell_me', {key:KEY});
  if (error) throw error;
  S.me = data && data[0] || null;
}
async function afterSignIn(){
  const {data:{session}} = await sb.auth.getSession(); S.session = session;
  if (!session){ authScreen('signup'); return; }
  $('#signout').hidden = false;
  try { await loadMe(); } catch(e){ closed(errText(e)); return; }
  if (!S.me){
    let pend = null; try { pend = JSON.parse(sessionStorage.getItem('sell_join_' + KEY) || 'null'); } catch(e){}
    if (pend && pend.name){ try { await join(pend); await loadMe(); } catch(e){} }
  }
  if (!S.me){ joinScreen(); return; }
  if (S.me.status !== 'active'){ blockedScreen(); return; }
  loadDraft();
  $('#tabs').hidden = false;
  setTab(S.tab);
}
async function start(){
  if (!sb){ closed('This page is not set up yet.'); return; }
  if (!KEY){ closed('This link is missing the shop name. Ask the business for the full link.'); return; }
  $('#tabs').addEventListener('click', e => { const b = e.target.closest('.tab'); if (b) setTab(b.dataset.tab); });
  $('#signout').addEventListener('click', async () => {
    await sb.auth.signOut(); S.session = null; S.me = null; S.offers = null; S.tab = 'sell';
    draft = {items:[blankItem()], photos:[], note:''}; photoCache.clear(); authScreen('signin');
  });
  const {data, error} = await sb.rpc('sell_info', {key:KEY});
  S.info = data && data[0];
  if (error || !S.info){ closed(); return; }
  document.title = S.info.company_name + ' · Sell to us';
  $('#cname').textContent = S.info.company_name;
  if (S.info.logo){ $('#logo').src = S.info.logo; $('#logo').hidden = false; }
  let recovering = /type=recovery/.test(location.hash);
  sb.auth.onAuthStateChange(ev => { if (ev === 'PASSWORD_RECOVERY'){ recovering = true; newPasswordScreen(); } });
  if (recovering) return;
  const {data:{session}} = await sb.auth.getSession();
  if (session) afterSignIn(); else authScreen('signup');
}
start();
})();
