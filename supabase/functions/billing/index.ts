// Stockroom billing: other businesses pay $100/month through Stripe from the day they sign up (no free trial by default).
// The app calls this with {action, company_id}:
//   checkout  (owner/admin) -> {url} of a Stripe Checkout page, or {already:true} when the company is already paid up
//   portal    (owner/admin) -> {url} of Stripe's billing page (change card, cancel, invoices)
//   refresh   (any member)  -> re-reads the company's subscription from Stripe (used right after Checkout)
// Stripe calls it with a signed webhook (stripe-signature header); each subscription change is written to public.billing,
// which is what the database's paywall (company_paid) checks. Nothing here trusts the app for who has paid.
// Deploy: Supabase dashboard -> Edge Functions -> deploy "billing" with this file (see SETUP.md), Verify JWT off
// (Stripe's webhooks carry no Supabase login; app calls are checked here through my_role).
// Secrets: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET. Optional: STRIPE_PRICE_ID (else $100/month is made inline),
// SITE_URL (default https://stockroominc.com/), TRIAL_DAYS (default 0: no trial; one trial per company if set). SUPABASE_URL, SUPABASE_ANON_KEY and
// SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
class Fail extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }

const env = (k: string, d = "") => Deno.env.get(k) || d;
const SB = () => env("SUPABASE_URL").replace(/\/$/, "");
const SITE = () => env("SITE_URL", "https://stockroominc.com/");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
async function stripe(method: "GET" | "POST", path: string, params: Record<string, unknown> = {}): Promise<any> {
  const key = env("STRIPE_SECRET_KEY");
  if (!key) throw new Fail(500, "Billing is not set up yet (missing STRIPE_SECRET_KEY).");
  const base = env("STRIPE_API_BASE", "https://api.stripe.com").replace(/\/$/, "");
  const body = form(params).toString();
  const url = base + path + (method === "GET" && body ? "?" + body : "");
  const r = await fetch(url, {
    method,
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/x-www-form-urlencoded", "Stripe-Version": "2024-06-20" },
    body: method === "POST" ? body : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const m = j?.error?.message || "Stripe error " + r.status;
    if (r.status === 401) throw new Fail(500, "The Stripe key is not valid. Check the STRIPE_SECRET_KEY secret.");
    throw new Fail(502, m);
  }
  return j;
}

// Stripe-Signature: t=<time>,v1=<hex hmac of "t.body">. Rejects anything over 5 minutes old.
async function verifyWebhook(raw: string, header: string) {
  const secret = env("STRIPE_WEBHOOK_SECRET");
  if (!secret) throw new Fail(500, "Missing STRIPE_WEBHOOK_SECRET");
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = parts.find((p) => p[0] === "t")?.[1] || "";
  const sigs = parts.filter((p) => p[0] === "v1").map((p) => p[1]);
  if (!t || !sigs.length || Math.abs(Date.now() / 1000 - Number(t)) > 300) throw new Fail(400, "Bad signature");
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(t + "." + raw)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  const same = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
  if (!sigs.some((s) => same(s, hex))) throw new Fail(400, "Bad signature");
}

// ---------- database (PostgREST) ----------
async function rest(path: string, init: RequestInit & { asUser?: Request } = {}) {
  const user = init.asUser;
  const key = user ? (user.headers.get("apikey") || env("SUPABASE_ANON_KEY")) : env("SUPABASE_SERVICE_ROLE_KEY");
  const auth = user ? (user.headers.get("Authorization") || "") : "Bearer " + key;
  const r = await fetch(SB() + "/rest/v1" + path, {
    ...init,
    headers: { apikey: key, Authorization: auth, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers || {}) },
  });
  const text = await r.text();
  // deno-lint-ignore no-explicit-any
  let j: any = null; try { j = text ? JSON.parse(text) : null; } catch { j = text; }
  if (!r.ok) throw new Fail(r.status === 401 || r.status === 403 ? 403 : 500, j?.message || "Database error " + r.status);
  return j;
}
type Billing = { company_id: string; comped: boolean; status: string; stripe_customer: string | null; stripe_subscription: string | null; trial_used: boolean };
async function getBilling(cid: string): Promise<Billing | null> {
  const rows = await rest(`/billing?company_id=eq.${cid}&select=*`, { method: "GET" });
  return rows && rows[0] || null;
}
async function saveBilling(cid: string, patch: Record<string, unknown>) {
  await rest("/billing?on_conflict=company_id", {
    method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ company_id: cid, ...patch, updated_at: new Date().toISOString() }),
  });
}
const isPaid = (b: Billing | null) => !!b && (b.comped || b.status === "trialing" || b.status === "active");

