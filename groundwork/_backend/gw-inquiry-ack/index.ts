// ============================================================
// Groundwork — gw-inquiry-ack (Supabase Edge Function)
//
// The public audit form saves a gw_inquiries row with the anon key, then calls
// this with no body. It picks up recent rows that haven't been answered yet and,
// for each one:
//   1) claims it by stamping acked_at (only if still empty), so a row is never
//      emailed twice, however often or by whom this is called;
//   2) emails the studio the lead (reply goes straight to the prospect);
//   3) emails the prospect a fixed "we got your request" note. Nothing the
//      visitor typed goes into that email, so the form can't be used to send
//      someone else a message, and one address gets at most one per day.
// A failed studio alert clears the claim, so the next call retries it.
// Every claimed row counts toward RL_INQUIRY_DAY (default 40) per day: a bot
// filling the form can't turn it into an email flood (rows are still saved).
//
// Deploy with Verify JWT OFF (the form has no session). Secrets: RESEND_API_KEY
// (already set), optional STUDIO_NOTIFY_EMAIL, INVITE_FROM, ALLOWED_ORIGINS.
// ============================================================

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const RESEND_KEY = Deno.env.get("RESEND_API_KEY") ?? "";
const FROM = Deno.env.get("INVITE_FROM") ?? "Lost Pines Creative <noreply@lostpinescreative.com>";
const STUDIO = Deno.env.get("STUDIO_NOTIFY_EMAIL") ?? "ddesmit@lostpinescreative.com";
const MAX_DAY = Number(Deno.env.get("RL_INQUIRY_DAY") ?? "40");
const WINDOW_MIN = 30; // only rows this fresh are picked up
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

function studioHtml(r: Row): string {
  const rows = [["Name", r.name], ["Email", r.email], ["Phone", r.phone], ["Business", r.business_name]]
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

async function rows<T>(url: string): Promise<T[]> {
  const r = await fetchT(url, { headers: svc });
  if (!r.ok) throw new Error(`rest ${r.status}`);
  const d = await r.json();
  return Array.isArray(d) ? d : [];
}
async function count(filter: string): Promise<number> {
  const r = await fetchT(`${REST}/gw_inquiries?select=id&${filter}`, { headers: { ...svc, Prefer: "count=exact", Range: "0-0" } });
  if (!r.ok) throw new Error(`count ${r.status}`); // fail closed: no email if we can't count
  return Number((r.headers.get("content-range") ?? "*/0").split("/")[1] || "0") || 0;
}
async function setAcked(id: string, value: string | null, onlyIfNull: boolean): Promise<boolean> {
  const r = await fetchT(`${REST}/gw_inquiries?id=eq.${id}${onlyIfNull ? "&acked_at=is.null" : ""}&select=id`, {
    method: "PATCH", headers: { ...svc, Prefer: "return=representation" }, body: JSON.stringify({ acked_at: value }),
  });
  if (!r.ok) throw new Error(`claim ${r.status}`);
  return ((await r.json()) as unknown[]).length > 0;
}
// false on any failure, thrown (network, timeout) or not, so the caller can release its claim.
async function sendMail(to: string, subject: string, html: string, replyTo: string): Promise<boolean> {
  try {
    const r = await fetchT("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM, to: [to], reply_to: [replyTo], subject, html }),
    });
    if (!r.ok) console.error("resend failed", r.status);
    return r.ok;
  } catch (e) {
    console.error("resend error", String(e));
    return false;
  }
}

Deno.serve(async (req) => {
  const c = cors(req.headers.get("origin"));
  if (!c) return json({ error: "origin not allowed" }, 403);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: c });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405, c);
  if (!RESEND_KEY) return json({ error: "email not configured" }, 500, c);

  try {
    const since = encodeURIComponent(new Date(Date.now() - WINDOW_MIN * 60_000).toISOString());
    const dayAgo = encodeURIComponent(new Date(Date.now() - 86_400_000).toISOString());
    const pending = await rows<Row>(`${REST}/gw_inquiries?select=id,name,email,phone,business_name,message` +
      `&kind=eq.audit&acked_at=is.null&created_at=gte.${since}&order=created_at.asc&limit=5`);
    for (const r of pending) {
      if (await count(`acked_at=gte.${dayAgo}`) >= MAX_DAY) break;
      // Has this address already had its reply today? (checked before our own claim)
      // Exact, case-insensitive compare in code: no LIKE pattern, so _ % * in addresses are literal.
      // At most MAX_DAY rows are acknowledged a day, so this list stays small.
      const addr = String(r.email).trim().toLowerCase();
      const today = await rows<{ email: string }>(`${REST}/gw_inquiries?select=email&acked_at=gte.${dayAgo}&limit=${MAX_DAY + 5}`);
      const repeat = today.some((t) => String(t.email).trim().toLowerCase() === addr);
      if (!(await setAcked(r.id, new Date().toISOString(), true))) continue; // another call has it

      // Only a failed studio alert releases the claim; a retry would re-send the alert otherwise.
      if (!(await sendMail(STUDIO, `Audit request — ${r.business_name || r.name}`.slice(0, 150), studioHtml(r), r.email))) {
        await setAcked(r.id, null, false).catch(() => {});
        continue;
      }
      if (!repeat) await sendMail(r.email, "We got your audit request — Lost Pines Creative", PROSPECT_HTML, STUDIO);
    }
    return json({ ok: true }, 200, c); // say nothing about what was sent: the caller is anonymous
  } catch (e) {
    console.error("inquiry-ack error", String(e));
    return json({ ok: false }, 503, c);
  }
});
