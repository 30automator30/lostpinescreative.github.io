// ============================================================
// Groundwork — gw-inquiry-ack (Supabase Edge Function)
//
// The public audit form saves a gw_inquiries row with the anon key, then calls
// this with no body; a pg_cron job (020) also calls it every 15 minutes.
// It picks up recent rows that haven't been answered yet and,
// for each one:
//   1) claims it in the database (gw_inquiry_claim: one call at a time, daily cap
//      and per-address check included), so a row is never emailed twice and the
//      limits hold however often or by whom this is called;
//   2) emails the studio the lead (reply goes straight to the prospect);
//   3) emails the prospect a fixed "we got your request" note. Nothing the
//      visitor typed goes into that email, so the form can't be used to send
//      someone else a message, and one address gets at most one per day;
//   4) texts a fixed confirmation if they checked the form's text message box
//      (meta.sms_consent) and our line's texting switch (012) is on. US/Canada
//      numbers only, one per number per day, tried once (email is the fallback).
// A studio alert that fails clears the claim, so the next call (or the sweep)
// retries it, unless Resend rejected that message as invalid (400/422). A receipt
// that fails transiently is flagged (receipt_retry) and retried alone, for 24h.
// Every claimed row counts toward RL_INQUIRY_DAY (default 40) per day: a bot
// filling the form can't turn it into an email flood (rows are still saved).
//
// Deploy with Verify JWT OFF (the form has no session). Secrets: RESEND_API_KEY
// (already set), TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN (shared with gw-reception),
// optional TWILIO_MESSAGING_SERVICE_SID, SMS_FROM, STUDIO_NOTIFY_EMAIL, INVITE_FROM,
// ALLOWED_ORIGINS.
// ============================================================

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM = Deno.env.get("INVITE_FROM") ?? "Lost Pines Creative <noreply@lostpinescreative.com>";
const STUDIO = Deno.env.get("STUDIO_NOTIFY_EMAIL") ?? "ddesmit@lostpinescreative.com";
const TW_SID = Deno.env.get("TWILIO_ACCOUNT_SID") ?? "";
const TW_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN") ?? "";
const TW_MSG_SERVICE = Deno.env.get("TWILIO_MESSAGING_SERVICE_SID") ?? "";
const SMS_FROM = Deno.env.get("SMS_FROM") ?? "+17372256744"; // our published, A2P-registered number
const MAX_DAY = Number(Deno.env.get("RL_INQUIRY_DAY") ?? "40");
const WINDOW_MIN = 24 * 60; // leads this fresh are picked up (and retried by the 15-minute sweep, 020)
const T_EXT = 8000;

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ??
  "https://lostpinescreative.com,https://www.lostpinescreative.com")
  .split(",").map((s) => s.trim()).filter(Boolean);

const REST = `${SB_URL}/rest/v1`;
const svc = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };

type Row = { id: string; name: string; email: string; phone: string | null; business_name: string | null; message: string | null };

async function fetchT(url: string, opts: RequestInit = {}, ms = T_EXT): Promise<Response> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ac.signal }); } finally { clearTimeout(t); }
}

function cors(origin: string | null): Record<string, string> | null {
  if (!origin || !(ALLOWED_ORIGINS.includes(origin) || /^http:\/\/localhost(:\d+)?$/.test(origin))) return null;
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "apikey, authorization, content-type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
const json = (o: unknown, s: number, c: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", ...c } });

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]!));

function shell(inner: string): string {
  return `<!doctype html><html><body style="margin:0;background:#0b1210;font-family:Arial,Helvetica,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:32px 0"><tr><td align="center">
<table width="480" cellpadding="0" cellspacing="0" style="background:#111a17;border:1px solid #1f2d28;border-radius:14px">
<tr><td style="padding:22px 28px;border-bottom:1px solid #1f2d28"><span style="color:#7dd3a8;font-size:18px;font-weight:bold">Lost Pines Creative</span></td></tr>
<tr><td style="padding:28px">${inner}</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid #1f2d28"><span style="color:#64748b;font-size:12px">Lost Pines Creative &middot; Bastrop, Texas</span></td></tr>
</table></td></tr></table></body></html>`;
}

