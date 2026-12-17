/* ============================================================
 * Groundwork — admin console
 * Owner-only. Manage clients, their integrations, messages, reports, and
 * reception/voicemail setup; triage assistant leads.
 * ============================================================ */
import {
  sb, CONFIGURED, REDIRECT, CARE_LABEL, STATUS_LABEL, INT_STATUS, MSG_KIND,
  fmtDate, fmtDateTime, escapeHtml, toast, showView,
  loadClientFiles, uploadClientFiles, deleteAttachment, renderAttachments, wireUploader,
  loadClientUpdates, linkify,
} from "../portal/client.js";
import { initAuth, isRecovering } from "/portal-auth.js";

const $ = (id) => document.getElementById(id);
let user = null;
let profiles = {};     // id -> {email, full_name}
let current = null;    // open client row
let currentInts = [];  // integrations for the open client (for reorder)
let editingReportId = null;
let editingUpdateId = null;
const BASE_TITLE = document.title;
// Calls the receptionist logs (a text-back row is our own outgoing text, not news).
const CALL_KINDS = ["lead", "missed_call", "voicemail"];
let newByClient = {};  // client id -> unhandled calls
let bizName = {};      // client id -> business name (for alerts)
let adminChannel = null;

/* ---------- boot ---------- */
if (!CONFIGURED) {
  showView("view-auth");
  $("auth-error").textContent = "Backend not connected.";
  $("auth-form").querySelectorAll("input,button").forEach((el) => (el.disabled = true));
} else {
  initAuth(sb, REDIRECT);
  sb.auth.getSession().then(({ data }) => routeSession(data.session));
  sb.auth.onAuthStateChange((_e, s) => { setTimeout(() => routeSession(s), 0); });
}

async function routeSession(session) {
  if (isRecovering()) return;
  if (!session || !session.user) {
    user = null; $("signout").style.display = "none"; $("who").textContent = ""; showView("view-auth");
    if (adminChannel) { sb.removeChannel(adminChannel); adminChannel = null; }
    document.title = BASE_TITLE; return;
  }
  if (user && user.id === session.user.id) return;
  user = session.user;
  $("who").textContent = user.email;
  const { data: me } = await sb.from("dd_profiles").select("is_admin").eq("id", user.id).single();
  $("signout").style.display = "";
  if (!me || !me.is_admin) { showView("view-denied"); return; }
  enterConsole();
}

/* auth (email + password) wired in /portal-auth.js */
$("signout").addEventListener("click", () => sb.auth.signOut());
$("denied-out").addEventListener("click", () => sb.auth.signOut());

document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("on", x === t));
  $("pane-clients").style.display = t.dataset.tab === "clients" ? "" : "none";
  $("pane-inbox").style.display = t.dataset.tab === "inbox" ? "" : "none";
  $("pane-welcome").style.display = t.dataset.tab === "welcome" ? "" : "none";
  if (t.dataset.tab === "welcome") loadWelcome();
}));

async function enterConsole() {
  showView("view-console");
  await loadProfiles();
  await loadNewCalls();
  await Promise.all([loadClients(), loadInbox()]);
  subscribeAdmin();
}

/* ---------- new calls: count on the Clients tab, a badge per business, the tab title ---------- */
async function loadNewCalls() {
  const { data } = await sb.from("gw_messages").select("client_id").eq("status", "new").in("kind", CALL_KINDS);
  newByClient = {};
  (data || []).forEach((r) => { newByClient[r.client_id] = (newByClient[r.client_id] || 0) + 1; });
  const total = (data || []).length;
  const pill = $("calls-count");
  pill.hidden = !total; pill.textContent = total; pill.setAttribute("aria-label", total + " new calls");
  document.title = (total ? "(" + total + ") " : "") + BASE_TITLE;
  document.querySelectorAll("[data-new-for]").forEach((el) => {
    const n = newByClient[el.dataset.newFor] || 0;
    el.hidden = !n; el.textContent = n + " new";
  });
}

function subscribeAdmin() {
  if (adminChannel) return;
  adminChannel = sb.channel("gw-admin-calls")
    .on("postgres_changes", { event: "*", schema: "public", table: "gw_messages" }, (p) => {
      const m = p.new;
      if (p.eventType === "INSERT" && m && CALL_KINDS.includes(m.kind)) {
        toast("New call" + (bizName[m.client_id] ? " for " + bizName[m.client_id] : "") + ": " +
          (m.from_name || m.from_phone || "blocked number") + ".", "ok");
      }
      loadNewCalls();
      if (current) loadMsgs();
    })
    .subscribe();
}

async function loadProfiles() {
  const { data } = await sb.from("dd_profiles").select("id,email,full_name");
  profiles = {}; (data || []).forEach((p) => (profiles[p.id] = p));
}
const ownerEmail = (id) => (profiles[id] ? profiles[id].email : "unknown");
const clientEmail = (c) => c.owner_email || (c.owner_id ? ownerEmail(c.owner_id) : "—");

