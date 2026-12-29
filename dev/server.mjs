// Local stand-in for Supabase, for testing the site without a cloud project.
// Real parts: PostgreSQL with the real migration and security rules, and PostgREST (Supabase's database API).
// Simplified parts: sign-in (/auth/v1), photo storage (/storage/v1) and live updates (/realtime/v1).
//
//   node dev/server.mjs   then open http://localhost:8080
//
// Needs: PostgreSQL running locally (superuser via `su postgres`), the `postgrest` binary on PATH or in
// $POSTGREST, and `npm install` in dev/. See dev/README.md.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawn, execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {WebSocketServer} from 'ws';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB = process.env.DEV_DB || 'stockroom_dev';
const API_PORT = +(process.env.API_PORT || 54321), SITE_PORT = +(process.env.SITE_PORT || 8080), REST_PORT = API_PORT + 1;
const SECRET = 'dev-secret-at-least-32-characters-long!!';
const PG_PASS = 'devpass';

const b64u = b => Buffer.from(b).toString('base64url');
function sign(claims){
  const head = b64u(JSON.stringify({alg:'HS256', typ:'JWT'})), body = b64u(JSON.stringify(claims));
  return head + '.' + body + '.' + crypto.createHmac('sha256', SECRET).update(head + '.' + body).digest('base64url');
}
function verify(tok){
  if (!tok) return null;
  const [h, b, s] = tok.split('.');
  if (!s || crypto.createHmac('sha256', SECRET).update(h + '.' + b).digest('base64url') !== s) return null;
  const c = JSON.parse(Buffer.from(b, 'base64url').toString());
  return c.exp && c.exp < Date.now() / 1000 ? null : c;
}
export const ANON_KEY = sign({role:'anon', iss:'dev', exp:4102444800});
const SERVICE_KEY = sign({role:'service_role', iss:'dev', exp:4102444800});

/* ---------- database ---------- */
function psql(sql, db = DB){
  const f = path.join(fs.mkdtempSync('/tmp/sr-'), 'q.sql'); fs.writeFileSync(f, sql); fs.chmodSync(path.dirname(f), 0o755); fs.chmodSync(f, 0o644);
  return execFileSync('su', ['postgres', '-c', `psql -q -X -v ON_ERROR_STOP=1 -d ${db} -f ${f}`], {stdio:['ignore', 'pipe', 'inherit']}).toString();
}
function setupDb(){
  execFileSync('su', ['postgres', '-c', `dropdb --if-exists --force ${DB}; createdb ${DB}`]);
  const mig = fs.readdirSync(path.join(ROOT, 'supabase/migrations')).sort().map(f => fs.readFileSync(path.join(ROOT, 'supabase/migrations', f), 'utf8')).join('\n');
  psql(fs.readFileSync(path.join(ROOT, 'supabase/tests/stubs.sql'), 'utf8') + `
alter table auth.users add column pw text;
do $$ begin if not exists (select 1 from pg_roles where rolname = 'authenticator') then
  create role authenticator login noinherit password '${PG_PASS}'; end if; end $$;
grant anon, authenticated, service_role to authenticator;
` + mig + `
update public.signup_settings set open = true;  -- production is closed to new businesses; the tests sign up freely
grant usage on schema auth, realtime, storage to service_role;
grant all on all tables in schema auth, realtime, storage, public to service_role;
grant all on all sequences in schema auth, realtime, storage, public to service_role;
create function realtime.notify_message() returns trigger language plpgsql as $$
begin perform pg_notify('realtime', json_build_object('id', new.id, 'topic', new.topic)::text); return new; end $$;
create trigger notify after insert on realtime.messages for each row execute function realtime.notify_message();
`);
}
// The server's own queries run as service_role (bypasses row security); asUser() switches to a signed-in user.
const pool = new pg.Pool({host:'127.0.0.1', user:'authenticator', password:PG_PASS, database:DB, max:8});
pool.on('connect', c => c.query('set role service_role'));
const admin = () => new pg.Client({host:'127.0.0.1', user:'authenticator', password:PG_PASS, database:DB});
async function asUser(claims, fn){
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)", [JSON.stringify(claims), claims.sub || '']);
    await c.query('set local role ' + (claims.role === 'authenticated' ? 'authenticated' : 'anon'));
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch(e){ await c.query('rollback').catch(()=>{}); throw e; }
  finally { c.release(); }
}

/* ---------- a stand-in StockX ---------- */
// Sign-in sends the browser straight back with a code; tokens need the right client id/secret; the catalog has
// one shoe (style DD1391-100) and checks the bearer token and x-api-key. POST /mock-stockx/expire makes the
// access token stale so the function has to refresh it; GET /mock-stockx/calls lists what was asked.
const SX = {client:'sx-client', secret:'sx-secret', key:'sx-api-key', access:'', refresh:'sx-refresh', calls:[]};
async function mockStockX(req, res, url){
  const p = url.pathname.replace('/mock-stockx', ''), q = Object.fromEntries(url.searchParams);
  if (p === '/calls') return send(res, 200, SX.calls);
  if (p === '/expire'){ SX.access = 'stale'; return send(res, 200, {ok:true}); }
  if (p === '/auth/authorize'){
    SX.calls.push({authorize:q});
    const back = new URL(q.redirect_uri); back.searchParams.set('code', 'sx-good-code'); back.searchParams.set('state', q.state || '');
    return send(res, 302, '', {location:back.toString()});
  }
  if (p === '/auth/oauth/token'){
    const f = Object.fromEntries(new URLSearchParams((await readBody(req)).toString()));
    SX.calls.push({token:f.grant_type});
    if (f.client_id !== SX.client || f.client_secret !== SX.secret) return send(res, 401, {error:'access_denied', error_description:'Unauthorized'});
    if (f.grant_type === 'authorization_code' && f.code !== 'sx-good-code') return send(res, 403, {error:'invalid_grant', error_description:'Invalid authorization code'});
    if (f.grant_type === 'refresh_token' && f.refresh_token !== SX.refresh) return send(res, 403, {error:'invalid_grant', error_description:'Unknown refresh token'});
    SX.access = 'sx-access-' + Date.now();
    return send(res, 200, Object.assign({access_token:SX.access, expires_in:43200, token_type:'Bearer'}, f.grant_type === 'authorization_code' ? {refresh_token:SX.refresh} : {}));
  }
  if (p.startsWith('/api/')){
    SX.calls.push({api:p.slice(4) + url.search});
    if (req.headers.authorization !== 'Bearer ' + SX.access || SX.access === 'stale') return send(res, 401, {message:'Unauthorized'});
    if (req.headers['x-api-key'] !== SX.key) return send(res, 403, {message:'Forbidden'});
    const a = p.slice(4);
    if (a === '/v2/catalog/search') return send(res, 200, {count:1, products:/DD1391/i.test(q.query || '') ? [{productId:'prod-1', urlKey:'nike-dunk-low-white-black', styleId:'DD1391-100', title:'Nike Dunk Low Retro White Black Panda'}] : []});
    if (a === '/v2/catalog/products/prod-1/variants') return send(res, 200, [{variantId:'var-10', variantValue:'10'}, {variantId:'var-11', variantValue:'11'}]);
    if (a === '/v2/catalog/products/prod-1/variants/var-10/market-data') return send(res, 200, {lowestAskAmount:'118', highestBidAmount:'101', currencyCode:'USD'});
    return send(res, 404, {message:'Not found'});
  }
  return send(res, 404, {error:'not found'});
}