// Fixed text only — see header.
const PROSPECT_HTML = shell(`
<p style="color:#e2e8f0;font-size:17px;font-weight:bold;margin:0 0 12px">We got your audit request</p>
<p style="color:#cbd5e1;font-size:14px;line-height:1.6;margin:0 0 14px">Thanks for reaching out about a free Groundwork audit. Your request came through and is with me now.</p>
<p style="color:#cbd5e1;font-size:14px;line-height:1.6;margin:0 0 14px">Next, I'll look over how your business shows up online today and get back to you with what I find and the next step.</p>
<p style="color:#cbd5e1;font-size:14px;line-height:1.6;margin:0 0 20px">If anything is urgent, reply to this email or call <a href="tel:+17372256744" style="color:#7dd3a8">(737) 225-6744</a>.</p>
<p style="color:#cbd5e1;font-size:14px;margin:0">— Daniel, Lost Pines Creative</p>
<p style="color:#64748b;font-size:12px;line-height:1.6;margin:20px 0 0">You're getting this because this address was entered on the audit form at lostpinescreative.com. If that wasn't you, you can ignore it.</p>`);

function studioHtml(r: Row, textsOk: boolean): string {
  const rows = [["Name", r.name], ["Email", r.email], ["Phone", r.phone], ["Business", r.business_name],
    ["Texts", textsOk ? "Agreed to texts about this request" : null]]
    .filter(([, v]) => v)
    .map(([k, v]) => `<tr><td style="color:#94a3b8;padding:4px 12px 4px 0">${k}</td><td style="color:#e2e8f0;padding:4px 0">${esc(v)}</td></tr>`)
    .join("");
  const msg = r.message
    ? `<div style="background:#0b1210;border:1px solid #1f2d28;border-radius:8px;padding:14px 16px;margin:0 0 20px"><p style="color:#cbd5e1;font-size:14px;line-height:1.6;margin:0;white-space:pre-wrap">${esc(r.message)}</p></div>`
    : "";
  return shell(`<p style="color:#e2e8f0;font-size:17px;font-weight:bold;margin:0 0 14px">New audit request</p>
<table cellpadding="0" cellspacing="0" style="font-size:14px;margin:0 0 16px">${rows}</table>${msg}
<a href="https://lostpinescreative.com/groundwork/admin/" style="color:#7dd3a8;font-size:14px">Open Groundwork admin &rarr;</a>`);
}

