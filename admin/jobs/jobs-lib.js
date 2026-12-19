/* Lost Pines — Jobs & ledger: pure helpers for the owner page (no I/O).
 * Tested in groundwork/_backend/web-tests/jobs-lib.test.ts. */

export const STATUSES = [
  { value: "new", label: "New" },
  { value: "quoted", label: "Quoted" },
  { value: "approved", label: "Approved" },
  { value: "paid", label: "Paid" },
  { value: "lost", label: "Lost" },
];
export const OPEN = ["new", "quoted", "approved"];

// Must match the lpc_ledger_category check in 023_lpc_jobs.sql (lpc-site-backend).
export const CATEGORIES = [
  { value: "job", label: "Job payment", kind: "income" },
  { value: "other_income", label: "Other income", kind: "income" },
  { value: "materials", label: "Materials & supplies", kind: "expense" },
  { value: "parts", label: "Parts", kind: "expense" },
  { value: "tools", label: "Tools & equipment", kind: "expense" },
  { value: "car", label: "Car & mileage", kind: "expense" },
  { value: "advertising", label: "Advertising", kind: "expense" },
  { value: "software", label: "Software & subscriptions", kind: "expense" },
  { value: "office", label: "Office", kind: "expense" },
  { value: "shipping", label: "Shipping", kind: "expense" },
  { value: "fees", label: "Payment & bank fees", kind: "expense" },
  { value: "other", label: "Other", kind: "expense" },
];
export const categoryLabel = (v) => (CATEGORIES.find((c) => c.value === v) || { label: v }).label;

/** US/Canada number in any common format -> "+1XXXXXXXXXX", else null. */
export function normPhone(s) {
  const d = String(s || "").replace(/\D/g, "");
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d[0] === "1") return "+" + d;
  return null;
}

export function fmtPhone(p) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p || "");
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : p || "";
}

/** Dollars, whole cents. money(-5) -> "-$5.00". */
export function money(n) {
  const v = Math.round(Number(n || 0) * 100) / 100;
  return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const cents = (n) => Math.round(Number(n || 0) * 100);

/** Totals for a set of ledger rows: {income, expense, profit} in dollars. */
export function jobMoney(entries) {
  let inc = 0, exp = 0;
  for (const e of entries || []) e.kind === "income" ? (inc += cents(e.amount)) : (exp += cents(e.amount));
  return { income: inc / 100, expense: exp / 100, profit: (inc - exp) / 100 };
}

/** Year summary: totals plus one row per category that has money, in CATEGORIES order. */
export function yearSummary(entries) {
  const by = new Map();
  for (const e of entries || []) by.set(e.category, (by.get(e.category) || 0) + cents(e.amount));
  const rows = CATEGORIES.filter((c) => by.has(c.value))
    .map((c) => ({ category: c.value, label: c.label, kind: c.kind, total: by.get(c.value) / 100 }));
  return { ...jobMoney(entries), rows };
}

// A spreadsheet treats a cell starting with = + - @ as a formula: keep it text.
function cell(v) {
  let s = String(v == null ? "" : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** CSV for the tax preparer. Expenses are shown negative in "Amount". */
export function toCsv(entries, jobsById) {
  const head = ["Date", "Type", "Category", "Amount", "Description", "Paid by/with", "Job", "Receipt"];
  const lines = [head.join(",")];
  for (const e of entries || []) {
    const job = e.job_id && jobsById ? jobsById[e.job_id] : null;
    const amt = (e.kind === "expense" ? -1 : 1) * Number(e.amount || 0);
    lines.push([
      cell(e.on_date), e.kind === "income" ? "Income" : "Expense", cell(categoryLabel(e.category)),
      amt.toFixed(2), cell(e.description), cell(e.method), cell(job ? job.what : ""), e.receipt_path ? "yes" : "",
    ].join(","));
  }
  return lines.join("\r\n") + "\r\n";
}