/* ---------- a stand-in UPS ---------- */
// Tokens need client 'ups-client' / secret 'ups-secret' and x-merchant-id 'A1B2C3'. Rating (Shop) answers Ground,
// 2nd Day Air and Next Day Air with negotiated rates; over 150 lb is refused like UPS does. Ship returns tracking
// 1ZA1B2C3<service><8 digits> with a small real GIF label; void works; tracking says in transit (eta tomorrow)
// until POST /mock-ups/set-track {tracking, code:'M'|'I'|'O'|'D'|'X'}. Numbers not starting 1Z are not found.
// GET /mock-ups/calls lists what was asked; POST /mock-ups/expire makes the access token stale.
const UPS = {client:'ups-client', secret:'ups-secret', account:'A1B2C3', access:'', n:0, track:{}, calls:[]};
const UPS_RATES = {'03':12.34, '02':24.50, '01':48.10, '12':18.20, '13':41.00, '14':88.00, '59':29.90, '93':10.75};
// A small landscape label: an uncompressed 2-colour GIF (a clear code every 2 pixels keeps codes at 3 bits).
function mockLabelGif(seed){
  const W = 240, H = 160, px = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++){
    const border = x < 3 || y < 3 || x >= W - 3 || y >= H - 3, line = y === 52 || y === 53;
    const bars = y > 90 && y < 140 && x > 20 && x < 220 && ((x * 7 + seed * 13) % 11 < 4 || x % 9 === 0);
    const text = y > 15 && y < 45 && x > 20 && x < 150 && (y % 8 < 4) && ((x + seed) % 6 < 4);
    px.push(border || line || bars || text ? 1 : 0);
  }
  const codes = []; for (let i = 0; i < px.length; i += 2){ codes.push(4, px[i]); if (i + 1 < px.length) codes.push(px[i + 1]); } codes.push(5);
  const bytes = []; let acc = 0, bits = 0;
  for (const c of codes){ acc |= c << bits; bits += 3; while (bits >= 8){ bytes.push(acc & 255); acc >>= 8; bits -= 8; } }
  if (bits) bytes.push(acc & 255);
  const data = [];
  for (let i = 0; i < bytes.length; i += 255){ const part = bytes.slice(i, i + 255); data.push(part.length, ...part); }
  return Buffer.from([...Buffer.from('GIF89a'), W & 255, W >> 8, H & 255, H >> 8, 0x80, 0, 0, 255, 255, 255, 0, 0, 0,
    0x2c, 0, 0, 0, 0, W & 255, W >> 8, H & 255, H >> 8, 0, 2, ...data, 0, 0x3b]).toString('base64');
}
async function mockUps(req, res, url){
  const p = url.pathname.replace('/mock-ups', '');
  const bad = (code, message, status = 400) => send(res, status, {response:{errors:[{code, message}]}});
  if (p === '/calls') return send(res, 200, UPS.calls);
  if (p === '/expire'){ UPS.access = 'stale'; return send(res, 200, {ok:true}); }
  if (p === '/set-track'){ const b = JSON.parse((await readBody(req)).toString() || '{}'); UPS.track[String(b.tracking || '').toUpperCase()] = String(b.code || 'I').toUpperCase(); return send(res, 200, {ok:true}); }
  if (p === '/security/v1/oauth/token'){
    const f = Object.fromEntries(new URLSearchParams((await readBody(req)).toString()));
    const basic = Buffer.from((req.headers.authorization || '').replace(/^Basic /i, ''), 'base64').toString();
    UPS.calls.push({token:f.grant_type, merchant:req.headers['x-merchant-id'] || ''});
    if (basic !== UPS.client + ':' + UPS.secret) return bad('10401', 'ClientId is Invalid', 401);
    if (f.grant_type !== 'client_credentials') return bad('10400', 'Invalid grant_type');
    if (req.headers['x-merchant-id'] !== UPS.account) return bad('10401', 'Invalid merchant id', 401);
    UPS.access = 'ups-access-' + Date.now() + '-' + (++UPS.n);
    return send(res, 200, {token_type:'Bearer', issued_at:String(Date.now()), client_id:UPS.client, access_token:UPS.access, expires_in:'14399', status:'approved'});
  }
  if (!p.startsWith('/api/')) return send(res, 404, {error:'not found'});
  const body = req.method === 'POST' ? JSON.parse((await readBody(req)).toString() || '{}') : null;
  UPS.calls.push({api:req.method + ' ' + p + url.search, transId:req.headers.transid || '', src:req.headers.transactionsrc || '', body});
  if (req.headers.authorization !== 'Bearer ' + UPS.access || UPS.access === 'stale') return bad('250002', 'Invalid Authentication Information.', 401);
  const weightOf = pk => Number(pk && pk.PackageWeight && pk.PackageWeight.Weight) || 0;
  const charge = v => ({CurrencyCode:'USD', MonetaryValue:v.toFixed(2)});
  if (p === '/api/rating/v2409/Shop'){
    const s = body && body.RateRequest && body.RateRequest.Shipment || {};
    const pks = [].concat(s.Package || []), pk = pks[0], n = pks.length;
    if (!s.Shipper || !s.ShipTo || !pk) return bad('111100', 'Missing or invalid shipment details.');
    if (pks.some(x => weightOf(x) > 150)) return bad('111035', 'The maximum per package weight is 150 lbs.');
    if (pks.some(x => x.PackageServiceOptions)) return bad('111100', 'Stand-in UPS: no package options (insurance) expected.');
    const days = {'03':'', '02':'2', '01':'1'};
    return send(res, 200, {RateResponse:{Response:{ResponseStatus:{Code:'1', Description:'Success'}}, RatedShipment:Object.keys(days).map(c => ({
      Service:{Code:c, Description:''}, BillingWeight:{UnitOfMeasurement:{Code:'LBS'}, Weight:String(Math.ceil(weightOf(pk) * n))},
      TotalCharges:charge(UPS_RATES[c] * 1.25 * n), NegotiatedRateCharges:{TotalCharge:charge(UPS_RATES[c] * n)},
      GuaranteedDelivery:days[c] ? {BusinessDaysInTransit:days[c]} : undefined}))}});
  }
  if (p === '/api/shipments/v2409/ship'){
    const s = body && body.ShipmentRequest && body.ShipmentRequest.Shipment || {};
    const pks = [].concat(s.Package || []), pk = pks[0], code = s.Service && s.Service.Code, n = pks.length;
    if (!s.Shipper || s.Shipper.ShipperNumber !== UPS.account) return bad('120100', 'Missing or invalid shipper number');
    if (!s.ShipTo || !pk || !UPS_RATES[code]) return bad('120100', 'Missing or invalid shipment details.');
    if (pks.some(x => weightOf(x) > 150)) return bad('120601', 'The maximum per package weight is 150 lbs.');
    if (pks.some(x => x.PackageServiceOptions)) return bad('120100', 'Stand-in UPS: no package options (insurance) expected.');
    const trackings = pks.map(() => '1Z' + UPS.account + code + String(10000000 + (++UPS.n)).slice(-8));
    trackings.forEach(t => { UPS.track[t] = 'I'; });
    return send(res, 200, {ShipmentResponse:{Response:{ResponseStatus:{Code:'1', Description:'Success'}}, ShipmentResults:{
      ShipmentCharges:{TotalCharges:charge(UPS_RATES[code] * 1.25 * n)}, NegotiatedRateCharges:{TotalCharge:charge(UPS_RATES[code] * n)},
      ShipmentIdentificationNumber:trackings[0],
      PackageResults:trackings.map((t, i) => ({TrackingNumber:t, ShippingLabel:{ImageFormat:{Code:'GIF', Description:'GIF'}, GraphicImage:mockLabelGif(UPS.n - n + 1 + i)}}))}}});
  }
  if (p.startsWith('/api/shipments/v2409/void/cancel/') && req.method === 'DELETE'){
    const id = decodeURIComponent(p.split('/').pop());
    if (!(id in UPS.track)) return bad('190117', 'Invalid Shipment Identification Number');
    UPS.track[id] = 'VOID';
    return send(res, 200, {VoidShipmentResponse:{Response:{ResponseStatus:{Code:'1', Description:'Success'}}, SummaryResult:{Status:{Code:'1', Description:'Voided'}}}});
  }
  if (p.startsWith('/api/track/v1/details/')){
    const n = decodeURIComponent(p.split('/').pop()).toUpperCase();
    if (!/^1Z/.test(n) || UPS.track[n] === 'VOID') return send(res, 404, {response:{errors:[{code:'TW0001', message:'Tracking Information Not Found'}]}});
    if (!(n in UPS.track)) UPS.track[n] = 'I';
    const code = UPS.track[n], d = off => new Date(Date.now() + off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const desc = {M:'Shipper created a label, UPS has not received the package yet.', P:'Pickup Scan', I:'Departed from Facility', O:'Out For Delivery Today', D:'DELIVERED', X:'The address was incorrect. We are trying to find a new address.'}[code] || 'On the Way';
    const type = code === 'O' ? 'I' : code;
    const loc = (city, st) => ({address:{city, stateProvince:st, countryCode:'US', country:'US'}});
    const activity = [{location:code === 'D' || code === 'O' ? loc('Hackettstown', 'NJ') : loc('Parsippany', 'NJ'), status:{type, description:desc, code:'XX'}, date:d(0), time:'101500'}];
    if (code !== 'M') activity.push({location:loc('Secaucus', 'NJ'), status:{type:'M', description:'Shipper created a label, UPS has not received the package yet.', code:'MP'}, date:d(-1), time:'163000'});
    return send(res, 200, {trackResponse:{shipment:[{inquiryNumber:n, package:[{trackingNumber:n,
      deliveryDate:code === 'D' ? [{type:'DEL', date:d(0)}] : [{type:'SDD', date:d(1)}],
      currentStatus:{type, description:desc, code:'XX'}, activity}]}]}});
  }
  return bad('404', 'Not found', 404);
}

/* ---------- a stand-in Twilio (supabase/functions/calls and texts) ---------- */
// The account has one number, TW.number, with a texting webhook that must never change. Requests to the function are
// signed like Twilio's. The browser phone (Voice SDK) is faked in dev/tests/calls.mjs, which uses:
//   POST /mock-twilio/connect {token, params}: an employee calls out (checks the pass, asks the function what to do)
//   POST /mock-twilio/incoming {from}: a customer calls in; answers with the call's id and the TwiML
//   POST /mock-twilio/hook {url, params, forge}: any later notice from Twilio (forge signs it wrongly)
//   POST /mock-twilio/text {from, body, photo, sid, forge}: a customer texts the number (delivered where Twilio would deliver it)
//   POST /mock-twilio/texting {reject, down}: how the next texts sent are answered (an error code, or no answer)
//   GET /mock-twilio/state: the texts sent, the Messaging Service, the number, the TwiML app and every REST request
const TW = {sid:'AC' + 'a'.repeat(32), auth:'twilio-auth-token', key:'SK' + 'b'.repeat(32), secret:'twilio-key-secret', number:'+18625550100', n:0, app:null, log:[],
  pn:{sid:'PN' + 'c'.repeat(32), phone_number:'+18625550100', capabilities:{voice:true, SMS:true}, voice_url:'https://demo.twilio.com/welcome/voice/', voice_method:'POST', voice_application_sid:'', status_callback:'', status_callback_method:'POST', sms_url:'https://texts.example/inbox', sms_method:'POST', sms_fallback_url:'', sms_application_sid:''},
  mg:{sid:'MG' + 'e'.repeat(32), friendly_name:'A2P', inbound_request_url:'https://texts.example/service', inbound_method:'POST', fallback_url:null, use_inbound_webhook_on_number:false}, campaign:'IN_PROGRESS', sent:[], reject:0, down:false};
async function twilioHook(target, params, forge){
  const form = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const text = target + Object.keys(form).sort().map(k => k + form[k]).join('');
  const r = await fetch(target, {method:'POST', headers:{'content-type':'application/x-www-form-urlencoded', 'x-twilio-signature':crypto.createHmac('sha1', forge ? 'wrong' : TW.auth).update(text).digest('base64')}, body:new URLSearchParams(form)});
  return {status:r.status, body:await r.text()};
}
async function mockTwilio(req, res, url){
  const p = url.pathname.replace('/mock-twilio', ''), raw = req.method === 'POST' ? (await readBody(req)).toString() : '';
  if (p === '/state') return send(res, 200, {number:TW.pn, app:TW.app, log:TW.log, service:TW.mg, sent:TW.sent});
  if (p === '/texting'){ const b = JSON.parse(raw); TW.reject = b.reject || 0; TW.down = !!b.down; if (b.campaign) TW.campaign = b.campaign; return send(res, 200, {}); }
  if (p === '/text'){
    const b = JSON.parse(raw), sid = b.sid || (b.photo ? 'MM' : 'SM') + String(++TW.n).padStart(32, '0'), to = TW.mg.use_inbound_webhook_on_number ? TW.pn.sms_url : TW.mg.inbound_request_url;
    return send(res, 200, {sid, ...(await twilioHook(to, {MessageSid:sid, SmsSid:sid, AccountSid:TW.sid, From:b.from, To:TW.number, Body:b.body || '', NumMedia:b.photo ? 1 : 0,
      ...(b.photo ? {MediaContentType0:'image/png', MediaUrl0:'https://api.twilio.com/2010-04-01/Accounts/' + TW.sid + '/Messages/' + sid + '/Media/ME' + 'f'.repeat(32)} : {})}, b.forge))});
  }
  if (p === '/hook'){ const b = JSON.parse(raw); return send(res, 200, await twilioHook(b.url, b.params, b.forge)); }
  if (p === '/incoming'){
    const sid = 'CA' + String(++TW.n).padStart(32, '0');
    return send(res, 200, {sid, ...(await twilioHook(TW.pn.voice_url, {CallSid:sid, AccountSid:TW.sid, From:JSON.parse(raw).from, To:TW.number, CallStatus:'ringing', Direction:'inbound'}))});
  }
  if (p === '/connect'){
    const b = JSON.parse(raw), [hd, pl, sig] = b.token.split('.');
    const ok = crypto.createHmac('sha256', TW.secret).update(hd + '.' + pl).digest('base64url') === sig;
    const head = JSON.parse(Buffer.from(hd, 'base64url')), t = JSON.parse(Buffer.from(pl, 'base64url'));
    if (!ok || head.cty !== 'twilio-fpa;v=1' || t.iss !== TW.key || t.sub !== TW.sid || !TW.app || t.grants.voice.outgoing.application_sid !== TW.app.sid) return send(res, 401, {message:'bad pass'});
    const sid = 'CA' + String(++TW.n).padStart(32, '0');
    return send(res, 200, {sid, identity:t.grants.identity, ...(await twilioHook(TW.app.VoiceUrl, {...b.params, CallSid:sid, AccountSid:TW.sid, From:'client:' + t.grants.identity, Direction:'inbound'}))});
  }
  if (p.startsWith('/messaging/v1/Services')){
    if (Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString() !== TW.key + ':' + TW.secret) return send(res, 401, {message:'Authenticate'});
    const sub = p.slice('/messaging/v1/Services'.length);
    if (!sub) return send(res, 200, {services:[{sid:'MG' + '0'.repeat(32), friendly_name:'Other'}, TW.mg]});
    if (sub.endsWith('/PhoneNumbers')) return send(res, 200, {phone_numbers:sub.includes(TW.mg.sid) ? [{sid:TW.pn.sid, phone_number:TW.number}] : []});
    if (sub.endsWith('/Compliance/Usa2p')) return send(res, 200, {compliance:[{campaign_status:TW.campaign}]});
    const f = Object.fromEntries(new URLSearchParams(raw)); TW.log.push({method:req.method, path:p, form:f});
    for (const [k, v] of Object.entries(f)) TW.mg[k.replace(/(?!^)([A-Z])/g, '_$1').toLowerCase()] = v === 'true' ? true : v === 'false' ? false : v;
    return send(res, 200, TW.mg);
  }
  const m = p.match(/^\/2010-04-01\/Accounts\/([^/.]+)(.*)$/); if (!m) return send(res, 404, {message:'not found'});
  const who = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString(), form = Object.fromEntries(new URLSearchParams(raw));
  if (m[1] !== TW.sid || ![TW.sid + ':' + TW.auth, TW.key + ':' + TW.secret].includes(who)) return send(res, 401, {message:'Authenticate'});
  TW.log.push({method:req.method, path:m[2] + url.search, form});
  if (m[2] === '.json') return who.startsWith('AC') ? send(res, 200, {sid:TW.sid, status:'active'}) : send(res, 401, {message:'Authenticate'});
  if (m[2] === '/IncomingPhoneNumbers.json') return send(res, 200, {incoming_phone_numbers:url.searchParams.get('PhoneNumber') === TW.number ? [TW.pn] : []});
  if (m[2] === '/IncomingPhoneNumbers/' + TW.pn.sid + '.json'){ for (const [k, v] of Object.entries(form)) TW.pn[k.replace(/(?!^)([A-Z])/g, '_$1').toLowerCase()] = v; return send(res, 200, TW.pn); }
  if (m[2] === '/Applications.json'){ TW.app = {sid:'AP' + 'd'.repeat(32), ...form}; return send(res, 201, TW.app); }
  if (TW.app && m[2] === '/Applications/' + TW.app.sid + '.json'){ Object.assign(TW.app, form); return send(res, 200, TW.app); }
  if (m[2] === '/Messages.json'){
    if (TW.down) return send(res, 503, {message:'try later'});
    if (TW.reject) return send(res, 400, {code:TW.reject, message:'refused'});
    const sid = 'SM' + String(++TW.n).padStart(32, '0'); TW.sent.push({sid, ...form});
    return send(res, 201, {sid, status:'accepted', error_code:null});
  }
  if (/^\/Messages\/MM[0-9a-f]+\/Media\/ME/.test(m[2])){ res.writeHead(200, {'content-type':'image/png'}); return res.end(fs.readFileSync(path.join(ROOT, 'icons/favicon-32.png'))); }
  if (m[2].startsWith('/Recordings/')){ res.writeHead(200, {'content-type':'audio/mpeg'}); return res.end(Buffer.from('ID3-mock-voicemail')); }
  return send(res, 404, {message:'not found'});
}

/* ---------- http helpers ---------- */
const CORS = {'access-control-allow-origin':'*', 'access-control-allow-headers':'*', 'access-control-allow-methods':'GET,POST,PUT,PATCH,DELETE,OPTIONS', 'access-control-expose-headers':'*'};
function send(res, code, body, headers){
  res.writeHead(code, Object.assign({'content-type':'application/json'}, CORS, headers || {}));
  res.end(body === undefined ? '' : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
const readBody = req => new Promise(r => { const a = []; req.on('data', d => a.push(d)); req.on('end', () => r(Buffer.concat(a))); });
const bearer = req => verify((req.headers.authorization || '').replace(/^Bearer /i, ''));

/* ---------- auth ---------- */
const hash = (pw, salt) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
const META = new Map();   // user_metadata by user id, as sign-up's options.data and updateUser set it
function session(u){
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const user = {id:u.id, aud:'authenticated', role:'authenticated', email:u.email, app_metadata:{}, user_metadata:META.get(u.id) || {}, created_at:new Date().toISOString()};
  return {access_token:sign({sub:u.id, email:u.email, role:'authenticated', aud:'authenticated', exp}), token_type:'bearer', expires_in:3600, expires_at:exp,
    refresh_token:sign({sub:u.id, email:u.email, typ:'refresh', exp:exp + 86400 * 30}), user};
}
async function auth(req, res, url){
  const p = url.pathname.replace('/auth/v1', ''), body = req.method === 'GET' ? {} : JSON.parse((await readBody(req)).toString() || '{}');
  const q = (sql, args) => pool.query(sql, args);
  if (p === '/signup'){
    const email = String(body.email || '').toLowerCase();
    if ((await q('select 1 from auth.users where email = $1', [email])).rowCount) return send(res, 422, {code:422, error_code:'user_already_exists', msg:'User already registered'});
    if (String(body.password || '').length < 6) return send(res, 422, {code:422, error_code:'weak_password', msg:'Password should be at least 6 characters.'});
    const id = crypto.randomUUID();
    await q('insert into auth.users(id, email, pw) values ($1, $2, $3)', [id, email, hash(body.password, crypto.randomBytes(8).toString('hex'))]);
    if (body.data) META.set(id, body.data);
    // An address starting confirm- has to be confirmed first, like the live site: no session yet. Signing in then works.
    if (email.startsWith('confirm-')) return send(res, 200, Object.assign(session({id, email}).user, {confirmation_sent_at:new Date().toISOString()}));
    return send(res, 200, session({id, email}));
  }
  if (p === '/token'){
    const grant = url.searchParams.get('grant_type');
    if (grant === 'password'){
      const r = await q('select id, email, pw from auth.users where email = $1', [String(body.email || '').toLowerCase()]);
      const u = r.rows[0];
      if (!u || hash(body.password || '', u.pw.split(':')[0]) !== u.pw) return send(res, 400, {code:400, error_code:'invalid_credentials', msg:'Invalid login credentials'});
      return send(res, 200, session(u));
    }
    if (grant === 'refresh_token'){
      const c = verify(body.refresh_token);
      if (!c || c.typ !== 'refresh') return send(res, 400, {code:400, error_code:'refresh_token_not_found', msg:'Invalid Refresh Token'});
      return send(res, 200, session({id:c.sub, email:c.email}));
    }
  }
  if (p === '/user'){
    const c = bearer(req); if (!c || !c.sub) return send(res, 401, {code:401, msg:'invalid JWT'});
    if (req.method === 'PUT' && body.password) await q('update auth.users set pw = $2 where id = $1', [c.sub, hash(body.password, crypto.randomBytes(8).toString('hex'))]);
    if (req.method === 'PUT' && body.data) META.set(c.sub, Object.fromEntries(Object.entries(Object.assign({}, META.get(c.sub), body.data)).filter(([, v]) => v != null)));
    return send(res, 200, session({id:c.sub, email:c.email}).user);
  }
  if (p === '/logout') return send(res, 204);
  if (p === '/recover') return send(res, 200, {});
  send(res, 404, {msg:'not found: ' + p});
}

/* ---------- storage ---------- */
const files = new Map();
// The Supabase client uploads Blobs as multipart/form-data; keep just the file part, as Supabase does.
function unwrap(body, type){
  const m = /multipart\/form-data;\s*boundary=(.+)$/i.exec(type || '');
  if (!m) return {body, type};
  const sep = Buffer.from('--' + m[1].replace(/^"|"$/g, ''));
  let i = body.indexOf(sep);
  while (i >= 0){
    const next = body.indexOf(sep, i + sep.length); if (next < 0) break;
    const part = body.subarray(i + sep.length + 2, next - 2), he = part.indexOf('\r\n\r\n');
    const head = part.subarray(0, he).toString(), ct = /content-type:\s*([^\r\n]+)/i.exec(head);
    if (ct && !/text\/plain/i.test(ct[1])) return {body:part.subarray(he + 4), type:ct[1].trim()};
    i = next;
  }
  return {body, type};
}
async function storage(req, res, url){
  // Removing files: DELETE /object/<bucket> with {prefixes:[...]}, allowed by the delete rules.
  const del = url.pathname.match(/^\/storage\/v1\/object\/([^/]+)\/?$/);
  if (del && req.method === 'DELETE'){
    const c = bearer(req) || {role:'anon'}, {prefixes = []} = JSON.parse((await readBody(req)).toString() || '{}'), gone = [];
    for (const n of prefixes){ const rows = await asUser(c, cl => cl.query('delete from storage.objects where bucket_id = $1 and name = $2 returning name', [del[1], n])).catch(() => ({rows:[]}));
      if (rows.rows.length){ files.delete(del[1] + '/' + n); gone.push({name:n}); } }
    return send(res, 200, gone);
  }
  // Private files (signed-in download): only when the read rules allow it.
  const pm = url.pathname.match(/^\/storage\/v1\/object\/(?:authenticated\/)?([^/]+)\/(.+)$/);
  if (pm && req.method === 'GET' && !url.pathname.includes('/object/public/')){
    const c = bearer(req) || {role:'anon'}, name = decodeURIComponent(pm[2]);
    const ok = await asUser(c, cl => cl.query('select 1 from storage.objects where bucket_id = $1 and name = $2', [pm[1], name])).then(r => r.rows.length > 0).catch(() => false);
    const f = files.get(pm[1] + '/' + name);
    if (!ok || !f) return send(res, 400, {statusCode:'404', error:'not_found', message:'Object not found'});
    return send(res, 200, f.body, {'content-type':f.type});
  }
  const m = url.pathname.match(/^\/storage\/v1\/object\/(public\/)?([^/]+)\/(.+)$/);
  if (!m) return send(res, 404, {message:'not found'});
  const [, pub, bucket, name] = m, key = bucket + '/' + decodeURIComponent(name);
  if (req.method === 'GET' && pub){
    const f = files.get(key); if (!f) return send(res, 404, {message:'Object not found'});
    return send(res, 200, f.body, {'content-type':f.type, 'cache-control':'max-age=3600'});
  }
  if (req.method === 'POST' || req.method === 'PUT'){
    const c = bearer(req) || {role:'anon'}, body = await readBody(req);
    try {
      await asUser(c, cl => cl.query('insert into storage.objects(bucket_id, name) values ($1, $2)', [bucket, decodeURIComponent(name)]));
    } catch(e){ return send(res, 403, {statusCode:'403', error:'Unauthorized', message:'new row violates row-level security policy'}); }
    files.set(key, unwrap(body, req.headers['content-type'] || 'application/octet-stream'));
    return send(res, 200, {Key:key, Id:crypto.randomUUID()});
  }
  send(res, 405, {message:'method not allowed'});
}

/* ---------- realtime (Phoenix protocol, broadcast only) ---------- */
const subs = new Map();   // topic -> Set(ws)
async function canJoin(claims, topic){
  // Like Supabase: insert a probe message, then check the user may read it under the realtime.messages rules.
  const c = await pool.connect();
  try {
    await c.query('begin');
    const {rows:[probe]} = await c.query("insert into realtime.messages(topic, event, payload, private) values ($1, 'probe', '{}', true) returning id", [topic]);
    await c.query("select set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true), set_config('realtime.topic', $3, true)", [JSON.stringify(claims), claims.sub || '', topic]);
    await c.query('set local role authenticated');
    return (await c.query('select 1 from realtime.messages where id = $1', [probe.id])).rowCount === 1;
  } catch(e){ return false; }
  finally { await c.query('rollback').catch(()=>{}); c.release(); }
}
function realtime(server){
  const wss = new WebSocketServer({noServer:true});
  server.on('upgrade', (req, sock, head) => {
    if (!req.url.startsWith('/realtime/v1/websocket')) return sock.destroy();
    wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, req));
  });
  wss.on('connection', ws => {
    ws.topics = new Set();
    ws.on('message', async raw => {
      let msg; try { msg = JSON.parse(raw.toString()); } catch(e){ return; }
      const [joinRef, ref, topic, event, payload] = msg;
      const reply = (status, response) => ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', {status, response:response || {}}]));
      if (event === 'heartbeat') return reply('ok');
      if (event === 'phx_join'){
        const name = topic.replace(/^realtime:/, ''), claims = verify(payload.access_token) || {role:'anon'};
        if (payload.config && payload.config.private && !(await canJoin(claims, name)))
          return reply('error', {reason:'Unauthorized: You do not have permissions to read from this Channel topic: ' + name});
        if (!subs.has(name)) subs.set(name, new Set());
        subs.get(name).add(ws); ws.topics.add(name);
        return reply('ok', {postgres_changes:[]});
      }
      if (event === 'phx_leave'){ const n = topic.replace(/^realtime:/, ''); subs.get(n)?.delete(ws); ws.topics.delete(n); return reply('ok'); }
      if (event === 'access_token') return reply('ok');
      reply('ok');
    });
    ws.on('close', () => { for (const t of ws.topics) subs.get(t)?.delete(ws); });
  });
  const l = admin();
  l.connect().then(() => l.query('set role service_role')).then(() => l.query('listen realtime'));
  l.on('notification', async n => {
    const {id, topic} = JSON.parse(n.payload);
    const set = subs.get(topic); if (!set || !set.size) return;
    const {rows:[m]} = await pool.query('select event, payload from realtime.messages where id = $1', [id]).catch(() => ({rows:[]}));
    if (!m || m.event === 'probe') return;
    const frame = JSON.stringify([null, null, 'realtime:' + topic, 'broadcast', {type:'broadcast', event:m.event, payload:m.payload}]);
    for (const ws of set) if (ws.readyState === 1) ws.send(frame);
  });
}

/* ---------- a stand-in Resend ---------- */
// Key 're_test_key' may do everything; 're_send_only' is a sending-only key (listing domains is refused like Resend
// does). Domains: shop.test (verified) and pending.test (not yet). Sent emails are kept: GET /mock-resend/sent lists
// them, POST /mock-resend/reset forgets them, POST /mock-resend/config {quota:N} refuses with monthly_quota_exceeded
// once N emails have gone out (0 = no limit).
const RS = {sent:[], quota:0, n:0};
async function mockResend(req, res, url){
  const p = url.pathname.replace('/mock-resend', '');
  if (p === '/sent') return send(res, 200, RS.sent);
  if (p === '/reset'){ RS.sent = []; RS.quota = 0; return send(res, 200, {ok:true}); }
  if (p === '/config'){ const b = JSON.parse((await readBody(req)).toString() || '{}'); RS.quota = +b.quota || 0; return send(res, 200, {ok:true}); }
  const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (key !== 're_test_key' && key !== 're_send_only') return send(res, p === '/domains' ? 400 : 401, {statusCode:401, name:'validation_error', message:'API key is invalid'});
  if (p === '/domains'){
    if (key === 're_send_only') return send(res, 401, {statusCode:401, name:'restricted_api_key', message:'This API key is restricted to only send emails'});
    return send(res, 200, {object:'list', has_more:false, data:[{id:'d1', name:'shop.test', status:'verified'}, {id:'d2', name:'pending.test', status:'pending'}]});
  }
  if (req.method === 'POST' && (p === '/emails' || p === '/emails/batch')){
    const b = JSON.parse((await readBody(req)).toString() || 'null');
    const list = p === '/emails' ? [b] : b;
    if (!Array.isArray(list) || list.length > 100) return send(res, 422, {statusCode:422, name:'validation_error', message:'Send at most 100 emails'});
    for (const e of list){
      const dom = String(e.from || '').replace(/.*@/, '').replace(/>$/, '');
      if (!['shop.test', 'resend.dev'].includes(dom)) return send(res, 403, {statusCode:403, name:'validation_error', message:'The ' + dom + ' domain is not verified.'});
    }
    if (RS.quota && RS.sent.length + list.length > RS.quota) return send(res, 429, {statusCode:429, name:'monthly_quota_exceeded', message:'You have reached your monthly email sending quota.'});
    const ids = list.map(e => { const id = 'em_' + (++RS.n); RS.sent.push(Object.assign({id, idempotency:req.headers['idempotency-key'] || ''}, e)); return {id}; });
    return send(res, 200, p === '/emails' ? ids[0] : {data:ids});
  }
  send(res, 404, {statusCode:404, name:'not_found', message:'Not found'});
}

/* ---------- edge functions (run with a small Deno stand-in) and a stand-in Claude API ---------- */
// supabase/functions/<name>/index.ts runs as-is, except npm: imports point at dev/node_modules.
// Claude requests go to /mock-anthropic, which returns MOCK_INVOICE and remembers what it was sent.
export const MOCK_INVOICE = {supplier:'Acme Wholesale', invoice_number:'A-1001', invoice_date:'2026-10-20', currency:'USD', warning:'',
  lines:[{name:'Blue Widget', code:'', quantity:5, unit_cost:2, line_total:10, note:''},
         {name:'Green Gizmo Deluxe', code:'GG-77', quantity:12, unit_cost:1.5, line_total:18, note:'Case of 12'}]};
let lastClaudeRequest = null;
const fnHandlers = {};
async function edgeFunction(name){
  if (fnHandlers[name]) return fnHandlers[name];
  const src = fs.readFileSync(path.join(ROOT, 'supabase/functions', name, 'index.ts'), 'utf8')
    .replace(/"npm:((?:@[^/"]+\/)?[^@"]+)@[^"]+"/g, '"$1"');
  const dir = path.join(ROOT, 'dev', '.functions'); fs.mkdirSync(dir, {recursive:true});
  const file = path.join(dir, name + '.mts'); fs.writeFileSync(file, src);
  Object.assign(process.env, {SUPABASE_URL:'http://localhost:' + API_PORT, SUPABASE_ANON_KEY:ANON_KEY,
    ANTHROPIC_API_KEY:'test-key', ANTHROPIC_BASE_URL:'http://localhost:' + API_PORT + '/mock-anthropic', SUPABASE_SERVICE_ROLE_KEY:SERVICE_KEY,
    TIKTOK_APP_KEY:TT.key, TIKTOK_APP_SECRET:TT.secret, TIKTOK_AUTH_URL:'http://localhost:' + API_PORT + '/mock-tiktok/authorize?service_id=42',
    TIKTOK_API_BASE:'http://localhost:' + API_PORT + '/mock-tiktok/api', TIKTOK_AUTH_BASE:'http://localhost:' + API_PORT + '/mock-tiktok/auth',
    STOCKX_API_BASE:'http://localhost:' + API_PORT + '/mock-stockx/api', STOCKX_AUTH_BASE:'http://localhost:' + API_PORT + '/mock-stockx/auth',
    UPS_API_BASE:'http://localhost:' + API_PORT + '/mock-ups', RESEND_API_BASE:'http://localhost:' + API_PORT + '/mock-resend',
    TWILIO_API_BASE:'http://localhost:' + API_PORT + '/mock-twilio', TWILIO_ACCOUNT_SID:TW.sid, TWILIO_AUTH_TOKEN:TW.auth, TWILIO_API_KEY_SID:TW.key, TWILIO_API_KEY_SECRET:TW.secret,
    STRIPE_PAY_API_BASE:'http://localhost:' + API_PORT + '/mock-stripe-pay',
    SITE_URL:'http://localhost:' + SITE_PORT});
  let handler = null;
  globalThis.Deno = {serve: h => { handler = h; }, env: {get: k => process.env[k]}};
  await import(file + '?t=' + Date.now());
  return (fnHandlers[name] = handler);
}
/* ---------- a stand-in Stripe for invoice card payments (supabase/functions/pay) ---------- */
// Any key starting sk_test_good is accepted. Opening a Checkout page's URL "pays" at once: the session is marked paid,
// the signed checkout.session.completed webhook goes to the endpoint the function registered, and the browser goes
// back to success_url. POST /mock-stripe-pay/late {on} holds the webhooks back (so pay.html records the payment);
// GET /mock-stripe-pay/calls lists the API requests.
const SP = {calls:[], hooks:{}, sessions:{}, n:0, late:false};
async function mockStripePay(req, res, url){
  const p = url.pathname.replace('/mock-stripe-pay', '');
  if (p === '/calls') return send(res, 200, {calls:SP.calls, hooks:Object.values(SP.hooks), sessions:Object.values(SP.sessions)});
  if (p === '/late'){ SP.late = !!JSON.parse((await readBody(req)).toString() || '{}').on; return send(res, 200, {ok:true}); }
  if (p === '/checkout'){
    const ses = SP.sessions[url.searchParams.get('s')]; if (!ses) return send(res, 404, 'no session');
    Object.assign(ses, {status:'complete', payment_status:'paid', payment_intent:'pi_' + (++SP.n)});
    if (!SP.late) for (const hk of Object.values(SP.hooks)) if (hk.key === ses.key && !hk.deleted){
      const raw = JSON.stringify({id:'evt_' + (++SP.n), type:'checkout.session.completed', data:{object:ses.obj()}}), t = Math.floor(Date.now() / 1000);
      const sig = crypto.createHmac('sha256', hk.secret).update(t + '.' + raw).digest('hex');
      await fetch(hk.url, {method:'POST', headers:{'stripe-signature':`t=${t},v1=${sig}`, 'content-type':'application/json'}, body:raw});
    }
    return send(res, 302, '', {location:ses.success_url.replace('{CHECKOUT_SESSION_ID}', ses.id)});
  }
  const key = String(req.headers.authorization || '').replace(/^Bearer /, '');
  if (!/^sk_test_good/.test(key)) return send(res, 401, {error:{message:'Invalid API Key provided'}});
  const params = Object.fromEntries(new URLSearchParams(req.method === 'POST' ? (await readBody(req)).toString() : url.search.slice(1)));
  SP.calls.push({method:req.method, path:p, params});
  if (p === '/v1/account') return send(res, 200, {id:'acct_mock', settings:{dashboard:{display_name:'Mock Shop Payments'}}});
  if (p === '/v1/webhook_endpoints' && req.method === 'POST'){ const id = 'we_' + (++SP.n); SP.hooks[id] = {id, key, url:params.url, secret:'whsec_' + crypto.randomBytes(8).toString('hex'), events:Object.keys(params).filter(k => k.startsWith('enabled_events')).map(k => params[k])}; return send(res, 200, SP.hooks[id]); }
  if (p.startsWith('/v1/webhook_endpoints/') && req.method === 'DELETE'){ const hk = SP.hooks[p.split('/').pop()]; if (hk) hk.deleted = true; return send(res, 200, {deleted:true}); }
  if (p === '/v1/checkout/sessions' && req.method === 'POST'){
    const id = 'cs_test_' + (++SP.n);
    const ses = SP.sessions[id] = {id, key, status:'open', payment_status:'unpaid', payment_intent:null, success_url:params.success_url, amount_total:+params['line_items[0][price_data][unit_amount]'], name:params['line_items[0][price_data][product_data][name]'], metadata:{company_id:params['metadata[company_id]'], invoice:params['metadata[invoice]']},
      url:'http://localhost:' + API_PORT + '/mock-stripe-pay/checkout?s=' + id};
    ses.obj = () => ({id:ses.id, object:'checkout.session', status:ses.status, payment_status:ses.payment_status, payment_intent:ses.payment_intent, amount_total:ses.amount_total, metadata:ses.metadata, url:ses.url});
    return send(res, 200, ses.obj());
  }
  if (p.startsWith('/v1/checkout/sessions/')){ const ses = SP.sessions[p.split('/').pop()]; return ses ? send(res, 200, ses.obj()) : send(res, 404, {error:{message:'No such session'}}); }
  send(res, 404, {error:{message:'not mocked: ' + p}});
}

