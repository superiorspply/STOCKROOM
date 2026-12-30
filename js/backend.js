/* Stockroom backend: sign-in, companies and teams on Supabase, plus the storage API the app uses
   (db / user / downloads / assets — the same shape it had when it ran inside Claude). */
(function(){
'use strict';

const CFG = window.STOCKROOM_CONFIG || {};
const configured = !!(CFG.supabaseUrl && CFG.supabaseAnonKey && window.supabase);
const sb = configured ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseAnonKey) : null;

// TikTok Shop sends people back here with ?code=…&state=tt…; keep that until the company is open (tiktok.pending()).
const LS_TIKTOK = 'stockroom_tiktok';
(function(){
  const q = new URLSearchParams(location.search), st = q.get('state') || '', code = q.get('code') || q.get('auth_code');
  if (!code || !st.startsWith('tt')) return;
  try { sessionStorage.setItem(LS_TIKTOK, JSON.stringify({code, state:st})); } catch(e){}
  history.replaceState(null, '', location.origin + location.pathname + location.hash);
})();
// StockX sends people back the same way with ?code=…&state=sx… (stockx.pending()).
const LS_STOCKX = 'stockroom_stockx';
(function(){
  const q = new URLSearchParams(location.search), st = q.get('state') || '', code = q.get('code');
  if (!code || !st.startsWith('sx')) return;
  try { sessionStorage.setItem(LS_STOCKX, JSON.stringify({code, state:st})); } catch(e){}
  history.replaceState(null, '', location.origin + location.pathname + location.hash);
})();

const ROLES = {
  owner:  {label:'Owner',  note:'Everything, including the team and company settings.'},
  admin:  {label:'Admin',  note:'Everything except changing other admins.'},
  staff:  {label:'Staff',  note:'Sells, adds stock and clocks in. Cannot see costs or change settings.'},
  viewer: {label:'Viewer', note:'Can look but cannot change anything.'}
};
const LS_COMPANY = 'stockroom_company', LS_INVITE = 'stockroom_invite';

const S = window.STOCKROOM = {
  sb, company:null, role:null, user:null, memberships:[],
  brand(){ return (S.company && S.company.name) || 'Stockroom'; },
  logo(){ return (S.company && S.company.logo) || monogram(S.brand()); },
  openAccount: () => openAccount()
};

/* ---------- small helpers ---------- */
function h(tag, props, ...kids){
  const e = document.createElement(tag);
  for (const [k,v] of Object.entries(props||{})){
    if (v==null || v===false) continue;
    if (k==='class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k==='value') e.value = v;
    else e.setAttribute(k, v===true ? '' : v);
  }
  for (const k of kids.flat(Infinity)){
    if (k==null || k===false) continue;
    e.append(k.nodeType ? k : document.createTextNode(String(k)));
  }
  return e;
}
const lsGet = k => { try { return localStorage.getItem(k) || ''; } catch(e){ return ''; } };
const lsSet = (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch(e){} };
function newId(){
  const a = 'abcdefghijklmnopqrstuvwxyz0123456789', b = crypto.getRandomValues(new Uint8Array(20));
  let s = ''; for (const x of b) s += a[x % 36]; return s;
}
function err(e, fallback){
  const m = e && (e.message || e.error_description || e.msg);
  return m ? String(m) : (fallback || 'Something went wrong. Try again.');
}
function appError(e){
  const x = new Error(err(e, 'Could not save'));
  const offline = !navigator.onLine || /fetch|network|load failed/i.test(String(e && e.message));
  x.code = offline ? 'unavailable' : (e && e.code) || 'error';
  return x;
}
function monogram(name){
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 256, 256); grad.addColorStop(0, '#1d2124'); grad.addColorStop(1, '#08090a');
  g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
  const letters = String(name||'S').trim().split(/\s+/).map(w=>w[0]).join('').slice(0,2).toUpperCase() || 'S';
  g.fillStyle = '#c9f27a'; g.font = 'bold ' + (letters.length>1 ? 112 : 140) + 'px system-ui,-apple-system,sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(letters, 128, 136);
  return c.toDataURL('image/jpeg', 0.9);
}
async function resizeImage(file, max){
  const url = URL.createObjectURL(file);
  try {
    const im = await new Promise((res, rej)=>{ const i = new Image(); i.onload = ()=>res(i); i.onerror = rej; i.src = url; });
    const sc = Math.min(1, max / Math.max(im.width, im.height));
    const c = document.createElement('canvas'); c.width = Math.round(im.width*sc); c.height = Math.round(im.height*sc);
    const g = c.getContext('2d'); g.fillStyle = '#000'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.88);
  } finally { URL.revokeObjectURL(url); }
}
function siteUrl(){ return location.origin + location.pathname; }

/* ---------- photos ---------- */
window.photoSrc = function(id){
  if (!id) return '';
  if (/^data:|^https?:/.test(id)) return id;
  if (!sb || id.indexOf('/') < 0) return '';
  return sb.storage.from('photos').getPublicUrl(id).data.publicUrl;
};

/* ---------- document store (Firestore-like, as the app expects) ---------- */
function makeDb(cid){
  const data = new Map();            // coll -> Map(id -> doc data)
  const collSubs = new Map();        // coll -> Set({next, error})
  const docSubs = new Map();         // "coll/id" -> Set({next, error})
  const pending = new Set();
  let loaded = false, flushQueued = false, channel = null, everSubscribed = false;

  const collMap = c => { let m = data.get(c); if (!m){ m = new Map(); data.set(c, m); } return m; };
  const clone = v => (v && typeof v === 'object') ? structuredClone(v) : v;
  function docSnap(c, id){
    const v = collMap(c).get(id);
    return {id, exists: v !== undefined, data: () => clone(v)};
  }
  function collSnap(c){
    const docs = [...collMap(c).entries()].map(([id, v]) => ({id, exists:true, data: () => clone(v)}));
    return {docs, size:docs.length, empty:!docs.length};
  }
  function touch(c, id){ pending.add(c); pending.add(c + '/' + id); queueFlush(); }
  function queueFlush(){
    if (flushQueued || !loaded) return;
    flushQueued = true;
    queueMicrotask(()=>{
      flushQueued = false;
      const keys = [...pending]; pending.clear();
      for (const k of keys){
        const i = k.indexOf('/');
        if (i < 0) (collSubs.get(k) || []).forEach(s => s.next(collSnap(k)));
        else (docSubs.get(k) || []).forEach(s => s.next(docSnap(k.slice(0, i), k.slice(i + 1))));
      }
    });
  }
  function apply(c, id, v){
    if (v === undefined || v === null) collMap(c).delete(id); else collMap(c).set(id, v);
    touch(c, id);
  }
  function failAll(e){
    for (const set of [...collSubs.values(), ...docSubs.values()]) set.forEach(s => s.error && s.error(e));
  }

  async function loadAll(){
    const fresh = new Map(), size = 1000;
    for (let from = 0; ; from += size){
      const {data:rows, error} = await sb.from('docs').select('coll,id,data')
        .eq('company_id', cid).order('coll').order('id').range(from, from + size - 1);
      if (error) throw error;
      for (const r of rows){ if (!fresh.has(r.coll)) fresh.set(r.coll, new Map()); fresh.get(r.coll).set(r.id, r.data); }
      if (rows.length < size) break;
    }
    const colls = new Set([...data.keys(), ...fresh.keys()]);
    data.clear(); for (const [c, m] of fresh) data.set(c, m);
    loaded = true;
    for (const c of colls){ pending.add(c); for (const id of collMap(c).keys()) pending.add(c + '/' + id); }
    for (const k of docSubs.keys()) pending.add(k);
    for (const k of collSubs.keys()) pending.add(k);
    queueFlush();
  }
  async function refetchDoc(c, id){
    const {data:row, error} = await sb.from('docs').select('data').eq('company_id', cid).eq('coll', c).eq('id', id).maybeSingle();
    if (!error) apply(c, id, row ? row.data : null);
  }
  function listen(){
    channel = sb.channel('company:' + cid, {config:{private:true}})
      .on('broadcast', {event:'change'}, msg => {
        const p = msg && msg.payload; if (!p || !p.coll || !p.id) return;
        if (p.op === 'DELETE') apply(p.coll, p.id, null);
        else if (p.data == null) refetchDoc(p.coll, p.id);
        else apply(p.coll, p.id, p.data);
      })
      .on('broadcast', {event:'calls'}, () => window.dispatchEvent(new Event('stockroom:calls')))
      .on('broadcast', {event:'texts'}, () => window.dispatchEvent(new Event('stockroom:texts')))
      .subscribe(status => {
        if (status === 'SUBSCRIBED'){
          if (everSubscribed) ['calls','texts'].forEach(e => window.dispatchEvent(new Event('stockroom:' + e)));
          // After a reconnect, reload everything so changes made while offline are not missed.
          if (everSubscribed) loadAll().catch(()=>{});
          everSubscribed = true;
        }
      });
  }
  window.addEventListener('online', () => { if (loaded) loadAll().catch(()=>{}); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && loaded && channel && channel.state !== 'joined') loadAll().catch(()=>{});
  });

  const started = (async()=>{ await sb.realtime.setAuth(); listen(); await loadAll(); })();
  started.catch(e => failAll(appError(e)));

  function split(path){
    const i = path.indexOf('/');
    if (i <= 0 || path.indexOf('/', i + 1) >= 0) throw new Error('Bad document path: ' + path);
    return [path.slice(0, i), path.slice(i + 1)];
  }
  function docRef(c, id){
    return {
      id,
      async set(v){
        const val = JSON.parse(JSON.stringify(v));
        const {error} = await sb.from('docs').upsert({company_id:cid, coll:c, id, data:val, updated_at:new Date().toISOString()}, {onConflict:'company_id,coll,id'});
        if (error) throw appError(error);
        apply(c, id, val);
      },
      async update(patch){
        const p = JSON.parse(JSON.stringify(patch));
        const {error} = await sb.rpc('doc_patch', {cid, c, i:id, patch:p});
        if (error) throw appError(error);
        const cur = collMap(c).get(id);
        apply(c, id, Object.assign({}, cur || {}, p));
      },
      async delete(){
        const {error} = await sb.from('docs').delete().eq('company_id', cid).eq('coll', c).eq('id', id);
        if (error) throw appError(error);
        apply(c, id, null);
      },
      async get(){ await started; return docSnap(c, id); },
      onSnapshot(next, error){
        const k = c + '/' + id, s = {next, error};
        if (!docSubs.has(k)) docSubs.set(k, new Set());
        docSubs.get(k).add(s);
        if (loaded){ pending.add(k); queueFlush(); }
        return () => docSubs.get(k).delete(s);
      }
    };
  }
  return {
    doc(path){ const [c, id] = split(path); return docRef(c, id); },
    collection(c){
      return {
        doc(id){ return docRef(c, id || newId()); },
        async add(v){ const r = docRef(c, newId()); await r.set(v); return r; },
        async get(){ await started; return collSnap(c); },
        onSnapshot(next, error){
          const s = {next, error};
          if (!collSubs.has(c)) collSubs.set(c, new Set());
          collSubs.get(c).add(s);
          if (loaded){ pending.add(c); queueFlush(); }
          return () => collSubs.get(c).delete(s);
        }
      };
    },
    // Takes units out of items (qty > 0) or puts them back (qty < 0) in one step in the database, so two people
    // selling at once can't lose a change: [{id, qty, size}]. Fails with code 'stock' and a message to show when
    // there isn't enough, and then nothing changes.
    async takeStock(takes){
      const {data:got, error} = await sb.rpc('stock_take', {cid, takes});
      if (error){
        if (error.code === 'P0001' || error.code === 'P0002'){ const x = new Error(error.message); x.code = 'stock'; throw x; }
        throw appError(error);
      }
      // Another device's sale may already have arrived here as a live update: keep whichever is newer.
      for (const [id, v] of Object.entries(got || {})){
        const cur = collMap('items').get(id);
        if (!cur || !cur.updatedAt || String(v.updatedAt || '') >= String(cur.updatedAt)) apply('items', id, v);
      }
    },
    // The next invoice number (INV-0001, ...), handed out once by the database.
    async nextInvoiceNo(){
      const {data:no, error} = await sb.rpc('next_invoice_no', {cid});
      if (error) throw appError(error);
      return no;
    },
    ready: started
  };
}

