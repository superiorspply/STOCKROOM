// The texting Inbox for Stockroom, through Twilio Messaging: takes in customers' texts, sends employees' answers.
// Every rule about who may be texted is in the database (text_claim); this only passes on what it allows.
// It never touches the number's call settings (supabase/functions/calls does those).
// Deploy: Supabase dashboard -> Edge Functions -> deploy "texts" with this file (see SETUP.md), Verify JWT off
// (Twilio has no Stockroom sign-in; its requests are checked by their signature instead).
// Secrets: the same four as calls: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET.
// Migrations: 20261230000000_texts.sql and, for text blasts, 20270102000000_text_blasts.sql. TWILIO_API_BASE (optional) points Twilio API calls at the dev server's stand-in.
//   POST {action, company_id, ...} from the app, as the signed-in person: check, setup, disconnect, send, blast, photo
//   POST ?hook=in|status from Twilio, signed with the Auth Token
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string) => (Deno.env.get(k) || "").trim();
const SECRETS = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const self = (hook: string, extra = "") => env("SUPABASE_URL") + "/functions/v1/texts?hook=" + hook + extra;

class Fail extends Error {
  status: number; code: string;
  constructor(status: number, msg: string, code = "") { super(msg); this.status = status; this.code = code; }
}
function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const clean = (v: unknown) => typeof v === "string" ? v.trim() : "";
// ---------- small crypto helpers ----------
const te = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
async function hmac(hash: string, key: string, text: string) {
  const k = await crypto.subtle.importKey("raw", te.encode(key), { name: "HMAC", hash }, false, ["sign"]);
  return await crypto.subtle.sign("HMAC", k, te.encode(text));
}
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
// X-Twilio-Signature: base64 HMAC-SHA1, keyed with the Auth Token, of the full URL followed by every form field
// (name then value) in name order.
async function signed(url: string, form: Record<string, string>, sig: string) {
  const token = env("TWILIO_AUTH_TOKEN");
  if (!token || !sig) return false;
  const text = url + Object.keys(form).sort().map((k) => k + form[k]).join("");
  return same(b64(await hmac("SHA-1", token, text)), sig);
}

// ---------- Twilio's API ----------
const ACCOUNT = () => (env("TWILIO_API_BASE") || "https://api.twilio.com") + "/2010-04-01/Accounts/" + env("TWILIO_ACCOUNT_SID");
const SERVICES = () => (env("TWILIO_API_BASE") ? env("TWILIO_API_BASE") + "/messaging" : "https://messaging.twilio.com") + "/v1/Services";
function twilio(method: string, url: string, form?: Record<string, string>) {
  return fetch(url, {
    method, headers: { Authorization: "Basic " + btoa(env("TWILIO_API_KEY_SID") + ":" + env("TWILIO_API_KEY_SECRET")) },
    body: form ? new URLSearchParams(form) : undefined,
  }).catch(() => null);
}
async function twilioJson(method: string, url: string, form?: Record<string, string>) {
  const r = await twilio(method, url, form);
  if (!r) throw new Fail(502, "Twilio could not be reached. Try again in a minute.", "twilio");
  const j = await r.json().catch(() => null);
  if (r.status === 401 || r.status === 403) throw new Fail(502, "Twilio did not accept TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET. Check them in Supabase secrets.", "auth");
  if (!r.ok) throw new Fail(502, "Twilio: " + (j?.message || "answered " + r.status), "twilio");
  return j as Record<string, any>;
}
// The number, and the Messaging Service it belongs to (registered numbers are in one). Texts to a number in a service
// go where the service says, not where the number says.
async function findNumber(number: string) {
  const pn = (await twilioJson("GET", ACCOUNT() + "/IncomingPhoneNumbers.json?PhoneNumber=" + encodeURIComponent(number))).incoming_phone_numbers?.[0];
  if (!pn) throw new Fail(409, number + " is not in this Twilio account.", "number");
  for (const s of (await twilioJson("GET", SERVICES() + "?PageSize=100")).services || []) {
    const list = (await twilioJson("GET", SERVICES() + "/" + s.sid + "/PhoneNumbers?PageSize=1000")).phone_numbers || [];
    if (list.some((p: Record<string, string>) => p.sid === pn.sid)) return { pn, service: s as Record<string, any> };
  }
  return { pn, service: null };
}
const receives = (f: { pn: Record<string, any>; service: Record<string, any> | null }) =>
  f.service && !f.service.use_inbound_webhook_on_number ? f.service.inbound_request_url === self("in") : f.pn.sms_url === self("in") && !f.pn.sms_application_sid;
