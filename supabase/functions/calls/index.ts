// Phone calls for Stockroom, through Twilio Voice: passes for the browser phone, what Twilio should do with a call,
// and voicemail. It never sends or reads texts, and never touches the number's texting settings.
// Deploy: Supabase dashboard -> Edge Functions -> deploy "calls" with this file (see SETUP.md), Verify JWT off
// (Twilio has no Stockroom sign-in; its requests are checked by their signature instead).
// Secrets (Edge Functions -> Secrets): TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET
// (a Standard API key, United States region). Migration: 20261226000000_calls.sql.
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase. TWILIO_API_BASE (optional)
// points Twilio API calls somewhere else; the dev server uses it for its stand-in Twilio.
//   POST {action, company_id, ...} from the app, as the signed-in person: check, setup, disconnect, token, voicemail
//   POST ?hook=in|out|leg|dialed|voicemail|bye|end from Twilio, signed with the Auth Token
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string) => (Deno.env.get(k) || "").trim();
const SECRETS = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_API_KEY_SID", "TWILIO_API_KEY_SECRET"];
const RING_SECONDS = 15;            // Twilio adds 5 seconds of its own, so callers hear about 20
const TOKEN_SECONDS = 3600;

class Fail extends Error {
  status: number; code: string;
  constructor(status: number, msg: string, code = "") { super(msg); this.status = status; this.code = code; }
}
function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const clean = (v: unknown) => typeof v === "string" ? v.trim() : "";
const self = (hook: string, extra = "") => env("SUPABASE_URL") + "/functions/v1/calls?hook=" + hook + extra;

// ---------- small crypto helpers ----------
const te = new TextEncoder();
const b64 = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const b64url = (b: ArrayBuffer | Uint8Array) => b64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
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

// ---------- people and numbers ----------
const identity = (uid: string) => "u_" + uid.replace(/-/g, "");
function userOf(client: string) {
  const m = client.match(/^client:u_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/i);
  return m ? m.slice(1).join("-").toLowerCase() : null;
}
// +1 area codes outside the US, its territories and Canada (billed as international), and pay-per-call ones.
const NOT_HERE = new Set(("242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876 900 976").split(" "));
function dialable(v: string) {
  let d = v.replace(/\D/g, "");
  if (/^\s*\+(?!1)/.test(v)) return "";
  if (d.length === 11 && d[0] === "1") d = d.slice(1);
  return /^[2-9]\d\d[2-9]\d{6}$/.test(d) && !NOT_HERE.has(d.slice(0, 3)) ? "+1" + d : "";
}

