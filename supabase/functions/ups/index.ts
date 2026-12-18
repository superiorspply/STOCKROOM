// UPS shipping for Stockroom: rates, buying labels (charged to the company's own UPS account), voiding them and
// tracking. Holds each company's UPS app keys and account number, gets UPS sign-in tokens with them (OAuth client
// credentials) and keeps the token fresh. The browser cannot call UPS directly, and never sees the keys or tokens.
// Deploy: Supabase dashboard -> Edge Functions -> deploy "ups" with this file (see SETUP.md), Verify JWT off.
// No secrets to set: each company's keys are saved from Stockroom into ups_links (server-only;
// migration 20261219000000_ups.sql). SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are provided
// by Supabase. UPS_API_BASE (optional) points every call somewhere else; the dev server uses it for its stand-in UPS.
// Keys come from developer.ups.com -> Apps (products: Authorization (OAuth), Rating, Shipping, Tracking).
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string) => (Deno.env.get(k) || "").trim();
const base = (test: boolean) => env("UPS_API_BASE") || (test ? "https://wwwcie.ups.com" : "https://onlinetools.ups.com");
const VERSION = "v2409";

const SERVICES: Record<string, string> = {
  "03": "UPS Ground", "12": "UPS 3 Day Select", "02": "UPS 2nd Day Air", "59": "UPS 2nd Day Air A.M.",
  "13": "UPS Next Day Air Saver", "01": "UPS Next Day Air", "14": "UPS Next Day Air Early", "93": "UPS Ground Saver",
};
const serviceName = (c: string) => SERVICES[c] || "UPS service " + c;

class Fail extends Error {
  status: number; code: string;
  constructor(status: number, msg: string, code = "") { super(msg); this.status = status; this.code = code; }
}
function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}
const clean = (v: unknown) => typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
const cut = (s: string, n: number) => s.slice(0, n);
const arr = <T>(v: T | T[] | undefined | null): T[] => v == null ? [] : Array.isArray(v) ? v : [v];
const money = (v: unknown) => Math.round((Number(v) || 0) * 100) / 100;
const ymd = (s: unknown) => { const x = String(s || ""); return /^\d{8}$/.test(x) ? x.slice(0, 4) + "-" + x.slice(4, 6) + "-" + x.slice(6) : ""; };
const hm = (s: unknown) => { const x = String(s || ""); return /^\d{4,6}$/.test(x) ? x.padStart(6, "0").slice(0, 2) + ":" + x.padStart(6, "0").slice(2, 4) : ""; };
const transId = () => crypto.randomUUID().replace(/-/g, "");

// ---------- checking what the app sends ----------
type Addr = { name: string; company: string; phone: string; email: string; line1: string; line2: string;
  city: string; state: string; zip: string; country: string; residential: boolean };
type Pkg = { weight: number; length: number; width: number; height: number; count: number };

function address(v: unknown, who: "from" | "to"): Addr {
  const a = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const label = who === "from" ? "ship-from address" : "ship-to address";
  const r: Addr = {
    name: clean(a.name), company: clean(a.company), phone: clean(a.phone).replace(/\D/g, ""), email: clean(a.email),
    line1: clean(a.line1), line2: clean(a.line2), city: clean(a.city), state: clean(a.state).toUpperCase(),
    zip: clean(a.zip), country: (clean(a.country) || "US").toUpperCase(), residential: a.residential === true,
  };
  if (r.phone.length === 11 && r.phone[0] === "1") r.phone = r.phone.slice(1);
  const miss: string[] = [];
  if (!r.name && !r.company) miss.push("a name");
  if (!r.line1) miss.push("a street address");
  if (!r.city) miss.push("a city");
  if (!r.state) miss.push("a state");
  if (!r.zip) miss.push("a ZIP code");
  if (who === "from" && !r.phone) miss.push("a phone number");
  if (miss.length) throw new Fail(400, "The " + label + " needs " + miss.join(", ").replace(/, ([^,]*)$/, " and $1") + ".", "address");
  if (r.country !== "US") throw new Fail(400, "Only addresses in the United States can be used for now.", "address");
  if (!/^[A-Z]{2}$/.test(r.state)) throw new Fail(400, "The " + label + "'s state must be its 2-letter code, like NJ.", "address");
  const z = r.zip.match(/^(\d{5})(?:-?(\d{4}))?$/);
  if (!z) throw new Fail(400, "The " + label + "'s ZIP code must be 5 digits, like 07840.", "address");
  r.zip = z[1];
  if (r.phone && r.phone.length !== 10) throw new Fail(400, "The " + label + "'s phone number must have 10 digits.", "address");
  return r;
}
function pkgOf(v: unknown): Pkg {
  const p = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const n = (x: unknown) => Number(x) || 0;
  const r = { weight: n(p.weight), length: n(p.length), width: n(p.width), height: n(p.height), count: Math.floor(n(p.count)) || 1 };
  if (!(r.weight > 0)) throw new Fail(400, "Enter the package weight in pounds.", "package");
  if (r.count < 1 || r.count > 20) throw new Fail(400, "Ship 1 to 20 boxes at a time.", "package");
  if ([r.length, r.width, r.height].some((x) => x < 0)) throw new Fail(400, "Package sizes can't be negative.", "package");
  return r;
}