async function functions(req, res, url){
  const handler = await edgeFunction(url.pathname.split('/')[3]);
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  const r = await handler(new Request('http://localhost' + url.pathname + url.search, {method:req.method, headers:req.headers, body}));
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}
async function mockClaude(req, res, url){
  if (req.method === 'GET') return send(res, 200, lastClaudeRequest || {});
  lastClaudeRequest = {headers:req.headers, body:JSON.parse((await readBody(req)).toString())};
  // The Operator: a scripted stand-in that calls Stockroom's tools for a few phrases and sums up their results.
  if (/Stockroom Operator/.test(JSON.stringify(lastClaudeRequest.body.system || ''))) return send(res, 200, mockOperator(lastClaudeRequest.body));
  // The accountant: a fixed note, so a test can see it on the page.
  if (/Stockroom accountant/.test(JSON.stringify(lastClaudeRequest.body.system || ''))) return send(res, 200, {id:'msg_acc', type:'message', role:'assistant', model:lastClaudeRequest.body.model, stop_reason:'end_turn', stop_sequence:null,
    content:[{type:'text', text:'Mock accountant: all payouts add up.\n- Every statement matches its orders.\n- The latest deposit matches its statements.'}], usage:{input_tokens:1200, output_tokens:80}});
  const fail = lastClaudeRequest.body.messages[0].content.find(c => c.type === 'text' && /fail-please/.test(c.text));
  if (fail) return send(res, 500, {type:'error', error:{type:'api_error', message:'boom'}});
  send(res, 200, {id:'msg_mock', type:'message', role:'assistant', model:lastClaudeRequest.body.model, stop_reason:'end_turn', stop_sequence:null,
    content:[{type:'text', text:JSON.stringify(MOCK_INVOICE)}], usage:{input_tokens:1800, output_tokens:420}});
}