/* ---------- the runtime the app asks for ---------- */
let resolveReady; const ready = new Promise(r => { resolveReady = r; });
let dbInstance = null;
const runtime = {
  db(){ return dbInstance || (dbInstance = makeDb(S.company.id)); },
  user(){
    return {
      isOwner: async () => S.role === 'owner',
      canEdit: async () => S.role === 'owner' || S.role === 'admin',
      can: async what => what === 'data.write' ? S.role !== 'viewer' : true,
      email: S.user && S.user.email
    };
  },
  downloads(){
    return {
      async save({filename, data}){
        const blob = data instanceof Blob ? data : new Blob([data], {type: /\.html?$/.test(filename) ? 'text/html' : /\.csv$/.test(filename) ? 'text/csv' : /\.json$/.test(filename) ? 'application/json' : 'application/octet-stream'});
        const url = URL.createObjectURL(blob);
        const a = h('a', {href:url, download:filename, style:'display:none'});
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      }
    };
  },
  invoices(){
    return {
      async status(){
        const {data, error} = await sb.rpc('scan_status', {cid:S.company.id});
        const r = !error && data && data[0];
        return r ? {enabled:r.enabled, limit:r.monthly_limit, used:r.used} : {enabled:false, limit:0, used:0};
      },
      async scan(file){
        const body = Object.assign({company_id:S.company.id}, await invoiceFile(file));
        const {data, error} = await sb.functions.invoke('scan-invoice', {body});
        if (error){
          let msg = '';
          try { msg = (await error.context.json()).error; } catch(e){}
          throw new Error(msg || (/Failed to send|fetch/i.test(error.message) ? 'Invoice scanning is not set up yet, or you are offline.' : error.message));
        }
        return data.invoice;
      }
    };
  },
  // Card payments through the company's own Stripe account (supabase/functions/pay). Invoices carry a payToken;
  // link(token) is the public pay page for it.
  payments(){
    const call = async body => {
      const {data, error} = await sb.functions.invoke('pay', {body:Object.assign({company_id:S.company.id}, body)});
      if (error){
        let msg = '';
        try { msg = (await error.context.json()).error; } catch(e){}
        throw new Error(msg || (/Failed to send|fetch/i.test(error.message) ? 'Card payments are not set up yet, or you are offline.' : error.message));
      }
      return data;
    };
    return {
      async status(){
        const {data, error} = await sb.rpc('pay_status', {cid:S.company.id});
        if (error) return {connected:false, ready:false};
        const r = data && data[0];
        return r ? {connected:true, ready:true, account:r.account_name || '', live:!!r.livemode} : {connected:false, ready:true};
      },
      connect: key => call({action:'connect', key}),
      disconnect: () => call({action:'disconnect'}),
      newToken(){ const b = crypto.getRandomValues(new Uint8Array(24)); return 'p' + Array.from(b, x => x.toString(16).padStart(2, '0')).join(''); },
      link: token => new URL('pay.html?t=' + encodeURIComponent(token), location.href.split(/[?#]/)[0]).href
    };
  },
  tiktok(){
    const call = async body => {
      const {data, error} = await sb.functions.invoke('tiktok', {body:Object.assign({company_id:S.company.id}, body)});
      if (error){
        let msg = '';
        try { msg = (await error.context.json()).error; } catch(e){}
        throw new Error(msg || (/Failed to send|fetch/i.test(error.message) ? 'TikTok Shop is not set up yet, or you are offline.' : error.message));
      }
      return data;
    };
    return {
      async status(){
        const {data, error} = await sb.rpc('tiktok_status', {cid:S.company.id});
        if (error) throw new Error(/function|schema cache/i.test(error.message) ? 'TikTok Shop is not set up in the database yet.' : error.message);
        const r = data && data[0] || {};
        return {enabled:r.enabled !== false, connected:!!r.connected, shop:r.shop_name || '', connectedAt:r.connected_at, syncedAt:r.synced_at, error:r.sync_error || ''};
      },
      // Sends the browser to TikTok to approve the connection.
      async connect(){ const {url} = await call({action:'start'}); location.assign(url); },
      // TikTok's code from the redirect, if this visit came back from TikTok (used once).
      pending(){ try { const v = JSON.parse(sessionStorage.getItem(LS_TIKTOK) || 'null'); sessionStorage.removeItem(LS_TIKTOK); return v; } catch(e){ return null; } },
      finish: p => call({action:'finish', code:p.code, state:p.state}),
      sync: () => call({action:'sync'}),
      // Orders placed since `since` (ms), newest first: {orders:[{id, t, status, gmv, paid, items}], next_page_token}.
      // Squishy City: each product's TikTok units over the last `days` days; {products, days_filled, missing, ...}.
      city: days => call({action:'city', days}),
      // The AI accountant: makes today's morning report again now; reports() reads the saved ones, newest first.
      accountant: () => call({action:'accountant'}),
      async reports(limit){
        const {data, error} = await sb.from('tiktok_accountant_reports').select('*').eq('company_id', S.company.id).order('day', {ascending:false}).limit(limit || 30);
        if (error) throw new Error(/relation|schema cache|does not exist/i.test(error.message) ? 'The accountant needs a database update. Run the latest TikTok migration in Supabase.' : error.message);
        return data || [];
      },
      // by 'update': orders changed since then (shipped, delivered), for the TV order map.
      orders: (since, pageToken, by) => call({action:'orders', since:Math.floor((since || 0) / 1000), page_token:pageToken || '', by:by || ''}),
      async disconnect(){ const {error} = await sb.rpc('tiktok_disconnect', {cid:S.company.id}); if (error) throw appError(error); },
      // Fills the flattened amounts for up to 2000 order lines pulled before the report migration; returns how many are left.
      async prepare(lim){
        const {data, error} = await sb.rpc('tiktok_prepare', lim ? {cid:S.company.id, lim} : {cid:S.company.id});
        if (error) throw new Error(/function|schema cache/i.test(error.message) ? 'The TikTok report needs a database update. Run the latest TikTok migration in Supabase.' : error.message);
        return data || 0;
      },
      // Totals for the report, worked out in the database: every amount field summed, paid per day, newest orders.
      // Net sales per UTC day in [from, to), for the sales goal.
      async dailySales(from, to){
        const iso = t => t > 0 && isFinite(t) ? new Date(t).toISOString() : null;
        const {data, error} = await sb.rpc('tiktok_daily_sales', {cid:S.company.id, t_from:iso(from), t_to:iso(to)});
        if (error) throw new Error(/function|schema cache/i.test(error.message) ? 'The sales goal needs a database update. Run the latest TikTok migration in Supabase.' : error.message);
        return data || [];
      },
      async report(from, to, tz){
        const iso = t => t > 0 && isFinite(t) ? new Date(t).toISOString() : null;
        const {data, error} = await sb.rpc('tiktok_report', {cid:S.company.id, t_from:iso(from), t_to:iso(to), tz:tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'});
        if (error) throw new Error(/function|schema cache/i.test(error.message) ? 'The TikTok report needs a database update. Run the latest TikTok migration in Supabase.' : error.message);
        return data;
      },
      // Payouts whose time falls in [from, to) (milliseconds).
      async statements(from, to){
        const iso = t => t > 0 && isFinite(t) ? new Date(t).toISOString() : null;
        const r = await sb.rpc('tiktok_payouts', {cid:S.company.id, t_from:iso(from), t_to:iso(to)});
        // {count, totals, list}; each payout's data holds its amounts, plus its order lines as Stockroom has them.
        if (!r.error && !Array.isArray(r.data)) return {count:r.data.count, totals:r.data.totals, list:r.data.list.map(p => ({id:p.id, statement_time:p.statement_time,
          data:Object.assign({payment_status:p.payment_status}, p.amounts), lines:p.lines, linesPaid:Number(p.lines_paid), linesReserve:Number(p.lines_reserve || 0), pulled:p.pulled}))};
        if (!r.error) return {count:r.data.length, totals:null, list:r.data.map(p => ({id:p.id, statement_time:p.statement_time, data:{settlement_amount:p.settlement_amount, payment_status:p.payment_status}}))};
        if (!/function|schema cache/i.test(r.error.message)) throw appError(r.error);
        // Before the payouts migration: read the table directly.
        let q = sb.from('tiktok_statements').select('id, statement_time, data').eq('company_id', S.company.id).order('statement_time', {ascending:false}).limit(500);
        if (from > 0) q = q.gte('statement_time', new Date(from).toISOString());
        if (isFinite(to)) q = q.lt('statement_time', new Date(to).toISOString());
        const {data, error} = await q;
        if (error) throw appError(error);
        return {count:data.length, totals:null, list:data};
      },
      // Every money line of one order (or of one transaction with no order).
      async order(key){
        const {data, error} = await sb.from('tiktok_transactions').select('*').eq('company_id', S.company.id).or('order_id.eq.' + key + ',id.eq.' + key).order('at');
        if (error) throw appError(error);
        return data;
      }
    };
  },
  // Stockroom Operator: one Claude turn per call. The app runs the tools itself (see openOperator in index.html).
  stockx(){
    // StockX is called by the stockx edge function, which holds the keys and keeps the sign-in fresh.
    const back = () => location.origin + location.pathname;
    const call = async body => {
      const {data, error} = await sb.functions.invoke('stockx', {body:Object.assign({company_id:S.company.id}, body)});
      if (error){
        let j = {};
        try { j = await error.context.json(); } catch(e){}
        const err = new Error(j.error || (/Failed to send|fetch/i.test(error.message) ? 'StockX is not set up yet, or you are offline.' : error.message));
        err.code = j.code || ''; throw err;
      }
      return data;
    };
    return {
      async status(){
        const {data, error} = await sb.rpc('stockx_status', {cid:S.company.id});
        if (error) throw new Error(/function|schema cache/i.test(error.message) ? 'StockX needs a database update. Run the latest StockX migration in Supabase.' : error.message);
        const r = data && data[0] || {};
        return {hasKeys:!!r.has_keys, hasApiKey:!!r.has_api_key, connected:!!r.connected, connectedAt:r.connected_at || null};
      },
      // Blank fields keep what was saved before.
      saveKeys: k => call({action:'save_keys', client_id:k.clientId || '', client_secret:k.clientSecret || '', api_key:k.apiKey || ''}),
      // Sends the browser to StockX to sign in and approve.
      async connect(){ const {url} = await call({action:'start', redirect_uri:back()}); location.assign(url); },
      // StockX's code from the redirect, if this visit came back from StockX (used once).
      pending(){ try { const v = JSON.parse(sessionStorage.getItem(LS_STOCKX) || 'null'); sessionStorage.removeItem(LS_STOCKX); return v; } catch(e){ return null; } },
      finish: p => call({action:'finish', code:p.code, state:p.state, redirect_uri:back()}),
      // A read-only StockX catalog call, e.g. '/v2/catalog/search?query=…'; returns StockX's JSON (null when not found).
      async get(path){ const r = await call({action:'get', path}); return r.data; },
      disconnect: () => call({action:'disconnect'})
    };
  },
  ups(){
    // UPS is called by the ups edge function, which holds the keys and account number and keeps the sign-in fresh.
    // Errors are Error(message) with .code ('not_setup', 'auth', 'ups', 'address', 'package', ...).
    const call = async body => {
      const {data, error} = await sb.functions.invoke('ups', {body:Object.assign({company_id:S.company.id}, body)});
      if (error){
        let j = {};
        try { j = await error.context.json(); } catch(e){}
        const err = new Error(j.error || (/Failed to send|fetch/i.test(error.message) ? 'UPS shipping is not set up yet, or you are offline.' : error.message));
        err.code = j.code || ''; throw err;
      }
      return data;
    };
    const fail = error => { const e = new Error(/function|schema cache|relation/i.test(error.message) ? 'UPS needs a database update. Run the latest UPS migration in Supabase.' : error.message); e.code = error.code || ''; return e; };
    return {
      async status(){
        const {data, error} = await sb.rpc('ups_status', {cid:S.company.id});
        if (error) throw fail(error);
        const r = data && data[0] || {};
        return {hasKeys:!!r.has_keys, hasAccount:!!r.has_account, accountHint:r.account_hint || '', testMode:!!r.test_mode,
          ready:!!r.has_keys && !!r.has_account, updatedAt:r.updated_at || null};
      },
      // Blank fields keep what was saved before; the keys are checked with UPS before they are kept.
      saveKeys: k => call({action:'save_keys', client_id:k.clientId || '', client_secret:k.clientSecret || '',
        account_number:k.accountNumber || '', test_mode:!!k.testMode}),
      // [{code, name, total, days, eta}], cheapest first.
      async rates({from, to, pkg}){ const r = await call({action:'rates', from, to, pkg}); return r.rates || []; },
      // Buys a label on the company's UPS account: {id, tracking, shipment_id, service, service_name, cost, format, label (base64), test_mode}.
      buy: ({invoiceKey, invoiceNo, from, to, pkg, service}) =>
        call({action:'buy', invoice_key:invoiceKey || '', invoice_no:invoiceNo || '', from, to, pkg, service}),
      // One saved label with its image, to print again.
      async label(id){
        const {data, error} = await sb.from('ups_labels').select('id, tracking, label_format, label').eq('company_id', S.company.id).eq('id', id).maybeSingle();
        if (error) throw fail(error);
        return data ? {id:data.id, tracking:data.tracking, format:data.label_format, label:data.label} : null;
      },
      // An invoice's labels (without the images), newest first.
      async labels(invoiceKey){
        const {data, error} = await sb.from('ups_labels').select('id, invoice_key, tracking, shipment_id, service, cost, label_format, ship_to, package, test_mode, voided_at, created_at')
          .eq('company_id', S.company.id).eq('invoice_key', invoiceKey).order('created_at', {ascending:false});
        if (error) throw fail(error);
        return data;
      },
      void: id => call({action:'void', id}),
      // {status, code, delivered, eta, delivered_at, activity:[{date, time, status, place}]}
      track: tracking => call({action:'track', tracking}),
      async disconnect(){ const {error} = await sb.rpc('ups_disconnect', {cid:S.company.id}); if (error) throw fail(error); }
    };
  },
  calls(){
    // Phone calls go through Twilio with the calls edge function, which holds the keys (Supabase secrets) and gives the
    // browser phone a pass that lasts an hour. The calls themselves are rows in the calls table.
    // Errors are Error(message) with .code ('not_setup', 'secrets', 'off', 'auth', 'number', 'twilio', ...).
    const call = async body => {
      const {data, error} = await sb.functions.invoke('calls', {body:Object.assign({company_id:S.company.id}, body)});
      if (error){
        let j = {};
        try { j = await error.context.json(); } catch(e){}
        const err = new Error(j.error || (/Failed to send|fetch/i.test(error.message) ? 'Calling is not set up yet, or you are offline.' : error.message));
        err.code = j.code || ''; throw err;
      }
      return data;
    };
    const rpc = async (fn, args) => {
      const {data, error} = await sb.rpc(fn, args);
      if (error){ const e = new Error(error.message); e.code = error.code || ''; throw e; }
      return data;
    };
    return {
      async status(){
        const r = (await rpc('call_status', {cid:S.company.id}) || [])[0] || {};
        return {enabled:!!r.enabled, connected:!!r.connected, number:r.number || '', greeting:r.greeting || '', myName:r.my_name || ''};
      },
      // The newest 1,000 calls.
      async list(){
        const {data, error} = await sb.from('calls').select('id, call_sid, direction, phone, customer_id, user_id, user_name, started_at, answered_at, seconds, status, result, recording_seconds, note, note_by, seen_at')
          .eq('company_id', S.company.id).order('started_at', {ascending:false}).limit(1000);
        if (error) throw new Error(error.message);
        return data;
      },
      onChange: fn => window.addEventListener('stockroom:calls', fn),
      token: async () => (await call({action:'token'})).token,
      setName: name => rpc('call_set_name', {cid:S.company.id, my_name:name}),
      setGreeting: words => rpc('call_set_greeting', {cid:S.company.id, words}),
      note: (id, words) => rpc('call_note', {call:id, words}),
      seen: id => rpc('call_seen', {call:id}),
      link: (phone, customer) => rpc('call_link', {cid:S.company.id, phone_number:phone, customer}),
      // The voicemail's sound as a blob: address for an <audio>.
      async voicemail(id){ const b = await call({action:'voicemail', id}); return URL.createObjectURL(new Blob([b], {type:'audio/mpeg'})); },
      // Owners and admins: which Supabase secrets are missing, connecting the number, and giving it back.
      check: () => call({action:'check'}),
      connect: () => call({action:'setup'}),
      disconnect: () => call({action:'disconnect'}),
      get companyId(){ return S.company.id; }
    };
  },
  texts(){
    // The texting Inbox goes through Twilio with the texts edge function. Conversations are rows in text_threads and
    // texts; who may be texted is decided in the database when a text is sent.
    // Errors are Error(message) with .code ('not_setup', 'secrets', 'off', 'auth', 'number', 'refused', 'twilio', ...).
    const call = async body => {
      const {data, error} = await sb.functions.invoke('texts', {body:Object.assign({company_id:S.company.id}, body)});
      if (error){
        let j = {};
        try { j = await error.context.json(); } catch(e){}
        const err = new Error(j.error || (/Failed to send|fetch/i.test(error.message) ? 'Texting is not set up yet, or you are offline.' : error.message));
        err.code = j.code || ''; throw err;
      }
      return data;
    };
    const rpc = async (fn, args) => {
      const {data, error} = await sb.rpc(fn, Object.assign({cid:S.company.id}, args));
      if (error){ const e = new Error(error.message); e.code = error.code || ''; throw e; }
      return data;
    };
    const rows = async q => { const {data, error} = await q; if (error) throw new Error(error.message); return data; };
    // Supabase answers with at most 1,000 rows at a time.
    const allRows = async (fn, args) => {
      const out = [];
      for (;;){
        const {data, error} = await sb.rpc(fn, Object.assign({cid:S.company.id}, args)).order('phone').range(out.length, out.length + 999);
        if (error){ const e = new Error(error.message); e.code = error.code || ''; throw e; }
        out.push(...data); if (data.length < 1000) return out;
      }
    };
    return {
      async status(){
        const r = (await rpc('text_status') || [])[0] || {};
        return {enabled:!!r.enabled, connected:!!r.connected, sending:!!r.sending, number:r.number || '', business:r.business || '', myName:r.my_name || ''};
      },
      // The 500 most recent conversations, and one conversation's newest 300 texts, oldest first.
      // People who only ever got blasts have no conversation yet (last_at 1970) and are left out.
      threads: () => rows(sb.from('text_threads').select('id, phone, customer_id, linked, last_at, last_body, last_dir, unread, paused_at, stopped')
        .eq('company_id', S.company.id).gt('last_at', '2000-01-01').order('last_at', {ascending:false}).limit(500)),
      messages: async thread => (await rows(sb.from('texts').select('id, direction, body, media, kind, status, error_code, user_name, at')
        .eq('company_id', S.company.id).eq('thread_id', thread).order('at', {ascending:false}).limit(300))).reverse(),
      onChange: fn => window.addEventListener('stockroom:texts', fn),
      // Everyone who agreed and may be texted now, one per number: {phone, agreed_at, name, shop, kind, customer_id, orders, deals}.
      list: () => allRows('text_list'),
      // Whether a number may be texted: {state: agreed|replies|deals|stopped|paused|no|bad, since, until, dealHours, first, deals (agreed to new stock and deals)}.
      async permission(phone){ const r = (await rpc('text_permission', {phone_number:phone}) || [])[0] || {}; return {state:r.state || 'no', since:r.since, until:r.until, dealHours:!!r.deal_hours, first:!!r.first, deals:!!r.deals_since}; },
      // id is made up by the app and kept for a retry, so the same text never goes out twice.
      send: (id, phone, words, about) => call({action:'send', id, phone, words, about}),
      seen: phone => rpc('text_seen', {phone_number:phone}),
      // One conversation by its number, for someone further down than threads() goes or who only ever got blasts.
      thread: async phone => (await rows(sb.from('text_threads').select('id, phone, customer_id, linked, last_at, last_body, last_dir, unread, paused_at, stopped')
        .eq('company_id', S.company.id).eq('phone', phone).limit(1)))[0] || null,
      // Text blasts (owners and admins). start saves the text and who it is for ([{phone, name}]) under an id the app makes up;
      // send works through them and answers {remaining, error}: call it again while remaining > 0 and there is no error.
      blasts: async () => await rpc('text_blast_list') || [],
      blastPeople: id => allRows('text_blast_who', {blast:id}),
      blastStart: (id, words, people) => rpc('text_blast_start', {blast:id, words, people}),
      blastSend: id => call({action:'blast', id}),
      blastStop: id => rpc('text_blast_stop', {blast:id}),
      link: (phone, customer) => rpc('text_link', {phone_number:phone, customer}),
      block: phone => rpc('text_block', {phone_number:phone}),
      unpause: phone => rpc('text_unpause', {phone_number:phone}),
      async photo(id, n, type){ const b = await call({action:'photo', id, n}); return URL.createObjectURL(new Blob([b], {type})); },
      // Owners and admins: missing Supabase secrets, whether texts reach Stockroom, and the carriers' answer.
      check: () => call({action:'check'}),
      connect: () => call({action:'setup'}),
      disconnect: () => call({action:'disconnect'})
    };
  },
  email(){
    // Email blasts go through the email edge function, which holds the company's Resend key and builds every email.
    // Errors are Error(message) with .code ('not_setup', 'auth', 'domain', 'message', 'recipients', 'resend', ...).
    const call = async body => {
      const {data, error} = await sb.functions.invoke('email', {body:Object.assign({company_id:S.company.id}, body)});
      if (error){
        let j = {};
        try { j = await error.context.json(); } catch(e){}
        const err = new Error(j.error || (/Failed to send|fetch/i.test(error.message) ? 'Email sending is not set up yet, or you are offline.' : error.message));
        err.code = j.code || ''; throw err;
      }
      return data;
    };
    const fail = error => { const e = new Error(/function|schema cache|relation/i.test(error.message) ? 'Email needs a database update. Run the latest email migration in Supabase.' : error.message); e.code = error.code || ''; return e; };
    const msg = m => ({subject:m.subject || '', text:m.text || '', button:m.button || null, items:m.items || []});
    return {
      async status(){
        const {data, error} = await sb.rpc('email_status', {cid:S.company.id});
        if (error) throw fail(error);
        const r = data && data[0] || {};
        return {hasKey:!!r.has_key, keyHint:r.key_hint || '', fromEmail:r.from_email || '', fromName:r.from_name || '', replyTo:r.reply_to || '',
          address:r.address || '', ready:!!r.has_key && !!r.from_email && !!r.address, updatedAt:r.updated_at || null};
      },
      // A blank key keeps the saved one; the key is checked with Resend before it is kept. Returns {ok, note}.
      save: s => call({action:'save', api_key:s.apiKey || '', from_email:s.fromEmail || '', from_name:s.fromName || '', reply_to:s.replyTo || '', address:s.address || ''}),
      // {subject, html, text} as one person would get it.
      preview: (m, name) => call(Object.assign({action:'preview', name:name || ''}, msg(m))),
      test: (m, to) => call(Object.assign({action:'test', to:to || ''}, msg(m))),
      // recipients: [{email, name, source, ref}]. Returns {id, total, sent, failed, skipped, remaining, error}; call resume(id) while remaining > 0.
      send: (m, recipients) => call(Object.assign({action:'send', recipients}, msg(m))),
      resume: id => call({action:'resume', campaign_id:id}),
      async campaigns(){
        const {data, error} = await sb.from('email_campaigns').select('*').eq('company_id', S.company.id).order('created_at', {ascending:false}).limit(200);
        if (error) throw fail(error);
        return data || [];
      },
      async sends(campaignId){
        const {data, error} = await sb.from('email_sends').select('id, email, name, source, ref, status, error, sent_at, unsubscribed_at')
          .eq('company_id', S.company.id).eq('campaign_id', campaignId).order('created_at').limit(5000);
        if (error) throw fail(error);
        return data || [];
      },
      async unsubscribes(){
        const {data, error} = await sb.from('email_unsubscribes').select('email, created_at').eq('company_id', S.company.id).order('created_at', {ascending:false}).limit(10000);
        if (error) throw fail(error);
        return data || [];
      },
      async disconnect(){ const {error} = await sb.rpc('email_disconnect', {cid:S.company.id}); if (error) throw fail(error); }
    };
  },
  operator(){
    return {
      async status(){
        const {data, error} = await sb.rpc('operator_status', {cid:S.company.id});
        if (error) throw new Error(/function|schema cache/i.test(error.message) ? 'The Operator is not set up in the database yet.' : error.message);
        const r = data && data[0] || {};
        return {enabled:!!r.enabled, limit:r.monthly_limit || 0, used:r.used || 0};
      },
      async turn(messages, context){
        const {data, error} = await sb.functions.invoke('operator', {body:{company_id:S.company.id, messages, context:Object.assign({role:S.role || ''}, context || {})}});
        if (error){
          let msg = '';
          try { msg = (await error.context.json()).error; } catch(e){}
          throw new Error(msg || (/Failed to send|fetch/i.test(error.message) ? 'The Operator is not set up yet, or you are offline.' : error.message));
        }
        return data;
      }
    };
  },
  // Bills (supplier invoices): files in the private "bills" bucket at <company id>/<random name>, which only
  // owners and admins can read or change. They are fetched as files when opened, never shared by link.
  bills(){
    const ext = t => t === 'application/pdf' ? 'pdf' : t === 'image/png' ? 'png' : t === 'image/webp' ? 'webp' : 'jpg';
    return {
      async upload(file){
        const type = file.type || 'application/pdf';
        if (!/^(application\/pdf|image\/(jpeg|png|webp))$/.test(type)) throw new Error('Add a PDF or a photo (JPEG, PNG or WebP).');
        if (file.size > 25*1024*1024) throw new Error('That file is over 25 MB.');
        const path = S.company.id + '/' + newId() + '.' + ext(type);
        const {error} = await sb.storage.from('bills').upload(path, file, {contentType:type});
        if (error) throw new Error(/bucket|not found/i.test(error.message) ? 'Bills are not set up in the database yet.' : error.message);
        return {path, type, size:file.size};
      },
      async open(path){
        const {data, error} = await sb.storage.from('bills').download(path);
        if (error) throw new Error('Could not open the file. Check your connection and try again.');
        return data;
      },
      async remove(path){ await sb.storage.from('bills').remove([path]); }
    };
  },
  // Applications from the company's public website form (owners and admins only). The website itself can only
  // call submit_application; here the company reads them, moves them along and sets the form up.
  applications(){
    const setupMsg = 'Applications are not set up in the database yet. Run the applications migration in Supabase.';
    const fail = error => { throw new Error(/relation|function|schema cache|does not exist/i.test(error.message) ? setupMsg : appError(error).message); };
    return {
      async list(){
        const {data, error} = await sb.from('applications').select('*').eq('company_id', S.company.id).order('created_at', {ascending:false}).limit(1000);
        if (error) fail(error);
        return data || [];
      },
      async update(id, patch){
        const p = {};
        if (patch.status != null) p.status = patch.status;
        if (patch.note != null) p.note = patch.note;
        const {error} = await sb.from('applications').update(p).eq('company_id', S.company.id).eq('id', id);
        if (error) fail(error);
      },
      async remove(id){
        const {error} = await sb.from('applications').delete().eq('company_id', S.company.id).eq('id', id);
        if (error) fail(error);
      },
      // {key, enabled} or null when the website form has not been set up.
      async form(){
        const {data, error} = await sb.from('apply_forms').select('form_key, enabled').eq('company_id', S.company.id).maybeSingle();
        if (error) fail(error);
        return data ? {key:data.form_key, enabled:data.enabled} : null;
      },
      async setForm(key, enabled){
        const {data, error} = await sb.rpc('apply_form_set', {cid:S.company.id, key, on_off:enabled !== false});
        if (error) fail(error);
        return data;
      }
    };
  },
  // Customer order portal (order.html): its settings, customer accounts and orders. Owners and admins only.
  portal(){
    const setupMsg = 'The order portal is not set up in the database yet. Run the portal migration in Supabase.';
    const fail = error => { throw new Error(/relation|function|schema cache|does not exist/i.test(error.message) ? setupMsg : appError(error).message); };
    return {
      // {key, enabled, welcome, url} or null when the portal has not been set up.
      async settings(){
        const {data, error} = await sb.from('portal_settings').select('portal_key, enabled, welcome, sms_business').eq('company_id', S.company.id).maybeSingle();
        if (error) fail(error);
        return data ? {key:data.portal_key, enabled:data.enabled, welcome:data.welcome || '', sms:!!data.sms_business, url:new URL('order.html?shop=' + encodeURIComponent(data.portal_key), siteUrl()).href} : null;
      },
      async setSettings(key, enabled, welcome){
        const {data, error} = await sb.rpc('portal_set', {cid:S.company.id, key, on_off:enabled !== false, welcome_text:welcome || ''});
        if (error) fail(error);
        return data;
      },
      async accounts(){
        const {data, error} = await sb.from('portal_accounts').select('*').eq('company_id', S.company.id).order('created_at', {ascending:false}).limit(1000);
        if (error) fail(error);
        return data || [];
      },
      async setAccount(userId, status, customerId){
        const {error} = await sb.rpc('portal_account_set', {cid:S.company.id, member:userId, new_status:status, customer:customerId == null ? null : String(customerId)});
        if (error) fail(error);
      },
      async orders(){
        const {data, error} = await sb.from('portal_orders').select('*').eq('company_id', S.company.id).order('created_at', {ascending:false}).limit(500);
        if (error) fail(error);
        return data || [];
      },
      async setOrder(id, status, invoiceNo, reply){
        const {error} = await sb.rpc('portal_order_set', {cid:S.company.id, order_id:id, new_status:status, invoice:invoiceNo || '', reply_text:reply || ''});
        if (error) fail(error);
      }
    };
  },
  // "Sell to us" page (sell.html): its settings, sellers and their offers. Owners and admins only.
  sell(){
    const setupMsg = 'The sell page is not set up in the database yet. Run the sell portal migration in Supabase.';
    const fail = error => { throw new Error(/relation|function|schema cache|does not exist/i.test(error.message) ? setupMsg : appError(error).message); };
    const photoCache = new Map();
    return {
      // {key, enabled, welcome, url} or null when the sell page has not been set up.
      async settings(){
        const {data, error} = await sb.from('sell_settings').select('sell_key, enabled, welcome').eq('company_id', S.company.id).maybeSingle();
        if (error) fail(error);
        return data ? {key:data.sell_key, enabled:data.enabled, welcome:data.welcome || '', url:new URL('sell.html?shop=' + encodeURIComponent(data.sell_key), siteUrl()).href} : null;
      },
      async setSettings(key, enabled, welcome){
        const {data, error} = await sb.rpc('sell_set', {cid:S.company.id, key, on_off:enabled !== false, welcome_text:welcome || ''});
        if (error) fail(error);
        return data;
      },
      async sellers(){
        const {data, error} = await sb.from('sell_accounts').select('*').eq('company_id', S.company.id).order('created_at', {ascending:false}).limit(1000);
        if (error) fail(error);
        return data || [];
      },
      async setSeller(userId, status){
        const {error} = await sb.rpc('sell_account_set', {cid:S.company.id, member:userId, new_status:status});
        if (error) fail(error);
      },
      async offers(){
        const {data, error} = await sb.from('sell_offers').select('*').eq('company_id', S.company.id).order('created_at', {ascending:false}).limit(500);
        if (error) fail(error);
        return data || [];
      },
      // action: accept | counter (prices: one per line) | decline (reply needed) | bought (purchaseNo) | reopen
      async answer(id, action, opts){
        const o = opts || {};
        const {data, error} = await sb.rpc('sell_offer_set', {cid:S.company.id, offer_id:id, action, prices:o.prices || null, reply_text:o.reply || '', purchase:o.purchaseNo || ''});
        if (error) fail(error);
        return data;
      },
      // A seller's photo as a URL the page can show (the bucket is private).
      async photo(path){
        if (photoCache.has(path)) return photoCache.get(path);
        const {data, error} = await sb.storage.from('offers').download(path);
        if (error || !data) return '';
        const url = URL.createObjectURL(data); photoCache.set(path, url); return url;
      }
    };
  },
  assets(){
    return {
      async upload(blob, opts){
        const type = (opts && opts.type) || blob.type || 'image/jpeg';
        const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
        const path = S.company.id + '/' + newId() + '.' + ext;
        const {error} = await sb.storage.from('photos').upload(path, blob, {contentType:type, cacheControl:'31536000'});
        if (error) throw appError(error);
        return {id:path};
      }
    };
  }
};
window.claude = {
  async use(name){
    await ready;
    if (!runtime[name]) throw new Error('Not available: ' + name);
    return runtime[name]();
  }
};

/* ---------- sign-in gate ---------- */
const css = `
#gate{position:fixed;inset:0;z-index:60;background:var(--bg,#09090b);color:var(--ink,#f6f6f8);overflow:auto;display:flex;justify-content:center;align-items:flex-start;padding:max(48px,env(safe-area-inset-top)) 16px 40px}
#gate .gbox{width:100%;max-width:420px}
#gate .glogo{display:flex;align-items:center;gap:12px;margin:0 0 26px}
#gate .glogo img{width:52px;height:52px;border-radius:15px;}
#gate .glogo b{display:block;font-family:var(--fh,system-ui,sans-serif);font-weight:600;font-size:26px;letter-spacing:-.02em;line-height:1.1}
#gate .glogo span{color:var(--muted,#9a9aa6);font-size:14px}
#gate h2{font-family:var(--fh,system-ui,sans-serif);font-weight:600;font-size:24px;margin:0 0 6px;letter-spacing:-.02em}
#gate p{color:var(--muted,#9a9aa6);margin:0 0 18px;font-size:14.5px}
#gate .gcard{background:var(--surface,#131316);border:1px solid var(--line,#27272e);border-radius:22px;padding:20px}
#gate .gtabs{display:flex;gap:4px;background:var(--surface2,#1c1c21);border-radius:14px;padding:4px;margin-bottom:16px}
#gate .gtabs button{flex:1;border:0;background:none;border-radius:11px;padding:9px;font-weight:600;color:var(--muted,#9a9aa6);cursor:pointer}
#gate .gtabs button[aria-selected="true"]{background:var(--accent,#c9f27a);color:var(--accent-ink,#0a0b08)}
#gate .btn{width:100%;padding:13px;font-size:15px}
#gate .glink{background:none;border:0;color:var(--accent-text,#ff5a64);font-weight:600;cursor:pointer;padding:10px 0 0;font-size:14px}
#gate .gmsg{font-size:14px;margin:0 0 12px;min-height:0}
#gate .gmsg.bad{color:var(--bad,#ff6b6b)} #gate .gmsg.good{color:var(--ok,#3ddc97)}
#gate .gco{display:flex;align-items:center;gap:12px;width:100%;text-align:left;background:var(--surface2,#1c1c21);border:1px solid var(--line,#27272e);border-radius:16px;padding:12px;margin-bottom:8px;cursor:pointer;color:inherit}
#gate .gco img{width:40px;height:40px;border-radius:12px;object-fit:cover}
#gate .gco small{display:block;color:var(--muted,#9a9aa6)}
#gate .ginvite{background:var(--accent-soft,rgba(229,25,43,.16));border:1px solid var(--line2,rgba(243,242,238,.2));border-radius:14px;padding:10px 12px;margin:0 0 14px;font-size:14px}
.acct .mem{display:flex;align-items:center;gap:8px;padding:10px 0;border-top:1px solid var(--line)}
.acct .mem .who{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:14px}
.acct select{padding:10px 8px;border:1px solid var(--line);border-radius:12px;background:var(--field,#0b0d0e);color:var(--ink);font-size:15px}
.acct .mem select{padding:7px 8px;border-radius:10px;font-size:14px}
.top h1{overflow:hidden}
.top h1 .b1{overflow:hidden;text-overflow:ellipsis}
#acctBtn{display:inline-grid;place-items:center;width:34px;height:34px;padding:0;border-radius:50%}
#acctBtn svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round}
.acct .sec{margin:18px 0 6px;font-weight:700;font-size:15px}
.acct .linkbox{display:flex;gap:6px;margin:8px 0}
.acct .linkbox input{flex:1;min-width:0;padding:10px;border:1px solid var(--line);border-radius:12px;background:var(--field,#0b0d0e);font-size:13px}
.acct .logo-row{display:flex;align-items:center;gap:12px;margin:6px 0 12px}
.acct .logo-row img{width:56px;height:56px;border-radius:14px;object-fit:cover;background:#000}
#supportBar{position:sticky;top:0;z-index:8;display:flex;align-items:center;justify-content:center;gap:10px;background:#e5192b;color:#fff;font-size:13px;font-weight:600;padding:calc(6px + env(safe-area-inset-top,0px)) 12px 6px}
#supportBar button{background:rgba(0,0,0,.28);color:#fff;border:0;border-radius:999px;padding:4px 12px;font-weight:600;font-size:12.5px;cursor:pointer}
#supportFrame{position:fixed;inset:0;border:3px solid #e5192b;pointer-events:none;z-index:70}
#gate .gsearch{width:100%;padding:11px 13px;border:1px solid var(--line,#27272e);border-radius:14px;background:var(--field,#0b0d0e);color:inherit;font-size:16px;margin:0 0 10px}
#gate #bizinfo{margin:28px 0 0;padding:0}
#gate .gsec{font-size:12.5px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:var(--muted,#9a9aa6);margin:16px 0 8px}
`;
document.head.append(h('style', {}, css));

// Who runs this site: written in index.html so it is on the page before anything loads, shown under the sign-in box.
let bizEl = null;
const bizInfo = () => { if (!bizEl){ bizEl = document.getElementById('bizinfo'); if (bizEl) bizEl.hidden = false; } return bizEl; };
let gateEl = null;
function gate(...content){
  if (!gateEl){ gateEl = h('div', {id:'gate', role:'dialog', 'aria-modal':'true'}); document.body.append(gateEl); document.body.classList.add('locked'); }
  gateEl.replaceChildren(h('div', {class:'gbox'},
    h('div', {class:'glogo'}, h('img', {src:'icons/icon.svg', alt:''}), h('div', {}, h('b', {}, 'Stockroom'), h('span', {}, 'by SOLESPPLY CORP · Inventory, orders and sales'))),
    content, bizInfo()));
  const f = gateEl.querySelector('input'); if (f && !gateEl.contains(document.activeElement)) f.focus();
}
function closeGate(){ const b = bizInfo(); if (b) b.remove(); if (gateEl){ gateEl.remove(); gateEl = null; document.body.classList.remove('locked'); } }
function field(label, input, hint){
  return h('label', {class:'field'}, h('span', {class:'lbl'}, label), input, hint ? h('span', {class:'hint'}, hint) : null);
}
function msgEl(){ return h('p', {class:'gmsg', role:'status'}); }
function say(el, text, kind){ el.textContent = text || ''; el.className = 'gmsg' + (kind ? ' ' + kind : ''); }
async function busy(btn, fn){
  const t = btn.textContent; btn.disabled = true; btn.textContent = 'Please wait…';
  try { return await fn(); } finally { btn.disabled = false; btn.textContent = t; }
}

function pendingInvite(){
  const q = new URLSearchParams(location.search).get('invite');
  if (q){ lsSet(LS_INVITE, q); history.replaceState(null, '', siteUrl() + location.hash); }
  return lsGet(LS_INVITE);
}
// Fills the invite notice once its details load; the form around it is not redrawn, so typing is never lost.
let inviteInfo = null;
function inviteBanner(code){
  const box = h('div', {});
  if (!code) return box;
  const fill = r => {
    if (!r) box.replaceChildren(h('div', {class:'ginvite'}, 'That invite link is not valid. Ask for a new one.'));
    else if (!r.valid) box.replaceChildren(h('div', {class:'ginvite'}, 'That invite to ', h('b', {}, r.company_name), ' has expired or was already used. Ask for a new one.'));
    else box.replaceChildren(h('div', {class:'ginvite'}, 'You are invited to join ', h('b', {}, r.company_name), ' as ', (ROLES[r.role]||{}).label || r.role, '. Sign in or create an account to accept.'));
  };
  if (inviteInfo && inviteInfo.code === code) fill(inviteInfo.row);
  else sb.rpc('invite_info', {invite_code:code}).then(({data, error}) => {
    if (error) return;
    inviteInfo = {code, row:data && data[0]}; fill(inviteInfo.row);
  }, () => {});
  return box;
}

function showSignIn(mode){
  const banner = inviteBanner(pendingInvite());
  const email = h('input', {type:'email', autocomplete:'email', required:true, inputmode:'email', autocapitalize:'off', spellcheck:'false'});
  const pass = h('input', {type:'password', autocomplete: mode==='signup' ? 'new-password' : 'current-password', required:true, minlength:'8'});
  const m = msgEl();
  const go = h('button', {class:'btn primary', type:'submit'}, mode==='signup' ? 'Create account' : 'Sign in');
  const form = h('form', {onsubmit: async e => {
    e.preventDefault(); say(m, '');
    await busy(go, async () => {
      if (mode === 'signup'){
        if (pass.value.length < 8){ say(m, 'Use at least 8 characters for your password.', 'bad'); return; }
        const {data, error} = await sb.auth.signUp({email:email.value.trim(), password:pass.value, options:{emailRedirectTo:siteUrl()}});
        if (error){ say(m, err(error), 'bad'); return; }
        if (!data.session){ showCheckEmail(email.value.trim()); return; }
      } else {
        const {error} = await sb.auth.signInWithPassword({email:email.value.trim(), password:pass.value});
        if (error){ say(m, /invalid/i.test(error.message) ? 'Wrong email or password.' : /confirm/i.test(error.message) ? 'Confirm your email first. Check your inbox for the link.' : err(error), 'bad'); return; }
      }
      await afterSignIn();
    });
  }},
    field('Email', email),
    field('Password', pass, mode==='signup' ? 'At least 8 characters.' : null),
    m, go,
    mode==='signin' ? h('button', {class:'glink', type:'button', onclick:() => showForgot(email.value)}, 'Forgot password?') : null);
  gate(
    banner,
    h('div', {class:'gcard'},
      h('div', {class:'gtabs', role:'tablist'},
        h('button', {type:'button', role:'tab', 'aria-selected':String(mode==='signin'), onclick:() => showSignIn('signin')}, 'Sign in'),
        h('button', {type:'button', role:'tab', 'aria-selected':String(mode==='signup'), onclick:() => showSignIn('signup')}, 'Create account')),
      form));
}
function showCheckEmail(addr){
  gate(h('div', {class:'gcard'}, h('h2', {}, 'Check your email'),
    h('p', {}, 'We sent a link to ', h('b', {}, addr), '. Open it on this device to finish creating your account.'),
    h('button', {class:'btn', type:'button', onclick:() => showSignIn('signin')}, 'Back to sign in')));
}
function showForgot(prefill){
  const email = h('input', {type:'email', autocomplete:'email', required:true, value:prefill||''});
  const m = msgEl(); const go = h('button', {class:'btn primary', type:'submit'}, 'Send reset link');
  gate(h('div', {class:'gcard'}, h('h2', {}, 'Reset your password'), h('p', {}, 'We will email you a link to choose a new password.'),
    h('form', {onsubmit: async e => {
      e.preventDefault();
      await busy(go, async () => {
        const {error} = await sb.auth.resetPasswordForEmail(email.value.trim(), {redirectTo:siteUrl()});
        if (error) say(m, err(error), 'bad'); else say(m, 'If that email has an account, a reset link is on its way.', 'good');
      });
    }}, field('Email', email), m, go),
    h('button', {class:'glink', type:'button', onclick:() => showSignIn('signin')}, 'Back to sign in')));
}
function showNewPassword(){
  const pass = h('input', {type:'password', autocomplete:'new-password', required:true, minlength:'8'});
  const m = msgEl(); const go = h('button', {class:'btn primary', type:'submit'}, 'Save new password');
  gate(h('div', {class:'gcard'}, h('h2', {}, 'Choose a new password'),
    h('form', {onsubmit: async e => {
      e.preventDefault();
      if (pass.value.length < 8){ say(m, 'Use at least 8 characters.', 'bad'); return; }
      await busy(go, async () => {
        const {error} = await sb.auth.updateUser({password:pass.value});
        if (error){ say(m, err(error), 'bad'); return; }
        location.replace(siteUrl());
      });
    }}, field('New password', pass, 'At least 8 characters.'), m, go)));
}

async function loadMemberships(){
  const {data, error} = await sb.from('members').select('role, company_id, companies(id, name, logo)').eq('user_id', S.user.id);
  if (error) throw error;
  S.memberships = (data || []).filter(r => r.companies).map(r => ({role:r.role, company:r.companies}))
    .sort((a, b) => a.company.name.localeCompare(b.company.name));
  return S.memberships;
}
function showClosed(){
  gate(h('div', {class:'gcard'}, h('h2', {}, 'Stockroom is invite-only'),
    h('p', {}, 'Stockroom isn\u2019t taking new businesses right now. If you work for a business that uses it, open the invite link they sent you.'),
    S.memberships.length ? h('button', {class:'glink', type:'button', onclick:() => afterSignIn()}, 'Back') : null,
    h('button', {class:'glink', type:'button', style:'display:block', onclick:signOut}, 'Sign out (' + (S.user.email || '') + ')')));
}
function showCreateCompany(first){
  if (!S.canCreate) return showClosed();
  const name = h('input', {type:'text', required:true, maxlength:'80', autocomplete:'organization', placeholder:'e.g. Superior Supply'});
  const m = msgEl(); const go = h('button', {class:'btn primary', type:'submit'}, 'Create company');
  gate(h('div', {class:'gcard'},
    h('h2', {}, first ? 'Set up your company' : 'Add a company'),
    h('p', {}, first ? 'Your inventory, customers and sales are kept private to your company. You can invite your team next.' : 'Each company has its own separate inventory and team.'),
    h('form', {onsubmit: async e => {
      e.preventDefault();
      if (!name.value.trim()){ say(m, 'Enter a company name.', 'bad'); return; }
      await busy(go, async () => {
        const {data:cid, error} = await sb.rpc('create_company', {company_name:name.value.trim()});
        if (error){ say(m, err(error), 'bad'); return; }
        lsSet(LS_COMPANY, cid); await afterSignIn();
      });
    }}, field('Company name', name), m, go),
    h('p', {style:'margin:16px 0 0;font-size:13.5px'}, 'Joining someone else’s company? Open the invite link they sent you.'),
    first ? null : h('button', {class:'glink', type:'button', onclick:() => afterSignIn()}, 'Cancel'),
    h('button', {class:'glink', type:'button', style:'display:block', onclick:signOut}, 'Sign out (' + (S.user.email || '') + ')')));
}
function showPicker(){
  gate(h('div', {class:'gcard'}, h('h2', {}, 'Choose a company'),
    S.memberships.map(mb => h('button', {class:'gco', type:'button', onclick:() => { lsSet(LS_COMPANY, mb.company.id); enter(mb); }},
      h('img', {src: mb.company.logo || monogram(mb.company.name), alt:''}),
      h('div', {}, h('b', {}, mb.company.name), h('small', {}, ROLES[mb.role].label)))),
    S.isSupport ? h('button', {class:'btn', type:'button', style:'margin-top:8px', onclick:showSupportList}, 'Support: open any company') : null,
    S.canCreate ? h('button', {class:'glink', type:'button', onclick:() => showCreateCompany(false)}, '+ Add a company') : null,
    h('button', {class:'glink', type:'button', style:'display:block', onclick:signOut}, 'Sign out')));
}
async function showSupportList(){
  const q = h('input', {class:'gsearch', type:'search', placeholder:'Search by company or owner email', autocomplete:'off', 'aria-label':'Search companies'});
  const list = h('div', {}, h('p', {}, 'Loading companies…'));
  gate(h('div', {class:'gcard'}, h('h2', {}, 'Support'),
    h('p', {}, 'Open any company to help fix something. You will have admin powers there, and the owner can see that you opened it.'),
    q, list,
    h('button', {class:'glink', type:'button', onclick:() => S.memberships.length ? showPicker() : afterSignIn()}, 'Back')));
  const [{data, error}, sizes] = await Promise.all([sb.rpc('support_companies'), sb.rpc('support_company_records')]);
  if (error){ list.replaceChildren(h('p', {}, err(error))); return; }
  const records = {};
  for (const r of sizes.data || []) records[r.id] = r.records;
  for (const c of data || []) c.records = records[c.id];
  // Businesses using Stockroom are listed; empty sign-ups (nothing ever added, such as
  // order-portal customers) stay behind a link. Older databases send no count: show all.
  const inUse = c => c.records == null || Number(c.records) > 0;
  let showEmpty = false;
  const draw = () => {
    const t = q.value.trim().toLowerCase();
    const match = (data || []).filter(c => !t || c.name.toLowerCase().includes(t) || String(c.owner_email || '').toLowerCase().includes(t));
    const rows = showEmpty ? match : match.filter(inUse), hidden = match.length - rows.length;
    const out = rows.map(c => h('button', {class:'gco', type:'button', onclick:() => enterSupport(c.id)},
      h('img', {src: c.logo || monogram(c.name), alt:''}),
      h('div', {}, h('b', {}, c.name), h('small', {}, (c.owner_email || 'no owner') + ' \u00b7 ' + c.members + ' ' + (c.members == 1 ? 'person' : 'people') + (inUse(c) ? '' : ' \u00b7 empty')))));
    if (!out.length) out.push(h('p', {}, hidden ? 'No businesses match.' : 'No companies match.'));
    if (hidden) out.push(h('button', {class:'glink', type:'button', onclick:() => { showEmpty = true; draw(); }}, 'Show ' + hidden + ' empty account' + (hidden == 1 ? '' : 's')));
    else if (showEmpty) out.push(h('button', {class:'glink', type:'button', onclick:() => { showEmpty = false; draw(); }}, 'Hide empty accounts'));
    list.replaceChildren(...out);
  };
  q.addEventListener('input', draw); draw();
}
async function enterSupport(cid){
  if (S.company){ lsSet(LS_COMPANY, cid); location.reload(); return; }   // switching: reopen fresh, logged once on load
  const {data, error} = await sb.rpc('support_open', {cid});
  const c = data && data[0];
  if (error || !c){ lsSet(LS_COMPANY, ''); gate(h('div', {class:'gcard'}, h('h2', {}, 'Could not open'), h('p', {}, err(error, 'That company no longer exists.')),
    h('button', {class:'btn primary', type:'button', onclick:() => afterSignIn()}, 'Continue'))); return; }
  lsSet(LS_COMPANY, c.id);
  enter({role:'admin', company:{id:c.id, name:c.name, logo:c.logo}, support:true});
}

async function afterSignIn(){
  const {data:{user}} = await sb.auth.getUser();
  if (!user){ showSignIn('signin'); return; }
  S.user = user;
  const code = pendingInvite();
  if (code){
    const {data:cid, error} = await sb.rpc('accept_invite', {invite_code:code});
    lsSet(LS_INVITE, '');
    if (error){
      gate(h('div', {class:'gcard'}, h('h2', {}, 'Could not join'), h('p', {}, err(error)),
        h('button', {class:'btn primary', type:'button', onclick:() => afterSignIn()}, 'Continue')));
      return;
    }
    lsSet(LS_COMPANY, cid);
  }
  let list;
  try { list = await loadMemberships(); }
  catch(e){
    gate(h('div', {class:'gcard'}, h('h2', {}, 'Could not connect'), h('p', {}, 'Check your internet connection and try again.'),
      h('button', {class:'btn primary', type:'button', onclick:() => afterSignIn()}, 'Try again')));
    return;
  }
  try { S.isSupport = (await sb.rpc('is_platform_admin')).data === true; } catch(e){ S.isSupport = false; }
  try { S.canCreate = S.isSupport || (await sb.rpc('signups_open')).data === true; } catch(e){ S.canCreate = S.isSupport; }
  const last = lsGet(LS_COMPANY);
  if (S.isSupport && last && !list.some(x => x.company.id === last)){ await enterSupport(last); return; }
  if (!list.length){ if (S.isSupport) showPicker(); else showCreateCompany(true); return; }
  const pick = list.find(x => x.company.id === last) || (list.length === 1 && !S.isSupport ? list[0] : null);
  if (pick) enter(pick); else showPicker();
}
function enter(mb){
  if (S.company){ location.reload(); return; }   // switching company: start fresh
  S.company = mb.company; S.role = mb.role; S.support = !!mb.support;
  closeGate();
  if (S.support){
    document.body.prepend(h('div', {id:'supportBar', role:'status'}, 'Support mode \u00b7 ' + mb.company.name,
      h('button', {type:'button', onclick:() => { lsSet(LS_COMPANY, ''); location.replace(siteUrl()); }}, 'Exit')));
    document.body.append(h('div', {id:'supportFrame', 'aria-hidden':'true'}));
  }
  applyBrand();
  resolveReady();
}
function applyBrand(){
  const name = S.brand(), logo = S.logo();
  document.title = name + ' x Stockroom';
  document.querySelectorAll('.top h1 .b1, .sidebrand b').forEach(e => { e.textContent = name; });
  document.querySelectorAll('img.logo').forEach(i => { i.src = logo; });
  if (typeof window.onBrandChange === 'function') window.onBrandChange(name, logo);
}
async function signOut(){
  try { await sb.auth.signOut(); } catch(e){}
  lsSet(LS_COMPANY, '');
  location.replace(siteUrl());
}

/* ---------- account & team sheet ---------- */
function sheet(title, body){
  const close = () => { back.remove(); document.body.classList.remove('locked'); };
  const back = h('div', {class:'backdrop', onclick: e => { if (e.target === back) close(); }},
    h('div', {class:'sheet acct', role:'dialog', 'aria-modal':'true', 'aria-label':title},
      h('div', {class:'sheet-head'}, h('h2', {}, title), h('button', {class:'icon-btn', type:'button', 'aria-label':'Close', onclick:close}, '×')),
      h('div', {class:'sheet-body'}, body)));
  document.body.append(back); document.body.classList.add('locked');
  return close;
}
function toast(t){ const el = document.getElementById('toast'); if (!el) return; el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 2600); }
const isManager = () => S.role === 'owner' || S.role === 'admin';

async function openAccount(){
  const body = h('div', {});
  const close = sheet('Account', body);
  const m = msgEl();
  const parts = [];

  // Company
  parts.push(h('div', {class:'sec'}, 'Company'));
  if (isManager()){
    const name = h('input', {type:'text', maxlength:'80', value:S.company.name});
    const img = h('img', {src:S.logo(), alt:'Company logo'});
    const file = h('input', {type:'file', accept:'image/*', style:'display:none'});
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0]; if (!f) return;
      try {
        const logo = await resizeImage(f, 256);
        const {error} = await sb.from('companies').update({logo}).eq('id', S.company.id);
        if (error) throw error;
        S.company.logo = logo; img.src = logo; applyBrand(); toast('Logo updated');
      } catch(e){ say(m, 'Could not update the logo. ' + err(e, ''), 'bad'); }
      file.value = '';
    });
    parts.push(
      h('div', {class:'logo-row'}, img,
        h('button', {class:'btn', type:'button', onclick:() => file.click()}, 'Change logo'),
        S.company.logo ? h('button', {class:'linkdanger', type:'button', onclick: async () => {
          const {error} = await sb.from('companies').update({logo:null}).eq('id', S.company.id);
          if (!error){ S.company.logo = null; img.src = S.logo(); applyBrand(); }
        }}, 'Remove') : null, file),
      h('form', {class:'linkbox', onsubmit: async e => {
        e.preventDefault(); const v = name.value.trim(); if (!v) return;
        const {error} = await sb.from('companies').update({name:v}).eq('id', S.company.id);
        if (error){ say(m, err(error), 'bad'); return; }
        S.company.name = v; applyBrand(); toast('Company name saved');
      }}, name, h('button', {class:'btn', type:'submit'}, 'Save name')));
  } else {
    parts.push(h('p', {}, h('b', {}, S.company.name), ' · you are ', ROLES[S.role].label));
  }

  // Team
  const team = h('div', {});
  parts.push(h('div', {class:'sec'}, 'Team'), team);
  async function drawTeam(){
    const [{data:mem}, inv] = await Promise.all([
      sb.from('members').select('user_id, role, email, created_at').eq('company_id', S.company.id).order('created_at'),
      isManager() ? sb.from('invites').select('code, role, expires_at, used_at').eq('company_id', S.company.id).is('used_at', null).gt('expires_at', new Date().toISOString()).order('created_at') : Promise.resolve({data:[]})
    ]);
    const rows = (mem || []).map(x => {
      const me = x.user_id === S.user.id;
      const canChange = isManager() && x.role !== 'owner' && !me && (S.role === 'owner' || x.role !== 'admin');
      const sel = canChange ? h('select', {'aria-label':'Role for ' + (x.email || 'member'), onchange: async () => {
        const {error} = await sb.rpc('set_member_role', {cid:S.company.id, member:x.user_id, new_role:sel.value});
        if (error){ say(m, err(error), 'bad'); sel.value = x.role; } else { x.role = sel.value; toast('Role updated'); }
      }}, ['admin','staff','viewer'].filter(r => S.role === 'owner' || r !== 'admin' || x.role === 'admin')
          .map(r => h('option', {value:r, selected: r === x.role}, ROLES[r].label))) : h('span', {class:'tbadge'}, ROLES[x.role].label);
      const rm = canChange ? h('button', {class:'linkdanger', type:'button', onclick: async () => {
        if (!confirm('Remove ' + (x.email || 'this person') + ' from ' + S.company.name + '?')) return;
        const {error} = await sb.rpc('remove_member', {cid:S.company.id, member:x.user_id});
        if (error) say(m, err(error), 'bad'); else drawTeam();
      }}, 'Remove') : null;
      return h('div', {class:'mem'}, h('span', {class:'who'}, (x.email || 'Member') + (me ? ' (you)' : '')), sel, rm);
    });
    const kids = [rows];
    if (isManager()){
      const role = h('select', {'aria-label':'Role for new person'},
        ['staff','viewer'].concat(S.role === 'owner' ? ['admin'] : []).map(r => h('option', {value:r}, ROLES[r].label)));
      const note = h('span', {class:'hint'}, ROLES.staff.note);
      role.addEventListener('change', () => { note.textContent = ROLES[role.value].note; });
      const out = h('div', {});
      kids.push(h('div', {class:'sec', style:'font-size:14px'}, 'Invite someone'),
        h('div', {class:'linkbox'}, role, h('button', {class:'btn primary', type:'button', onclick: async () => {
          const {data:code, error} = await sb.rpc('create_invite', {cid:S.company.id, invite_role:role.value});
          if (error){ say(m, err(error), 'bad'); return; }
          const link = siteUrl() + '?invite=' + code;
          const inp = h('input', {type:'text', readonly:true, value:link, onfocus: e => e.target.select()});
          out.replaceChildren(h('p', {class:'hint', style:'margin:8px 0 0'}, 'Send this link to the person. It works once and expires in 7 days.'),
            h('div', {class:'linkbox'}, inp, h('button', {class:'btn', type:'button', onclick: async () => {
              try {
                if (navigator.share) await navigator.share({title:'Join ' + S.company.name + ' on Stockroom', url:link});
                else { await navigator.clipboard.writeText(link); toast('Link copied'); }
              } catch(e){ inp.select(); }
            }}, navigator.share ? 'Share' : 'Copy')));
        }}, 'Create invite link')), note, out);
      const open = (inv && inv.data) || [];
      if (open.length) kids.push(h('p', {class:'hint', style:'margin-top:10px'}, open.length + ' unused invite link' + (open.length>1?'s':'') + '. ',
        h('button', {class:'linkdanger', type:'button', onclick: async () => {
          await sb.from('invites').delete().eq('company_id', S.company.id).is('used_at', null);
          toast('Unused links cancelled'); drawTeam();
        }}, 'Cancel them')));
    }
    team.replaceChildren(...kids.flat());
  }
  drawTeam().catch(() => say(m, 'Could not load the team.', 'bad'));

  // Support history
  if (isManager()){
    const hist = h('div', {});
    parts.push(hist);
    sb.from('support_log').select('admin_email, opened_at').eq('company_id', S.company.id).order('opened_at', {ascending:false}).limit(5)
      .then(({data}) => {
        if (!data || !data.length) return;
        hist.replaceChildren(h('div', {class:'sec'}, 'Support visits'),
          h('p', {class:'hint', style:'margin:0 0 6px'}, 'Times Stockroom support opened ' + S.company.name + ' to help.'),
          ...data.map(r => h('div', {class:'mem hist'}, h('span', {class:'who'}, r.admin_email || 'Support'),
            h('span', {class:'hint', style:'margin:0'}, new Date(r.opened_at).toLocaleString(undefined, {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'})))));
      }, () => {});
  }

  // Data import
  if (isManager()){
    const file = h('input', {type:'file', accept:'application/json,.json', style:'display:none'});
    const status = h('p', {class:'hint'});
    file.addEventListener('change', () => { const f = file.files && file.files[0]; file.value = ''; if (f) importFile(f, status); });
    parts.push(h('div', {class:'sec'}, 'Bring in data'),
      h('p', {class:'hint', style:'margin:0 0 8px'}, 'Import a Stockroom backup (.json) into ' + S.company.name + '. Records with the same ID are replaced; nothing else is deleted.'),
      h('button', {class:'btn', type:'button', onclick:() => file.click()}, 'Import a backup file'), file, status);
  }

  // Support tools
  if (S.isSupport){
    const status = h('p', {class:'hint'});
    const go = h('button', {class:'btn', type:'button', onclick: async () => {
      go.disabled = true;
      try { await backupEverything(status); } finally { go.disabled = false; }
    }}, 'Back up all companies');
    const scanBox = h('div', {});
    sb.rpc('scan_status', {cid:S.company.id}).then(({data, error}) => {
      if (error || !data || !data[0]){ scanBox.replaceChildren(h('p', {class:'hint'}, 'Invoice scanning is not set up in the database yet.')); return; }
      const r = data[0];
      const on = h('input', {type:'checkbox'}); on.checked = r.enabled;
      const lim = h('input', {type:'number', min:'0', max:'10000', step:'1', value:String(r.monthly_limit), style:'width:90px', 'aria-label':'Scans per month'});
      const msg = h('span', {class:'hint', style:'margin:0'});
      scanBox.replaceChildren(
        h('label', {class:'chk'}, on, h('span', {}, 'Invoice scanning for ' + S.company.name + ' (' + r.used + ' used this month)')),
        h('div', {class:'linkbox'}, lim, h('span', {class:'hint', style:'margin:auto 0'}, 'scans per month'),
          h('button', {class:'btn', type:'button', onclick: async () => {
            const {error:e2} = await sb.rpc('support_set_scan', {cid:S.company.id, on_off:on.checked, scan_limit:Math.max(0, parseInt(lim.value, 10) || 0)});
            msg.textContent = e2 ? err(e2) : 'Saved';
          }}, 'Save')), msg);
    });
    const opBox = h('div', {});
    sb.rpc('operator_status', {cid:S.company.id}).then(({data, error}) => {
      if (error || !data || !data[0]){ opBox.replaceChildren(h('p', {class:'hint'}, 'The Operator is not set up in the database yet.')); return; }
      const r = data[0];
      const on = h('input', {type:'checkbox'}); on.checked = r.enabled;
      const lim = h('input', {type:'number', min:'0', max:'100000', step:'1', value:String(r.monthly_limit), style:'width:90px', 'aria-label':'Operator requests per month'});
      const msg = h('span', {class:'hint', style:'margin:0'});
      opBox.replaceChildren(
        h('label', {class:'chk'}, on, h('span', {}, 'Operator (AI assistant) for ' + S.company.name + ' (' + r.used + ' requests this month)')),
        h('div', {class:'linkbox'}, lim, h('span', {class:'hint', style:'margin:auto 0'}, 'requests per month'),
          h('button', {class:'btn', type:'button', onclick: async () => {
            const {error:e2} = await sb.rpc('support_set_operator', {cid:S.company.id, on_off:on.checked, req_limit:Math.max(0, parseInt(lim.value, 10) || 0)});
            msg.textContent = e2 ? err(e2) : 'Saved';
          }}, 'Save')), msg);
    });
    const ttBox = h('div', {});
    sb.rpc('tiktok_status', {cid:S.company.id}).then(({data, error}) => {
      if (error || !data || !data[0] || data[0].enabled === undefined){ ttBox.replaceChildren(h('p', {class:'hint'}, 'The TikTok Shop switch is not set up in the database yet.')); return; }
      const on = h('input', {type:'checkbox'}); on.checked = data[0].enabled;
      const msg = h('span', {class:'hint', style:'margin:0'});
      ttBox.replaceChildren(
        h('div', {class:'linkbox'}, h('label', {class:'chk', style:'flex:1'}, on, h('span', {}, 'TikTok Shop for ' + S.company.name + (data[0].connected ? ' (connected)' : ''))),
          h('button', {class:'btn', type:'button', onclick: async () => {
            const {error:e2} = await sb.rpc('support_set_tiktok', {cid:S.company.id, on_off:on.checked});
            msg.textContent = e2 ? err(e2) : 'Saved';
          }}, 'Save')), msg);
    });
    parts.push(h('div', {class:'sec'}, 'Support tools'), scanBox, opBox, ttBox,
      h('p', {class:'hint', style:'margin:0 0 8px'}, 'One file with every company\u2019s items, customers, sales, invoices, employees, shifts, settings and team list. Photos stay stored online; the file keeps their links.'),
      go, status);
  }

  // Switch / you
  parts.push(h('div', {class:'sec'}, 'You'),
    h('p', {style:'margin:0 0 10px;font-size:14px'}, S.user.email || ''),
    h('div', {class:'foot'},
      S.memberships.length > 1 || S.isSupport || S.canCreate ? h('button', {class:'btn', type:'button', onclick:() => { close(); showSwitch(); }}, S.memberships.length > 1 || S.isSupport ? 'Switch company' : 'Add a company') : null,
      h('button', {class:'btn danger', type:'button', onclick:signOut}, 'Sign out')),
    S.role !== 'owner' && !S.support ? h('button', {class:'linkdanger', type:'button', style:'margin-top:10px', onclick: async () => {
      if (!confirm('Leave ' + S.company.name + '? You will lose access until someone invites you again.')) return;
      const {error} = await sb.rpc('remove_member', {cid:S.company.id, member:S.user.id});
      if (error){ say(m, err(error), 'bad'); return; }
      lsSet(LS_COMPANY, ''); location.replace(siteUrl());
    }}, 'Leave this company') : null,
    m);
  body.append(...parts.filter(Boolean));
}
function showSwitch(){
  if (S.memberships.length > 1 || S.isSupport) showPicker(); else showCreateCompany(false);
}

/* ---------- invoice files ---------- */
// Photos are shrunk to a sensible size (and turned into JPEG, which also handles iPhone HEIC photos); PDFs go as they are.
async function invoiceFile(file){
  const toB64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = rej; r.readAsDataURL(blob); });
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)){
    if (file.size > 10 * 1024 * 1024) throw new Error('That PDF is over 10 MB. Scan fewer pages at a time.');
    return {media_type:'application/pdf', data:await toB64(file)};
  }
  let dataUrl;
  try { dataUrl = await resizeImage(file, 2000); }
  catch(e){ throw new Error('That file could not be opened as a photo. Use a JPEG or PNG photo, or a PDF.'); }
  return {media_type:'image/jpeg', data:dataUrl.split(',')[1]};
}

/* ---------- support: back up every company ---------- */
async function readCompanyDocs(cid){
  const docs = {}, size = 1000;
  for (let from = 0; ; from += size){
    const {data:rows, error} = await sb.from('docs').select('coll,id,data').eq('company_id', cid).order('coll').order('id').range(from, from + size - 1);
    if (error) throw error;
    for (const r of rows){
      if (r.coll === 'settings' && r.id === 'stockx') continue;   // third-party login tokens stay out of backup files
      (docs[r.coll] = docs[r.coll] || {})[r.id] = r.data;
    }
    if (rows.length < size) return docs;
  }
}
async function backupEverything(status){
  try {
    const {data:list, error} = await sb.rpc('support_companies');
    if (error) throw error;
    const out = {format:'stockroom-backup-all', version:1, exportedAt:new Date().toISOString(), companies:[]};
    let n = 0, records = 0;
    for (const c of list || []){
      status.textContent = 'Reading ' + (++n) + ' of ' + list.length + ': ' + c.name + '\u2026';
      const docs = await readCompanyDocs(c.id);
      const {data:team} = await sb.from('members').select('email, role, created_at').eq('company_id', c.id);
      records += Object.values(docs).reduce((k, o) => k + Object.keys(o).length, 0);
      out.companies.push({company:{id:c.id, name:c.name, logo:c.logo, created_at:c.created_at, owner_email:c.owner_email}, team:team || [], docs});
    }
    const day = new Date().toISOString().slice(0, 10);
    await runtime.downloads().save({filename:'stockroom-all-companies-' + day + '.json', data:JSON.stringify(out)});
    status.textContent = 'Saved ' + out.companies.length + ' companies (' + records + ' records).';
  } catch(e){ status.textContent = 'Backup stopped: ' + err(e) + '. Try again.'; }
}

/* ---------- import ---------- */
const COLLS = ['items','customers','sales','invoices','employees','shifts','settings'];
function b64ToBlob(b64, type){
  const bin = atob(b64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], {type});
}
async function importFile(f, status){
  let j;
  try { j = JSON.parse(await f.text()); } catch(e){ status.textContent = 'That file is not a Stockroom backup.'; return; }
  const docs = {};   // coll -> {id: data}
  let photos = {}, logo = null;
  if (j && j.format === 'stockroom-backup-all' && Array.isArray(j.companies)){
    // An all-companies backup: restore just this company's part of it.
    const part = j.companies.find(x => x.company && x.company.id === S.company.id);
    if (!part){ status.textContent = 'That file has no backup of ' + S.company.name + '.'; return; }
    j = {format:'stockroom-import', docs:part.docs, company:part.company};
  }
  if (j && j.format === 'stockroom-import' && j.docs){
    for (const c of Object.keys(j.docs)) if (COLLS.includes(c)) docs[c] = j.docs[c];
    photos = j.photos || {}; logo = (j.company && j.company.logo) || null;
  } else if (j && j.format === 1 && Array.isArray(j.items)){
    for (const c of ['items','customers','sales','invoices']){
      docs[c] = {};
      for (const r of (j[c] || [])){ if (!r || !r.id) continue; const v = Object.assign({}, r); delete v.id; docs[c][r.id] = v; }
    }
    const st = j.settings || {}; docs.settings = {};
    if (st.brackets) docs.settings.brackets = st.brackets;
    if (st.orderSizes) docs.settings.orders = st.orderSizes;
    if (st.business) docs.settings.business = {text:st.business};
  } else { status.textContent = 'That file is not a Stockroom backup.'; return; }
  const total = Object.values(docs).reduce((n, o) => n + Object.keys(o).length, 0);
  if (!confirm('Import ' + total + ' records' + (Object.keys(photos).length ? ' and ' + Object.keys(photos).length + ' photos' : '') + ' into ' + S.company.name + '?')) return;
  try {
    const map = {}; let n = 0; const ids = Object.keys(photos);
    for (const old of ids){
      status.textContent = 'Uploading photos… ' + (++n) + ' of ' + ids.length;
      const path = S.company.id + '/' + newId() + '.jpg';
      const {error} = await sb.storage.from('photos').upload(path, b64ToBlob(photos[old], 'image/jpeg'), {contentType:'image/jpeg', cacheControl:'31536000'});
      if (error) throw error;
      map[old] = path;
    }
    const rows = [];
    for (const c of Object.keys(docs)) for (const [id, v] of Object.entries(docs[c])){
      const d = Object.assign({}, v);
      if (c === 'items' && d.photoId) d.photoId = map[d.photoId] || (d.photoId.indexOf('/') > 0 ? d.photoId : '');
      rows.push({company_id:S.company.id, coll:c, id:String(id), data:d});
    }
    for (let i = 0; i < rows.length; i += 200){
      status.textContent = 'Saving records… ' + Math.min(i + 200, rows.length) + ' of ' + rows.length;
      const {error} = await sb.from('docs').upsert(rows.slice(i, i + 200), {onConflict:'company_id,coll,id'});
      if (error) throw error;
    }
    if (logo && !S.company.logo){
      const {error} = await sb.from('companies').update({logo}).eq('id', S.company.id);
      if (!error){ S.company.logo = logo; applyBrand(); }
    }
    status.textContent = 'Imported ' + rows.length + ' records. Reloading…';
    setTimeout(() => location.reload(), 1200);
  } catch(e){ status.textContent = 'Import stopped: ' + err(e) + '. You can run it again safely.'; }
}

/* ---------- start ---------- */
function addAccountButton(){
  const top = document.querySelector('header.top');
  if (!top || document.getElementById('acctBtn')) return;
  const btn = h('button', {class:'linkbtn', id:'acctBtn', type:'button', 'aria-label':'Account and team', title:'Account and team', onclick:() => openAccount()});
  btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="3.8"/><path d="M4.5 20c.9-3.6 3.9-5.6 7.5-5.6s6.6 2 7.5 5.6"/></svg>';
  top.append(btn);
}
async function start(){
  if (!configured){
    gate(h('div', {class:'gcard'}, h('h2', {}, 'Almost there'),
      h('p', {}, 'This site is not connected to its database yet. Add your Supabase project URL and anon key to config.js.')));
    return;
  }
  addAccountButton();
  sb.auth.onAuthStateChange((event) => {
    if (event === 'PASSWORD_RECOVERY') setTimeout(showNewPassword, 0);
    if (event === 'SIGNED_OUT' && S.company) location.replace(siteUrl());
  });
  if (/type=recovery/.test(location.hash)) return;   // onAuthStateChange shows the new-password form
  const {data:{session}} = await sb.auth.getSession();
  if (session) await afterSignIn(); else showSignIn(pendingInvite() ? 'signup' : 'signin');
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => start());
else start();
})();