/* ---------- clients list ---------- */
async function loadClients() {
  const [{ data, error }, { data: drafts }] = await Promise.all([
    sb.from("gw_clients").select("*").order("created_at", { ascending: false }),
    sb.from("gw_reports").select("client_id").eq("visible", false),
  ]);
  const draftsFor = {}; (drafts || []).forEach((r) => (draftsFor[r.client_id] = (draftsFor[r.client_id] || 0) + 1));
  const list = $("client-list");
  if (error) { list.innerHTML = '<div class="empty">Couldn\'t load clients.</div>'; return; }
  bizName = {}; data.forEach((c) => (bizName[c.id] = c.business_name));
  if (!data.length) { list.innerHTML = '<div class="empty"><p>No clients yet. Click <b>New client</b> to add one.</p></div>'; return; }
  list.innerHTML = '<div class="cards">' + data.map((c) =>
    '<div class="card click" data-id="' + c.id + '"><div class="row"><h3 style="flex:1">' + escapeHtml(c.business_name) + "</h3>" +
    '<span class="badge new" data-new-for="' + c.id + '"' + (newByClient[c.id] ? "" : " hidden") + ">" + (newByClient[c.id] || 0) + " new</span>" +
    (draftsFor[c.id] ? '<span class="badge quoted">' + (draftsFor[c.id] === 1 ? "Report to review" : draftsFor[c.id] + " reports to review") + "</span>" : "") +
    '<span class="badge ' + (c.status === "active" ? "live" : c.status === "paused" ? "paused" : "planned") + '">' + (STATUS_LABEL[c.status] || c.status) + "</span></div>" +
    '<div class="meta">' + escapeHtml(clientEmail(c)) + " · " + (CARE_LABEL[c.care_plan] || CARE_LABEL.none) + "</div></div>"
  ).join("") + "</div>";
  list.querySelectorAll("[data-id]").forEach((el) => el.addEventListener("click", () => openClient(el.dataset.id)));
}

/* ---------- inbox (assistant leads) ---------- */
async function loadInbox() {
  const { data } = await sb.from("gw_inquiries").select("*").eq("status", "new").order("created_at", { ascending: false });
  const badge = $("inbox-count"); badge.style.display = (data && data.length) ? "" : "none"; badge.textContent = (data || []).length;
  const list = $("inbox-list");
  if (!data || !data.length) { list.innerHTML = '<div class="empty">No new website leads.</div>'; return; }
  list.innerHTML = data.map((q) =>
    '<div class="card inq"><div class="row"><h3 style="flex:1">' + escapeHtml(q.name || q.business_name || "Website lead") + "</h3>" +
    '<span class="badge new">' + escapeHtml(q.kind || "lead") + "</span></div>" +
    '<div class="meta">' + escapeHtml(q.email || "") + (q.phone ? " · " + escapeHtml(q.phone) : "") + (q.business_name ? " · " + escapeHtml(q.business_name) : "") + " · " + fmtDate(q.created_at) + "</div>" +
    '<p class="subtle">' + escapeHtml(q.message || "") + "</p>" +
    '<div class="row" style="margin-top:10px"><a class="btn btn-ghost btn-sm" href="mailto:' + escapeHtml(q.email || "") + '">Reply</a>' +
    '<button class="btn btn-ghost btn-sm" data-handled="' + q.id + '">Mark handled</button></div></div>'
  ).join("");
  list.querySelectorAll("[data-handled]").forEach((b) => b.addEventListener("click", async () => {
    await sb.from("gw_inquiries").update({ status: "handled" }).eq("id", b.dataset.handled);
    toast("Marked handled.", "ok"); loadInbox();
  }));
}

/* ---------- welcome note (014: lpc_studio_settings) ---------- */
const WN = { "wn-email": "contact_email", "wn-phone": "contact_phone", "wn-sign": "sign_off",
  "wn-gw": "welcome_groundwork", "wn-dd": "welcome_desmit" };
async function loadWelcome() {
  $("wn-error").textContent = "";
  const { data, error } = await sb.from("lpc_studio_settings").select("key,value");
  if (error) { $("wn-error").textContent = "Couldn't load — has 014_lpc_welcome.sql been run?"; return; }
  const v = Object.fromEntries((data || []).map((r) => [r.key, r.value || ""]));
  Object.entries(WN).forEach(([id, key]) => ($(id).value = v[key] || ""));
}
$("wn-save").addEventListener("click", async () => {
  const btn = $("wn-save"); btn.disabled = true; $("wn-error").textContent = "";
  const rows = Object.entries(WN).map(([id, key]) => ({ key, value: $(id).value.trim() || null, updated_at: new Date().toISOString() }));
  const { error } = await sb.from("lpc_studio_settings").upsert(rows, { onConflict: "key" });
  btn.disabled = false;
  if (error) { $("wn-error").textContent = error.message; return; }
  toast("Welcome note saved. New clients get this version.", "ok");
});

/* ---------- new client ---------- */
$("new-client").addEventListener("click", () => {
  ["n-email", "n-biz"].forEach((k) => ($(k).value = "")); $("n-plan").value = "none"; $("new-error").textContent = ""; $("n-invite").checked = true;
  $("new-modal").classList.add("show");
});
$("new-cancel").addEventListener("click", () => $("new-modal").classList.remove("show"));
$("new-modal").addEventListener("click", (e) => { if (e.target === $("new-modal")) $("new-modal").classList.remove("show"); });
$("new-save").addEventListener("click", async () => {
  const email = $("n-email").value.trim().toLowerCase(), biz = $("n-biz").value.trim();
  if (!email || !biz) { $("new-error").textContent = "Owner email and business name are required."; return; }
  const btn = $("new-save"); btn.disabled = true;
  // The database links owner_id from auth.users: now if a CONFIRMED account holds this email
  // (020), otherwise when one confirms (DeSmit 008).
  const { data: made, error } = await sb.from("gw_clients").insert({ owner_id: null, owner_email: email, business_name: biz, contact_email: email, care_plan: $("n-plan").value, status: "onboarding" }).select("id").single();
  btn.disabled = false;
  if (error) { $("new-error").textContent = error.message; return; }
  $("new-modal").classList.remove("show"); loadClients();
  // gw-invite decides from the saved row: a profile can belong to an unconfirmed sign-up,
  // which the database won't link; gw-invite replaces it with a fresh invite.
  if ($("n-invite").checked) sendInvite(made.id, "Client created. ");
  else toast("Client created.", "ok");
});

