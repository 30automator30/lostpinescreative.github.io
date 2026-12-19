/* ============================================================
 * Lost Pines — Jobs & ledger (owner page)
 * Quick one-off jobs (phone, quote, OK, paid) and every dollar in and out.
 * Owner-only: RLS dd_is_admin() on lpc_jobs, lpc_ledger and the lpc-receipts
 * bucket (migration 023 in lpc-site-backend). Same sign-in as the Command Center.
 * ============================================================ */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { initAuth, isRecovering } from "/portal-auth.js";
import { fetchAll } from "/admin/trading-post/tp-lib.js";
import { CATEGORIES, OPEN, STATUSES, categoryLabel, fmtPhone, jobMoney, mileageAmount, mileageRate, milesIn, money, normPhone, toCsv, yearSummary } from "./jobs-lib.js";

const CFG = window.LPC_CONFIG || {};
const CONFIGURED = CFG.SUPABASE_URL && CFG.SUPABASE_URL.indexOf("REPLACE_ME") === -1;
const sb = CONFIGURED ? createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY) : null;
const REDIRECT = location.origin + "/admin/jobs/";
const LINE = "+17372256744"; // the studio's public number; its texts show on job cards
const BUCKET = "lpc-receipts";
const $ = (id) => document.getElementById(id);

let ledgerReq = 0, ledgerYear = null;
let user = null, jobs = [], lpcClient = null, current = null, entry = null, entryKind = "expense", ledgerRows = [];

function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function showView(id) { document.querySelectorAll(".view").forEach((v) => v.classList.toggle("active", v.id === id)); window.scrollTo({ top: 0 }); }
function toast(msg, kind) { const el = $("toast"); el.textContent = msg; el.className = "toast show" + (kind ? " " + kind : ""); clearTimeout(toast._t); toast._t = setTimeout(() => (el.className = "toast"), 3000); }
const today = () => { const d = new Date(); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
const shortDate = (s) => (s ? new Date(String(s).length === 10 ? s + "T12:00:00" : s).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "");
const when = (ts) => new Date(ts).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const num = (v) => (v === "" || v == null ? null : Number(v));
const open = (id) => $(id).classList.add("show");
const close = (id) => $(id).classList.remove("show");
document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => close(b.dataset.close)));
document.querySelectorAll(".modal-back").forEach((m) => m.addEventListener("click", (e) => { if (e.target === m) close(m.id); }));
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  const top = [...document.querySelectorAll(".modal-back.show")].pop();
  if (top) close(top.id);
});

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
  if (!session || !session.user) { user = null; $("signout").style.display = "none"; $("who").textContent = ""; showView("view-auth"); return; }
  if (user && user.id === session.user.id) return;
  user = session.user; $("who").textContent = user.email; $("signout").style.display = "";
  const { data: me } = await sb.from("dd_profiles").select("is_admin").eq("id", user.id).single();
  if (!me || !me.is_admin) { showView("view-denied"); return; }
  showView("view-dash");
  fillYears();
  selectTab((location.hash || "#jobs").slice(1));
  const { data: line } = await sb.from("gw_reception_lines").select("client_id").eq("public_number", LINE).maybeSingle();
  lpcClient = line ? line.client_id : null;
  await Promise.all([loadJobs(), loadLedger()]);
}
$("signout").addEventListener("click", () => sb.auth.signOut());
$("denied-out").addEventListener("click", () => sb.auth.signOut());

/* ---------- tabs ---------- */
const TABS = ["jobs", "ledger"];
function selectTab(name) {
  if (!TABS.includes(name)) name = "jobs";
  for (const t of TABS) { $("tab-" + t).setAttribute("aria-selected", String(t === name)); $("panel-" + t).hidden = t !== name; }
  if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
}
TABS.forEach((t) => $("tab-" + t).addEventListener("click", () => selectTab(t)));
window.addEventListener("hashchange", () => selectTab(location.hash.slice(1)));

