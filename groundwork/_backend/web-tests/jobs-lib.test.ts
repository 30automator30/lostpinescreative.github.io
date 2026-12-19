// Unit tests for /admin/jobs/jobs-lib.js (jobs & ledger money math, CSV).
// Run: deno test -A groundwork/_backend/web-tests/
import { assertEquals } from "jsr:@std/assert@1";
// @ts-ignore plain JS module served by the site
import { fmtPhone, jobMoney, mileageAmount, mileageRate, milesIn, money, normPhone, toCsv, yearSummary } from "../../../admin/jobs/jobs-lib.js";

Deno.test("normPhone matches how 737 texts are stored", () => {
  for (const s of ["(512) 555-0123", "512.555.0123", "+1 512 555 0123", "15125550123"]) {
    assertEquals(normPhone(s), "+15125550123");
  }
  assertEquals(normPhone("555-0123"), null);
  assertEquals(normPhone(""), null);
  assertEquals(fmtPhone("+15125550123"), "(512) 555-0123");
});

Deno.test("money and sums are exact to the cent", () => {
  assertEquals(money(1234.5), "$1,234.50");
  assertEquals(money(-5), "-$5.00");
  const rows = [
    { kind: "income", amount: "120.00", category: "job" },
    { kind: "expense", amount: "0.10", category: "materials" },
    { kind: "expense", amount: "0.20", category: "materials" },
    { kind: "expense", amount: "30", category: "car" },
  ];
  assertEquals(jobMoney(rows), { income: 120, expense: 30.3, profit: 89.7 });
  assertEquals(yearSummary(rows).rows.map((r: { category: string; total: number }) => [r.category, r.total]),
    [["job", 120], ["materials", 0.3], ["car", 30]]);
});

Deno.test("CSV: text can't become a formula, commas and quotes survive", () => {
  const csv = toCsv([
    { on_date: "2026-12-18", kind: "expense", amount: "12.5", category: "materials", description: '=HYPERLINK("x")', method: "card", job_id: "j1", receipt_path: "a.jpg" },
    { on_date: "2026-12-18", kind: "income", amount: "120", category: "job", description: "Sign, 2 ft", method: null, job_id: null },
  ], { j1: { what: "+Sign" } });
  const lines = csv.trim().split("\r\n");
  assertEquals(lines[0], "Date,Type,Category,Amount,Description,Paid by/with,Job,Receipt");
  assertEquals(lines[1], `2026-12-18,Expense,Materials & supplies,-12.50,"'=HYPERLINK(""x"")",card,'+Sign,yes`);
  assertEquals(lines[2], `2026-12-18,Income,Job payment,120.00,"Sign, 2 ft",,,`);
});

Deno.test("mileage uses the IRS rate for the trip's date", () => {
  assertEquals(mileageRate("2026-06-30"), 0.725);
  assertEquals(mileageRate("2026-07-01"), 0.76);
  assertEquals(mileageRate("2024-05-01"), 0.67);
  assertEquals(mileageRate("2022-12-31"), null);
  assertEquals(mileageAmount(100, "2022-06-01"), null);
  assertEquals(mileageAmount(20, "2026-12-18"), 15.2);
  assertEquals(mileageAmount("12.5", "2026-03-01"), 9.06);
  assertEquals(mileageAmount(3, "2026-03-01"), 2.18); // 3 x 0.725 = 2.175, half rounds up
  assertEquals(mileageAmount("", "2026-12-18"), null);
  assertEquals(mileageAmount(-3, "2026-12-18"), null);
  assertEquals(milesIn("Mileage: 20 mi, deliver sign"), "20");
  assertEquals(milesIn("Mileage: 12.5 mi"), "12.5");
  assertEquals(milesIn("Gas"), "");
});
