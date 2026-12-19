/* ============================================================
 * Lost Pines Creative — Command Center (owner-only)
 * One front door for every studio surface: cross-domain executive summary,
 * deep links into each console, and the company asset register (merged from
 * the old /ops page). Email+password auth, gated on dd_is_admin. Shares the
 * DeSmit/Groundwork/onboarding Supabase project — sign in here and you're
 * signed in everywhere on this origin.
 * ============================================================ */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { initAuth, isRecovering } from "/portal-auth.js";
import { jobMoney, money as usd } from "/admin/jobs/jobs-lib.js";
import { fetchAll } from "/admin/trading-post/tp-lib.js";

const CFG = window.LPC_CONFIG || {};
const CONFIGURED = CFG.SUPABASE_URL && CFG.SUPABASE_URL.indexOf("REPLACE_ME") === -1;
const sb = CONFIGURED ? createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY) : null;
const REDIRECT = CFG.REDIRECT || (location.origin + location.pathname);
const $ = (id) => document.getElementById(id);

const CAT_ORDER = ["product", "domain", "service", "app_store", "analytics", "account", "repo", "other"];
const CAT_LABEL = { product: "Products & apps", domain: "Domains", service: "Services & infrastructure", app_store: "App stores & commerce", analytics: "Analytics", account: "Accounts", repo: "Repositories", other: "Other" };
const CADENCE_SUFFIX = { monthly: "/mo", yearly: "/yr", one_time: " once", usage: " usage", free: "", none: "" };

let user = null, channel = null, editingId = null, assets = [];