function mockOperator(body){
  const msgs = body.messages, last = msgs[msgs.length - 1], blocks = Array.isArray(last.content) ? last.content : [{type:'text', text:String(last.content)}];
  const reply = (content, stop) => ({id:'msg_op', type:'message', role:'assistant', model:body.model, stop_reason:stop || 'end_turn', stop_sequence:null,
    content:[{type:'thinking', thinking:'', signature:'mock-signature'}].concat(content), usage:{input_tokens:900, output_tokens:60}});
  const use = (name, input) => reply([{type:'tool_use', id:'toolu_' + Math.random().toString(36).slice(2), name, input}], 'tool_use');
  const results = blocks.filter(b => b.type === 'tool_result');
  if (results.length){
    const lines = results.map(r => { let o = {}; try { o = JSON.parse(r.content); } catch(e){}
      if (o.cancelled) return 'OK, I cancelled that.';
      if (o.error) return 'Problem: ' + o.error;
      if (o.invoice_no && o.done && o.total != null) return 'Created ' + o.invoice_no + ' for $' + o.total + '.';
      if (o.invoice_no && o.done) return 'Recorded the payment on ' + o.invoice_no + (o.paid_in_full ? '. It is paid in full.' : '.');
      if (o.invoices) return o.invoices.length ? 'Owed: ' + o.invoices.map(v => v.invoice_no + ' ' + v.customer + ' $' + v.balance).join(', ') + '.' : 'Nobody owes you anything.';
      if (o.shown) return 'There is your message.';
      return 'Done.'; });
    return reply([{type:'text', text:lines.join('\n')}]);
  }
  const t = blocks.filter(b => b.type === 'text').map(b => b.text).join(' ');
  let m;
  if (/owe/i.test(t)) return use('list_invoices', {status:'unpaid'});
  if ((m = /invoice (\w+) for (\d+) (.+)/i.exec(t))) return use('create_invoice', {customer_name:m[1], lines:[{item:m[3].trim(), qty:+m[2]}]});
  if ((m = /paid \$?(\d+) (\w+) on (INV-\d+)/i.exec(t))) return use('record_payment', {invoice_no:m[3], amount:+m[1], method:m[2]});
  if (/text/i.test(t)) return use('draft_message', {customer_name:'Dom', text:'Hi Dom, your order is ready.'});
  return reply([{type:'text', text:'I can help with your stock, customers, invoices and sales.'}]);
}