// Same rule as gw-reception: +1 also covers Caribbean and premium numbers, the
// classic SMS-pumping targets, so only true US/Canada numbers are texted.
const NON_US_CA_NPA = new Set([
  "242", "246", "264", "268", "284", "345", "441", "473", "649", "658", "664",
  "721", "758", "767", "784", "809", "829", "849", "868", "869", "876", "900",
]);
function usCaNumber(raw: string | null): string | null {
  const d = String(raw ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(d) && !NON_US_CA_NPA.has(d.slice(0, 3)) ? `+1${d}` : null;
}
// Fixed text only, like the receipt. It's a registered A2P sample message.
const SMS_CONFIRM = "Lost Pines Creative: You're signed up for texts about your request. Msg frequency varies. " +
  "Msg & data rates may apply. Reply HELP for help, STOP to opt out.";

type Meta = Record<string, unknown>;
async function getRows(query: string): Promise<Record<string, unknown>[]> {
  const r = await fetchT(`${REST}/${query}`, { headers: svc });
  if (!r.ok) throw new Error(`read ${r.status}`);
  const d = await r.json();
  return Array.isArray(d) ? d : [];
}
// Marks the row before sending, so a text goes out at most once. Never throws:
// a texting problem must not hold up the emails.
// It looks for another request with this number before and after marking: if two
// run at the same instant, each sees the other's mark and neither sends (never two).
async function sendConfirmText(r: Row, meta: Meta): Promise<void> {
  const to = usCaNumber(r.phone);
  if (meta.sms_consent !== true || !to || !TW_SID || !TW_TOKEN) return;
  try {
    const line = await getRows(`gw_reception_lines?select=texting_enabled&public_number=eq.${encodeURIComponent(SMS_FROM)}&limit=1`);
    if (line[0]?.texting_enabled !== true) return;
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const textedToday = async () => (await getRows(`gw_inquiries?select=id&id=neq.${r.id}` +
      `&meta->>sms_to=eq.${encodeURIComponent(to)}&acked_at=gte.${dayAgo}&limit=1`)).length > 0;
    if (meta.sms_to || await textedToday()) return;
    await patchRow(r.id, { meta: { ...meta, sms_to: to } });
    if (await textedToday()) return;
    const form = new URLSearchParams({ To: to, From: SMS_FROM, Body: SMS_CONFIRM });
    if (TW_MSG_SERVICE) form.set("MessagingServiceSid", TW_MSG_SERVICE);
    const res = await fetchT(`https://api.twilio.com/2010-04-01/Accounts/${TW_SID}/Messages.json`, {
      method: "POST",
      headers: { Authorization: `Basic ${btoa(`${TW_SID}:${TW_TOKEN}`)}`, "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    });
    if (!res.ok) console.error("twilio error", res.status);
  } catch (e) {
    console.error("confirm text failed", String(e));
  }
}

// Claims the next fresh lead in the database, cap and per-address check included
// (gw_inquiry_claim, migration 020), so overlapping calls can't both pass a limit.
async function claimNext(): Promise<(Row & { repeat: boolean }) | null> {
  const r = await fetchT(`${REST}/rpc/gw_inquiry_claim`, {
    method: "POST", headers: svc, body: JSON.stringify({ p_max: MAX_DAY, p_window_min: WINDOW_MIN }),
  });
  if (!r.ok) throw new Error(`claim ${r.status}`); // fail closed: no email if we can't claim
  const d = await r.json();
  return Array.isArray(d) && d.length ? d[0] : null;
}
async function patchRow(id: string, fields: Record<string, unknown>): Promise<void> {
  const r = await fetchT(`${REST}/gw_inquiries?id=eq.${id}`, {
    method: "PATCH", headers: { ...svc, Prefer: "return=minimal" }, body: JSON.stringify(fields),
  });
  if (!r.ok) throw new Error(`patch ${r.status}`);
}
// Next receipt to retry (gw_receipt_claim, 020 §7).
async function claimReceipt(): Promise<{ id: string; email: string } | null> {
  const r = await fetchT(`${REST}/rpc/gw_receipt_claim`, { method: "POST", headers: svc, body: "{}" });
  if (!r.ok) throw new Error(`receipt claim ${r.status}`);
  const d = await r.json();
  return Array.isArray(d) && d.length ? d[0] : null;
}
// "bad": Resend rejected this message itself (400/422 validation), so retrying would fail forever.
// "retry": anything else (network, timeout, 429, 5xx, and 401/403 = our key or domain
// setup, which must not silently drop leads).
type Sent = "ok" | "retry" | "bad";
async function sendMail(to: string, subject: string, html: string, replyTo: string | null): Promise<Sent> {
  try {
    const r = await fetchT("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [to], ...(replyTo ? { reply_to: [replyTo] } : {}), subject, html }),
    });
    if (r.ok) return "ok";
    console.error("resend failed", r.status);
    return r.status === 400 || r.status === 422 ? "bad" : "retry";
  } catch (e) {
    console.error("resend error", String(e));
    return "retry";
  }
}

const sendReceipt = (addr: string) => sendMail(addr, "We got your audit request — Lost Pines Creative", PROSPECT_HTML, STUDIO);

// The public form only loosely checks addresses; anything odd is not used as a
// recipient or reply-to (the studio alert still goes out, without reply-to).
const SAFE_EMAIL = /^[A-Za-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

Deno.serve(async (req) => {
  const c = cors(req.headers.get("origin"));
  if (!c) return json({ error: "origin not allowed" }, 403);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: c });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405, c);
  if (!RESEND_KEY) return json({ error: "email not configured" }, 500, c);

  try {
    for (let i = 0; i < 5; i++) {
      const r = await claimNext();
      if (!r) break;
      const addr = SAFE_EMAIL.test(String(r.email).trim()) ? String(r.email).trim() : null;
      // The claim doesn't return meta. If it can't be read, the emails still go and no text does.
      const meta = await getRows(`gw_inquiries?select=meta&id=eq.${r.id}`).then((d) => (d[0]?.meta ?? {}) as Meta, () => ({} as Meta));
      const alert = await sendMail(STUDIO, `Audit request — ${r.business_name || r.name}`.slice(0, 150), studioHtml(r, meta.sms_consent === true), addr);
      if (alert === "retry") {
        // Transient: release the claim and stop; the next call or the sweep retries it.
        await patchRow(r.id, { acked_at: null }).catch(() => {});
        break;
      }
      await sendConfirmText(r, meta);
      // "bad" keeps the claim: this row can never send, and it must not block the leads
      // behind it. It is still saved and listed in Groundwork admin.
      // A receipt that fails transiently is flagged for retry on its own (the alert already went).
      if (alert === "ok" && addr && !r.repeat && (await sendReceipt(addr)) === "retry") {
        await patchRow(r.id, { receipt_retry: true }).catch(() => {});
      }
    }
    for (let i = 0; i < 5; i++) {
      const r = await claimReceipt();
      if (!r) break;
      const addr = String(r.email).trim();
      if (!SAFE_EMAIL.test(addr)) continue;
      if ((await sendReceipt(addr)) === "retry") {
        await patchRow(r.id, { receipt_retry: true }).catch(() => {});
        break;
      }
    }
    return json({ ok: true }, 200, c); // say nothing about what was sent: the caller is anonymous
  } catch (e) {
    console.error("inquiry-ack error", String(e));
    return json({ ok: false }, 503, c);
  }
});