/* ---------- portal invite (gw-invite: Supabase sends it, account stays unconfirmed until they click) ---------- */
const INVITE_MSG = {
  invited: "Invite sent.",
  has_account: "They already have an account; they can sign in now.",
  linked: "They're already linked to this client.",
};
async function sendInvite(clientId, prefix = "") {
  const { data, error } = await sb.functions.invoke("gw-invite", { body: { client_id: clientId } });
  if (error || !data || !data.ok) {
    let msg = "Couldn't send the invite.";
    try { msg = (await error.context.json()).error || msg; } catch { /* keep the default */ }
    toast(prefix + msg, "err"); return;
  }
  toast(prefix + (INVITE_MSG[data.status] || "Done."), "ok");
}
$("cd-invite").addEventListener("click", async () => {
  if (!current) return;
  const b = $("cd-invite"); b.disabled = true;
  await sendInvite(current.id);
  b.disabled = false;
});

/* ---------- client detail ---------- */
$("back-list").addEventListener("click", () => { current = null; showView("view-console"); loadClients(); });

async function openClient(id) {
  const { data: c, error } = await sb.from("gw_clients").select("*").eq("id", id).single();
  if (error || !c) { toast("Couldn't open client.", "err"); return; }
  current = c;
  showView("view-client");
  $("cd-title").textContent = c.business_name;
  $("cd-owner").textContent = clientEmail(c) + (c.owner_id ? "" : " · pending first sign-in");
  $("cd-invite").hidden = !!c.owner_id;
  $("cd-biz").value = c.business_name || ""; $("cd-email").value = c.contact_email || "";
  $("cd-plan").value = c.care_plan || "none"; $("cd-status").value = c.status || "onboarding";
  $("cd-phone").value = c.phone || ""; $("cd-error").textContent = "";
  $("cd-total").value = c.project_total ?? ""; $("cd-paid").value = c.paid_to_date ?? "";
  // Billing state is mirrored from the onboarding intake by the Stripe webhook.
  const bill = $("cd-billing");
  if (bill) {
    bill.textContent = c.pay_status
      ? "Billing: " + c.pay_status + (c.stripe_subscription_id ? " · care subscription active" : "") + (c.intake_id ? " · linked to onboarding brief" : "")
      : (c.intake_id ? "Billing: awaiting first payment (linked to onboarding brief)" : "Billing: not linked to an onboarding brief");
  }
  editingReportId = null; editingUpdateId = null;
  $("rep-cancel").style.display = "none"; $("rep-add").textContent = "Add report";
  await Promise.all([loadInts(), loadMsgs(), loadReps(), loadSet(), loadUpdates(), loadFiles(), loadDevs(), loadAppts()]);
}

/* ---------- activity timeline (studio posts; edit/delete) ---------- */
async function loadUpdates() {
  const list = await loadClientUpdates(current.id);
  const box = $("cd-updates");
  if (!list.length) { box.innerHTML = '<li class="inline-note" style="border:none">No updates yet.</li>'; return; }
  box.innerHTML = list.map((u) => {
    const internal = !u.client_visible;
    if (u.id === editingUpdateId) {
      return '<li class="' + (internal ? "u-internal" : "") + '"><div class="u-when">' + fmtDateTime(u.created_at) + "</div>" +
        '<input class="up-edit" id="up-edit-body" value="' + escapeHtml(u.body) + '" style="margin-top:4px">' +
        '<label style="display:flex;align-items:center;gap:6px;font-size:.78rem;color:var(--text-muted);margin:6px 0"><input type="checkbox" id="up-edit-internal"' + (internal ? " checked" : "") + ' style="width:auto"> Internal</label>' +
        '<div style="display:flex;gap:8px;justify-content:flex-end"><button class="btn btn-ghost btn-sm" data-uc>Cancel</button><button class="btn btn-primary btn-sm" data-us="' + u.id + '">Save</button></div></li>';
    }
    return '<li class="' + (internal ? "u-internal" : "") + '"><div class="u-when">' + fmtDateTime(u.created_at) +
      (internal ? '<span class="u-tag">internal</span>' : "") +
      '<span class="u-acts"><button data-ue="' + u.id + '">Edit</button><button data-ud="' + u.id + '">Delete</button></span>' +
      '</div><div class="u-body">' + linkify(u.body) + "</div></li>";
  }).join("");
  box.querySelectorAll("[data-ue]").forEach((b) => b.addEventListener("click", () => { editingUpdateId = b.dataset.ue; loadUpdates(); }));
  box.querySelectorAll("[data-uc]").forEach((b) => b.addEventListener("click", () => { editingUpdateId = null; loadUpdates(); }));
  box.querySelectorAll("[data-us]").forEach((b) => b.addEventListener("click", () => saveUpdate(b.dataset.us)));
  box.querySelectorAll("[data-ud]").forEach((b) => b.addEventListener("click", () => deleteUpdate(b.dataset.ud)));
}
$("upd-add").addEventListener("click", async () => {
  if (!current) return;
  const body = $("upd-body").value.trim(); if (!body) return;
  const btn = $("upd-add"); btn.disabled = true;
  const { error } = await sb.from("gw_updates").insert({
    client_id: current.id, author_id: user.id, body, client_visible: !$("upd-internal").checked,
  });
  btn.disabled = false;
  if (error) { toast(error.message, "err"); return; }
  $("upd-body").value = ""; $("upd-internal").checked = false;
  toast("Update posted.", "ok"); loadUpdates();
});
async function saveUpdate(id) {
  const body = $("up-edit-body").value.trim();
  if (!body) { toast("Update can't be empty.", "err"); return; }
  const internal = $("up-edit-internal").checked;
  editingUpdateId = null;
  const { error } = await sb.from("gw_updates").update({ body, client_visible: !internal }).eq("id", id);
  if (error) toast(error.message, "err"); else toast("Update saved.", "ok");
  loadUpdates();
}
async function deleteUpdate(id) {
  if (!confirm("Delete this update?")) return;
  const { error } = await sb.from("gw_updates").delete().eq("id", id);
  if (error) { toast(error.message, "err"); return; }
  toast("Update deleted.", "ok"); loadUpdates();
}