// A stand-in TikTok Shop: an authorize page that sends you straight back with a code, token endpoints,
// and signed finance endpoints. Statement transactions only answer on 202309, so the function's
// fallback from newer versions is exercised.
const TT = {key:'tt-app-key', secret:'tt-app-secret', calls:[], orders:[], big:0, delay:0, pages:[]};
// Live orders for the TV dashboard: 150 placed over the last quarter hour (so the dashboard pages through them),
// plus any a test adds with POST /mock-tiktok/add-order.
// Where the stand-in orders go: TikTok's recipient address, with the state and city as "district" levels.
const MOCK_PLACES = [['Texas','Houston','77002'],['California','Los Angeles','90012'],['Florida','Miami','33101'],['New York','Brooklyn','11201'],['Illinois','Chicago','60601'],['Ohio','Columbus','43215'],['Washington','Seattle','98101'],['Georgia','Atlanta','30303']];
const mockAddr = n => { const [st, city, zip] = MOCK_PLACES[n % MOCK_PLACES.length];
  return {postal_code:zip, region_code:'US', district_info:[{address_level_name:'Country', address_level:'L0', address_name:'United States'}, {address_level_name:'State', address_level:'L1', address_name:st}, {address_level_name:'County', address_level:'L2', address_name:'County'}, {address_level_name:'City', address_level:'L3', address_name:city}]}; };
