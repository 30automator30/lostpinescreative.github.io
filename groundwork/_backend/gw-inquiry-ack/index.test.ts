// Confirmation texts from the audit form. Fakes PostgREST, Resend and Twilio.
// Run: deno test -A groundwork/_backend/gw-inquiry-ack/index.test.ts
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1";

Deno.env.set("SUPABASE_URL", "https://proj.supabase.co");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "srk");
Deno.env.set("RESEND_API_KEY", "re_test");
Deno.env.set("TWILIO_ACCOUNT_SID", "AC1");
Deno.env.set("TWILIO_AUTH_TOKEN", "twtok");

type Lead = { id: string; name: string; email: string; phone: string | null; acked_at: string | null; meta: Record<string, unknown> | null };
let leads: Lead[] = [], emails: Array<{ to: string[]; html: string }> = [], sms: URLSearchParams[] = [];
let textingOn = true, resendStatus = 200, twilioStatus = 200;

globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const ok = (b: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(b), { status }));
  const eq = (k: string) => url.searchParams.get(k)?.replace(/^eq\./, "");
  if (url.pathname.endsWith("/rpc/gw_inquiry_claim")) {
    const r = leads.find((l) => !l.acked_at);
    if (!r) return ok([]);
    r.acked_at = new Date().toISOString();
    return ok([{ ...r, meta: undefined, business_name: null, message: null, repeat: false }]);
  }
  if (url.pathname.endsWith("/rpc/gw_receipt_claim")) return ok([]);
  if (url.pathname.endsWith("/gw_reception_lines")) {
    assertEquals(eq("public_number"), "+17372256744");
    return ok([{ texting_enabled: textingOn }]);
  }
  if (url.pathname.endsWith("/gw_inquiries")) {
    if (init?.method === "PATCH") {
      Object.assign(leads.find((l) => l.id === eq("id"))!, JSON.parse(String(init.body)));
      return ok(null);
    }
    return ok(leads.filter((l) => eq("id") && !url.searchParams.get("id")!.startsWith("neq.") ? l.id === eq("id")
      : `neq.${l.id}` !== url.searchParams.get("id") && l.meta?.sms_to === eq("meta->>sms_to")));
  }
  if (url.host === "api.resend.com") { emails.push(JSON.parse(String(init!.body))); return ok({}, resendStatus); }
  if (url.host === "api.twilio.com") { sms.push(new URLSearchParams(String(init!.body))); return ok({}, twilioStatus); }
  throw new Error(`unexpected fetch ${url}`);
}) as typeof fetch;

let handler!: (r: Request) => Promise<Response>;
// deno-lint-ignore no-explicit-any
(Deno as any).serve = (h: typeof handler) => { handler = h; };
await import("./index.ts");

const run = () => handler(new Request("https://x", { method: "POST", headers: { origin: "https://lostpinescreative.com" } }));
const lead = (id: string, phone: string | null, meta: Record<string, unknown> | null): Lead =>
  ({ id, name: "Ann", email: `${id}@example.com`, phone, acked_at: null, meta });
const reset = (...l: Lead[]) => { leads = l; emails = []; sms = []; textingOn = true; resendStatus = 200; twilioStatus = 200; };
const YES = { source: "groundwork", sms_consent: true, sms_consent_text: "I agree" };

Deno.test("checked box: one confirmation from 737, emails still go, proof kept", async () => {
  reset(lead("a", "(512) 555-1234", YES));
  assertEquals((await run()).status, 200);
  await run();
  assertEquals(sms.length, 1);
  assertEquals([sms[0].get("To"), sms[0].get("From")], ["+15125551234", "+17372256744"]);
  assertMatch(sms[0].get("Body")!, /^Lost Pines Creative: You're signed up.*frequency varies.*data rates may apply.*HELP.*STOP/);
  assertEquals(emails.length, 2);
  assertMatch(emails[0].html, /Agreed to texts/);
  assertEquals(leads[0].meta!.sms_consent_text, "I agree");
});

Deno.test("no consent, switch off, or a number we don't text: emails only", async () => {
  for (const [phone, meta, on] of [
    ["5125551234", { source: "groundwork" }, true], ["5125551234", null, true], ["5125551234", { sms_consent: "true" }, true],
    ["5125551234", YES, false], ["8095550123", YES, true], ["+447700900123", YES, true], [null, YES, true],
  ] as const) {
    reset(lead("b", phone, meta)); textingOn = on;
    await run();
    assertEquals(sms.length, 0, JSON.stringify([phone, meta, on]));
    assertEquals(emails.length, 2);
  }
});

Deno.test("one text per number per day, however it's typed", async () => {
  reset(lead("c", "512-555-1234", YES), lead("d", "+1 512 555 1234", YES));
  await run();
  assertEquals(sms.length, 1);
  reset(lead("g", "512-555-1234", YES), lead("h", "5125551234", YES));
  await Promise.all([run(), run()]); // the form and the sweep at the same instant
  assert(sms.length <= 1, `${sms.length} texts`);
});

Deno.test("Twilio failing doesn't stop the receipt; a retried studio alert texts only once", async () => {
  reset(lead("e", "5125551234", YES)); twilioStatus = 500;
  assertEquals((await run()).status, 200);
  assertEquals(emails.length, 2);
  reset(lead("f", "5125551234", YES)); resendStatus = 500;
  await run();
  assertEquals(sms.length, 0);
  assert(leads[0].acked_at === null);
  resendStatus = 200;
  await run();
  assertEquals(sms.length, 1);
});
