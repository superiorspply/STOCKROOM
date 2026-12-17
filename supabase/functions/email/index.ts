// Email blasts for Stockroom: one email to many customers, sent through the company's own Resend account
// (resend.com). Holds each company's Resend API key, builds every email on the server (the company's mailing
// address and an unsubscribe link go at the bottom of each one, as the CAN-SPAM Act asks), sends them 100 at a time
// with Resend's batch API and records each person's result. Addresses that unsubscribed are always skipped.
// Deploy: Supabase dashboard -> Edge Functions -> deploy "email" with this file (see SETUP.md), Verify JWT off
// (mail apps call the one-click unsubscribe link without signing in).
// No secrets to set: each company's key is saved from Stockroom into email_links (server-only; migration
// 20261220000000_email.sql). SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
// Optional: SITE_URL (default https://stockroominc.com) for the unsubscribe page; RESEND_API_BASE points every Resend
// call somewhere else (the dev server uses it for its stand-in Resend).
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const env = (k: string) => (Deno.env.get(k) || "").trim();
const resendBase = () => env("RESEND_API_BASE") || "https://api.resend.com";
const siteUrl = () => (env("SITE_URL") || "https://stockroominc.com").replace(/\/+$/, "");
const selfUrl = () => env("SUPABASE_URL").replace(/\/+$/, "") + "/functions/v1/email";
const MAX_RECIPIENTS = 5000;
const BATCH = 100;
const BUDGET_MS = Number(env("EMAIL_TIME_BUDGET_MS")) || 90_000;   // well inside the 150 s limit; the app carries on after
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Fail extends Error {
  status: number; code: string;
  constructor(status: number, msg: string, code = "") { super(msg); this.status = status; this.code = code; }
}
function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const clean = (v: unknown) => typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
const cut = (s: string, n: number) => s.slice(0, n);
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,}$/;
const isEmail = (s: string) => s.length <= 254 && EMAIL.test(s);
const isLink = (s: string) => /^https?:\/\/[^\s<>"]+$/i.test(s) && s.length <= 2000;
const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const money = (n: number) => "$" + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// ---------- the email itself ----------
type Item = { name: string; price: number | null; photo: string; sku: string; note: string };
type Message = { subject: string; text: string; button: { label: string; url: string } | null; items: Item[] };

function messageOf(b: Record<string, any>): Message {
  const subject = cut(clean(b.subject).replace(/\s+/g, " "), 200);
  const text = cut(String(b.text ?? "").replace(/\r\n?/g, "\n"), 20000).trim();
  if (!subject) throw new Fail(400, "Add a subject.", "message");
  if (!text) throw new Fail(400, "Write the message.", "message");
  let button: Message["button"] = null;
  const bl = cut(clean(b.button?.label), 60), bu = clean(b.button?.url);
  if (bu) {
    if (!isLink(bu)) throw new Fail(400, "The button link must start with https://", "message");
    button = { label: bl || "Shop now", url: bu };
  }
  const items: Item[] = (Array.isArray(b.items) ? b.items : []).slice(0, 24).map((x: Record<string, unknown>) => {
    const p = Number(x?.price);
    const photo = clean(x?.photo);
    return {
      name: cut(clean(x?.name), 120), sku: cut(clean(x?.sku), 60), note: cut(clean(x?.note), 120),
      price: Number.isFinite(p) && p > 0 ? Math.round(p * 100) / 100 : null,
      photo: isLink(photo) ? photo : "",
    };
  }).filter((x: Item) => x.name);
  return { subject, text, button, items };
}

const firstName = (name: string) => (name.trim().split(/\s+/)[0] || "").replace(/[^\p{L}\p{N}'’.-]/gu, "");
const merge = (s: string, name: string) =>
  s.replace(/\{\s*first\s*name\s*\}/gi, firstName(name) || "there").replace(/\{\s*name\s*\}/gi, name.trim() || "there");

// Plain text with blank lines between paragraphs; links become clickable.
function paragraphs(text: string) {
  return text.split(/\n{2,}/).map((p) => {
    const html = esc(p).replace(/https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)]/gi, (u) => `<a href="${u}" style="color:#111;text-decoration:underline">${u}</a>`)
      .replace(/\n/g, "<br>");
    return `<p style="margin:0 0 16px;font-size:16px;line-height:1.55;color:#222">${html}</p>`;
  }).join("");
}

function itemsHtml(items: Item[]) {
  if (!items.length) return "";
  const cell = (it: Item) => `<td width="50%" valign="top" style="padding:8px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e6e6e6;border-radius:12px;border-collapse:separate;overflow:hidden">
      ${it.photo ? `<tr><td style="padding:0"><img src="${esc(it.photo)}" alt="" width="260" style="display:block;width:100%;max-width:260px;height:auto;border:0;border-radius:12px 12px 0 0"></td></tr>` : ""}
      <tr><td style="padding:10px 12px 12px;font-family:Helvetica,Arial,sans-serif">
        <div style="font-size:15px;font-weight:bold;color:#111;line-height:1.3">${esc(it.name)}</div>
        ${it.price != null ? `<div style="font-size:15px;color:#111;margin-top:4px">${money(it.price)}</div>` : ""}
        ${it.note ? `<div style="font-size:13px;color:#666;margin-top:2px">${esc(it.note)}</div>` : ""}
        ${it.sku ? `<div style="font-size:12px;color:#999;margin-top:2px">${esc(it.sku)}</div>` : ""}
      </td></tr>
    </table></td>`;
  const rows: string[] = [];
  for (let i = 0; i < items.length; i += 2) {
    rows.push(`<tr>${cell(items[i])}${items[i + 1] ? cell(items[i + 1]) : '<td width="50%"></td>'}</tr>`);
  }
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 -8px 8px">${rows.join("")}</table>`;
}

type Sender = { brand: string; address: string };
function build(m: Message, s: Sender, name: string, unsubscribe: string) {
  const subject = merge(m.subject, name);
  const text = merge(m.text, name);
  const btn = m.button ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 20px"><tr><td style="background:#111;border-radius:10px">
    <a href="${esc(m.button.url)}" style="display:inline-block;padding:14px 24px;font-family:Helvetica,Arial,sans-serif;font-size:16px;font-weight:bold;color:#fff;text-decoration:none">${esc(m.button.label)}</a></td></tr></table>` : "";
  const addr = esc(s.address).replace(/\n/g, "<br>");
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f4f5">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:16px">
<tr><td style="padding:24px 28px 8px;font-family:Helvetica,Arial,sans-serif;font-size:20px;font-weight:bold;color:#111">${esc(s.brand)}</td></tr>
<tr><td style="padding:12px 28px 12px;font-family:Helvetica,Arial,sans-serif">${paragraphs(text)}${itemsHtml(m.items)}${btn}</td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px"><tr><td style="padding:16px 28px;font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#888;text-align:center">
You are getting this email from ${esc(s.brand)}.${addr ? "<br>" + addr : ""}<br>
<a href="${esc(unsubscribe)}" style="color:#888;text-decoration:underline">Unsubscribe</a> from ${esc(s.brand)} emails.
</td></tr></table>
</td></tr></table></body></html>`;
  const plain = [
    text,
    m.items.length ? m.items.map((it) => "- " + it.name + (it.price != null ? " " + money(it.price) : "") + (it.note ? " (" + it.note + ")" : "")).join("\n") : "",
    m.button ? m.button.label + ": " + m.button.url : "",
    "--\nYou are getting this email from " + s.brand + "." + (s.address ? "\n" + s.address : "") + "\nUnsubscribe: " + unsubscribe,
  ].filter(Boolean).join("\n\n");
  return { subject, html, text: plain };
}
const fromLine = (name: string, email: string) => {
  const n = name.replace(/["<>\\\r\n]/g, "").trim();
  return n ? `"${n}" <${email}>` : email;
};

// ---------- Resend ----------
async function resend(key: string, method: string, path: string, body?: unknown, idem?: string) {
  const headers: Record<string, string> = { Authorization: "Bearer " + key, "Content-Type": "application/json", Accept: "application/json" };
  if (idem) headers["Idempotency-Key"] = idem;
  const r = await fetch(resendBase() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => null);
  if (!r) return { status: 0, ok: false, data: null as Record<string, any> | null, retryAfter: 0 };
  const data = await r.json().catch(() => null) as Record<string, any> | null;
  return { status: r.status, ok: r.ok, data, retryAfter: Number(r.headers.get("retry-after")) || 0 };
}
const resendMessage = (d: Record<string, any> | null, status: number) =>
  (d && (d.message || d.error?.message || d.error)) || (status ? "Resend answered " + status : "Resend could not be reached");

type Link = { company_id: string; api_key: string | null; from_email: string; from_name: string; reply_to: string; address: string };
type SendRow = { id: string; campaign_id: string; company_id: string; email: string; name: string; source: string; ref: string;
  token: string; status: string; error: string; provider_id: string; sent_at: string | null; unsubscribed_at: string | null; created_at: string };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const url = new URL(req.url);
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

  // One-click unsubscribe from a mail app (RFC 8058): POST ?u=<token> unsubscribes; GET shows the unsubscribe page.
  const tok = url.searchParams.get("u");
  if (tok !== null) {
    const t = /^[0-9a-f-]{36}$/i.test(tok) ? tok : "";
    if (req.method === "POST") {
      if (t) await admin.rpc("email_unsubscribe", { t });
      return new Response("", { status: 200, headers: CORS });
    }
    return new Response(null, { status: 302, headers: { ...CORS, Location: siteUrl() + "/unsubscribe.html?t=" + encodeURIComponent(t) } });
  }

  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return reply(400, { error: "Send JSON" }); }
  if (!body || typeof body !== "object") return reply(400, { error: "Send JSON" });

  // As the signed-in person, so the database decides what they may do; and as the server, for the key.
  const publicKey = req.headers.get("apikey") || env("SUPABASE_ANON_KEY");
  const user = createClient(env("SUPABASE_URL"), publicKey, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false },
  });
  const mustAdmin = async (cid: string) => {
    const { error } = await user.rpc("email_require_admin", { cid });
    if (error) throw new Fail(403, error.message, "forbidden");
  };
  const getLink = async (cid: string) => {
    const { data, error } = await admin.from("email_links").select("*").eq("company_id", cid).maybeSingle();
    if (error) throw new Fail(500, error.message);
    return data as Link | null;
  };
  const sender = async (cid: string, link: Link | null): Promise<Sender> => {
    const { data } = await admin.from("companies").select("name").eq("id", cid).maybeSingle();
    return { brand: clean(link?.from_name) || clean(data?.name) || "Stockroom", address: clean(link?.address) };
  };
  const ready = async (cid: string) => {
    const link = await getLink(cid);
    if (!link?.api_key || !link.from_email || !link.address) {
      throw new Fail(409, "Email is not set up yet. Add your Resend API key, sender and mailing address in Email settings.", "not_setup");
    }
    return link;
  };
  const me = async () => { const { data } = await user.auth.getUser(); return data?.user ?? null; };

  // Sends queued emails of one campaign, 100 at a time, until none are left or the time is up.
  const pump = async (cid: string, campaignId: string, link: Link, deadline: number) => {
    const { data: camp } = await admin.from("email_campaigns").select("*").eq("id", campaignId).eq("company_id", cid).maybeSingle();
    if (!camp) throw new Fail(404, "That email could not be found.", "not_found");
    const m = messageOf({ subject: camp.subject, ...camp.message });
    const s = await sender(cid, link);
    let stop = "";
    while (!stop && Date.now() < deadline) {
      const { data: rows, error } = await admin.from("email_sends").select("*").eq("campaign_id", campaignId).eq("status", "queued")
        .order("created_at").order("id").limit(BATCH);
      if (error) throw new Fail(500, error.message);
      if (!rows || !rows.length) break;
      // Someone may have unsubscribed since the email was queued.
      const { data: offs } = await admin.from("email_unsubscribes").select("email").eq("company_id", cid)
        .in("email", rows.map((r: SendRow) => r.email.toLowerCase()));
      const off = new Set((offs || []).map((o: { email: string }) => o.email));
      const go = (rows as SendRow[]).filter((r) => !off.has(r.email.toLowerCase()));
      const skip = (rows as SendRow[]).filter((r) => off.has(r.email.toLowerCase()));
      const now = new Date().toISOString();
      const done: SendRow[] = skip.map((r) => ({ ...r, status: "skipped", error: "Unsubscribed" }));
      if (go.length) {
        const payload = go.map((r) => {
          const unsub = siteUrl() + "/unsubscribe.html?t=" + r.token;
          const e = build(m, s, r.name, unsub);
          const o: Record<string, unknown> = {
            from: fromLine(link.from_name || s.brand, link.from_email), to: [r.email], subject: e.subject, html: e.html, text: e.text,
            headers: { "List-Unsubscribe": "<" + selfUrl() + "?u=" + r.token + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
            tags: [{ name: "campaign", value: campaignId.replace(/[^A-Za-z0-9_-]/g, "") }],
          };
          if (link.reply_to) o.reply_to = [link.reply_to];
          return o;
        });
        let r = await resend(link.api_key!, "POST", "/emails/batch", payload, "stockroom-" + go[0].id + "-" + go.length);
        for (let tries = 0; tries < 4 && (r.status === 0 || r.status >= 500 || (r.status === 429 && r.data?.name === "rate_limit_exceeded")); tries++) {
          await sleep(Math.max(1000, r.retryAfter * 1000));
          r = await resend(link.api_key!, "POST", "/emails/batch", payload, "stockroom-" + go[0].id + "-" + go.length);
        }
        if (r.ok) {
          const ids = Array.isArray(r.data?.data) ? r.data!.data : [];
          go.forEach((row, i) => done.push({ ...row, status: "sent", error: "", provider_id: clean(ids[i]?.id), sent_at: now }));
        } else {
          const msg = "Resend: " + resendMessage(r.data, r.status);
          // A bad key, an unverified sender or a used-up quota fails every email the same way: stop and say so.
          if (r.status === 401 || r.status === 403 || r.status === 429 || r.status === 0 || r.status >= 500) stop = msg;
          else go.forEach((row) => done.push({ ...row, status: "failed", error: cut(msg, 300) }));
        }
      }
      if (done.length) {
        const { error: ue } = await admin.from("email_sends").upsert(done);
        if (ue) throw new Fail(500, ue.message);
      }
      if (!stop) await sleep(550);   // Resend allows a few requests a second
    }
    // Totals from the rows themselves.
    const count = async (st: string) => (await admin.from("email_sends").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId).eq("status", st)).count || 0;
    const [sent, failed, skipped, queued] = await Promise.all(["sent", "failed", "skipped", "queued"].map(count));
    const patch: Record<string, unknown> = { sent, failed, skipped };
    if (!queued) { patch.status = sent || !failed ? "sent" : "failed"; patch.finished_at = new Date().toISOString(); }
    await admin.from("email_campaigns").update(patch).eq("id", campaignId);
    return { id: campaignId, total: camp.total, sent, failed, skipped, remaining: queued, error: stop };
  };

  try {
    const cid = clean(body.company_id);
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return reply(400, { error: "Missing company", code: "bad_request" });
    await mustAdmin(cid);

    if (body.action === "save") {
      const old = await getLink(cid);
      const link = {
        company_id: cid,
        api_key: clean(body.api_key) || old?.api_key || "",
        from_email: clean(body.from_email).toLowerCase(),
        from_name: cut(clean(body.from_name).replace(/["<>\\\r\n]/g, ""), 80),
        reply_to: clean(body.reply_to).toLowerCase(),
        address: cut(String(body.address ?? "").replace(/\r\n?/g, "\n").trim(), 300),
      };
      if (!link.api_key) return reply(400, { error: "Paste your Resend API key.", code: "missing" });
      if (!isEmail(link.from_email)) return reply(400, { error: "Enter the email address the emails come from, like hello@yourshop.com.", code: "missing" });
      if (link.reply_to && !isEmail(link.reply_to)) return reply(400, { error: "The reply-to address is not a valid email address.", code: "missing" });
      if (!link.address) return reply(400, { error: "Add your mailing address. The law asks for one at the bottom of every marketing email.", code: "missing" });
      // Check the key, and the sender's domain when the key may list domains (a sending-only key may not).
      const r = await resend(link.api_key, "GET", "/domains");
      let note = "";
      if (r.ok) {
        const dom = link.from_email.split("@")[1];
        const doms = (Array.isArray(r.data?.data) ? r.data!.data : []) as { name: string; status: string }[];
        const d = doms.find((x) => dom === x.name || dom.endsWith("." + x.name));
        if (dom !== "resend.dev" && !d) return reply(400, { error: `${dom} is not added in Resend yet. Add it under Domains in Resend, or send from an address on a domain that is there.`, code: "domain" });
        if (d && d.status !== "verified") return reply(400, { error: `Resend has not verified ${d.name} yet (it says ${d.status.replace(/_/g, " ")}). Finish the DNS step in Resend, then save again.`, code: "domain" });
        if (dom === "resend.dev") note = "resend.dev can only send to your own Resend email address. Add your own domain in Resend to email customers.";
      } else if (!(r.data?.name === "restricted_api_key" && r.status === 401)) {
        return reply(400, { error: "Resend did not accept this API key: " + resendMessage(r.data, r.status), code: "auth" });
      }
      const u = await me();
      const { error } = await admin.from("email_links").upsert({ ...link, updated_by: u?.id ?? null, updated_at: new Date().toISOString() });
      if (error) throw new Fail(500, error.message);
      return reply(200, { ok: true, note });
    }

    if (body.action === "preview") {
      const m = messageOf(body);
      const link = await getLink(cid);
      const s = await sender(cid, link);
      if (!s.address) s.address = "(your mailing address goes here)";
      return reply(200, build(m, s, clean(body.name) || "Dana Smith", siteUrl() + "/unsubscribe.html"));
    }

    if (body.action === "test") {
      const m = messageOf(body);
      const link = await ready(cid);
      const u = await me();
      const to = clean(body.to).toLowerCase() || clean(u?.email).toLowerCase();
      if (!isEmail(to)) return reply(400, { error: "Enter an email address to send the test to.", code: "bad_request" });
      const s = await sender(cid, link);
      const e = build(m, s, clean(body.name) || "Dana Smith", siteUrl() + "/unsubscribe.html");
      const o: Record<string, unknown> = { from: fromLine(link.from_name || s.brand, link.from_email), to: [to], subject: "[Test] " + e.subject, html: e.html, text: e.text };
      if (link.reply_to) o.reply_to = [link.reply_to];
      const r = await resend(link.api_key!, "POST", "/emails", o);
      if (!r.ok) return reply(502, { error: "Resend: " + resendMessage(r.data, r.status), code: "resend" });
      return reply(200, { ok: true, to });
    }

    if (body.action === "send") {
      const m = messageOf(body);
      const link = await ready(cid);
      const list = Array.isArray(body.recipients) ? body.recipients : [];
      if (!list.length) return reply(400, { error: "Pick who gets the email.", code: "recipients" });
      if (list.length > MAX_RECIPIENTS) return reply(400, { error: `One email can go to at most ${MAX_RECIPIENTS} people.`, code: "recipients" });
      const seen = new Set<string>();
      const people: { email: string; name: string; source: string; ref: string; bad: boolean }[] = [];
      for (const x of list) {
        const email = clean(x?.email).toLowerCase();
        if (!email || seen.has(email)) continue;
        seen.add(email);
        people.push({ email: cut(email, 254), name: cut(clean(x?.name), 120), source: cut(clean(x?.source), 20), ref: cut(clean(x?.ref), 200), bad: !isEmail(email) });
      }
      const offs = new Set<string>();
      for (let i = 0; i < people.length; i += 500) {
        const { data } = await admin.from("email_unsubscribes").select("email").eq("company_id", cid).in("email", people.slice(i, i + 500).map((p) => p.email));
        (data || []).forEach((o: { email: string }) => offs.add(o.email));
      }
      const u = await me();
      const { data: camp, error } = await admin.from("email_campaigns").insert({
        company_id: cid, subject: m.subject, message: { text: m.text, button: m.button, items: m.items },
        total: people.length, created_by: u?.id ?? null, created_by_email: clean(u?.email),
      }).select("id").single();
      if (error) throw new Fail(500, error.message);
      const t0 = Date.now();
      const rows = people.map((p, i) => ({
        campaign_id: camp.id, company_id: cid, email: p.email, name: p.name, source: p.source, ref: p.ref,
        status: p.bad || offs.has(p.email) ? "skipped" : "queued",
        error: p.bad ? "Not a valid email address" : offs.has(p.email) ? "Unsubscribed" : "",
        created_at: new Date(t0 + i).toISOString(),   // keeps the order people were picked in
      }));
      for (let i = 0; i < rows.length; i += 500) {
        const { error: ie } = await admin.from("email_sends").insert(rows.slice(i, i + 500));
        if (ie) throw new Fail(500, ie.message);
      }
      return reply(200, await pump(cid, camp.id, link, Date.now() + BUDGET_MS));
    }

    if (body.action === "resume") {
      const link = await ready(cid);
      const id = clean(body.campaign_id);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply(400, { error: "Missing email", code: "bad_request" });
      return reply(200, await pump(cid, id, link, Date.now() + BUDGET_MS));
    }

    return reply(400, { error: "Unknown action", code: "bad_request" });
  } catch (e) {
    if (e instanceof Fail) return reply(e.status, { error: e.message, code: e.code });
    return reply(500, { error: e instanceof Error ? e.message : String(e), code: "error" });
  }
});