const mockOrder = (n, t, name, price) => ({id:'57700' + n, status:'AWAITING_SHIPMENT', create_time:t, update_time:t, recipient_address:mockAddr(n),
  payment:{currency:'USD', original_total_product_price:String(price), sub_total:String(price), total_amount:String(price + 3)},
  line_items:[{id:'L' + n, product_name:name, sku_name:'Default', sale_price:String(price), sku_image:''}]});
const mockSeed = () => { TT.orders.forEach((o, i) => { if (i < 150 && i % 4 === 1){ o.status = 'IN_TRANSIT'; o.update_time = o.create_time + 20; } if (i < 150 && i % 4 === 2){ o.status = 'DELIVERED'; o.update_time = o.create_time + 25; } }); };
for (let i = 0; i < 150; i++) TT.orders.push(mockOrder(1000 + i, Math.floor(Date.now() / 1000) - 30 - i * 5, i % 3 ? 'Squishy Butter' : 'Cloud Slime', i % 3 ? 10 : 15));
mockSeed();
export const MOCK_TIKTOK = {
// Shaped like TikTok's: top-level totals add up to the payout; the breakdowns are their detail; supplementary
// components repeat amounts for reference. TikTok holds $5 of T1 in reserve: its line counts that, S1's total
// doesn't. TikTok's older layout also repeats breakdown lines at the top level (referral_fee_amount). S2 is a payout TikTok sends no lines for.
  statements:[{id:'S1', statement_time:Math.floor(Date.now() / 1000) - 2 * 86400, settlement_amount:'61.20', revenue_amount:'100.00', fee_amount:'-30.80', shipping_cost_amount:'-8.00', adjustment_amount:'0', payment_status:'PAID', payment_id:'P1', currency:'USD'},
    {id:'S2', statement_time:Math.floor(Date.now() / 1000) - 1 * 86400, settlement_amount:'-15.00', revenue_amount:'0', payment_status:'PAID', payment_id:'P1', currency:'USD'}],
  // One bank deposit paying both statements: their payable amounts (S1's $61.20 less its $5 reserve, and S2's -$15).
  payments:[{id:'P1', create_time:Math.floor(Date.now() / 1000) - 3600, paid_time:Math.floor(Date.now() / 1000) - 1800, status:'PAID',
    amount:{value:'41.20', currency:'USD'}, settlement_amount:{value:'46.20', currency:'USD'}, reserve_amount:{value:'-5.00', currency:'USD'}, bank_account:'****1234'}],
  transactions:[{id:'T1', type:'ORDER', order_id:'5770001', order_create_time:Math.floor(Date.now() / 1000) - 3 * 86400, revenue_amount:'100.00', settlement_amount:'56.20', fee_tax_amount:'-30.80', shipping_cost_amount:'-8.00', adjustment_amount:'0', reserve_amount:'-5.00',
    revenue_breakdown:{subtotal_before_discount_amount:'100.00', seller_discount_amount:'0'},
    fee_tax_breakdown:{fee:{platform_commission_amount:'-6.00', transaction_fee_amount:'-2.90', affiliate_commission_amount:'-20.00', sfp_service_fee_amount:'-1.90'}},
    shipping_cost_breakdown:{customer_paid_shipping_fee_amount:'5.00', actual_shipping_fee_amount:'-14.00', tiktok_shop_shipping_incentive_amount:'1.00', supplementary_component:{fbm_shipping_cost_amount:'-14.00'}},
    supplementary_component:{customer_payment_amount:'107.50'}, referral_fee_amount:'-6.00', sku_list:[{sku_id:'1', product_name:'Runner'}], note:'x'.repeat(500), currency:'USD'}]};
