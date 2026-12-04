// ============================================================
// Groundwork — gw-invite (Supabase Edge Function)
//
// Groundwork admin "Send portal invite": emails a client's owner a link to set
// a password and open the portal. Supabase Auth sends the email itself (the
// "Invite user" template, through the project's Resend SMTP), so the account
// stays UNCONFIRMED until they click it. That matters: gw_clients links to an
// account by email only once the email is confirmed (DeSmit 008 / 020), so
// nobody else can claim the client by typing the owner's address.
//
//   no account yet               → invite (creates the account, sends "You're invited")
//   unconfirmed account          → delete it, then invite fresh. Never confirm an
//                                  existing unconfirmed account: whoever signed up
//                                  may not be the owner, and confirming it would
//                                  keep THEIR password and hand them the client.
//                                  Only deleted if it is still unconfirmed and owns
//                                  nothing, checked in the same statement (020 §6;
//                                  deleting an auth user cascades to gw_clients /
//                                  dd_projects); otherwise 409 and nothing is sent.
//   confirmed account            → nothing to send; they can already sign in
//
// Deploy with Verify JWT ON. Admins only (dd_profiles.is_admin).
// Injected: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// ============================================================

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const PORTAL_URL = "https://lostpinescreative.com/groundwork/portal/";
const T_EXT = 8000;

const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ??
  "https://lostpinescreative.com,https://www.lostpinescreative.com")
  .split(",").map((s) => s.trim()).filter(Boolean);

const REST = `${SB_URL}/rest/v1`;
const AUTH = `${SB_URL}/auth/v1`;
const svc = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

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
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
const json = (o: unknown, s: number, c: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json", ...c } });

async function rows(url: string): Promise<Array<Record<string, unknown>>> {
  const r = await fetchT(url, { headers: svc });
  if (!r.ok) throw new Error(`rest ${r.status}`);
  const d = await r.json();
  return Array.isArray(d) ? d : [];
}

Deno.serve(async (req) => {
  const c = cors(req.headers.get("origin"));
  if (!c) return json({ error: "origin not allowed" }, 403);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: c });
  if (req.method !== "POST") return json({ error: "method not allowed" }, 405, c);

  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const uRes = await fetchT(`${AUTH}/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } });
    if (!uRes.ok) return json({ error: "not signed in" }, 401, c);
    const callerId = String((await uRes.json())?.id ?? "");
    if (!UUID.test(callerId)) return json({ error: "not signed in" }, 401, c);
    if (!(await rows(`${REST}/dd_profiles?id=eq.${callerId}&is_admin=eq.true&select=id`)).length) {
      return json({ error: "admins only" }, 403, c);
    }

    const body = await req.json().catch(() => null);
    const clientId = String(body?.client_id ?? "");
    if (!UUID.test(clientId)) return json({ error: "client_id required" }, 400, c);
    const [client] = await rows(`${REST}/gw_clients?id=eq.${clientId}&select=owner_id,owner_email`);
    if (!client) return json({ error: "client not found" }, 404, c);
    if (client.owner_id) return json({ ok: true, status: "linked" }, 200, c);
    const email = String(client.owner_email ?? "").trim().toLowerCase();
    if (!EMAIL_RE.test(email)) return json({ error: "this client has no owner email" }, 400, c);

    // Existing account for this address? Asked of auth.users itself (020): the
    // dd_profiles email is the sign-up address and goes stale after an email change.
    const lr = await fetchT(`${REST}/rpc/gw_auth_user_by_email`, {
      method: "POST", headers: svc, body: JSON.stringify({ p_email: email }),
    });
    if (!lr.ok) throw new Error(`lookup ${lr.status}`);
    const [acct] = (await lr.json()) as Array<{ id: string; confirmed: boolean }>;
    if (acct) {
      const id = acct.id;
      if (!UUID.test(id)) throw new Error("lookup returned a bad id");
      if (acct.confirmed) return json({ ok: true, status: "has_account" }, 200, c);
      // Checks and delete in one statement (020 §6): if they confirm meanwhile, nothing is deleted.
      const del = await fetchT(`${REST}/rpc/gw_delete_unconfirmed_user`, {
        method: "POST", headers: svc, body: JSON.stringify({ p_id: id }),
      });
      if (!del.ok) throw new Error(`delete unconfirmed ${del.status}`);
      if (!(await del.json())) {
        return json({ error: "this account just confirmed or already owns records — reload and check it before inviting" }, 409, c);
      }
    }

    const inv = await fetchT(`${AUTH}/invite?redirect_to=${encodeURIComponent(PORTAL_URL)}`, {
      method: "POST", headers: svc, body: JSON.stringify({ email }),
    });
    if (inv.ok) return json({ ok: true, status: "invited" }, 200, c);
    console.error("invite failed", inv.status);
    return json({ error: inv.status === 429 ? "too many emails just now — try again in a minute" : "couldn't send the invite" }, 502, c);
  } catch (e) {
    console.error("gw-invite error", String(e));
    return json({ error: "temporarily unavailable" }, 503, c);
  }
});