/* ---------- files ---------- */
async function loadFiles() {
  const files = await loadClientFiles(current.id);
  renderAttachments($("cd-files"), files, {
    canDelete: () => true, showInternal: true,
    onDelete: async (fid) => {
      const f = files.find((x) => x.id === fid);
      if (!f || !confirm("Remove " + (f.filename || "this file") + "?")) return;
      const { ok } = await deleteAttachment(f);
      if (!ok) { toast("Couldn't remove that file.", "err"); return; }
      toast("File removed.", "ok"); loadFiles();
    },
  });
}
wireUploader(document.getElementById("cd-uploader"), document.getElementById("cd-file-input"), async (files) => {
  if (!current) return;
  const zone = $("cd-uploader");
  const clientVisible = !$("cd-file-internal").checked;
  zone.style.pointerEvents = "none"; zone.style.opacity = ".6";
  const n = await uploadClientFiles(current.id, files, { clientVisible });
  zone.style.pointerEvents = ""; zone.style.opacity = "";
  if (n) toast(n === 1 ? "File added." : n + " files added.", "ok");
  loadFiles();
});

$("cd-save").addEventListener("click", async () => {
  // Blank = not shown to the owner; otherwise a non-negative dollar amount.
  const money = (id) => { const v = $(id).value.trim(); if (v === "") return null; const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : NaN; };
  const total = money("cd-total"), paid = money("cd-paid");
  if (Number.isNaN(total) || Number.isNaN(paid)) { $("cd-error").textContent = "Project total and paid so far must be dollar amounts (or blank)."; return; }
  const btn = $("cd-save"); btn.disabled = true; $("cd-error").textContent = "";
  const patch = { business_name: $("cd-biz").value.trim(), contact_email: $("cd-email").value.trim() || null,
    care_plan: $("cd-plan").value, status: $("cd-status").value, phone: $("cd-phone").value.trim() || null,
    project_total: total, paid_to_date: paid };
  const { error } = await sb.from("gw_clients").update(patch).eq("id", current.id);
  btn.disabled = false;
  if (error) { $("cd-error").textContent = error.message; return; }
  toast("Saved.", "ok"); $("cd-title").textContent = patch.business_name; loadClients();
});

$("client-delete").addEventListener("click", async () => {
  if (!current) return;
  if (!confirm("Delete this client and all its data? This can't be undone.")) return;
  const { error } = await sb.from("gw_clients").delete().eq("id", current.id);
  if (error) { toast(error.message, "err"); return; }
  toast("Client deleted.", "ok"); current = null; showView("view-console"); loadClients();
});

/* integrations */
async function loadInts() {
  const { data } = await sb.from("gw_integrations").select("*").eq("client_id", current.id).order("sort").order("label");
  currentInts = data || [];
  const box = $("cd-ints");
  if (!currentInts.length) { box.innerHTML = '<div class="inline-note">No integrations yet.</div>'; return; }
  const last = currentInts.length - 1;
  box.innerHTML = currentInts.map((i, idx) =>
    '<div class="row-line" style="padding:6px 0;border-bottom:1px solid var(--border)"><b style="flex:1;min-width:120px">' + escapeHtml(i.label) + "</b>" +
    '<button class="int-move" data-iu="' + i.id + '"' + (idx === 0 ? " disabled" : "") + ' title="Move up">▲</button>' +
    '<button class="int-move" data-idn="' + i.id + '"' + (idx === last ? " disabled" : "") + ' title="Move down">▼</button>' +
    '<select data-st="' + i.id + '">' + ["planned","in_progress","live","paused"].map((s) => '<option value="' + s + '"' + (s === i.status ? " selected" : "") + ">" + INT_STATUS[s] + "</option>").join("") + "</select>" +
    (i.url ? '<a href="' + escapeHtml(i.url) + '" target="_blank" rel="noopener">open</a>' : "") +
    '<button class="btn btn-ghost btn-sm" data-edit-int="' + i.id + '">Edit</button>' +
    '<button class="btn btn-danger btn-sm" data-del-int="' + i.id + '" aria-label="Delete ' + escapeHtml(i.label) + '">✕</button></div>' +
    (i.notes ? '<div class="inline-note" style="margin:-2px 0 6px">' + escapeHtml(i.notes) + "</div>" : "")
  ).join("");
  box.querySelectorAll("[data-edit-int]").forEach((b) => b.addEventListener("click", () => editInt(b.dataset.editInt)));
  box.querySelectorAll("[data-st]").forEach((sel) => sel.addEventListener("change", async () => {
    await sb.from("gw_integrations").update({ status: sel.value }).eq("id", sel.dataset.st); toast("Updated.", "ok");
  }));
  box.querySelectorAll("[data-del-int]").forEach((b) => b.addEventListener("click", async () => {
    const i = currentInts.find((x) => x.id === b.dataset.delInt);
    if (!confirm("Remove “" + (i ? i.label : "this item") + "” from the client's system list?")) return;
    await sb.from("gw_integrations").delete().eq("id", b.dataset.delInt); loadInts();
  }));
  box.querySelectorAll("[data-iu]").forEach((b) => b.addEventListener("click", () => moveInt(b.dataset.iu, -1)));
  box.querySelectorAll("[data-idn]").forEach((b) => b.addEventListener("click", () => moveInt(b.dataset.idn, 1)));
}