function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function money(n) { return n == null || n === "" ? "" : "$" + Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 }); }
function showView(id) { document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === id)); window.scrollTo({ top: 0 }); }
function toast(msg, kind) { const el = $("toast"); if (!el) return; el.textContent = msg; el.className = "toast show" + (kind ? " " + kind : ""); clearTimeout(toast._t); toast._t = setTimeout(() => (el.className = "toast"), 3000); }
function fmtDate(d) { if (!d) return ""; return new Date(d + "T00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); }
function daysUntil(d) { if (!d) return Infinity; return Math.round((new Date(d + "T00:00") - Date.now()) / 86400000); }

/* ---------- boot ---------- */
if (!CONFIGURED) {
  showView("view-auth"); $("auth-error").textContent = "Not connected.";
  $("auth-form").querySelectorAll("input,button").forEach((el) => (el.disabled = true));
} else {
  initAuth(sb, REDIRECT);
  sb.auth.getSession().then(({ data }) => routeSession(data.session));
  sb.auth.onAuthStateChange((_e, s) => { setTimeout(() => routeSession(s), 0); });
}

async function routeSession(session) {
  if (isRecovering()) return;
  if (!session || !session.user) { user = null; $("signout").style.display = "none"; $("who").textContent = ""; teardown(); showView("view-auth"); return; }
  if (user && user.id === session.user.id) return;
  user = session.user; $("who").textContent = user.email; $("signout").style.display = "";
  const { data: me } = await sb.from("dd_profiles").select("is_admin").eq("id", user.id).single();
  if (!me || !me.is_admin) { showView("view-denied"); return; }
  enterDash();
}
$("signout").addEventListener("click", () => sb.auth.signOut());
$("denied-out").addEventListener("click", () => sb.auth.signOut());

/* ---------- dashboard ---------- */
async function enterDash() {
  showView("view-dash");
  const first = (user.email || "").split("@")[0];
  $("greeting").textContent = first ? "Signed in as " + user.email : "";
  await Promise.all([loadSummary(), load(), loadRequests(), loadJobsKpi()]);
  subscribe();
}

/* ---------- executive summary (cross-domain counts) ---------- */
async function cnt(table, apply) {
  let q = sb.from(table).select("id", { count: "exact", head: true });
  if (apply) q = apply(q);
  const { count, error } = await q;
  return error ? 0 : (count || 0);
}

async function loadSummary() {
  const dayAgo = new Date(Date.now() - 86400000).toISOString();
  const [tpPending, tpIdeas, tpFlagged, tpAlerts, gwActive, gwOnb, gwMsgs, gwLeads, onbPipe, onbSubmit] = await Promise.all([
    cnt("tp_designs", (q) => q.eq("review", "pending").neq("compliance", "block")),
    cnt("tp_concepts", (q) => q.eq("review", "pending")),
    cnt("tp_designs", (q) => q.eq("review", "pending").eq("compliance", "flag")),
    cnt("tp_agent_runs", (q) => q.in("status", ["failed", "capped"]).gte("started_at", dayAgo)),
    cnt("gw_clients", (q) => q.eq("status", "active")),
    cnt("gw_clients", (q) => q.eq("status", "onboarding")),
    cnt("gw_messages", (q) => q.eq("status", "new")),
    cnt("gw_inquiries", (q) => q.eq("status", "new")),
    cnt("onb_intakes", (q) => q.in("status", ["submitted", "in_review"])),
    cnt("onb_intakes", (q) => q.eq("status", "submitted")),
  ]);

  setKpi("tp", tpPending + tpIdeas, "to review",
    [part(tpIdeas, "idea" + (tpIdeas === 1 ? "" : "s")), part(tpFlagged, "flagged"),
     part(tpAlerts, "crew alert" + (tpAlerts === 1 ? "" : "s"))]);
  const gwInbox = gwMsgs + gwLeads;
  setKpi("gw", gwActive, "active client" + (gwActive === 1 ? "" : "s"),
    [part(gwOnb, "onboarding"), part(gwInbox, "in inbox")]);
  setKpi("onb", onbPipe, "in pipeline",
    [part(onbSubmit, "submitted"), part(onbPipe - onbSubmit, "in review")]);
  // Ops tile is filled by renderStats() once assets load.
}

function part(n, label) { return { n, label }; }
function setKpi(key, big, bigLabel, subs) {
  $("k-" + key).textContent = big;
  $("k-" + key).nextElementSibling.innerHTML =
    (bigLabel ? '<span style="color:var(--text-dim)">' + esc(bigLabel) + "</span>" : "") +
    subs.filter((s) => s.n > 0).map((s) => ' · <span class="hot">' + s.n + "</span> " + esc(s.label)).join("");
}

/* ---------- jobs tile: open jobs + profit this year ---------- */
async function loadJobsKpi() {
  const y = new Date().getFullYear();
  const [open, led] = await Promise.all([
    cnt("lpc_jobs", (q) => q.in("status", ["new", "quoted", "approved"])),
    fetchAll((a, b) => sb.from("lpc_ledger").select("id,kind,amount").gte("on_date", y + "-01-01").lte("on_date", y + "-12-31").order("id").range(a, b)),
  ]);
  if (led.error) return;
  $("k-jobs").textContent = String(open ?? "—");
  $("k-jobs").nextElementSibling.innerHTML = '<span style="color:var(--text-dim)">open · ' + esc(usd(jobMoney(led.data).profit)) + " profit " + y + "</span>";
}

/* ---------- assets (merged from Ops) ---------- */
async function load() {
  const { data, error } = await sb.from("lpc_assets").select("*").order("category").order("sort").order("name");
  if (error) { $("asset-groups").innerHTML = '<div class="empty">Couldn\'t load assets.</div>'; return; }
  assets = data || [];
  renderStats(); renderGroups();
}

function renderStats() {
  let monthly = 0;
  for (const a of assets) {
    if (a.cost == null || a.status === "cancelled") continue;
    if (a.cadence === "monthly") monthly += Number(a.cost);
    else if (a.cadence === "yearly") monthly += Number(a.cost) / 12;
  }
  const soon = assets.filter((a) => a.status !== "cancelled" && a.renews_at && daysUntil(a.renews_at) <= 30).length;
  $("st-monthly").textContent = "$" + monthly.toFixed(0);
  $("st-yearly").textContent = "$" + (monthly * 12).toFixed(0);
  $("st-soon").textContent = String(soon);
  // mirror into the executive summary Ops tile
  $("k-ops").textContent = "$" + monthly.toFixed(0);
  $("k-ops").nextElementSibling.innerHTML =
    '<span style="color:var(--text-dim)">/mo est.</span>' +
    (soon > 0 ? ' · <span class="hot">' + soon + "</span> renew &le; 30d" : "");
}

function renderGroups() {
  const box = $("asset-groups");
  if (!assets.length) { box.innerHTML = '<div class="empty">No assets yet. Click <b>Add asset</b>.</div>'; return; }
  let html = "";
  for (const cat of CAT_ORDER) {
    const rows = assets.filter((a) => a.category === cat);
    if (!rows.length) continue;
    html += '<div class="cat-head">' + CAT_LABEL[cat] + "</div>";
    html += rows.map(assetRow).join("");
  }
  box.innerHTML = html;
  box.querySelectorAll("[data-edit]").forEach((el) => el.addEventListener("click", () => openEdit(el.dataset.edit)));
  box.querySelectorAll("[data-renew]").forEach((b) => b.addEventListener("click", async (e) => { e.stopPropagation(); await renew(b.dataset.renew); }));
}

function assetRow(a) {
  const d = daysUntil(a.renews_at);
  const soon = a.renews_at && d <= 30 && a.status !== "cancelled";
  const costTxt = a.cadence === "free" ? "free" : (a.cost != null ? money(a.cost) + (CADENCE_SUFFIX[a.cadence] || "") : (a.cadence === "usage" ? "usage" : "—"));
  return '<div class="asset ' + (soon ? "soon" : "") + '" data-edit="' + a.id + '" style="cursor:pointer">' +
    '<div class="a-main"><b>' + esc(a.name) + "</b>" +
    '<div class="a-sub">' + esc(a.provider || "") + (a.status !== "active" ? " · " + esc(a.status) : "") +
    (a.url ? ' · <a href="' + esc(a.url) + '" target="_blank" rel="noopener" onclick="event.stopPropagation()">open</a>' : "") + "</div></div>" +
    '<div class="a-cost">' + costTxt + "</div>" +
    '<div class="a-renew ' + (soon ? "soon" : "") + '">' + (a.renews_at ? "renews " + fmtDate(a.renews_at) + (d < 0 ? " (overdue)" : d <= 30 ? " (" + d + "d)" : "") : "") + "</div>" +
    (a.renews_at && (a.cadence === "monthly" || a.cadence === "yearly")
      ? '<div class="a-actions"><button class="btn btn-ghost btn-sm" data-renew="' + a.id + '" title="Mark renewed">✓ renewed</button></div>' : "") +
    "</div>";
}

async function renew(id) {
  const a = assets.find((x) => x.id === id); if (!a || !a.renews_at) return;
  const dt = new Date(a.renews_at + "T00:00");
  if (a.cadence === "yearly") dt.setFullYear(dt.getFullYear() + 1);
  else dt.setMonth(dt.getMonth() + 1);
  const next = dt.toISOString().slice(0, 10);
  const { error } = await sb.from("lpc_assets").update({ renews_at: next }).eq("id", id);
  if (error) { toast(error.message, "err"); return; }
  toast("Renewal advanced to " + fmtDate(next), "ok"); load();
}

/* ---------- add / edit ---------- */
$("add-asset").addEventListener("click", () => openEdit(null));
$("edit-cancel").addEventListener("click", () => $("edit-modal").classList.remove("show"));
$("edit-modal").addEventListener("click", (e) => { if (e.target === $("edit-modal")) $("edit-modal").classList.remove("show"); });

function openEdit(id) {
  editingId = id;
  const a = id ? assets.find((x) => x.id === id) : {};
  $("edit-title").textContent = id ? "Edit asset" : "Add asset";
  $("e-name").value = a.name || ""; $("e-provider").value = a.provider || "";
  $("e-category").value = a.category || "service"; $("e-status").value = a.status || "active";
  $("e-cost").value = a.cost != null ? a.cost : ""; $("e-cadence").value = a.cadence || "monthly";
  $("e-renews").value = a.renews_at || ""; $("e-url").value = a.url || ""; $("e-notes").value = a.notes || "";
  $("edit-error").textContent = "";
  $("edit-delete").style.display = id ? "" : "none";
  $("edit-modal").classList.add("show");
}

$("edit-save").addEventListener("click", async () => {
  const name = $("e-name").value.trim();
  if (!name) { $("edit-error").textContent = "Name is required."; return; }
  const btn = $("edit-save"); btn.disabled = true; $("edit-error").textContent = "";
  const payload = {
    name, provider: $("e-provider").value.trim() || null, category: $("e-category").value,
    status: $("e-status").value, cost: $("e-cost").value === "" ? null : Number($("e-cost").value),
    cadence: $("e-cadence").value, renews_at: $("e-renews").value || null,
    url: $("e-url").value.trim() || null, notes: $("e-notes").value.trim() || null,
  };
  const res = editingId
    ? await sb.from("lpc_assets").update(payload).eq("id", editingId)
    : await sb.from("lpc_assets").insert(payload);
  btn.disabled = false;
  if (res.error) { $("edit-error").textContent = res.error.message; return; }
  $("edit-modal").classList.remove("show"); toast("Saved.", "ok"); load();
});

$("edit-delete").addEventListener("click", async () => {
  if (!editingId) return;
  if (!confirm("Delete this asset?")) return;
  const { error } = await sb.from("lpc_assets").delete().eq("id", editingId);
  if (error) { $("edit-error").textContent = error.message; return; }
  $("edit-modal").classList.remove("show"); toast("Deleted.", "ok"); load();
});

/* ---------- realtime ---------- */
function subscribe() {
  if (channel) return;
  channel = sb.channel("lpc-hub")
    .on("postgres_changes", { event: "*", schema: "public", table: "lpc_assets" }, load)
    .on("postgres_changes", { event: "*", schema: "public", table: "tp_concepts" }, loadSummary)
    .on("postgres_changes", { event: "*", schema: "public", table: "tp_designs" }, loadSummary)
    .on("postgres_changes", { event: "*", schema: "public", table: "gw_messages" }, loadSummary)
    .on("postgres_changes", { event: "*", schema: "public", table: "onb_intakes" }, loadSummary)
    .subscribe();
}
function teardown() { if (channel) { sb.removeChannel(channel); channel = null; } }

/* ---------- service requests (lpc_requests, both brands) ---------- */
const REQ_BRAND = { groundwork: "Groundwork", desmit: "DeSmit Designs" };
const REQ_KIND = { new_service: "New service", change: "Change", support: "Support", other: "Other" };
const REQ_STATUS = { new: "New", in_progress: "In progress", done: "Done", declined: "Declined" };
async function loadRequests() {
  const box = $("req-list");
  const { data, error } = await sb.from("lpc_requests")
    .select("id,user_id,requester_email,service,kind,body,status,created_at,client:gw_clients(business_name)")
    .in("status", ["new", "in_progress"]).order("created_at", { ascending: false }).limit(50);
  if (error) { box.innerHTML = '<div class="subtle">Couldn\'t load requests: ' + esc(error.message) + "</div>"; return; }
  if (!data.length) { box.innerHTML = '<div class="subtle">No open requests.</div>'; return; }
  const ids = [...new Set(data.map((r) => r.user_id).filter(Boolean))];
  const { data: profs } = await sb.from("dd_profiles").select("id,email,full_name").in("id", ids);
  const who = Object.fromEntries((profs || []).map((p) => [p.id, p.full_name ? p.full_name + " · " + p.email : p.email]));
  box.innerHTML = data.map((r) =>
    '<div class="asset"><div class="a-main"><b>' + esc(REQ_KIND[r.kind] || r.kind) + " · " + esc(REQ_BRAND[r.service] || r.service) +
    (r.client && r.client.business_name ? " · " + esc(r.client.business_name) : "") + "</b>" +
    '<div class="a-sub">' + esc(who[r.user_id] || r.requester_email || "customer (account deleted)") + " · " + esc(new Date(r.created_at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })) + "</div>" +
    '<div class="a-sub" style="white-space:pre-wrap;margin-top:4px">' + esc(r.body) + "</div></div>" +
    '<div class="a-actions"><label class="subtle" style="font-size:.75rem" for="rq-' + r.id + '">Status</label> ' +
    '<select id="rq-' + r.id + '" data-req="' + r.id + '">' +
    Object.entries(REQ_STATUS).map(([k, v]) => '<option value="' + k + '"' + (k === r.status ? " selected" : "") + ">" + v + "</option>").join("") +
    "</select></div></div>"
  ).join("");
  box.querySelectorAll("[data-req]").forEach((sel) => sel.addEventListener("change", async () => {
    const { error } = await sb.from("lpc_requests").update({ status: sel.value }).eq("id", sel.dataset.req);
    if (error) { toast(error.message, "err"); return; }
    toast("Request updated.", "ok"); loadRequests();
  }));
}
