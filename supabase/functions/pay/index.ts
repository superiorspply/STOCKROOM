// Card payments for invoices through the company's own Stripe account.
// Deploy: Supabase dashboard -> Edge Functions -> deploy "pay" with this file (see SETUP.md), Verify JWT off
// (customers paying an invoice and Stripe's webhooks carry no Supabase login; owner calls are checked through my_role).
// No secrets to add: each company pastes its Stripe secret key in Settings -> Invoicing, and this function creates the
// Stripe webhook for it. Optional: SITE_URL (default https://stockroominc.com/), where pay.html lives.
//
//   {action:'connect', company_id, key}   owner/admin: checks the key, makes the webhook, saves both (pay_accounts)
//   {action:'disconnect', company_id}     owner/admin: removes the webhook and the key
//   {action:'info', token[, session]}     anyone with the invoice's link: what is owed (and, coming back from Stripe,
//                                         records the payment if the webhook has not yet)
//   {action:'checkout', token}            anyone with the link: a Stripe Checkout page for what is owed now
//   POST ?company=<id> with stripe-signature: Stripe's webhook; a paid Checkout is recorded with pay_apply.
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, stripe-signature",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string, d = "") => (Deno.env.get(k) || "").trim() || d;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{24,80}$/;
const EVENTS = ["checkout.session.completed", "checkout.session.async_payment_succeeded"];

class Fail extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }
function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const admin = () => createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

