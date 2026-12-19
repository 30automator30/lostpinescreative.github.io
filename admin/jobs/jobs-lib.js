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

// IRS business standard mileage rates, $/mile, by start date (newest last). Add a line when the IRS
// announces a new one. 2026-07-01 is the mid-year raise (IR-2026-29); confirm on irs.gov.
export const MILEAGE_RATES = [
  ["2023-01-01", 0.655],
  ["2024-01-01", 0.67],
  ["2025-01-01", 0.7],
  ["2026-01-01", 0.725],
  ["2026-07-01", 0.76],
];
/** Rate in effect on a "YYYY-MM-DD" date; null before the first rate on file. */
export function mileageRate(date) {
  let rate = null;
  for (const [from, r] of MILEAGE_RATES) if (String(date) >= from) rate = r;
  return rate;
}
/** Miles x rate, to the cent; null when miles isn't positive or there's no rate for the date. */
export function mileageAmount(miles, date) {
  const m = Number(miles), r = mileageRate(date);
  return m > 0 && r ? Math.round(+(m * r * 100).toFixed(6)) / 100 : null; // toFixed: 217.49999 -> 217.5
}
/** Miles from a description written as "Mileage: 20 mi ...", else "". */
export const milesIn = (desc) => (/^Mileage: (\d+(?:\.\d+)?) mi\b/.exec(desc || "") || [, ""])[1];