/* ---------- jobs list ---------- */
async function loadJobs() {
  const { data, error } = await fetchAll((a, b) => sb.from("lpc_jobs").select("*").order("updated_at", { ascending: false }).order("id").range(a, b));
  if (error) { $("jobs-open").innerHTML = '<div class="empty">Couldn\'t load jobs: ' + esc(error.message) + "</div>"; return; }
  jobs = data;
  const row = (j) => {
    const who = [j.name, fmtPhone(j.phone)].filter(Boolean).join(" · ");
    const price = j.status === "paid" ? j.final_price : j.quote;
    return `<button type="button" class="job" data-id="${j.id}">
      <div class="j-main"><div class="j-what">${esc(j.what)}</div><div class="meta">${esc(who || "No contact yet")}${j.meet ? " · " + esc(j.meet) : ""}</div></div>
      ${price != null ? `<span class="amt">${money(price)}</span>` : ""}
      <span class="st ${j.status}">${esc(STATUSES.find((s) => s.value === j.status).label)}</span></button>`;
  };
  const openJobs = jobs.filter((j) => OPEN.includes(j.status)), closed = jobs.filter((j) => !OPEN.includes(j.status));
  $("jobs-open").innerHTML = openJobs.length ? openJobs.map(row).join("") : '<div class="empty">No open jobs. Tap “+ New job” when someone gets in touch.</div>';
  $("jobs-closed").innerHTML = closed.length ? closed.map(row).join("") : '<div class="empty">None yet.</div>';
  document.querySelectorAll(".job").forEach((b) => b.addEventListener("click", () => openJob(b.dataset.id)));
  fillJobSelect();
}

$("new-job").addEventListener("click", () => {
  $("nj-phone").value = ""; $("nj-what").value = ""; $("nj-error").textContent = "";
  open("nj-modal"); $("nj-phone").focus();
});
$("nj-save").addEventListener("click", async () => {
  const raw = $("nj-phone").value.trim(), what = $("nj-what").value.trim(), phone = normPhone(raw);
  if (raw && !phone) { $("nj-error").textContent = "Enter a 10-digit US number, or leave it blank."; return; }
  if (!what) { $("nj-error").textContent = "Say what the job is."; return; }
  $("nj-save").disabled = true;
  const { data, error } = await sb.from("lpc_jobs").insert({ phone, what }).select().single();
  $("nj-save").disabled = false;
  if (error) { $("nj-error").textContent = error.message; return; }
  close("nj-modal"); await loadJobs(); openJob(data.id);
});

/* ---------- job card ---------- */
// Every wait can end after the owner has switched cards: only touch the card if it's still this job.
const stillOpen = (id) => !!current && current.id === id && $("job-modal").classList.contains("show");

async function openJob(id) {
  current = jobs.find((j) => j.id === id); if (!current) return;
  $("jb-error").textContent = "";
  $("jb-title").textContent = current.what;
  $("jb-phone").value = fmtPhone(current.phone); $("jb-name").value = current.name || ""; $("jb-what").value = current.what;
  $("jb-quote").value = current.quote ?? ""; $("jb-meet").value = current.meet || ""; $("jb-notes").value = current.notes || "";
  // Clear the last card's money and texts now, so nothing from it can be clicked under this job.
  $("jb-money").innerHTML = ""; $("jb-paid-line").textContent = "";
  $("jb-entries").innerHTML = $("jb-texts").innerHTML = '<div class="empty">Loading…</div>';
  renderSteps(); open("job-modal");
  await Promise.all([loadJobMoney(), loadTexts()]);
}

function renderSteps() {
  $("jb-steps").innerHTML = STATUSES.filter((s) => s.value !== "paid").map((s) =>
    `<button type="button" class="btn btn-ghost btn-sm" data-st="${s.value}" aria-pressed="${current.status === s.value}">${s.label}</button>`).join("") +
    (current.status === "paid" ? '<span class="st paid" style="align-self:center">Paid</span>' : "");
  $("jb-steps").querySelectorAll("[data-st]").forEach((b) => b.addEventListener("click", () => setStatus(b.dataset.st)));
  $("jb-pay").hidden = current.status === "paid";
}

async function setStatus(st) {
  if (current.status === "paid" && !confirm("This job is marked paid. Change it anyway? Its payment stays in the ledger until you delete it there.")) return;
  const id = current.id;
  const { data, error } = await sb.from("lpc_jobs").update({ status: st, paid_at: st === "paid" ? current.paid_at : null }).eq("id", id).select().single();
  if (error) { toast(error.message, "err"); return; }
  loadJobs();
  if (stillOpen(id)) { current = data; renderSteps(); }
}