/* What the client sees in "Your system": label, the link "Open" goes to
   (a dashboard, the Snipcart admin, tel:+1… for the receptionist line), and a
   one-line note shown under it. */
const SAFE_LINK = /^(https:\/\/|tel:\+?[0-9]|mailto:)/i;
function editInt(id) {
  const i = currentInts.find((x) => x.id === id);
  const row = document.querySelector('[data-edit-int="' + id + '"]')?.closest(".row-line");
  if (!i || !row) return;
  row.outerHTML =
    '<div class="int-edit" style="display:grid;gap:6px;padding:8px 0;border-bottom:1px solid var(--border)">' +
    '<input type="text" id="ie-label" aria-label="Name" value="' + escapeHtml(i.label || "") + '">' +
    '<input type="url" id="ie-url" aria-label="Link" placeholder="https://… or tel:+1…  (blank = no Open button)" value="' + escapeHtml(i.url || "") + '">' +
    '<input type="text" id="ie-notes" aria-label="Note for the client" placeholder="Note the client sees (optional)" value="' + escapeHtml(i.notes || "") + '">' +
    '<div class="row-line" style="gap:6px"><button class="btn btn-primary btn-sm" id="ie-save">Save</button>' +
    '<button class="btn btn-ghost btn-sm" id="ie-cancel">Cancel</button></div></div>';
  $("ie-cancel").addEventListener("click", loadInts);
  $("ie-save").addEventListener("click", async () => {
    const label = $("ie-label").value.trim();
    const url = $("ie-url").value.trim();
    if (!label) { toast("Give it a name.", "err"); return; }
    if (url && !SAFE_LINK.test(url)) { toast("Links must start with https://, tel: or mailto:.", "err"); return; }
    const { error } = await sb.from("gw_integrations")
      .update({ label, url: url || null, notes: $("ie-notes").value.trim() || null }).eq("id", id);
    if (error) { toast(error.message, "err"); return; }
    toast("Saved.", "ok"); loadInts();
  });
  $("ie-label").focus();
}

async function moveInt(id, delta) {
  const i = currentInts.findIndex((x) => x.id === id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= currentInts.length) return;
  const arr = currentInts.slice();
  [arr[i], arr[j]] = [arr[j], arr[i]];
  currentInts = arr;
  const results = await Promise.all(arr.map((x, idx) =>
    x.sort === idx ? Promise.resolve({}) : sb.from("gw_integrations").update({ sort: idx }).eq("id", x.id)));
  if (results.some((r) => r && r.error)) toast("Couldn't reorder.", "err");
  loadInts();
}
$("int-add").addEventListener("click", async () => {
  const label = $("int-label").value.trim(); if (!label) return;
  const url = $("int-url").value.trim();
  if (url && !SAFE_LINK.test(url)) { toast("Links must start with https://, tel: or mailto:.", "err"); return; }
  const { error } = await sb.from("gw_integrations").insert({ client_id: current.id, label, status: $("int-status").value, url: url || null });
  if (error) { toast(error.message, "err"); return; }
  $("int-label").value = ""; $("int-url").value = ""; loadInts();
});

/* messages */
$("cd-welcome").addEventListener("click", async () => {
  if (!current) return;
  const btn = $("cd-welcome"); btn.disabled = true;
  const { error } = await sb.rpc("gw_send_welcome", { p_client: current.id });
  btn.disabled = false;
  if (error) { toast(error.message || "Couldn't send the welcome note.", "err"); return; }
  toast("Welcome note sent — it's at the top of their inbox.", "ok"); loadMsgs();
});
async function loadMsgs() {
  const { data } = await sb.from("gw_messages").select("*").eq("client_id", current.id).order("created_at", { ascending: false });
  const box = $("cd-msgs");
  if (!data || !data.length) { box.innerHTML = '<div class="inline-note">No messages.</div>'; return; }
  box.innerHTML = data.map((m) =>
    '<div class="msg-item ' + (m.status !== "new" ? "handled" : "") + '"><div class="msg-top"><span class="badge ' + (m.status === "new" ? "new" : "handled") + '">' + (MSG_KIND[m.kind] || m.kind) + "</span><b>" + escapeHtml(m.from_name || m.from_phone || "—") + "</b>" +
    '<span class="spacer" style="flex:1"></span><span class="msg-when">' + fmtDateTime(m.created_at) + "</span></div>" +
    (m.body ? '<div class="msg-body">' + escapeHtml(m.body) + "</div>" : "") +
    '<div class="row" style="margin-top:8px;gap:6px">' +
    (m.status === "new" ? '<button class="btn btn-ghost btn-sm" data-mh="' + m.id + '">Mark handled</button>' : "") +
    '<button class="btn btn-danger btn-sm" data-md="' + m.id + '">Delete</button></div></div>'
  ).join("");
  box.querySelectorAll("[data-mh]").forEach((b) => b.addEventListener("click", async () => { await sb.from("gw_messages").update({ status: "handled" }).eq("id", b.dataset.mh); loadMsgs(); loadNewCalls(); }));
  box.querySelectorAll("[data-md]").forEach((b) => b.addEventListener("click", async () => { await sb.from("gw_messages").delete().eq("id", b.dataset.md); loadMsgs(); loadNewCalls(); }));
}
$("msg-add").addEventListener("click", async () => {
  const body = $("msg-body").value.trim();
  const { error } = await sb.from("gw_messages").insert({ client_id: current.id, kind: $("msg-kind").value, from_name: $("msg-from").value.trim() || null, from_phone: $("msg-phone").value.trim() || null, body: body || null });
  if (error) { toast(error.message, "err"); return; }
  ["msg-from", "msg-phone", "msg-body"].forEach((k) => ($(k).value = "")); loadMsgs();
});