// ---------- Stripe ----------
function form(params: Record<string, unknown>, prefix = "", out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === "object") form(v as Record<string, unknown>, key, out);
    else out.append(key, String(v));
  }
  return out;
}
// deno-lint-ignore no-explicit-any
async function stripe(key: string, method: "GET" | "POST" | "DELETE", path: string, params: Record<string, unknown> = {}): Promise<any> {
  const base = env("STRIPE_PAY_API_BASE", "https://api.stripe.com").replace(/\/$/, "");
  const body = form(params).toString();
  const r = await fetch(base + path + (method !== "POST" && body ? "?" + body : ""), {
    method,
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/x-www-form-urlencoded", "Stripe-Version": "2024-06-20" },
    body: method === "POST" ? body : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    if (r.status === 401) throw new Fail(400, "Stripe did not accept that key. Copy the secret key (sk_live_…) from Stripe → Developers → API keys.");
    if (r.status === 403) throw new Fail(400, "That Stripe key is missing a permission: " + (j?.error?.message || "check the restricted key's permissions."));
    throw new Fail(502, j?.error?.message || "Stripe error " + r.status);
  }
  return j;
}

// Stripe-Signature: t=<time>,v1=<hex hmac of "t.body">. Anything over 5 minutes old is refused.
async function verifyWebhook(raw: string, header: string, secret: string) {
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = parts.find((p) => p[0] === "t")?.[1] || "";
  const sigs = parts.filter((p) => p[0] === "v1").map((p) => p[1]);
  if (!secret || !t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) throw new Fail(400, "Bad signature");
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(t + "." + raw)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  const same = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
  if (!sigs.some((s) => same(s, hex))) throw new Fail(400, "Bad signature");
}

// ---------- database ----------
type Account = { company_id: string; secret_key: string; webhook_id: string; webhook_secret: string; account_name: string; livemode: boolean };
type Lookup = { company_id: string; invoice_key: string; company_name: string; customer_name: string; plan: { key: string; amount: number }[]; due: number; connected: boolean };
async function account(cid: string): Promise<Account | null> {
  const { data, error } = await admin().from("pay_accounts").select("*").eq("company_id", cid).maybeSingle();
  if (error) throw new Fail(500, error.message);
  return data as Account | null;
}
async function lookup(token: string): Promise<Lookup> {
  if (!TOKEN.test(token || "")) throw new Fail(404, "This payment link is not valid.");
  const { data, error } = await admin().rpc("pay_lookup", { token });
  if (error) throw new Fail(500, error.message);
  const r = (data || [])[0];
  if (!r) throw new Fail(404, "This payment link is not valid any more. Ask for a new one.");
  return { ...r, due: Number(r.due) || 0, plan: (r.plan || []).map((p: { key: string; amount: unknown }) => ({ key: p.key, amount: Number(p.amount) || 0 })) };
}
async function apply(session: string, intent: string, amount: number) {
  const { error } = await admin().rpc("pay_apply", { session, intent: intent || "", paid_amount: amount });
  if (error) throw new Fail(500, error.message);
}
const invNo = (k: string) => (k.startsWith("S-") ? "OLD-" + k.slice(2, 7).toUpperCase() : k);
const cents = (n: number) => Math.round(n * 100);

// What the pay page shows.
function info(l: Lookup, extra: Record<string, unknown> = {}) {
  return { company: l.company_name, invoice: invNo(l.invoice_key), customer: l.customer_name, due: l.due, connected: l.connected,
    covers: l.plan.map((p) => ({ invoice: invNo(p.key), amount: p.amount })), ...extra };
}

// ---------- owner calls ----------
async function roleOf(req: Request, cid: string) {
  const user = createClient(env("SUPABASE_URL"), req.headers.get("apikey") || env("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false },
  });
  const { data, error } = await user.rpc("my_role", { cid });
  if (error) throw new Fail(403, error.message);
  const { data: who } = await user.auth.getUser();
  return { role: data as string | null, uid: who?.user?.id ?? null };
}
async function connect(req: Request, cid: string, key: string) {
  const { role, uid } = await roleOf(req, cid);
  if (role !== "owner" && role !== "admin") throw new Fail(403, "Only owners and admins can connect Stripe.");
  key = String(key || "").trim();
  if (!/^(sk|rk)_(live|test)_[A-Za-z0-9]{10,}$/.test(key)) throw new Fail(400, "That doesn't look like a Stripe secret key. It starts with sk_live_ (or rk_live_ for a restricted key).");
  // deno-lint-ignore no-explicit-any
  let acct: any = {};
  try { acct = await stripe(key, "GET", "/v1/account"); } catch (e) { if (e instanceof Fail && /did not accept/.test(e.message)) throw e; }
  const name = acct?.settings?.dashboard?.display_name || acct?.business_profile?.name || acct?.email || "";
  const old = await account(cid);
  const hook = await stripe(key, "POST", "/v1/webhook_endpoints", {
    url: env("SUPABASE_URL").replace(/\/$/, "") + "/functions/v1/pay?company=" + cid,
    enabled_events: EVENTS, api_version: "2024-06-20", description: "Stockroom invoice payments", metadata: { company_id: cid },
  });
  if (old?.webhook_id && old.webhook_id !== hook.id) { try { await stripe(old.secret_key, "DELETE", "/v1/webhook_endpoints/" + old.webhook_id); } catch { /* already gone */ } }
  const row = { company_id: cid, secret_key: key, webhook_id: hook.id, webhook_secret: hook.secret || "", account_name: String(name).slice(0, 120),
    livemode: /_live_/.test(key), connected_by: uid, connected_at: new Date().toISOString() };
  const { error } = await admin().from("pay_accounts").upsert(row);
  if (error) throw new Fail(500, error.message);
  return { connected: true, account: row.account_name, livemode: row.livemode };
}
async function disconnect(req: Request, cid: string) {
  const { role } = await roleOf(req, cid);
  if (role !== "owner" && role !== "admin") throw new Fail(403, "Only owners and admins can disconnect Stripe.");
  const old = await account(cid);
  if (old?.webhook_id) { try { await stripe(old.secret_key, "DELETE", "/v1/webhook_endpoints/" + old.webhook_id); } catch { /* key revoked or hook gone */ } }
  const { error } = await admin().from("pay_accounts").delete().eq("company_id", cid);
  if (error) throw new Fail(500, error.message);
  return { connected: false };
}

// ---------- customer calls ----------
async function checkout(token: string) {
  const l = await lookup(token);
  if (l.due <= 0.004) return info(l, { paid: true });
  const acct = await account(l.company_id);
  if (!acct) throw new Fail(400, "Card payments are not switched on for this invoice.");
  const db = admin();
  // Reuse a fresh page for the same amount, so reloading doesn't make new ones.
  const since = new Date(Date.now() - 50 * 60_000).toISOString();
  const { data: open } = await db.from("pay_checkouts").select("url, amount, plan").eq("company_id", l.company_id).eq("invoice_key", l.invoice_key)
    .eq("status", "open").gte("created_at", since).order("created_at", { ascending: false }).limit(1);
  const o = open?.[0];
  if (o?.url && cents(Number(o.amount)) === cents(l.due) && JSON.stringify(o.plan) === JSON.stringify(l.plan)) return { url: o.url };
  const site = env("SITE_URL", "https://stockroominc.com/").replace(/\/?$/, "/");
  const no = invNo(l.invoice_key);
  const name = "Invoice " + no + (l.plan.length > 1 ? " (with earlier balance: " + l.plan.filter((p) => p.key !== l.invoice_key).map((p) => invNo(p.key)).join(", ") + ")" : "");
  const ses = await stripe(acct.secret_key, "POST", "/v1/checkout/sessions", {
    mode: "payment",
    line_items: { 0: { quantity: 1, price_data: { currency: "usd", unit_amount: cents(l.due), product_data: { name: name.slice(0, 250) } } } },
    success_url: site + "pay.html?t=" + token + "&s={CHECKOUT_SESSION_ID}",
    cancel_url: site + "pay.html?t=" + token,
    client_reference_id: no,
    metadata: { company_id: l.company_id, invoice: no, stockroom: "invoice" },
    payment_intent_data: { description: (l.company_name + " · " + name).slice(0, 500), metadata: { company_id: l.company_id, invoice: no } },
  });
  const { error } = await db.from("pay_checkouts").insert({ session_id: ses.id, company_id: l.company_id, invoice_key: l.invoice_key, plan: l.plan, amount: l.due, url: ses.url || "" });
  if (error) throw new Fail(500, error.message);
  return { url: ses.url };
}
// The pay page, and its return from Stripe: if the session is paid but the webhook hasn't arrived yet, record it now.
async function payInfo(token: string, session: string) {
  const l = await lookup(token);
  if (session && /^cs_[A-Za-z0-9_]{6,200}$/.test(session)) {
    const { data: ck } = await admin().from("pay_checkouts").select("status").eq("session_id", session).eq("company_id", l.company_id).eq("invoice_key", l.invoice_key).maybeSingle();
    if (ck?.status === "paid") return info(l, { just_paid: true });
    if (ck?.status === "open") {
      const acct = await account(l.company_id);
      const s = acct ? await stripe(acct.secret_key, "GET", "/v1/checkout/sessions/" + session) : null;
      if (s?.payment_status === "paid") { await apply(s.id, String(s.payment_intent || ""), (s.amount_total || 0) / 100); return info(await lookup(token), { just_paid: true }); }
      if (s?.status === "complete") return info(l, { processing: true });   // e.g. a bank payment that clears in a few days
    }
  }
  return info(l);
}

// ---------- Stripe's webhook ----------
async function webhook(req: Request, cid: string) {
  const raw = await req.text();
  if (!UUID.test(cid)) throw new Fail(400, "Unknown company");
  const acct = await account(cid);
  if (!acct) return reply(200, { ignored: "not connected" });
  await verifyWebhook(raw, req.headers.get("stripe-signature") || "", acct.webhook_secret);
  const ev = JSON.parse(raw);
  const s = ev?.data?.object;
  if (EVENTS.includes(ev?.type) && s?.object === "checkout.session" && s.payment_status === "paid") {
    await apply(String(s.id), String(s.payment_intent || ""), (s.amount_total || 0) / 100);
  }
  return reply(200, { received: true });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  try {
    const company = new URL(req.url).searchParams.get("company");
    if (req.headers.get("stripe-signature") || company) return await webhook(req, company || "");
    // deno-lint-ignore no-explicit-any
    let body: any;
    try { body = await req.json(); } catch { return reply(400, { error: "Send JSON" }); }
    if (body.action === "connect") return reply(200, await connect(req, String(body.company_id || ""), body.key));
    if (body.action === "disconnect") return reply(200, await disconnect(req, String(body.company_id || "")));
    if (body.action === "checkout") return reply(200, await checkout(String(body.token || "")));
    if (body.action === "info") return reply(200, await payInfo(String(body.token || ""), String(body.session || "")));
    return reply(400, { error: "Unknown action" });
  } catch (e) {
    const status = e instanceof Fail ? e.status : 500;
    if (status >= 500) console.error(e);
    return reply(status, { error: e instanceof Error ? e.message : String(e) });
  }
});