// ---------- UPS request parts ----------
function upsAddress(a: Addr) {
  const o: Record<string, unknown> = {
    AddressLine: [a.line1, a.line2].filter(Boolean).map((s) => cut(s, 35)),
    City: cut(a.city, 30), StateProvinceCode: a.state, PostalCode: a.zip, CountryCode: a.country,
  };
  return o;
}
function party(a: Addr, extra: Record<string, unknown> = {}) {
  const o: Record<string, unknown> = { Name: cut(a.company || a.name, 35), Address: upsAddress(a), ...extra };
  if (a.name) o.AttentionName = cut(a.name, 35);
  if (a.phone) o.Phone = { Number: a.phone };
  if (a.email) o.EMailAddress = cut(a.email, 50);
  return o;
}
function shipTo(a: Addr) {
  const o = party(a);
  if (a.residential) (o.Address as Record<string, unknown>).ResidentialAddressIndicator = "Y";
  return o;
}
// One entry per box; every box has the same size and weight. No PackageServiceOptions are ever sent, so a label
// never carries declared value (UPS insurance) or any other paid package option.
function upsPackages(p: Pkg, packagingKey: "Packaging" | "PackagingType", ref?: string) {
  return Array.from({ length: p.count }, () => upsPackage(p, packagingKey, ref));
}
function upsPackage(p: Pkg, packagingKey: "Packaging" | "PackagingType", ref?: string) {
  const o: Record<string, unknown> = {
    [packagingKey]: { Code: "02", Description: "Package" },
    PackageWeight: { UnitOfMeasurement: { Code: "LBS", Description: "Pounds" }, Weight: String(Math.ceil(p.weight * 10) / 10) },
  };
  if (p.length > 0 && p.width > 0 && p.height > 0) {
    const d = (x: number) => String(Math.ceil(x));
    o.Dimensions = { UnitOfMeasurement: { Code: "IN", Description: "Inches" }, Length: d(p.length), Width: d(p.width), Height: d(p.height) };
  }
  if (ref) o.ReferenceNumber = [{ Value: cut(ref, 35) }];
  return o;
}
function upsMessage(j: Record<string, any> | null, status: number) {
  const e = j?.response?.errors?.[0] || j?.errors?.[0];
  return e?.message || j?.error_description || j?.error || ("UPS answered " + status);
}

type Link = { company_id: string; client_id: string | null; client_secret: string | null; account_number: string | null;
  test_mode: boolean; access_token: string | null; access_expires: string | null };

