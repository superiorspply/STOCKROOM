// StockX price lookups for Stockroom. Holds a company's StockX app keys, connects through StockX's sign-in
// (OAuth authorization code flow), keeps the access token fresh with the refresh token, and makes the
// StockX catalog calls for the app (the browser cannot call StockX directly).
// Deploy: Supabase dashboard -> Edge Functions -> deploy "stockx" with this file (see SETUP.md), Verify JWT off.
// No secrets to set: each company's keys are saved from Stockroom into stockx_links (server-only).
// SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
// The StockX app's callback URL (developer.stockx.com -> Applications) must be the site itself,
// https://stockroominc.com/ ; the site passes StockX's code here with action "finish".
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string) => (Deno.env.get(k) || "").trim();
const API = () => env("STOCKX_API_BASE") || "https://api.stockx.com";
const AUTH = () => env("STOCKX_AUTH_BASE") || "https://accounts.stockx.com";
const AUDIENCE = "gateway.stockx.com";
// Only these read-only catalog calls are passed through.
const ALLOWED = /^\/v2\/catalog\/(search\?[\w=&%.\-+]*|products\/[\w\-]+\/variants(\/[\w\-]+\/market-data(\?[\w=&%.\-]*)?)?)$/;

class Fail extends Error { status: number; constructor(status: number, msg: string) { super(msg); this.status = status; } }
function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const clean = (v: unknown) => typeof v === "string" ? v.trim() : "";
function redirectOk(u: string) {
  try { const x = new URL(u); return x.protocol === "https:" || x.hostname === "localhost" || x.hostname === "127.0.0.1"; } catch { return false; }
}

type Link = { company_id: string; client_id: string | null; client_secret: string | null; api_key: string | null;
  access_token: string | null; access_expires: string | null; refresh_token: string | null };