async function mockTikTok(req, res, url){
  const p = url.pathname.replace('/mock-tiktok', ''), q = Object.fromEntries(url.searchParams);
  TT.calls.push(p);
  if (p === '/authorize') return send(res, 302, '', {location:`http://localhost:${SITE_PORT}/?code=good-code&state=${encodeURIComponent(q.state || '')}`});
  if (p.startsWith('/auth/api/v2/token/')){
    if (q.app_key !== TT.key || q.app_secret !== TT.secret) return send(res, 200, {code:36004004, message:'invalid app'});
    if (p.endsWith('/get') && q.auth_code !== 'good-code') return send(res, 200, {code:36004001, message:'invalid auth code'});
    const now = Math.floor(Date.now() / 1000);
    return send(res, 200, {code:0, message:'success', data:{access_token:'TTACCESS', access_token_expire_in:now + 7 * 86400, refresh_token:'TTREFRESH', refresh_token_expire_in:now + 365 * 86400, seller_name:'Mock Seller'}});
  }
  const path = p.replace('/api', '');
  const raw = req.method === 'POST' ? (await readBody(req)).toString() : '';
  const signed = Object.keys(q).filter(k => k !== 'sign' && k !== 'access_token').sort().map(k => k + q[k]).join('');
  const want = crypto.createHmac('sha256', TT.secret).update(TT.secret + path + signed + raw + TT.secret).digest('hex');
  if (q.sign !== want || q.app_key !== TT.key) return send(res, 200, {code:106001, message:'invalid sign'});
  if (req.headers['x-tts-access-token'] !== 'TTACCESS') return send(res, 200, {code:105002, message:'invalid access token'});
  if (path === '/authorization/202309/shops') return send(res, 200, {code:0, data:{shops:[{id:'7001', name:'Mock TikTok Shop', cipher:'CIPHER1', region:'US'}]}});
  if (q.shop_cipher !== 'CIPHER1') return send(res, 200, {code:106011, message:'shop_cipher missing'});
  if (path === '/order/202309/orders/search'){
    const b = JSON.parse(raw || '{}'), size = Math.min(100, +q.page_size || 20), from = +(q.page_token || 0);
    const byU = b.update_time_ge != null, key = byU ? 'update_time' : 'create_time', min = byU ? b.update_time_ge : (b.create_time_ge || 0);
    const max = byU ? Infinity : (b.create_time_lt ?? Infinity), asc = q.sort_order === 'ASC';
    const list = TT.orders.filter(o => o[key] >= min && o[key] < max).sort((x, y) => asc ? x[key] - y[key] : y[key] - x[key]);
    const page = list.slice(from, from + size);
    return send(res, 200, {code:0, data:{orders:page, total_count:list.length, next_page_token:from + size < list.length ? String(from + size) : ''}});
  }
  // With POST /mock-tiktok/config {big:n}, a busy day's statement S3 with n order lines (100 a page, each page taking
  // `delay` ms), to check that a sync that runs out of time carries on where it stopped.
  const now = Math.floor(Date.now() / 1000);
  const S3 = {id:'S3', statement_time:TT.bigAt, settlement_amount:String(TT.big), revenue_amount:String(TT.big), payment_status:'PROCESSING', currency:'USD'};
  if (path === '/finance/202309/statements') return send(res, 200, {code:0, data:{statements:TT.big ? [...MOCK_TIKTOK.statements, S3] : MOCK_TIKTOK.statements, next_page_token:''}});
  if (path === '/finance/202309/payments') return send(res, 200, {code:0, data:{payments:MOCK_TIKTOK.payments, next_page_token:''}});
  const st = /^\/finance\/202309\/statements\/(\w+)\/statement_transactions$/.exec(path);
  if (st && st[1] === 'S3' && TT.big){
    const from = +(q.page_token || 0), to = Math.min(TT.big, from + 100);
    TT.pages.push(from);
    await new Promise(r => setTimeout(r, TT.delay));
    const tx = []; for (let i = from; i < to; i++) tx.push({id:'B' + i, type:'ORDER', order_id:String(8800000 + i), order_create_time:now - 20 * 3600, revenue_amount:'1.00', settlement_amount:'1.00', currency:'USD'});
    return send(res, 200, {code:0, data:{transactions:tx, next_page_token:to < TT.big ? String(to) : ''}});
  }
  if (st) return send(res, 200, {code:0, data:{transactions:st[1] === 'S1' ? MOCK_TIKTOK.transactions : [], next_page_token:''}});
  send(res, 200, {code:40006, message:'api version not supported'});
}

