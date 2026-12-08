/**
 * Consent-gated Klaviyo sync. Klaviyo is faked at the HTTP layer with its
 * documented JSON:API shapes; requests are captured so the tests assert
 * exactly what Ascend sends — and, above all, what it never sends.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { buildApp, type App } from "../../app.js";
import { makeRequest } from "../../shared/test-request.js";
import { setKlaviyoHttp, e164 } from "./klaviyo.js";

const call = makeRequest("owner");
let seq = 0;
const schema = () => `test_${process.pid}_${Date.now().toString(36)}_mk${seq++}`;
after(() => setKlaviyoHttp(null));

interface Sent { method: string; path: string; headers: Record<string, string>; body: any }

function fakeKlaviyo() {
  const sent: Sent[] = [];
  setKlaviyoHttp(async (url, init) => {
    const path = url.replace("https://a.klaviyo.com/api", "");
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    sent.push({ method: init?.method ?? "GET", path, headers, body: init?.body ? JSON.parse(String(init.body)) : null });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === "/lists/Xy12Ab") return json(200, { data: { type: "list", id: "Xy12Ab", attributes: { name: "POS customers" } } });
    if (path.startsWith("/lists/")) return json(404, { errors: [{ detail: "List not found" }] });
    if (path === "/profile-import") return json(200, { data: { type: "profile", id: "01PROFILE" } });
    if (path.endsWith("-jobs") || path === "/events") return new Response(null, { status: 202 });
    return json(404, {});
  });
  return sent;
}

async function customer(app: App, name: string, email: string | null, phone: string | null) {
  const r = await call(app.express, "POST", "/api/v1/customers", { name, email, phone });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json.id as string;
}

async function connectKlaviyo(app: App) {
  const r = await call(app.express, "PUT", "/api/v1/marketing/klaviyo", { apiKey: "pk_abcdefghijklmnop", listId: "Xy12Ab" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r;
}

test("e164: only well-formed international numbers are sent", () => {
  assert.equal(e164("+1 (312) 555-0199"), "+13125550199");
  assert.equal(e164("312-555-0199"), null);
  assert.equal(e164(null), null);
});

test("consent: recorded per channel, audited, defaults to no marketing", async () => {
  const app = await buildApp({ schema: schema() });
  const id = await customer(app, "Ana Diaz", "ana@example.com", "+13125550199");
  const row = await app.db.one<{ e: boolean; s: boolean }>("SELECT email_marketing_consent AS e, sms_marketing_consent AS s FROM customers WHERE id = @id", { id });
  assert.deepEqual(row, { e: false, s: false }, "opted out until the customer says yes");

  const r = await call(app.express, "PUT", `/api/v1/customers/${id}/marketing-consent`, { email: true }, "cashier");
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.email_marketing_consent, true);
  assert.equal(r.json.sms_marketing_consent, false, "untouched channel stays as it was");
  const audit = await app.db.one<{ n: string }>("SELECT count(*)::text AS n FROM audit_log WHERE action = 'customer.marketing_consent_changed' AND entity_id = @id", { id });
  assert.equal(audit?.n, "1");
  assert.equal((await call(app.express, "PUT", `/api/v1/customers/${id}/marketing-consent`, {})).status, 400);
});

test("klaviyo: connect validates the key + list; key never returned; owner-only", async () => {
  const app = await buildApp({ schema: schema() });
  const sent = fakeKlaviyo();
  const badList = await call(app.express, "PUT", "/api/v1/marketing/klaviyo", { apiKey: "pk_abcdefghijklmnop", listId: "Nope99" });
  assert.equal(badList.status, 502, "an unknown list is rejected, nothing saved");
  const r = await connectKlaviyo(app);
  assert.equal(r.json.listName, "POS customers");
  assert.equal(JSON.stringify(r.json).includes("pk_"), false, "API key never echoed");
  assert.equal(sent[0]!.headers["authorization"], "Klaviyo-API-Key pk_abcdefghijklmnop");
  assert.equal(sent[0]!.headers["revision"], "2024-10-15");
  const cashier = await call(app.express, "GET", "/api/v1/marketing/klaviyo", undefined, "cashier");
  assert.equal(cashier.status, 403);
});

test("klaviyo: opt-in subscribes, opt-out unsubscribes, all off the request path", async () => {
  const app = await buildApp({ schema: schema() });
  const sent = fakeKlaviyo();
  await connectKlaviyo(app);
  sent.length = 0;
  const id = await customer(app, "Ana Diaz", "ana@example.com", "+1 312 555 0199");

  await call(app.express, "PUT", `/api/v1/customers/${id}/marketing-consent`, { email: true, sms: true });
  assert.equal(sent.length, 0, "nothing sent inside the request");
  await app.drainJobs();
  assert.deepEqual(sent.map((s) => s.path), ["/profile-import", "/profile-subscription-bulk-create-jobs"]);
  assert.equal(sent[0]!.body.data.attributes.external_id, id);
  assert.equal(sent[0]!.body.data.attributes.first_name, "Ana");
  const sub = sent[1]!.body.data;
  assert.equal(sub.relationships.list.data.id, "Xy12Ab");
  assert.deepEqual(sub.attributes.profiles.data[0].attributes.subscriptions, {
    email: { marketing: { consent: "SUBSCRIBED" } }, sms: { marketing: { consent: "SUBSCRIBED" } },
  });
  assert.equal(sub.attributes.profiles.data[0].attributes.phone_number, "+13125550199");

  sent.length = 0;
  await call(app.express, "PUT", `/api/v1/customers/${id}/marketing-consent`, { sms: false });
  await app.drainJobs();
  const del = sent.find((s) => s.path === "/profile-subscription-bulk-delete-jobs");
  assert.ok(del, "SMS opt-out unsubscribes");
  assert.deepEqual(Object.keys(del!.body.data.attributes.profiles.data[0].attributes.subscriptions), ["sms"], "only the withdrawn channel");
});

test("klaviyo: orders are tracked for consenting customers only; a stale job never re-subscribes", async () => {
  const app = await buildApp({ schema: schema() });
  const sent = fakeKlaviyo();
  await connectKlaviyo(app);
  const yes = await customer(app, "Yes Person", "yes@example.com", null);
  const no = await customer(app, "No Person", "no@example.com", null);
  await call(app.express, "PUT", `/api/v1/customers/${yes}/marketing-consent`, { email: true });
  await app.drainJobs();

  const prod = await call(app.express, "POST", "/api/catalog/", { sku: `MK-${Date.now()}`, name: "Candle", price_cents: 1800 });
  await call(app.express, "POST", `/api/inventory/${prod.json.id}/receive`, { quantity: 10 });
  for (const cust of [yes, no]) {
    const o = await call(app.express, "POST", "/api/orders/", { stateCode: "CA", customerId: cust, lines: [{ productId: prod.json.id, quantity: 2 }] });
    assert.equal(o.status, 201, JSON.stringify(o.json));
    const pay = await call(app.express, "POST", "/api/payments/", { orderId: o.json.id, method: "cash", cashCents: o.json.total_cents });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
  }
  sent.length = 0;
  await app.drainJobs();
  const events = sent.filter((s) => s.path === "/events");
  assert.equal(events.length, 1, "only the consenting customer's order is sent");
  const ev = events[0]!.body.data.attributes;
  assert.equal(ev.metric.data.attributes.name, "Placed Order");
  assert.equal(ev.profile.data.attributes.external_id, yes);
  assert.ok(ev.unique_id, "deduplicated by order id");
  assert.deepEqual(ev.properties.ItemNames, ["Candle"]);
  assert.equal(JSON.stringify(sent).includes("no@example.com"), false, "the non-consenting customer never leaves Ascend");

  // Opt in then out before the worker runs: the queued opt-in must not subscribe them.
  await call(app.express, "PUT", `/api/v1/customers/${no}/marketing-consent`, { email: true });
  await app.db.query("UPDATE customers SET email_marketing_consent = false WHERE id = @id", { id: no });
  sent.length = 0;
  await app.drainJobs();
  assert.equal(sent.some((s) => s.path === "/profile-subscription-bulk-create-jobs"), false, "consent re-checked at send time");
});

test("klaviyo: not connected → nothing queued; backfill queues every consenting customer", async () => {
  const app = await buildApp({ schema: schema() });
  const sent = fakeKlaviyo();
  const id = await customer(app, "Early Bird", "early@example.com", null);
  await call(app.express, "PUT", `/api/v1/customers/${id}/marketing-consent`, { email: true });
  const queued = await app.db.one<{ n: string }>("SELECT count(*)::text AS n FROM job_queue WHERE type = 'marketing_push'");
  assert.equal(queued?.n, "0");

  await connectKlaviyo(app);
  const bf = await call(app.express, "POST", "/api/v1/marketing/klaviyo/backfill");
  assert.equal(bf.status, 202);
  assert.ok(bf.json.queued >= 1);
  sent.length = 0;
  await app.drainJobs();
  assert.ok(sent.some((s) => s.path === "/profile-import" && s.body.data.attributes.email === "early@example.com"));
});

test("klaviyo: an SMS-only subscriber's email address is never sent (security review)", async () => {
  const app = await buildApp({ schema: schema() });
  const sent = fakeKlaviyo();
  await connectKlaviyo(app);
  const id = await customer(app, "Sam Sms", "sam@example.com", "+13125550111");
  await call(app.express, "PUT", `/api/v1/customers/${id}/marketing-consent`, { sms: true });
  sent.length = 0;
  await app.drainJobs();
  assert.ok(sent.some((s) => s.path === "/profile-subscription-bulk-create-jobs"));
  assert.equal(JSON.stringify(sent).includes("sam@example.com"), false, "email not sent without email consent");
  assert.ok(JSON.stringify(sent).includes("+13125550111"));
});