$("jb-save").addEventListener("click", async () => {
  const raw = $("jb-phone").value.trim(), phone = normPhone(raw), what = $("jb-what").value.trim(), quote = num($("jb-quote").value);
  if (raw && !phone) { $("jb-error").textContent = "Enter a 10-digit US number, or leave it blank."; return; }
  if (!what) { $("jb-error").textContent = "Say what the job is."; return; }
  if (quote != null && !(quote >= 0)) { $("jb-error").textContent = "The quote can't be negative."; return; }
  const patch = { phone, what, quote, name: $("jb-name").value.trim() || null, meet: $("jb-meet").value.trim() || null, notes: $("jb-notes").value.trim() || null };
  if (quote != null && current.status === "new") patch.status = "quoted";
  const id = current.id;
  const { data, error } = await sb.from("lpc_jobs").update(patch).eq("id", id).select().single();
  loadJobs();
  if (!stillOpen(id)) { if (error) toast("Couldn't save the last job: " + error.message, "err"); return; }
  if (error) { $("jb-error").textContent = error.message; return; }
  const phoneChanged = data.phone !== current.phone;
  current = data; $("jb-title").textContent = data.what; $("jb-error").textContent = ""; renderSteps();
  toast("Saved.", "ok"); if (phoneChanged) loadTexts();
});

$("jb-delete").addEventListener("click", async () => {
  if (!confirm("Delete this job? Its money stays in the ledger, just without the job.")) return;
  const id = current.id;
  const { error } = await sb.from("lpc_jobs").delete().eq("id", id);
  if (error) { toast(error.message, "err"); return; }
  if (stillOpen(id)) close("job-modal");
  toast("Job deleted.", "ok"); loadJobs(); loadLedger();
});

async function loadJobMoney() {
  const id = current.id;
  const { data, error } = await sb.from("lpc_ledger").select("*").eq("job_id", id).order("on_date");
  if (!stillOpen(id)) return; // another job was opened meanwhile
  if (error) { $("jb-entries").innerHTML = '<div class="empty">' + esc(error.message) + "</div>"; return; }
  const m = jobMoney(data);
  $("jb-money").innerHTML = `<div><span>In</span><b class="amt">${money(m.income)}</b></div>
    <div><span>Spent</span><b class="amt">${money(m.expense)}</b></div>
    <div><span>Profit</span><b class="amt ${m.profit < 0 ? "neg" : m.profit > 0 ? "pos" : ""}">${money(m.profit)}</b></div>`;
  $("jb-paid-line").textContent = current.status === "paid" && current.paid_at ? "Paid " + shortDate(current.paid_at.slice(0, 10)) + "." : "";
  $("jb-entries").innerHTML = data.map(entryRow).join("");
  bindEntryRows($("jb-entries"), data);
}

async function loadTexts() {
  const box = $("jb-texts");
  if (!current.phone) { box.innerHTML = '<div class="empty">Add their phone number to see texts.</div>'; return; }
  if (!lpcClient) { box.innerHTML = '<div class="empty">The 737 line wasn\'t found.</div>'; return; }
  const id = current.id;
  const res = await sb.from("gw_messages").select("body,created_at,meta").eq("client_id", lpcClient)
    .eq("from_phone", current.phone).in("meta->>channel", ["sms", "sms_reply"]).order("created_at", { ascending: false }).limit(200);
  if (!stillOpen(id)) return;
  const error = res.error, data = (res.data || []).reverse(); // newest 200, shown oldest first
  if (error) { box.innerHTML = '<div class="empty">' + esc(error.message) + "</div>"; return; }
  box.innerHTML = data.length ? data.map((t) => {
    const me = t.meta && t.meta.channel === "sms_reply";
    return `<div class="text${me ? " me" : ""}"><div class="meta">${me ? "You" : "Them"} · ${when(t.created_at)}</div>${esc(me ? String(t.body).replace(/^You replied by text: /, "") : t.body)}</div>`;
  }).join("") : '<div class="empty">No texts with this number on 737. Texts from your own cell aren\'t here.</div>';
  box.scrollTop = box.scrollHeight;
}