const BUDGET_MS = Number(env("TEXTS_TIME_BUDGET_MS")) || 60_000;      // one round of a blast; the app asks for the next
// Twilio's reasons for refusing one number; any other refusal would hit everybody on a blast.
const PERSON = ["21211", "21214", "21217", "21265", "21408", "21610", "21612", "21614"];
// How long Twilio may keep trying to deliver a deal, in seconds: until 8 PM Eastern, 4 hours at most.
function dealSeconds() {
  const [h, m] = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date()).split(":").map(Number);
  return Math.max(60, Math.min(14400, (20 * 60 - h * 60 - m) * 60));
}
const STATUS: Record<string, string> = { delivered: "delivered", read: "delivered", undelivered: "failed", failed: "failed", canceled: "failed" };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  const url = new URL(req.url), hook = url.searchParams.get("hook");
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

  // ---------- Twilio ----------
  if (hook) {
    try {
      const f = Object.fromEntries(new URLSearchParams(await req.text())) as Record<string, string>;
      // The public address Twilio was given, not the internal one this request arrived on.
      if (!await signed(env("SUPABASE_URL") + "/functions/v1/texts" + url.search, f, req.headers.get("x-twilio-signature") || "")) {
        return new Response("Bad signature", { status: 403 });
      }
      if (hook === "in") {
        const photos = [];
        for (let i = 0; i < Math.min(Number(f.NumMedia) || 0, 10); i++) {
          const m = (f["MediaUrl" + i] || "").match(/\/Messages\/((?:MM|SM)[0-9a-f]{32})\/Media\/(ME[0-9a-f]{32})$/i);
          if (m) photos.push({ type: (f["MediaContentType" + i] || "").slice(0, 60), message: m[1], media: m[2] });
        }
        const { error } = await admin.rpc("text_in", { to_number: f.To || "", msg_sid: f.MessageSid, from_number: f.From || "", words: f.Body || "", photos, opt_type: f.OptOutType || "" });
        if (error) throw error;
        // Twilio itself answers STOP, START and HELP; Stockroom never answers on its own.
        return new Response('<?xml version="1.0" encoding="UTF-8"?><Response/>', { headers: { "Content-Type": "text/xml" } });
      }
      if (hook === "status") {
        const id = url.searchParams.get("id") || "";
        if (UUID.test(id)) {
          const { error } = await admin.rpc("text_result", { msg: id, msg_sid: f.MessageSid || "", how: STATUS[f.MessageStatus] || "sent", code: f.ErrorCode || "" });
          if (error) throw error;
        }
        return new Response(null, { status: 204 });
      }
      return new Response("Unknown", { status: 404 });
    } catch (e) {
      console.error("texts hook " + hook, e);
      return new Response("Error", { status: 500 });      // Twilio then tries the fallback address, which is this one again
    }
  }

  // ---------- the app ----------
  try {
    let body: Record<string, any>;
    try { body = await req.json(); } catch { return reply(400, { error: "Send JSON" }); }
    const cid = clean(body?.company_id);
    if (!UUID.test(cid)) return reply(400, { error: "Missing company", code: "bad_request" });
    const user = createClient(env("SUPABASE_URL"), req.headers.get("apikey") || env("SUPABASE_ANON_KEY"), {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false },
    });
    const require = async (admin_only: boolean) => {
      const { error } = await user.rpc("text_require", { cid, admin_only });
      if (error) throw new Fail(403, error.message, "forbidden");
    };
    const missing = SECRETS.filter((k) => !env(k));
    const needSecrets = () => { if (missing.length) throw new Fail(409, "Add " + missing.join(", ") + " in Supabase secrets first.", "secrets"); };
    const settings = async () => {
      const { data, error } = await admin.from("text_settings").select("*").eq("company_id", cid).maybeSingle();
      if (error) throw new Fail(500, error.message);
      if (!data?.enabled) throw new Fail(409, "Texting is not switched on for this company.", "off");
      return data as Record<string, any>;
    };
    const save = async (v: Record<string, unknown>) => {
      const { error } = await admin.from("text_settings").update({ ...v, updated_at: new Date().toISOString() }).eq("company_id", cid);
      if (error) throw new Fail(500, error.message);
    };

    // Hands one claimed text to Twilio and saves the answer. halt: Twilio is refusing or not answering at all, not just this number.
    const deliver = async (id: string, t: Record<string, string>, more: Record<string, string> = {}, tries = 1) => {
      const post = () => twilio("POST", ACCOUNT() + "/Messages.json", {
        To: t.to_number, From: t.from_number, Body: t.full_text, StatusCallback: self("status", "&id=" + id), ...(t.service_sid ? { MessagingServiceSid: t.service_sid } : {}), ...more,
      });
      let r = await post();
      // Too many at once: Twilio did not take it, so trying again can't send it twice.
      for (let n = 1; n < tries && r?.status === 429; n++) { await new Promise((ok) => setTimeout(ok, 1000 * n)); r = await post(); }
      const j = r ? await r.json().catch(() => null) : null;
      // No clear answer from Twilio: it may have gone out, so it is never sent again by itself.
      const how = r?.ok && j?.sid ? STATUS[j.status] || "sent" : r && r.status >= 400 && r.status < 500 ? "failed" : "unknown";
      const code = String((r?.ok ? j?.error_code : j?.code) || "");
      const saved = await admin.rpc("text_result", { msg: id, msg_sid: r?.ok ? j?.sid || "" : "", how, code });
      if (saved.error) console.error("texts result", saved.error);
      const halt = how === "unknown" ? "Twilio is not answering, so the rest are waiting. Try again in a few minutes."
        : r?.status === 429 ? "Twilio says we are sending too fast, so the rest are waiting. Try again in a few minutes."
        : how === "failed" && !r?.ok && !PERSON.includes(code) ? "Twilio refused to send: " + (j?.message || "error " + r?.status) + ". The rest are waiting." : "";
      return { how, code, halt };
    };

    if (body.action === "check") {
      await require(true);
      const s = await settings();
      if (missing.length) return reply(200, { missing, receiving: false, campaign: "" });
      const f = await findNumber(s.number);
      // The carriers' answer on the texting campaign: VERIFIED once approved.
      const r = f.service ? await twilio("GET", SERVICES() + "/" + f.service.sid + "/Compliance/Usa2p?PageSize=20") : null;
      const list = r?.ok ? (await r.json().catch(() => null))?.compliance || [] : [];
      return reply(200, { missing, receiving: !!s.connected_at && receives(f), campaign: String(list[0]?.campaign_status || "") });
    }

    if (body.action === "setup") {
      await require(true);
      const s = await settings();
      needSecrets();
      const f = await findNumber(s.number), before = s.before || {};
      if (f.pn.capabilities && f.pn.capabilities.sms === false && f.pn.capabilities.SMS === false) throw new Fail(409, s.number + " can't send or receive texts in Twilio.", "number");
      if (f.pn.sms_url !== self("in")) {
        before.number = { SmsUrl: f.pn.sms_url || "", SmsMethod: f.pn.sms_method || "POST", SmsFallbackUrl: f.pn.sms_fallback_url || "", SmsApplicationSid: f.pn.sms_application_sid || "" };
      }
      if (f.service && f.service.inbound_request_url !== self("in")) {
        before.service = { sid: f.service.sid, form: { InboundRequestUrl: f.service.inbound_request_url || "", InboundMethod: f.service.inbound_method || "POST",
          FallbackUrl: f.service.fallback_url || "", UseInboundWebhookOnNumber: String(!!f.service.use_inbound_webhook_on_number) } };
      }
      await save({ before, number_sid: f.pn.sid, service_sid: f.service?.sid || "", connected_at: new Date().toISOString() });
      // Only texting settings are sent, so Twilio leaves the number's call settings as they are.
      await twilioJson("POST", ACCOUNT() + "/IncomingPhoneNumbers/" + f.pn.sid + ".json", { SmsApplicationSid: "", SmsUrl: self("in"), SmsMethod: "POST", SmsFallbackUrl: self("in") });
      if (f.service) {
        await twilioJson("POST", SERVICES() + "/" + f.service.sid, { InboundRequestUrl: self("in"), InboundMethod: "POST", FallbackUrl: self("in"), UseInboundWebhookOnNumber: "false" });
      }
      return reply(200, { ok: true });
    }

    if (body.action === "disconnect") {
      await require(true);
      const s = await settings();
      if (s.before?.service) await twilioJson("POST", SERVICES() + "/" + s.before.service.sid, s.before.service.form);
      if (s.before?.number && s.number_sid) await twilioJson("POST", ACCOUNT() + "/IncomingPhoneNumbers/" + s.number_sid + ".json", s.before.number);
      await save({ connected_at: null, before: null });
      return reply(200, { ok: true });
    }

    if (body.action === "send") {
      needSecrets();
      const { data: who } = await user.auth.getUser();
      if (!who?.user) throw new Fail(401, "Sign in again.", "forbidden");
      const id = clean(body.id);
      if (!UUID.test(id)) throw new Fail(400, "Missing id", "bad_request");
      const { data, error } = await admin.rpc("text_claim", { cid, who: who.user.id, phone_number: clean(body.phone), words: clean(body.words), about: body.about === "deal" ? "deal" : "reply", msg: id });
      if (error) throw new Fail(error.code === "55000" ? 409 : ["42501", "22023"].includes(error.code) ? 403 : 500, error.message, error.code === "55000" ? "not_setup" : "refused");
      const t = (data || [])[0];
      if (!t) return reply(200, { ok: true, again: true });               // this very text was already sent
      const { how, code } = await deliver(id, t);
      return reply(200, { ok: how !== "failed", status: how, code });
    }

    // Sends a text blast (saved by text_blast_start) a few people at a time until nobody is left or the time is up.
    if (body.action === "blast") {
      await require(true);
      needSecrets();
      const { data: who } = await user.auth.getUser();
      if (!who?.user) throw new Fail(401, "Sign in again.", "forbidden");
      const id = clean(body.id), end = Date.now() + BUDGET_MS;
      if (!UUID.test(id)) throw new Fail(400, "Missing id", "bad_request");
      let stop = "";
      const worker = async () => {
        while (!stop && Date.now() < end) {
          const { data, error } = await admin.rpc("text_blast_next", { cid, who: who.user!.id, blast: id });
          if (error) { stop = stop || error.message; return; }
          const t = (data || [])[0];
          if (!t) return;
          // Not delivered by then (a phone that is off): dropped, so a deal never arrives at night.
          const r = await deliver(t.text_id, t, { ValidityPeriod: String(dealSeconds()) }, 4);
          if (r.halt) stop = stop || r.halt;
          if (r.halt && r.how === "failed") await admin.rpc("text_blast_requeue", { msg: t.text_id });
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      const { data: b } = await admin.from("text_blasts").select("stopped_at").eq("id", id).eq("company_id", cid).maybeSingle();
      const { count } = await admin.from("text_blast_people").select("phone", { count: "exact", head: true }).eq("blast_id", id).eq("done", false);
      return reply(200, { ok: !stop, error: stop, remaining: b && !b.stopped_at ? count || 0 : 0 });
    }

    if (body.action === "photo") {
      await require(false);
      const id = clean(body.id);
      const { data } = UUID.test(id) ? await admin.from("texts").select("media").eq("company_id", cid).eq("id", id).maybeSingle() : { data: null };
      const m = data?.media?.[Number(body.n) || 0];
      if (!m) throw new Fail(404, "That photo could not be found.", "not_found");
      needSecrets();
      const r = await twilio("GET", ACCOUNT() + "/Messages/" + m.message + "/Media/" + m.media);
      if (!r?.ok) throw new Fail(502, "Twilio could not send that photo.", "twilio");
      return new Response(await r.arrayBuffer(), { headers: { ...CORS, "Content-Type": "application/octet-stream" } });
    }

    return reply(400, { error: "Unknown action", code: "bad_request" });
  } catch (e) {
    return reply(e instanceof Fail ? e.status : 500, { error: e instanceof Error ? e.message : String(e), code: e instanceof Fail ? e.code : "" });
  }
});