// ---------- TwiML ----------
const x = (s: string) => s.replace(/[<>&"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const twiml = (inner: string) =>
  new Response('<?xml version="1.0" encoding="UTF-8"?><Response>' + inner + "</Response>", { headers: { "Content-Type": "text/xml" } });
const say = (t: string) => '<Say voice="Polly.Joanna">' + x(t) + "</Say>";
const hello = (greeting?: string, company?: string) =>
  greeting || "You've reached " + (company || "us") + ". Please leave your name and message, and we'll call you back.";
const voicemail = (greeting: string) =>
  say(greeting) + `<Record maxLength="180" timeout="6" playBeep="true" action="${x(self("bye"))}" recordingStatusCallback="${x(self("voicemail"))}" recordingStatusCallbackEvent="completed"/>`;

async function twilio(method: string, path: string, form?: Record<string, string>, mainKey = false) {
  const base = env("TWILIO_API_BASE") || "https://api.twilio.com";
  const who = mainKey ? env("TWILIO_ACCOUNT_SID") + ":" + env("TWILIO_AUTH_TOKEN") : env("TWILIO_API_KEY_SID") + ":" + env("TWILIO_API_KEY_SECRET");
  const r = await fetch(base + "/2010-04-01/Accounts/" + env("TWILIO_ACCOUNT_SID") + path, {
    method, headers: { Authorization: "Basic " + btoa(who) }, body: form ? new URLSearchParams(form) : undefined,
  }).catch(() => null);
  if (!r) throw new Fail(502, "Twilio could not be reached. Try again in a minute.", "twilio");
  return r;
}
async function twilioJson(method: string, path: string, form?: Record<string, string>, mainKey = false) {
  const r = await twilio(method, path, form, mainKey);
  const j = await r.json().catch(() => null);
  if (r.status === 401 || r.status === 403) {
    throw new Fail(502, "Twilio did not accept " + (mainKey ? "TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN" : "TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET") + ". Check them in Supabase secrets.", "auth");
  }
  if (!r.ok) throw new Fail(502, "Twilio: " + (j?.message || "answered " + r.status), "twilio");
  return j as Record<string, any>;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  const url = new URL(req.url), hook = url.searchParams.get("hook");
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  const server = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await admin.rpc(fn, args);
    if (error) throw new Fail(500, error.message);
    return data;
  };

  // ---------- Twilio ----------
  if (hook) {
    try {
      const f = Object.fromEntries(new URLSearchParams(await req.text())) as Record<string, string>;
      // The public address Twilio was given, not the internal one this request arrived on.
      if (!await signed(env("SUPABASE_URL") + "/functions/v1/calls" + url.search, f, req.headers.get("x-twilio-signature") || "")) {
        return new Response("Bad signature", { status: 403 });
      }
      const secs = (v: string | undefined) => /^\d+$/.test(v || "") ? Number(v) : null;

      if (hook === "in") {
        const [c] = (await server("call_in", { to_number: f.To || "", sid: f.CallSid, from_number: f.From || "" })) || [];
        if (!c) return twiml("<Reject/>");
        const clients = (c.ring as string[]).map((u) =>
          `<Client statusCallbackEvent="answered completed" statusCallback="${x(self("leg", "&u=" + u))}"><Identity>${identity(u)}</Identity><Parameter name="callId" value="${x(c.call_id)}"/></Client>`).join("");
        if (!clients) {
          await server("call_event", { sid: f.CallSid, how: "no-answer" });
          return twiml(voicemail(hello(c.greeting, c.company_name)));
        }
        return twiml(`<Dial timeout="${RING_SECONDS}" answerOnBridge="true" timeLimit="14400" action="${x(self("dialed", "&dir=in"))}">${clients}</Dial>`);
      }
      if (hook === "out") {
        const uid = userOf(f.From || ""), to = dialable(f.To || "");
        if (!uid || !to) return twiml(say("Stockroom can only call numbers in the United States and Canada.") + "<Hangup/>");
        const from = /^[0-9a-f-]{36}$/i.test(f.Company || "") ? await server("call_out", { cid: f.Company, caller: uid, sid: f.CallSid, to_number: to }) : null;
        if (!from) return twiml(say("You can't make calls from this Stockroom.") + "<Hangup/>");
        return twiml(`<Dial callerId="${x(from)}" answerOnBridge="true" timeout="40" timeLimit="14400" action="${x(self("dialed", "&dir=out"))}">` +
          `<Number statusCallbackEvent="answered completed" statusCallback="${x(self("leg"))}">${to}</Number></Dial>`);
      }
      if (hook === "leg") {
        // One ringing phone of a call. Only the one that is answered matters.
        const u = url.searchParams.get("u"), st = f.CallStatus;
        if (f.ParentCallSid && (st === "in-progress" || st === "answered")) await server("call_event", { sid: f.ParentCallSid, answered_by: u, answered: true });
        else if (f.ParentCallSid && st === "completed" && (secs(f.CallDuration) || 0) > 0) {
          await server("call_event", { sid: f.ParentCallSid, answered_by: u, answered: true, secs: secs(f.CallDuration) });
        }
        return new Response(null, { status: 204 });
      }
      if (hook === "dialed") {
        const st = f.DialCallStatus || "", ok = st === "completed" || st === "answered";
        await server("call_event", { sid: f.CallSid, answered: ok, secs: ok ? secs(f.DialCallDuration) : null, how: ok ? null : st || "failed" });
        if (ok) return twiml("<Hangup/>");
        if (url.searchParams.get("dir") === "in") {
          const { data: c } = await admin.from("calls").select("company_id, companies(name)").eq("call_sid", f.CallSid).maybeSingle();
          const { data: s } = c ? await admin.from("call_settings").select("greeting").eq("company_id", c.company_id).maybeSingle() : { data: null };
          return twiml(voicemail(hello(s?.greeting, (c?.companies as any)?.name)));
        }
        return twiml((st === "busy" ? say("That line is busy.") : st === "failed" ? say("That call could not go through. Check the number.") : "") + "<Hangup/>");
      }
      if (hook === "voicemail") {
        // Under 2 seconds is someone hanging up at the beep: a missed call.
        if (/^RE[0-9a-f]+$/i.test(f.RecordingSid || "") && (secs(f.RecordingDuration) || 0) >= 2) {
          await server("call_event", { sid: f.CallSid, recording: f.RecordingSid, recording_secs: secs(f.RecordingDuration) });
        }
        return new Response(null, { status: 204 });
      }
      if (hook === "bye") return twiml(say("Thank you. Goodbye.") + "<Hangup/>");
      if (hook === "end") {
        await server("call_event", { sid: f.CallSid, ended: true });
        return new Response(null, { status: 204 });
      }
      return new Response("Unknown", { status: 404 });
    } catch (e) {
      console.error("calls hook " + hook, e);
      return ["in", "out", "dialed", "bye"].includes(hook) ? twiml(say("Sorry, something went wrong. Please call again.") + "<Hangup/>") : new Response("Error", { status: 500 });
    }
  }

  // ---------- the app ----------
  try {
    let body: Record<string, any>;
    try { body = await req.json(); } catch { return reply(400, { error: "Send JSON" }); }
    const cid = clean(body?.company_id);
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return reply(400, { error: "Missing company", code: "bad_request" });
    const user = createClient(env("SUPABASE_URL"), req.headers.get("apikey") || env("SUPABASE_ANON_KEY"), {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false },
    });
    const rpc = async (fn: string, args: Record<string, unknown>) => {
      const { error } = await user.rpc(fn, args);
      if (error) throw new Fail(error.code === "55000" ? 409 : 403, error.message, error.code === "55000" ? "not_setup" : "forbidden");
    };
    const missing = SECRETS.filter((k) => !env(k));
    const needSecrets = () => { if (missing.length) throw new Fail(409, "Add " + missing.join(", ") + " in Supabase secrets first.", "secrets"); };
    const settings = async () => {
      const { data, error } = await admin.from("call_settings").select("*").eq("company_id", cid).maybeSingle();
      if (error) throw new Fail(500, error.message);
      if (!data?.enabled) throw new Fail(409, "Calling is not switched on for this company.", "off");
      return data as Record<string, any>;
    };
    const save = async (v: Record<string, unknown>) => {
      const { error } = await admin.from("call_settings").update({ ...v, updated_at: new Date().toISOString() }).eq("company_id", cid);
      if (error) throw new Fail(500, error.message);
    };

    if (body.action === "check") {
      await rpc("call_require", { cid, admin_only: true });
      await settings();
      return reply(200, { missing });
    }

    if (body.action === "setup") {
      await rpc("call_require", { cid, admin_only: true });
      const s = await settings();
      needSecrets();
      await twilioJson("GET", ".json", undefined, true);              // the Auth Token works
      const found = (await twilioJson("GET", "/IncomingPhoneNumbers.json?PhoneNumber=" + encodeURIComponent(s.number))).incoming_phone_numbers?.[0];
      if (!found) throw new Fail(409, s.number + " is not in this Twilio account.", "number");
      if (found.capabilities && found.capabilities.voice === false) throw new Fail(409, s.number + " can't make or take calls in Twilio.", "number");
      const app = { FriendlyName: "Stockroom calls", VoiceUrl: self("out"), VoiceMethod: "POST", StatusCallback: self("end"), StatusCallbackMethod: "POST" };
      let sid = s.app_sid as string;
      if (sid && (await twilio("POST", "/Applications/" + sid + ".json", app)).status !== 200) sid = "";
      if (!sid) sid = (await twilioJson("POST", "/Applications.json", app)).sid;
      const before = s.voice_before || {
        VoiceUrl: found.voice_url || "", VoiceMethod: found.voice_method || "POST", VoiceApplicationSid: found.voice_application_sid || "",
        StatusCallback: found.status_callback || "", StatusCallbackMethod: found.status_callback_method || "POST",
      };
      await save({ app_sid: sid, number_sid: found.sid, voice_before: before });
      // Only the number's call settings; its texting settings are not sent, so Twilio leaves them as they are.
      await twilioJson("POST", "/IncomingPhoneNumbers/" + found.sid + ".json",
        { VoiceApplicationSid: "", VoiceUrl: self("in"), VoiceMethod: "POST", StatusCallback: self("end"), StatusCallbackMethod: "POST" });
      await save({ connected_at: new Date().toISOString() });
      return reply(200, { ok: true });
    }

    if (body.action === "disconnect") {
      await rpc("call_require", { cid, admin_only: true });
      const s = await settings();
      if (s.number_sid && s.voice_before) await twilioJson("POST", "/IncomingPhoneNumbers/" + s.number_sid + ".json", s.voice_before);
      await save({ connected_at: null, voice_before: null });
      return reply(200, { ok: true });
    }

    if (body.action === "token") {
      await rpc("call_begin", { cid });
      needSecrets();
      const s = await settings();
      const { data } = await user.auth.getUser();
      if (!data?.user) throw new Fail(401, "Sign in again.", "forbidden");
      const now = Math.floor(Date.now() / 1000), key = env("TWILIO_API_KEY_SID");
      const part = (o: unknown) => b64url(te.encode(JSON.stringify(o)));
      const head = part({ typ: "JWT", alg: "HS256", cty: "twilio-fpa;v=1" }) + "." + part({
        jti: key + "-" + now + "-" + crypto.randomUUID().slice(0, 8), iss: key, sub: env("TWILIO_ACCOUNT_SID"), iat: now, exp: now + TOKEN_SECONDS,
        grants: { identity: identity(data.user.id), voice: { incoming: { allow: true }, outgoing: { application_sid: s.app_sid } } },
      });
      return reply(200, { token: head + "." + b64url(await hmac("SHA-256", env("TWILIO_API_KEY_SECRET"), head)) });
    }

    if (body.action === "voicemail") {
      await rpc("call_require", { cid });
      const { data } = await admin.from("calls").select("recording_sid").eq("company_id", cid).eq("id", clean(body.id)).maybeSingle();
      if (!data?.recording_sid) throw new Fail(404, "That voicemail could not be found.", "not_found");
      needSecrets();
      const r = await twilio("GET", "/Recordings/" + data.recording_sid + ".mp3");
      if (!r.ok) throw new Fail(502, "Twilio could not send that voicemail (" + r.status + ").", "twilio");
      return new Response(await r.arrayBuffer(), { headers: { ...CORS, "Content-Type": "application/octet-stream" } });
    }

    return reply(400, { error: "Unknown action", code: "bad_request" });
  } catch (e) {
    return reply(e instanceof Fail ? e.status : 500, { error: e instanceof Error ? e.message : String(e), code: e instanceof Fail ? e.code : "" });
  }
});