async function tokenCall(link: Link, form: Record<string, string>) {
  const r = await fetch(AUTH() + "/oauth/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: link.client_id || "", client_secret: link.client_secret || "", ...form }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    const why = j.error_description || j.error || r.statusText;
    const hint = /client|unauthorized|invalid_client/i.test(String(j.error || "") + why)
      ? " Check the Client ID and Client Secret in StockX settings." : "";
    throw new Fail(502, "StockX did not accept the connection: " + why + "." + hint);
  }
  return {
    access_token: j.access_token as string,
    access_expires: new Date(Date.now() + (Number(j.expires_in) || 43200) * 1000).toISOString(),
    refresh_token: (j.refresh_token as string) || null,
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  let body: { action?: string; company_id?: string; code?: string; state?: string; redirect_uri?: string; path?: string;
    client_id?: string; client_secret?: string; api_key?: string };
  try { body = await req.json(); } catch { return reply(400, { error: "Send JSON" }); }

  // As the signed-in person, so the database decides what they may do; and as the server, for keys and tokens.
  const publicKey = req.headers.get("apikey") || env("SUPABASE_ANON_KEY");
  const user = createClient(env("SUPABASE_URL"), publicKey, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false },
  });
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await user.rpc(fn, args);
    if (error) throw new Fail(403, error.message);
    return data;
  };
  const getLink = async (cid: string) => {
    const { data, error } = await admin.from("stockx_links").select("*").eq("company_id", cid).maybeSingle();
    if (error) throw new Fail(500, error.message);
    return data as Link | null;
  };
  const saveLink = async (cid: string, v: Record<string, unknown>) => {
    const { error } = await admin.from("stockx_links").upsert({ company_id: cid, ...v, updated_at: new Date().toISOString() });
    if (error) throw new Fail(500, error.message);
  };

  try {
    const cid = clean(body.company_id);

    if (body.action === "save_keys") {
      await rpc("stockx_require_admin", { cid });
      const old = await getLink(cid);
      const v: Record<string, unknown> = {};
      for (const k of ["client_id", "client_secret", "api_key"] as const) { const x = clean(body[k]); if (x) v[k] = x; }
      // New app credentials mean old tokens no longer belong to them.
      if ((v.client_id && v.client_id !== old?.client_id) || (v.client_secret && v.client_secret !== old?.client_secret)) {
        Object.assign(v, { access_token: null, access_expires: null, refresh_token: null, connected_at: null });
      }
      await saveLink(cid, v);
      return reply(200, { ok: true });
    }

    if (body.action === "start") {
      const redirect = clean(body.redirect_uri);
      if (!redirectOk(redirect)) return reply(400, { error: "Bad redirect address" });
      const st = await rpc("stockx_begin", { cid });
      const link = await getLink(cid);
      if (!link?.client_id || !link?.client_secret) return reply(400, { error: "Save your StockX Client ID and Client Secret first." });
      const url = new URL(AUTH() + "/authorize");
      url.search = new URLSearchParams({ response_type: "code", client_id: link.client_id, redirect_uri: redirect,
        scope: "offline_access openid", audience: AUDIENCE, state: st }).toString();
      return reply(200, { url: url.toString() });
    }

    if (body.action === "finish") {
      const redirect = clean(body.redirect_uri);
      if (!body.code || !body.state || !redirectOk(redirect)) return reply(400, { error: "Missing code or state" });
      const company = await rpc("stockx_take_state", { st: body.state }) as string;
      const link = await getLink(company);
      if (!link?.client_id || !link?.client_secret) throw new Fail(400, "Save your StockX Client ID and Client Secret first.");
      const tok = await tokenCall(link, { grant_type: "authorization_code", code: body.code, redirect_uri: redirect });
      const { data: who } = await user.auth.getUser();
      await saveLink(company, { ...tok, connected_by: who?.user?.id ?? null, connected_at: new Date().toISOString() });
      return reply(200, { ok: true });
    }

    if (body.action === "get") {
      const path = clean(body.path);
      if (!ALLOWED.test(path)) return reply(400, { error: "That StockX call is not allowed." });
      await rpc("stockx_require_admin", { cid });
      const link = await getLink(cid);
      if (!link?.access_token && !link?.refresh_token) return reply(409, { error: "StockX is not connected yet.", code: "not_connected" });
      const refresh = async () => {
        if (!link.refresh_token) throw new Fail(401, "StockX sign-in has expired. Connect StockX again.");
        const tok = await tokenCall(link, { grant_type: "refresh_token", audience: AUDIENCE, refresh_token: link.refresh_token });
        if (!tok.refresh_token) tok.refresh_token = link.refresh_token;   // StockX keeps the same refresh token
        Object.assign(link, tok);
        await saveLink(cid, tok);
      };
      const soon = !link.access_token || !link.access_expires || Date.parse(link.access_expires) < Date.now() + 5 * 60_000;
      if (soon) await refresh();
      const call = () => fetch(API() + path, { headers: {
        Authorization: "Bearer " + link.access_token, "x-api-key": link.api_key || "", Accept: "application/json" } });
      let r = await call();
      if (r.status === 401 && link.refresh_token) { await refresh(); r = await call(); }
      const data = await r.json().catch(() => null);
      if (r.status === 401 || r.status === 403) {
        const keyIssue = !link.api_key ? " Add your StockX API key in StockX settings." : "";
        return reply(r.status, { error: "StockX did not accept the request." + keyIssue, code: "auth" });
      }
      if (r.status === 404) return reply(200, { status: 404, data: null });
      if (!r.ok) return reply(502, { error: "StockX answered " + r.status, code: "http" });
      return reply(200, { status: r.status, data });
    }

    if (body.action === "disconnect") {
      await rpc("stockx_disconnect", { cid });
      return reply(200, { ok: true });
    }

    return reply(400, { error: "Unknown action" });
  } catch (e) {
    const status = e instanceof Fail ? e.status : 500;
    return reply(status, { error: e instanceof Error ? e.message : String(e) });
  }
});