/* ---------- mark paid ---------- */
$("jb-pay").addEventListener("click", () => {
  $("pay-amount").value = current.quote ?? ""; $("pay-date").value = today(); $("pay-method").value = ""; $("pay-error").textContent = "";
  open("pay-modal"); $("pay-amount").focus();
});
$("pay-save").addEventListener("click", async () => {
  const amt = num($("pay-amount").value);
  if (!(amt > 0)) { $("pay-error").textContent = "Enter the amount paid."; return; }
  $("pay-save").disabled = true;
  const id = current.id;
  const { error } = await sb.rpc("lpc_job_paid", { p_job: id, p_amount: amt, p_method: $("pay-method").value.trim() || null, p_on: $("pay-date").value || today() });
  $("pay-save").disabled = false;
  const here = stillOpen(id) && $("pay-modal").classList.contains("show");
  if (error) { if (here) $("pay-error").textContent = error.message; else toast(error.message, "err"); return; }
  if (here) close("pay-modal");
  toast("Marked paid.", "ok");
  loadJobs(); loadLedger();
  const { data } = await sb.from("lpc_jobs").select("*").eq("id", id).single();
  if (data && stillOpen(id)) { current = data; renderSteps(); loadJobMoney(); }
});

/* ---------- ledger entries ---------- */
function entryRow(e) {
  const job = e.job_id ? jobs.find((j) => j.id === e.job_id) : null;
  const sub = [shortDate(e.on_date), categoryLabel(e.category), e.method, job ? job.what : "", e.receipt_path ? "receipt" : ""].filter(Boolean).join(" · ");
  return `<button type="button" class="row-btn" data-entry="${e.id}"><div class="j-main"><div class="j-what">${esc(e.description || categoryLabel(e.category))}</div><div class="meta">${esc(sub)}</div></div>
    <span class="amt ${e.kind === "expense" ? "neg" : "pos"}">${e.kind === "expense" ? "−" : "+"}${money(e.amount)}</span></button>`;
}
function bindEntryRows(box, rows) {
  box.querySelectorAll("[data-entry]").forEach((b) => b.addEventListener("click", () => openEntry(rows.find((r) => r.id === b.dataset.entry))));
}

function fillJobSelect() {
  const sel = $("en-job"), keep = sel.value;
  sel.innerHTML = '<option value="">— none (general) —</option>' + jobs.map((j) => `<option value="${j.id}">${esc(j.what)}</option>`).join("");
  sel.value = keep;
}

function openEntry(e, kind, jobId) {
  formSeq++; entry = e || null; entryKind = e ? e.kind : kind;
  $("en-title").textContent = (e ? "Edit " : "") + (entryKind === "income" ? "income" : "expense");
  $("en-title").textContent = $("en-title").textContent[0].toUpperCase() + $("en-title").textContent.slice(1);
  $("en-cat").innerHTML = CATEGORIES.filter((c) => c.kind === entryKind).map((c) => `<option value="${c.value}">${esc(c.label)}</option>`).join("");
  fillJobSelect();
  $("en-amount").value = e ? e.amount : ""; $("en-date").value = e ? e.on_date : today();
  $("en-cat").value = e ? e.category : entryKind === "income" ? "other_income" : "materials";
  $("en-desc").value = e ? e.description || "" : ""; $("en-method").value = e ? e.method || "" : "";
  $("en-job").value = e ? e.job_id || "" : jobId || "";
  $("en-file").value = ""; $("en-error").textContent = ""; $("en-delete").hidden = !e;
  $("en-miles").value = e ? milesIn(e.description) : ""; showMiles();
  renderReceipt();
  open("en-modal"); $("en-amount").focus();
}