/* reports */
async function loadReps() {
  const { data } = await sb.from("gw_reports").select("*").eq("client_id", current.id).order("period", { ascending: false });
  const box = $("cd-reps");
  if (!data || !data.length) { box.innerHTML = '<div class="inline-note">No reports.</div>'; return; }
  box.innerHTML = data.map((r) =>
    '<div class="row-line" style="padding:6px 0;border-bottom:1px solid var(--border)"><b style="flex:1">' + escapeHtml(r.title || r.period || "Report") + '</b>' +
    (r.visible ? "" : '<span class="badge quoted" title="The client can\'t see this yet">Draft' + (r.auto_generated ? " · auto" : "") + "</span>") +
    '<span class="subtle">' + escapeHtml(r.period || "") + "</span>" +
    '<button class="btn btn-ghost btn-sm" data-er="' + r.id + '">Edit</button>' +
    '<button class="btn ' + (r.visible ? "btn-ghost" : "btn-primary") + ' btn-sm" data-vr="' + r.id + '" data-vis="' + (r.visible ? "0" : "1") + '">' + (r.visible ? "Hide" : "Publish") + "</button>" +
    '<button class="btn btn-danger btn-sm" data-dr="' + r.id + '">✕</button></div>'
  ).join("");
  box.querySelectorAll("[data-er]").forEach((b) => b.addEventListener("click", () => startEditReport(data.find((x) => x.id === b.dataset.er))));
  box.querySelectorAll("[data-vr]").forEach((b) => b.addEventListener("click", async () => {
    const show = b.dataset.vis === "1";
    if (show && !confirm("Publish this report? The client will see it in the portal and the app.")) return;
    const { error } = await sb.from("gw_reports").update({ visible: show }).eq("id", b.dataset.vr);
    if (error) { toast(error.message, "err"); return; }
    toast(show ? "Published." : "Hidden from the client.", "ok"); loadReps(); loadClients();
  }));
  box.querySelectorAll("[data-dr]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Delete this report?")) return;
    await sb.from("gw_reports").delete().eq("id", b.dataset.dr);
    if (editingReportId === b.dataset.dr) resetRepForm();
    loadReps();
  }));
}

function startEditReport(r) {
  if (!r) return;
  editingReportId = r.id;
  $("rep-period").value = r.period || ""; $("rep-title").value = r.title || ""; $("rep-summary").value = r.summary || "";
  const m = r.metrics || {};
  $("rep-calls").value = m["calls"] != null ? m["calls"] : "";
  $("rep-missed").value = m["missed→saved"] != null ? m["missed→saved"] : "";
  $("rep-leads").value = m["leads"] != null ? m["leads"] : "";
  $("rep-reviews").value = m["reviews"] != null ? m["reviews"] : "";
  $("rep-add").textContent = "Update report"; $("rep-cancel").style.display = "";
}
function resetRepForm() {
  editingReportId = null;
  ["rep-period", "rep-title", "rep-summary", "rep-calls", "rep-missed", "rep-leads", "rep-reviews"].forEach((k) => ($(k).value = ""));
  $("rep-add").textContent = "Add report"; $("rep-cancel").style.display = "none";
}
$("rep-cancel").addEventListener("click", resetRepForm);

/* Last month's drafts for every active client (the same job runs itself on the 1st). */
$("draft-reports").addEventListener("click", async () => {
  const btn = $("draft-reports"); btn.disabled = true;
  const { data, error } = await sb.rpc("gw_build_monthly_reports", { p_period: null });
  btn.disabled = false;
  if (error) { toast(error.message, "err"); return; }
  const n = (data || []).length;
  toast(n ? n + (n === 1 ? " draft report" : " draft reports") + " added: " + data.join(", ") + "." : "Every active client already has last month's report.", "ok");
  loadClients();
});

/* Fill the report's numbers from the client's inbox for the period (YYYY-MM;
   blank = this month). Reviews stay manual. A text-back counts only if it was
   actually sent: by the owner's phone (gw-device) or accepted by Twilio. */
