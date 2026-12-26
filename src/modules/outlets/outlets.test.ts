import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp, type App } from "../../app.js";

let __seq = 0;
const __schema = () => `test_${process.pid}_${Date.now().toString(36)}_${__seq++}`;
async function freshApp(): Promise<App> { return buildApp({ schema: __schema() }); }
async function call(app: App, method: string, path: string, body?: unknown) {
  const { default: request } = await import("./test-request.js");
  return request(app.express, method, path, body);
}

test("create outlet and list it", async () => {
  const app = await freshApp();
  const r = await call(app, "POST", "/api/outlets/", { name: "Main Street", timezone: "America/New_York" });
  assert.equal(r.status, 201);
  assert.ok(r.json.id.startsWith("otl_"));
  assert.equal(r.json.name, "Main Street");
  assert.equal(r.json.timezone, "America/New_York");
  assert.equal(r.json.tenant_id, "tnt_demo");

  const list = await call(app, "GET", "/api/outlets/");
  assert.equal(list.status, 200);
  assert.ok(list.json.items.some((o: { id: string }) => o.id === r.json.id));
});

test("add a register to an outlet", async () => {
  const app = await freshApp();
  const outlet = (await call(app, "POST", "/api/outlets/", { name: "Downtown" })).json;

  const reg = await call(app, "POST", `/api/outlets/${outlet.id}/registers`, { name: "Till 1" });
  assert.equal(reg.status, 201);
  assert.ok(reg.json.id.startsWith("reg_"));
  assert.equal(reg.json.name, "Till 1");
  assert.equal(reg.json.status, "closed");
  assert.equal(reg.json.outlet_id, outlet.id);

  // Register appears nested in outlet list
  const list = await call(app, "GET", "/api/outlets/");
  const found = list.json.items.find((o: { id: string }) => o.id === outlet.id);
  assert.ok(found, "outlet in list");
  assert.equal(found.registers.length, 1);
  assert.equal(found.registers[0].name, "Till 1");
});

test("open and close a register session", async () => {
  const app = await freshApp();
  const outlet = (await call(app, "POST", "/api/outlets/", { name: "Uptown" })).json;
  const reg = (await call(app, "POST", `/api/outlets/${outlet.id}/registers`, { name: "Till A" })).json;

  // Open session
  const opened = await call(app, "POST", `/api/outlets/registers/${reg.id}/open`, { openingFloatCents: 20000 });
  assert.equal(opened.status, 201);
  assert.equal(opened.json.status, "open");
  assert.equal(opened.json.opening_float_cents, 20000);
  assert.equal(opened.json.closing_float_cents, null);

  // Opening twice should fail
  const dupe = await call(app, "POST", `/api/outlets/registers/${reg.id}/open`, { openingFloatCents: 0 });
  assert.equal(dupe.status, 409);

  // Close session
  const closed = await call(app, "POST", `/api/outlets/registers/${reg.id}/close`, {
    countedCashCents: 19500,
    closingFloatCents: 19500,
  });
  assert.equal(closed.status, 200);
  assert.equal(closed.json.status, "closed");
  assert.equal(closed.json.counted_cash_cents, 19500);
  // variance = expectedCash - counted = 20000 - 19500 = +500
  assert.equal(closed.json.variance_cents, 500);
});

test("expected cash endpoint returns a total", async () => {
  const app = await freshApp();
  const outlet = (await call(app, "POST", "/api/outlets/", { name: "Westside" })).json;
  const reg = (await call(app, "POST", `/api/outlets/${outlet.id}/registers`, { name: "Till W" })).json;
  await call(app, "POST", `/api/outlets/registers/${reg.id}/open`, { openingFloatCents: 10000 });

  const ec = await call(app, "GET", `/api/outlets/registers/${reg.id}/expected-cash`);
  assert.equal(ec.status, 200);
  assert.ok(typeof ec.json.expectedCashCents === "number");
});

test("creating an outlet requires a name", async () => {
  const app = await freshApp();
  const r = await call(app, "POST", "/api/outlets/", { timezone: "UTC" });
  assert.equal(r.status, 400);
});