// Car expenses: miles x the IRS rate for the entry's date fills Amount and starts "What for".
function showMiles() {
  const on = entryKind === "expense" && $("en-cat").value === "car";
  $("en-miles-f").hidden = !on;
  const r = on ? mileageRate($("en-date").value || today()) : null;
  $("en-miles-hint").textContent = !on ? "" : r ? `IRS rate on this date: $${r}/mile` : "No IRS rate on file for this date: enter the amount yourself.";
}
function milesChanged() {
  if ($("en-miles-f").hidden) return;
  const m = $("en-miles").value.trim(), amt = mileageAmount(m, $("en-date").value || today());
  if (amt == null) return;
  $("en-amount").value = amt.toFixed(2);
  const d = $("en-desc").value, tag = `Mileage: ${Number(m)} mi`; // ".5" -> "0.5" so milesIn() reads it back
  if (!d.trim()) $("en-desc").value = tag;
  else if (milesIn(d)) $("en-desc").value = d.replace(/^Mileage: [\d.]+ mi/, tag);
}
$("en-cat").addEventListener("change", () => { showMiles(); milesChanged(); });
$("en-date").addEventListener("change", () => { showMiles(); milesChanged(); });
$("en-miles").addEventListener("input", milesChanged);

// Waits can end after the form was closed or reopened on another entry: work on the entry
// captured at the start, and only touch the form if it's still showing that same opening.
let formSeq = 0;
const sameForm = (seq) => seq === formSeq && $("en-modal").classList.contains("show");
const formFail = (seq, msg) => (sameForm(seq) ? ($("en-error").textContent = msg) : toast(msg, "err"));

function renderReceipt() {
  const box = $("en-rcpt");
  if (!entry || !entry.receipt_path) { box.innerHTML = ""; return; }
  box.innerHTML = '<button type="button" class="btn btn-ghost btn-sm" id="rc-view">View receipt</button><button type="button" class="btn btn-ghost btn-sm" id="rc-rm">Remove</button>';
  $("rc-view").addEventListener("click", async () => {
    const w = window.open("", "_blank"), path = entry.receipt_path;
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 300);
    if (error || !data) { if (w) w.close(); toast("Couldn't open the receipt.", "err"); return; }
    if (w) w.location = data.signedUrl; else location.href = data.signedUrl;
  });
  $("rc-rm").addEventListener("click", async () => {
    if (!confirm("Remove this receipt?")) return;
    const seq = formSeq, e = entry, old = e.receipt_path;
    const { data, error } = await sb.from("lpc_ledger").update({ receipt_path: null }).eq("id", e.id).select().single();
    if (error || !data) { formFail(seq, "Couldn't remove the receipt: " + (error ? error.message : "not saved")); return; }
    await sb.storage.from(BUCKET).remove([old]);
    if (sameForm(seq)) { entry = data; renderReceipt(); }
    refreshMoney();
  });
}

// Phone photos are large: shrink to 1600 px JPEG. PDFs (and images the browser can't read) go up as they are.
async function shrink(file) {
  if (!file.type.startsWith("image/")) return { blob: file, ext: "pdf", type: "application/pdf" };
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.85));
    if (blob) return { blob, ext: "jpg", type: "image/jpeg" };
  } catch (_) { /* fall through */ }
  const ext = (file.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "jpg";
  return { blob: file, ext, type: file.type };
}

$("en-save").addEventListener("click", async () => {
  const amt = num($("en-amount").value);
  if (!(amt > 0)) { $("en-error").textContent = "Enter an amount above $0."; return; }
  const file = $("en-file").files[0];
  if (file && file.size > 25 * 1024 * 1024) { $("en-error").textContent = "That file is too big (25 MB max)."; return; }
  const row = { kind: entryKind, amount: amt, on_date: $("en-date").value || today(), category: $("en-cat").value,
    description: $("en-desc").value.trim() || null, method: $("en-method").value.trim() || null, job_id: $("en-job").value || null };
  const seq = formSeq, e = entry;
  $("en-save").disabled = true;
  try {
    const q = e ? sb.from("lpc_ledger").update(row).eq("id", e.id) : sb.from("lpc_ledger").insert(row);
    const { data, error } = await q.select().single();
    if (error) { formFail(seq, error.message); return; }
    if (sameForm(seq)) entry = data; // a retry after a receipt problem updates this row, not a new one
    if (file) {
      const { blob, ext, type } = await shrink(file);
      if (blob.size > 10 * 1024 * 1024) { formFail(seq, "Saved, but the receipt is over 10 MB. Try a photo instead."); refreshMoney(); return; }
      const path = `${data.id}/${Date.now()}.${ext}`;
      const up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: type });
      if (up.error) { formFail(seq, "Saved, but the receipt didn't upload: " + up.error.message); refreshMoney(); return; }
      const link = await sb.from("lpc_ledger").update({ receipt_path: path }).eq("id", data.id);
      if (link.error) {
        await sb.storage.from(BUCKET).remove([path]);
        formFail(seq, "Saved, but the receipt couldn't be attached: " + link.error.message); refreshMoney(); return;
      }
      if (data.receipt_path) await sb.storage.from(BUCKET).remove([data.receipt_path]);
    }
    if (sameForm(seq)) close("en-modal");
    toast("Saved.", "ok"); refreshMoney();
  } finally { $("en-save").disabled = false; }
});