$("rep-fill").addEventListener("click", async () => {
  let period = $("rep-period").value.trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    const d = new Date();
    period = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
    $("rep-period").value = period;
  }
  const [y, m] = period.split("-").map(Number);
  const from = new Date(y, m - 1, 1).toISOString();
  const to = new Date(y, m, 1).toISOString();
  const btn = $("rep-fill"); btn.disabled = true;
  const { data, error } = await sb.from("gw_messages").select("kind,meta")
    .eq("client_id", current.id).gte("created_at", from).lt("created_at", to).limit(5000);
  btn.disabled = false;
  if (error) { toast("Couldn't count this month's calls.", "err"); return; }
  const rows = data || [];
  const calls = rows.filter((r) => ["lead", "missed_call", "voicemail"].includes(r.kind)).length;
  const leads = rows.filter((r) => r.kind === "lead").length;
  const saved = rows.filter((r) => r.kind === "textback" &&
    (r.meta && (r.meta.sent === true || r.meta.via === "gw-device"))).length;
  $("rep-calls").value = calls; $("rep-leads").value = leads; $("rep-missed").value = saved;
  const month = new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long", year: "numeric" });
  if (!$("rep-title").value.trim()) $("rep-title").value = month + " report";
  if (!$("rep-summary").value.trim()) {
    $("rep-summary").value = calls + (calls === 1 ? " call" : " calls") + " handled, " + leads + (leads === 1 ? " lead" : " leads") +
      ", " + saved + " missed " + (saved === 1 ? "caller" : "callers") + " texted back.";
  }
  toast("Filled from " + month + ". Add reviews, check the summary, then save.", "ok");
});
$("rep-add").addEventListener("click", async () => {
  if (!current) return;
  const metrics = {};
  const map = { "rep-calls": "calls", "rep-missed": "missed→saved", "rep-leads": "leads", "rep-reviews": "reviews" };
  for (const [id, key] of Object.entries(map)) { const v = $(id).value.trim(); if (v !== "") metrics[key] = Number(v); }
  const payload = { period: $("rep-period").value.trim() || null, title: $("rep-title").value.trim() || null, summary: $("rep-summary").value.trim() || null, metrics };
  const { error } = editingReportId
    ? await sb.from("gw_reports").update(payload).eq("id", editingReportId)
    : await sb.from("gw_reports").insert({ client_id: current.id, ...payload });
  if (error) { toast(error.message, "err"); return; }
  toast(editingReportId ? "Report updated." : "Report added.", "ok");
  resetRepForm(); loadReps();
});

/* settings */
async function loadSet() {
  const { data } = await sb.from("gw_settings").select("*").eq("client_id", current.id).maybeSingle();
  $("cd-greeting").value = (data && data.greeting) || ""; $("cd-forward").value = (data && data.forward_number) || "";
  $("cd-hours").value = (data && data.hours && data.hours.text) || ""; $("cd-after").value = (data && data.after_hours) || "";
  $("cd-textback").value = (data && data.textback_message) || "";
  $("cd-knowledge").value = (data && data.knowledge) || "";
}
$("cd-set-save").addEventListener("click", async () => {
  const btn = $("cd-set-save"); btn.disabled = true;
  const payload = { client_id: current.id, greeting: $("cd-greeting").value.trim() || null, forward_number: $("cd-forward").value.trim() || null,
    hours: { text: $("cd-hours").value.trim() || null }, after_hours: $("cd-after").value.trim() || null, textback_message: $("cd-textback").value.trim() || null,
    knowledge: $("cd-knowledge").value.trim() || null };
  const { error } = await sb.from("gw_settings").upsert(payload, { onConflict: "client_id" });
  btn.disabled = false;
  if (error) { toast(error.message, "err"); return; }
  toast("Setup saved.", "ok");
});