// The caller's role in the company, checked by the database as them.
async function roleOf(req: Request, cid: string): Promise<string | null> {
  return await rest("/rpc/my_role", { method: "POST", body: JSON.stringify({ cid }), asUser: req });
}
function emailOf(req: Request): string {
  try { return JSON.parse(atob((req.headers.get("Authorization") || "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).email || ""; }
  catch { return ""; }
}

// ---------- subscriptions -> billing ----------
const ts = (s: unknown) => (typeof s === "number" && s > 0 ? new Date(s * 1000).toISOString() : null);
// deno-lint-ignore no-explicit-any
async function applySubscription(sub: any, cidHint = "") {
  const customer = typeof sub.customer === "string" ? sub.customer : sub.customer?.id;
  let cid = String(sub.metadata?.company_id || cidHint || "");
  if (!UUID.test(cid) && customer) {
    const rows = await rest(`/billing?stripe_customer=eq.${encodeURIComponent(customer)}&select=company_id`, { method: "GET" });
    cid = rows?.[0]?.company_id || "";
  }
  if (!UUID.test(cid)) return;   // not one of ours
  const cur = await getBilling(cid);
  // A late message about an old, ended subscription must not undo a newer one.
  if (cur?.stripe_subscription && cur.stripe_subscription !== sub.id && ["canceled", "incomplete_expired"].includes(sub.status)) return;
  await saveBilling(cid, {
    status: String(sub.status || "none"),
    stripe_subscription: sub.id,
    ...(customer ? { stripe_customer: customer } : {}),
    trial_end: ts(sub.trial_end),
    period_end: ts(sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end),
    cancel_at_period_end: !!(sub.cancel_at_period_end || sub.cancel_at),
    ...(sub.trial_end || cur?.trial_used ? { trial_used: true } : {}),
  });
}
// The company's most relevant subscription in Stripe (a live one first, else the newest).
async function syncFromStripe(cid: string, customer: string) {
  const list = await stripe("GET", "/v1/subscriptions", { customer, status: "all", limit: 10 });
  // deno-lint-ignore no-explicit-any
  const subs: any[] = list?.data || [];
  const live = subs.find((s) => ["active", "trialing", "past_due"].includes(s.status));
  const pick = live || subs.sort((a, b) => b.created - a.created)[0];
  if (pick) await applySubscription(pick, cid);
  return getBilling(cid);
}

// ---------- handlers ----------
async function webhook(req: Request) {
  const raw = await req.text();
  await verifyWebhook(raw, req.headers.get("stripe-signature") || "");
  const ev = JSON.parse(raw);
  const o = ev?.data?.object || {};
  if (ev.type === "checkout.session.completed" && o.mode === "subscription" && o.subscription) {
    await applySubscription(await stripe("GET", "/v1/subscriptions/" + o.subscription), o.client_reference_id || "");
  } else if (String(ev.type).startsWith("customer.subscription.")) {
    await applySubscription(o);
  }
  return reply(200, { received: true });
}

async function checkout(req: Request, cid: string) {
  const role = await roleOf(req, cid);
  if (role !== "owner" && role !== "admin") throw new Fail(403, "Only the owner or an admin can set up billing.");
  let bill = await getBilling(cid);
  if (isPaid(bill)) return { already: true };
  if (bill?.stripe_customer) {   // already subscribed in another tab? Then there's nothing to buy.
    bill = await syncFromStripe(cid, bill.stripe_customer);
    if (isPaid(bill)) return { already: true };
  }
  let customer = bill?.stripe_customer || "";
  if (!customer) {
    const co = (await rest(`/companies?id=eq.${cid}&select=name`, { method: "GET" }))?.[0];
    const email = emailOf(req);
    const c = await stripe("POST", "/v1/customers", { name: co?.name || "Stockroom company", ...(email ? { email } : {}), metadata: { company_id: cid } });
    customer = c.id;
    await saveBilling(cid, { stripe_customer: customer });
  }
  const priceId = env("STRIPE_PRICE_ID");
  const days = Math.max(0, parseInt(env("TRIAL_DAYS", "0"), 10) || 0);
  const s = await stripe("POST", "/v1/checkout/sessions", {
    mode: "subscription",
    customer,
    client_reference_id: cid,
    line_items: { 0: priceId ? { price: priceId, quantity: 1 } : {
      quantity: 1,
      price_data: { currency: "usd", unit_amount: 10000, recurring: { interval: "month" }, product_data: { name: "Stockroom" } },
    } },
    subscription_data: { metadata: { company_id: cid }, ...(days && !bill?.trial_used ? { trial_period_days: days } : {}) },
    payment_method_collection: "always",
    allow_promotion_codes: "true",
    success_url: SITE() + "?billing=done",
    cancel_url: SITE() + "?billing=cancel",
  });
  return { url: s.url };
}

async function portal(req: Request, cid: string) {
  const role = await roleOf(req, cid);
  if (role !== "owner" && role !== "admin") throw new Fail(403, "Only the owner or an admin can manage billing.");
  const bill = await getBilling(cid);
  if (!bill?.stripe_customer) throw new Fail(400, "This company has no billing account yet.");
  const s = await stripe("POST", "/v1/billing_portal/sessions", { customer: bill.stripe_customer, return_url: SITE() });
  return { url: s.url };
}

async function refresh(req: Request, cid: string) {
  if (!(await roleOf(req, cid))) throw new Fail(403, "Not a member of this company.");
  const bill = await getBilling(cid);
  if (bill?.stripe_customer) await syncFromStripe(cid, bill.stripe_customer);
  return { ok: true };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  try {
    if (req.headers.get("stripe-signature")) return await webhook(req);
    let body: { action?: string; company_id?: string };
    try { body = await req.json(); } catch { return reply(400, { error: "Send JSON" }); }
    const cid = String(body.company_id || "");
    if (!UUID.test(cid)) return reply(400, { error: "Missing company_id" });
    if (body.action === "checkout") return reply(200, await checkout(req, cid));
    if (body.action === "portal") return reply(200, await portal(req, cid));
    if (body.action === "refresh") return reply(200, await refresh(req, cid));
    return reply(400, { error: "Unknown action" });
  } catch (e) {
    if (e instanceof Fail) return reply(e.status, { error: e.message });
    return reply(500, { error: "Billing failed: " + String((e as Error)?.message ?? e) });
  }
});