$("en-delete").addEventListener("click", async () => {
  const seq = formSeq, e = entry;
  if (!e || !confirm("Delete this entry" + (e.receipt_path ? " and its receipt" : "") + "?")) return;
  const { error } = await sb.from("lpc_ledger").delete().eq("id", e.id);
  if (error) { formFail(seq, error.message); return; }
  if (e.receipt_path) await sb.storage.from(BUCKET).remove([e.receipt_path]);
  if (sameForm(seq)) close("en-modal");
  toast("Deleted.", "ok"); refreshMoney();
});

function refreshMoney() { loadLedger(); if ($("job-modal").classList.contains("show") && current) loadJobMoney(); }

$("jb-expense").addEventListener("click", () => openEntry(null, "expense", current.id));
$("add-expense").addEventListener("click", () => openEntry(null, "expense"));
$("add-income").addEventListener("click", () => openEntry(null, "income"));

/* ---------- ledger tab ---------- */
function fillYears() {
  const y = new Date().getFullYear();
  $("year").innerHTML = [y, y - 1, y - 2, y - 3].map((v) => `<option>${v}</option>`).join("");
}
$("year").addEventListener("change", () => loadLedger());

async function loadLedger() {
  const y = $("year").value, req = ++ledgerReq;
  $("csv").disabled = true;
  const { data, error } = await fetchAll((a, b) => sb.from("lpc_ledger").select("*").gte("on_date", `${y}-01-01`).lte("on_date", `${y}-12-31`)
    .order("on_date", { ascending: false }).order("created_at", { ascending: false }).order("id").range(a, b));
  if (req !== ledgerReq) return; // a newer year was picked meanwhile
  if (error) { $("l-list").innerHTML = '<div class="empty">Couldn\'t load the ledger: ' + esc(error.message) + "</div>"; return; }
  ledgerRows = data; ledgerYear = y; $("csv").disabled = false;
  const s = yearSummary(data);
  $("l-totals").innerHTML = `<div><span>Money in</span><b class="amt">${money(s.income)}</b></div>
    <div><span>Spent</span><b class="amt">${money(s.expense)}</b></div>
    <div><span>Profit</span><b class="amt ${s.profit < 0 ? "neg" : s.profit > 0 ? "pos" : ""}">${money(s.profit)}</b></div>`;
  $("l-cats").innerHTML = s.rows.length
    ? s.rows.map((r) => `<tr><td>${esc(r.label)}</td><td>${r.kind === "expense" ? "−" : ""}${money(r.total)}</td></tr>`).join("") +
      `<tr class="total"><td>Profit</td><td>${money(s.profit)}</td></tr>`
    : '<tr><td class="empty">Nothing recorded for ' + esc(y) + ".</td><td></td></tr>";
  $("l-list").innerHTML = data.length ? data.map(entryRow).join("") : '<div class="empty">No entries yet.</div>';
  bindEntryRows($("l-list"), data);
}

$("csv").addEventListener("click", () => {
  const byId = Object.fromEntries(jobs.map((j) => [j.id, j]));
  const rows = [...ledgerRows].sort((a, b) => (a.on_date < b.on_date ? -1 : a.on_date > b.on_date ? 1 : 0));
  const blob = new Blob(["﻿" + toCsv(rows, byId)], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = `lost-pines-ledger-${ledgerYear}.csv`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