// ── Cash count by denomination at close (Lightspeed parity) ────────────────
async function openTill(app: App, floatCents: number) {
  const outlet = (await call(app, "POST", "/api/outlets/", { name: `Denom ${Date.now()}` })).json;
  const reg = (await call(app, "POST", `/api/outlets/${outlet.id}/registers`, { name: "Till D" })).json;
  await call(app, "POST", `/api/outlets/registers/${reg.id}/open`, { openingFloatCents: floatCents });
  return reg.id as string;
}

test("close by denomination: server tallies the total, stores the breakdown, computes variance", async () => {
  const app = await freshApp();
  const regId = await openTill(app, 20000);

  // 4×$20 + 9×$10 + 5×$5 + 3×25¢ + 0×$1 = 8000 + 9000 + 2500 + 75 = 19575
  const closed = await call(app, "POST", `/api/outlets/registers/${regId}/close`, {
    denominations: [
      { valueCents: 25, count: 3 }, { valueCents: 2000, count: 4 }, { valueCents: 1000, count: 9 },
      { valueCents: 500, count: 5 }, { valueCents: 100, count: 0 },
    ],
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.json));
  assert.equal(closed.json.counted_cash_cents, 19575);
  assert.equal(closed.json.variance_cents, 425, "expected 20000 − counted 19575 = 425 short");
  assert.deepEqual(closed.json.counted_denominations, [
    { valueCents: 2000, count: 4 }, { valueCents: 1000, count: 9 }, { valueCents: 500, count: 5 }, { valueCents: 25, count: 3 },
  ], "zero rows dropped, largest first");

  const sessions = await call(app, "GET", `/api/outlets/registers/${regId}/sessions`);
  assert.deepEqual(sessions.json.items[0].counted_denominations, closed.json.counted_denominations, "breakdown persisted");
});

test("close by denomination: a total that disagrees with the breakdown is rejected, nothing closes", async () => {
  const app = await freshApp();
  const regId = await openTill(app, 5000);
  const bad = await call(app, "POST", `/api/outlets/registers/${regId}/close`, {
    countedCashCents: 5000, denominations: [{ valueCents: 2000, count: 2 }],
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, "count_mismatch");
  const dup = await call(app, "POST", `/api/outlets/registers/${regId}/close`, {
    denominations: [{ valueCents: 2000, count: 1 }, { valueCents: 2000, count: 1 }],
  });
  assert.equal(dup.status, 400, "duplicate denomination rejected");
  const neither = await call(app, "POST", `/api/outlets/registers/${regId}/close`, { closingFloatCents: 0 });
  assert.equal(neither.status, 400, "must send a total or a breakdown");

  // Session is still open after the rejected attempts; a matching total+breakdown closes it.
  const ok = await call(app, "POST", `/api/outlets/registers/${regId}/close`, {
    countedCashCents: 5000, denominations: [{ valueCents: 2000, count: 2 }, { valueCents: 1000, count: 1 }],
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.variance_cents, 0);
});

test("close with a plain total still works and stores no breakdown", async () => {
  const app = await freshApp();
  const regId = await openTill(app, 1000);
  const closed = await call(app, "POST", `/api/outlets/registers/${regId}/close`, { countedCashCents: 1000 });
  assert.equal(closed.status, 200);
  assert.equal(closed.json.counted_denominations, null);
});

test("denomination sets: base currency by default, explicit currency on request", async () => {
  const app = await freshApp();
  const usd = await call(app, "GET", "/api/outlets/denominations");
  assert.equal(usd.status, 200);
  assert.equal(usd.json.currency, "USD");
  assert.ok(usd.json.denominations.some((d: { valueCents: number }) => d.valueCents === 2000));
  const values = usd.json.denominations.map((d: { valueCents: number }) => d.valueCents);
  assert.equal(new Set(values).size, values.length, "one row per value");
  const gbp = await call(app, "GET", "/api/outlets/denominations?currency=gbp");
  assert.equal(gbp.json.currency, "GBP");
  assert.equal(gbp.json.denominations[0].label, "£50");
});