/* ---------- appointments: one text reminder each, sent by gw-reception ---------- */
let editingAppt = null;
const apptTime = (iso, tz) => new Date(iso).toLocaleString("en-US",
  { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const apptPhone = (n) => n.replace(/^\+1(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3");
// Wall-clock time in the line's zone, as a datetime-local value.
const apptLocal = (iso, tz) => new Date(iso).toLocaleString("sv-SE", { timeZone: tz }).slice(0, 16).replace(" ", "T");

function apptState(a, off) {
  if (a.cancelled_at) return ["Cancelled", ""];
  if (a.reminder === "delivered") return ["Delivered", ""];
  if (a.reminder === "sent") return ["Sent", ""];
  if (a.reminder === "sending") return ["Not confirmed", "We can't tell if this one went out. Check with them."];
  if (a.reminder === "failed") return ["Not delivered", "Call them instead."];
  if (!a.remind_at) return ["No reminder", "Added too close to the appointment for a text."];
  if (new Date(a.starts_at) <= new Date()) return ["Not sent", ""];
  return off ? ["Switched off", "Would go out " + apptTime(a.remind_at, a.timezone) + "."]
    : ["Scheduled", "Reminder goes out " + apptTime(a.remind_at, a.timezone) + "."];
}

function resetAppt() {
  editingAppt = null; $("appt-form").reset(); $("appt-error").textContent = "";
  $("appt-cancel-edit").hidden = true; $("appt-save").textContent = "Save appointment";
}

async function loadAppts() {
  const id = current.id;
  resetAppt(); $("appt-sect").hidden = true;
  const { data: line } = await sb.from("gw_reception_lines").select("timezone,reminders_enabled").eq("client_id", id).maybeSingle();
  if (!line || !current || current.id !== id) return; // no phone line to text from
  const { data, error } = await sb.from("gw_appointments").select("*").eq("client_id", id)
    .gte("starts_at", new Date(Date.now() - 7 * 86400000).toISOString()).order("starts_at");
  if (!current || current.id !== id) return;
  $("appt-sect").hidden = false; $("appt-off").hidden = line.reminders_enabled;
  $("appt-when-label").textContent = "When (" + new Intl.DateTimeFormat("en-US", { timeZone: line.timezone, timeZoneName: "longGeneric" })
    .formatToParts().find((x) => x.type === "timeZoneName").value + ")";
  const box = $("cd-appts");
  if (error) { box.innerHTML = '<div class="inline-note">Couldn\'t load appointments.</div>'; return; }
  if (!data.length) { box.innerHTML = '<div class="inline-note">No appointments.</div>'; return; }
  box.innerHTML = data.map((a) => {
    const [label, note] = apptState(a, !line.reminders_enabled);
    const open = a.reminder === "pending" && !a.cancelled_at && new Date(a.starts_at) > new Date();
    return '<div class="msg-item ' + (open ? "" : "handled") + '"><div class="msg-top"><span class="badge ' + (open ? "new" : "handled") + '">' + label + "</span>" +
      "<b>" + escapeHtml(a.name || apptPhone(a.phone)) + '</b><span class="spacer" style="flex:1"></span><span class="msg-when">' + apptTime(a.starts_at, a.timezone) + "</span></div>" +
      '<div class="msg-body">' + escapeHtml([a.what, a.name ? apptPhone(a.phone) : null, note].filter(Boolean).join(" · ")) + "</div>" +
      (open ? '<div class="row" style="margin-top:8px;gap:6px"><button class="btn btn-ghost btn-sm" data-ae="' + a.id + '">Edit</button>' +
        '<button class="btn btn-danger btn-sm" data-ac="' + a.id + '">Cancel appointment</button></div>' : "") + "</div>";
  }).join("");
  box.querySelectorAll("[data-ae]").forEach((b) => b.addEventListener("click", () => {
    const a = data.find((x) => x.id === b.dataset.ae);
    editingAppt = a.id;
    $("appt-name").value = a.name || ""; $("appt-phone").value = apptPhone(a.phone); $("appt-what").value = a.what || "";
    $("appt-when").value = apptLocal(a.starts_at, a.timezone); $("appt-ok").checked = true;
    $("appt-cancel-edit").hidden = false; $("appt-save").textContent = "Save changes"; $("appt-error").textContent = "";
    $("appt-name").focus();
  }));
  box.querySelectorAll("[data-ac]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Cancel this appointment? No reminder will go out. The customer isn't told.")) return;
    const { error } = await sb.rpc("gw_cancel_appointment", { p_id: b.dataset.ac });
    if (error) toast(error.message, "err"); else toast("Appointment cancelled. Let the customer know.", "ok");
    loadAppts();
  }));
}
// A different number needs its own OK.
$("appt-phone").addEventListener("input", () => { if (editingAppt) $("appt-ok").checked = false; });
$("appt-cancel-edit").addEventListener("click", resetAppt);
$("appt-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("appt-save"); btn.disabled = true; $("appt-error").textContent = "";
  const { data, error } = await sb.rpc("gw_save_appointment", {
    p_id: editingAppt, p_client: current.id, p_name: $("appt-name").value, p_phone: $("appt-phone").value,
    p_what: $("appt-what").value, p_local: $("appt-when").value, p_agreed: $("appt-ok").checked,
  });
  btn.disabled = false;
  if (error) { $("appt-error").textContent = error.message; return; }
  toast(data.remind_at ? "Saved." : "Saved, but it's too close to the appointment for a reminder.", "ok");
  loadAppts();
});

/* phones (Text-Back app) — the token hash is never selected */
async function loadDevs() {
  const { data, error } = await sb.from("gw_devices").select("id,label,app_version,last_seen_at,revoked_at,created_at")
    .eq("client_id", current.id).order("revoked_at", { ascending: true, nullsFirst: true }).order("created_at", { ascending: false });
  const box = $("cd-devs");
  if (error) { box.innerHTML = '<div class="inline-note">Couldn\'t load phones.</div>'; toast(error.message, "err"); return; }
  if (!data || !data.length) { box.innerHTML = '<div class="inline-note">No phones yet — the owner signs into the Lost Pines app on their Android phone and turns on Text-Back.</div>'; return; }
  box.innerHTML = data.map((d) =>
    '<div class="msg-item ' + (d.revoked_at ? "handled" : "") + '"><div class="msg-top"><span class="badge ' + (d.revoked_at ? "handled" : "new") + '">' +
    (d.revoked_at ? "Revoked" : "Active") + "</span><b>" + escapeHtml(d.label || "Android phone") + "</b>" +
    '<span class="spacer" style="flex:1"></span><span class="msg-when">' +
    (d.revoked_at ? "revoked " + fmtDateTime(d.revoked_at) : "last seen " + (d.last_seen_at ? fmtDateTime(d.last_seen_at) : "never")) + "</span></div>" +
    '<div class="msg-body">Registered ' + fmtDate(d.created_at) + (d.app_version ? " · app " + escapeHtml(d.app_version) : "") + "</div>" +
    (d.revoked_at ? "" : '<div class="row" style="margin-top:8px;gap:6px"><button class="btn btn-danger btn-sm" data-dv="' + d.id + '">Revoke</button></div>') +
    "</div>"
  ).join("");
  box.querySelectorAll("[data-dv]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Revoke this phone? It stops texting missed callers on its next call. The owner can sign in again to set it up anew; to stop Text-Back for good, pause the client.")) return;
    const { error } = await sb.from("gw_devices").update({ revoked_at: new Date().toISOString() }).eq("id", b.dataset.dv);
    if (error) { toast(error.message, "err"); return; }
    toast("Phone revoked.", "ok"); loadDevs();
  }));
}