/* ---------- PostgREST + site ---------- */
function startPostgrest(){
  const bin = process.env.POSTGREST || 'postgrest';
  const env = Object.assign({}, process.env, {
    PGRST_DB_URI:`postgres://authenticator:${PG_PASS}@127.0.0.1:5432/${DB}`, PGRST_DB_SCHEMAS:'public', PGRST_DB_ANON_ROLE:'anon',
    PGRST_JWT_SECRET:SECRET, PGRST_SERVER_PORT:String(REST_PORT), PGRST_SERVER_HOST:'127.0.0.1', PGRST_DB_MAX_ROWS:'1000', PGRST_LOG_LEVEL:'error'});
  const p = spawn(bin, [], {env, stdio:['ignore', 'inherit', 'inherit']});
  process.on('exit', () => p.kill());
  return p;
}
function proxyRest(req, res, url){
  const headers = Object.assign({}, req.headers); delete headers.host;
  if (headers.apikey && !headers.authorization) headers.authorization = 'Bearer ' + headers.apikey;
  const p = http.request({host:'127.0.0.1', port:REST_PORT, method:req.method, path:url.pathname.replace('/rest/v1', '') + url.search, headers}, r => {
    res.writeHead(r.statusCode, Object.assign({}, r.headers, CORS)); r.pipe(res);
  });
  p.on('error', e => send(res, 502, {message:String(e)}));
  req.pipe(p);
}
const TYPES = {'.html':'text/html; charset=utf-8', '.js':'text/javascript', '.css':'text/css', '.json':'application/json', '.png':'image/png', '.jpg':'image/jpeg', '.svg':'image/svg+xml'};
function site(req, res){
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/config.js')
    return send(res, 200, `window.STOCKROOM_CONFIG = {supabaseUrl: 'http://localhost:${API_PORT}', supabaseAnonKey: '${ANON_KEY}'};`, {'content-type':'text/javascript'});
  let f = path.normalize(path.join(ROOT, decodeURIComponent(url.pathname)));
  if (!f.startsWith(ROOT) || /\/(supabase|dev|\.git)(\/|$)/.test(f.slice(ROOT.length))) return send(res, 404, 'not found', {'content-type':'text/plain'});
  if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
  if (!fs.existsSync(f)) return send(res, 404, 'not found', {'content-type':'text/plain'});
  send(res, 200, fs.readFileSync(f), {'content-type':TYPES[path.extname(f)] || 'application/octet-stream'});
}

setupDb();
startPostgrest();
const api = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') return send(res, 204);
    if (url.pathname.startsWith('/rest/v1')) return proxyRest(req, res, url);
    if (url.pathname.startsWith('/auth/v1')) return await auth(req, res, url);
    if (url.pathname.startsWith('/storage/v1')) return await storage(req, res, url);
    if (url.pathname.startsWith('/functions/v1/')) return await functions(req, res, url);
    if (url.pathname.startsWith('/mock-anthropic')) return await mockClaude(req, res, url);
    if (url.pathname === '/mock-tiktok/calls') return send(res, 200, TT.calls);
    if (url.pathname === '/mock-tiktok/config'){ const b = JSON.parse((await readBody(req)).toString() || '{}'); TT.big = +b.big || 0; TT.bigAt = Math.floor(Date.now() / 1000) - 12 * 3600; TT.delay = +b.delay || 0; TT.pages = []; if ('budget' in b) process.env.TIKTOK_TIME_BUDGET_MS = b.budget ? String(b.budget) : ''; return send(res, 200, {ok:true, pages:TT.pages}); }
    if (url.pathname === '/mock-tiktok/pages') return send(res, 200, TT.pages || []);
    if (url.pathname === '/mock-tiktok/add-order'){ const b = JSON.parse((await readBody(req)).toString() || '{}'); if (b.reset){ TT.orders.splice(150); TT.orders.forEach(o => { o.status = 'AWAITING_SHIPMENT'; o.update_time = o.create_time; }); mockSeed(); return send(res, 200, {ok:true}); }
      if (b.ship || b.deliver){ const o = TT.orders.find(x => x.id === (b.ship || b.deliver)); if (o){ o.status = b.ship ? 'IN_TRANSIT' : 'DELIVERED'; o.update_time = Math.floor(Date.now() / 1000); } return send(res, 200, {ok:!!o}); } TT.orders.push(mockOrder(5000 + TT.orders.length, Math.floor(Date.now() / 1000), b.name || 'Squishy Butter', b.price || 12)); return send(res, 200, {ok:true}); }
    if (url.pathname.startsWith('/mock-tiktok')) return await mockTikTok(req, res, url);
    if (url.pathname.startsWith('/mock-stockx')) return await mockStockX(req, res, url);
    if (url.pathname.startsWith('/mock-twilio')) return await mockTwilio(req, res, url);
    if (url.pathname.startsWith('/mock-ups')) return await mockUps(req, res, url);
    if (url.pathname.startsWith('/mock-resend')) return await mockResend(req, res, url);
    if (url.pathname.startsWith('/mock-stripe-pay')) return await mockStripePay(req, res, url);
    send(res, 404, {message:'not found'});
  } catch(e){ console.error(e); send(res, 500, {message:String(e.message || e)}); }
});
realtime(api);
api.listen(API_PORT, () => console.log('API  http://localhost:' + API_PORT));
http.createServer(site).listen(SITE_PORT, () => console.log('Site http://localhost:' + SITE_PORT));