async function getToken(link: Link) {
  const r = await fetch(base(link.test_mode) + "/security/v1/oauth/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded", Accept: "application/json",
      Authorization: "Basic " + btoa((link.client_id || "") + ":" + (link.client_secret || "")),
      "x-merchant-id": link.account_number || "",
    },
    body: new URLSearchParams({ grant_type: "client_credentials" }),
  }).catch(() => null);
  if (!r) throw new Fail(502, "UPS could not be reached. Try again in a minute.", "ups");
  const j = await r.json().catch(() => null);
  if (!r.ok || !j?.access_token) throw new Fail(r.status >= 500 ? 502 : 401, upsMessage(j, r.status), "auth");
  return {
    access_token: j.access_token as string,
    access_expires: new Date(Date.now() + (Number(j.expires_in) || 14399) * 1000).toISOString(),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return reply(405, { error: "Use POST" });
  let body: Record<string, any>;
  try { body = await req.json(); } catch { return reply(400, { error: "Send JSON" }); }
  if (!body || typeof body !== "object") return reply(400, { error: "Send JSON" });

  // As the signed-in person, so the database decides what they may do; and as the server, for keys and tokens.
  const publicKey = req.headers.get("apikey") || env("SUPABASE_ANON_KEY");
  const user = createClient(env("SUPABASE_URL"), publicKey, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } }, auth: { persistSession: false },
  });
  const admin = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await user.rpc(fn, args);
    if (error) throw new Fail(403, error.message, "forbidden");
    return data;
  };
  const getLink = async (cid: string) => {
    const { data, error } = await admin.from("ups_links").select("*").eq("company_id", cid).maybeSingle();
    if (error) throw new Fail(500, error.message);
    return data as Link | null;
  };
  const saveLink = async (cid: string, v: Record<string, unknown>) => {
    const { error } = await admin.from("ups_links").upsert({ company_id: cid, ...v, updated_at: new Date().toISOString() });
    if (error) throw new Fail(500, error.message);
  };
  const me = async () => { const { data } = await user.auth.getUser(); return data?.user?.id ?? null; };

  // A UPS API call with a fresh token: refreshed 5 minutes before it runs out, or once if UPS says 401.
  const ups = async (cid: string, link: Link, method: string, path: string, payload?: unknown) => {
    const refresh = async () => {
      const tok = await getToken(link).catch((e) => {
        if (e instanceof Fail && e.code === "auth") throw new Fail(502, "UPS did not accept the saved keys: " + e.message + " Check them in UPS settings.", "auth");
        throw e;
      });
      Object.assign(link, tok);
      await saveLink(cid, tok);
    };
    if (!link.access_token || !link.access_expires || Date.parse(link.access_expires) < Date.now() + 5 * 60_000) await refresh();
    const call = () => fetch(base(link.test_mode) + path, {
      method,
      headers: {
        Authorization: "Bearer " + link.access_token, Accept: "application/json", "Content-Type": "application/json",
        transId: transId(), transactionSrc: "stockroom",
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    }).catch(() => null);
    let r = await call();
    if (r && r.status === 401) { await refresh(); r = await call(); }
    if (!r) throw new Fail(502, "UPS could not be reached. Try again in a minute.", "ups");
    const j = await r.json().catch(() => null);
    return { status: r.status, ok: r.ok, data: j as Record<string, any> | null };
  };
  const ready = async (cid: string) => {
    const link = await getLink(cid);
    if (!link?.client_id || !link?.client_secret || !link?.account_number) {
      throw new Fail(409, "UPS is not set up yet. Add your UPS keys and account number in UPS settings.", "not_setup");
    }
    return link;
  };
  const failed = (r: { status: number; data: Record<string, any> | null }) => new Fail(502, "UPS: " + upsMessage(r.data, r.status), "ups");

  try {
    const cid = clean(body.company_id);
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return reply(400, { error: "Missing company", code: "bad_request" });

    if (body.action === "save_keys") {
      await rpc("ups_require_admin", { cid });
      const old = await getLink(cid);
      const link: Link = {
        company_id: cid,
        client_id: clean(body.client_id) || old?.client_id || "",
        client_secret: clean(body.client_secret) || old?.client_secret || "",
        account_number: (clean(body.account_number) || old?.account_number || "").replace(/\s/g, "").toUpperCase(),
        test_mode: body.test_mode === true,
        access_token: null, access_expires: null,
      };
      if (!link.client_id || !link.client_secret || !link.account_number) {
        return reply(400, { error: "Enter your UPS Client ID, Client Secret and UPS account number.", code: "missing" });
      }
      if (!/^[A-Z0-9]{6}$/.test(link.account_number)) {
        return reply(400, { error: "A UPS account number is 6 letters and digits, like A1B2C3.", code: "missing" });
      }
      // Prove the keys before keeping them, so bad keys never replace good ones.
      try { Object.assign(link, await getToken(link)); } catch (e) {
        if (e instanceof Fail && e.code === "auth") return reply(400, { error: "UPS did not accept these keys: " + e.message, code: "auth" });
        throw e;
      }
      const { company_id: _c, ...v } = link;
      await saveLink(cid, { ...v, updated_by: await me() });
      return reply(200, { ok: true });
    }

    if (body.action === "rates") {
      await rpc("ups_require_staff", { cid });
      const from = address(body.from, "from"), to = address(body.to, "to"), pkg = pkgOf(body.pkg);
      const link = await ready(cid);
      const r = await ups(cid, link, "POST", "/api/rating/" + VERSION + "/Shop", {
        RateRequest: {
          Request: { RequestOption: "Shop", TransactionReference: { CustomerContext: "Stockroom rates" } },
          Shipment: {
            Shipper: party(from, { ShipperNumber: link.account_number }),
            ShipFrom: party(from), ShipTo: shipTo(to),
            PaymentDetails: { ShipmentCharge: [{ Type: "01", BillShipper: { AccountNumber: link.account_number } }] },
            ShipmentRatingOptions: { NegotiatedRatesIndicator: "Y" },
            NumOfPieces: String(pkg.count),
            Package: upsPackages(pkg, "PackagingType"),
          },
        },
      });
      if (!r.ok) throw failed(r);
      const rates = arr(r.data?.RateResponse?.RatedShipment).map((s: Record<string, any>) => {
        const code = String(s?.Service?.Code || "");
        const neg = s?.NegotiatedRateCharges?.TotalCharge?.MonetaryValue;
        return {
          code, name: serviceName(code),
          total: money(neg !== undefined && neg !== "" ? neg : s?.TotalCharges?.MonetaryValue),
          days: String(s?.GuaranteedDelivery?.BusinessDaysInTransit || ""), eta: "",
        };
      }).filter((x) => x.code).sort((a, b) => a.total - b.total);
      return reply(200, { rates });
    }

    if (body.action === "buy") {
      await rpc("ups_require_staff", { cid });
      const from = address(body.from, "from"), to = address(body.to, "to"), pkg = pkgOf(body.pkg);
      const service = clean(body.service) || "03";
      if (!/^\d{2,3}$/.test(service)) return reply(400, { error: "Pick a UPS service.", code: "bad_request" });
      const invoiceKey = cut(clean(body.invoice_key), 100), invoiceNo = cut(clean(body.invoice_no), 35);
      const link = await ready(cid);
      const r = await ups(cid, link, "POST", "/api/shipments/" + VERSION + "/ship", {
        ShipmentRequest: {
          Request: { RequestOption: "nonvalidate", TransactionReference: { CustomerContext: cut(invoiceNo || "Stockroom", 35) } },
          Shipment: {
            Description: "Merchandise",
            Shipper: party(from, { ShipperNumber: link.account_number }),
            ShipFrom: party(from), ShipTo: shipTo(to),
            PaymentInformation: { ShipmentCharge: [{ Type: "01", BillShipper: { AccountNumber: link.account_number } }] },
            Service: { Code: service, Description: serviceName(service) },
            ShipmentRatingOptions: { NegotiatedRatesIndicator: "Y" },
            Package: upsPackages(pkg, "Packaging", invoiceNo || undefined),
          },
          LabelSpecification: { LabelImageFormat: { Code: "GIF", Description: "GIF" }, HTTPUserAgent: "Mozilla/4.5" },
        },
      });
      if (!r.ok) throw failed(r);
      const res = r.data?.ShipmentResponse?.ShipmentResults || {};
      const pks = arr(res.PackageResults) as Record<string, any>[];
      const boxes = pks.map((pk) => ({
        tracking: String(pk?.TrackingNumber || ""), label: String(pk?.ShippingLabel?.GraphicImage || ""),
        format: String(pk?.ShippingLabel?.ImageFormat?.Code || "GIF").toUpperCase(),
      })).filter((b) => b.tracking && b.label);
      if (!boxes.length) throw new Fail(502, "UPS did not send back a label. Check UPS before trying again, so you are not charged twice.", "ups");
      const neg = res.NegotiatedRateCharges?.TotalCharge?.MonetaryValue;
      const cost = money(neg !== undefined && neg !== "" ? neg : res.ShipmentCharges?.TotalCharges?.MonetaryValue);
      const shipmentId = String(res.ShipmentIdentificationNumber || boxes[0].tracking);
      const by = await me();
      // One row per box; the whole shipment's cost is kept on the first box.
      const rows = boxes.map((b, i) => ({
        company_id: cid, invoice_key: invoiceKey, tracking: b.tracking, shipment_id: shipmentId, service, cost: i === 0 ? cost : 0,
        label_format: b.format, label: b.label, ship_to: to, package: pkg, test_mode: link.test_mode, created_by: by,
      }));
      const { data: saved, error } = await admin.from("ups_labels").insert(rows).select("id, tracking");
      if (error) throw new Fail(500, "The label was bought (tracking " + boxes[0].tracking + ") but could not be saved: " + error.message);
      // Rows come back in the order they were sent; UPS's test system gives every box the same tracking number.
      const idOf = (t: string, i: number) => (saved || [])[i]?.tracking === t ? (saved || [])[i].id : (saved || []).find((x: Record<string, string>) => x.tracking === t)?.id;
      const all = boxes.map((b, i) => ({ id: idOf(b.tracking, i), tracking: b.tracking, format: b.format, label: b.label }));
      return reply(200, { id: all[0].id, tracking: all[0].tracking, shipment_id: shipmentId, service, service_name: serviceName(service),
        cost, format: all[0].format, label: all[0].label, boxes: all, test_mode: link.test_mode });
    }

    if (body.action === "void") {
      await rpc("ups_require_staff", { cid });
      const id = clean(body.id);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply(400, { error: "Which label?", code: "bad_request" });
      const { data: lab, error } = await admin.from("ups_labels").select("id, shipment_id, voided_at, test_mode, created_at").eq("company_id", cid).eq("id", id).maybeSingle();
      if (error) throw new Fail(500, error.message);
      if (!lab) return reply(404, { error: "That label was not found.", code: "not_found" });
      if (lab.voided_at) return reply(200, { ok: true });
      // A test label was never charged and its tracking number is made up, so it is voided here without asking UPS
      // (which also works after test mode has been switched off). Only that one purchase's boxes are voided.
      if (lab.test_mode) {
        const { error: e3 } = await admin.from("ups_labels").update({ voided_at: new Date().toISOString() })
          .eq("company_id", cid).eq("test_mode", true).eq("shipment_id", lab.shipment_id).eq("created_at", lab.created_at);
        if (e3) throw new Fail(500, e3.message);
        return reply(200, { ok: true });
      }
      const link = await ready(cid);
      const r = await ups(cid, link, "DELETE", "/api/shipments/" + VERSION + "/void/cancel/" + encodeURIComponent(lab.shipment_id));
      if (!r.ok) throw failed(r);
      // UPS voids the whole shipment, every box in it.
      const { error: e2 } = await admin.from("ups_labels").update({ voided_at: new Date().toISOString() }).eq("shipment_id", lab.shipment_id).eq("company_id", cid);
      if (e2) throw new Fail(500, e2.message);
      return reply(200, { ok: true });
    }

    if (body.action === "track") {
      await rpc("ups_require_staff", { cid });
      const n = clean(body.tracking).replace(/\s/g, "").toUpperCase();
      if (!/^[A-Z0-9]{6,35}$/.test(n)) return reply(400, { error: "That doesn't look like a UPS tracking number.", code: "bad_request" });
      const link = await ready(cid);
      const r = await ups(cid, link, "GET", "/api/track/v1/details/" + encodeURIComponent(n) + "?locale=en_US&returnSignature=false");
      const notFound = { status: "Not found yet", code: "", delivered: false, eta: "", delivered_at: "", activity: [] };
      if (r.status === 404) return reply(200, notFound);
      if (!r.ok) throw failed(r);
      const ship = arr(r.data?.trackResponse?.shipment)[0] as Record<string, any> | undefined;
      const p = arr(ship?.package)[0] as Record<string, any> | undefined;
      if (!p) return reply(200, notFound);
      const acts = arr(p.activity) as Record<string, any>[];
      const cur = p.currentStatus || acts[0]?.status || {};
      let code = String(cur.type || "").toUpperCase();
      const desc = String(cur.description || cur.simplifiedTextDescription || "").trim();
      if (code === "I" && /out for delivery/i.test(desc)) code = "O";
      const TEXT: Record<string, string> = { M: "Label created", P: "Picked up", I: "In transit", O: "Out for delivery", D: "Delivered", X: "Exception" };
      const dates = arr(p.deliveryDate) as Record<string, any>[];
      const dateOf = (t: string) => ymd(dates.find((d) => d?.type === t)?.date);
      const delivered = code === "D";
      const place = (l: Record<string, any> | undefined) => {
        const a = l?.address || {};
        const country = String(a.countryCode || a.country || "");
        return [a.city, a.stateProvince, country && country !== "US" ? country : ""].map((x) => String(x || "").trim()).filter(Boolean).join(", ");
      };
      return reply(200, {
        status: TEXT[code] || desc || "Unknown", code, delivered,
        eta: delivered ? "" : (dateOf("RDD") || dateOf("SDD")),
        delivered_at: delivered ? (dateOf("DEL") || ymd(acts[0]?.date)) : "",
        activity: acts.map((a) => ({ date: ymd(a.date), time: hm(a.time), status: String(a.status?.description || "").trim(), place: place(a.location) })),
      });
    }

    if (body.action === "disconnect") {
      await rpc("ups_disconnect", { cid });
      return reply(200, { ok: true });
    }

    return reply(400, { error: "Unknown action", code: "bad_request" });
  } catch (e) {
    const status = e instanceof Fail ? e.status : 500;
    return reply(status, { error: e instanceof Error ? e.message : String(e), code: e instanceof Fail ? e.code : "" });
  }
});
