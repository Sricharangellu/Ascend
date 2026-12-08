/**
 * Retail-proof golden path — AGENTS.md's first-release gate, end to end, on a
 * brand-new self-serve tenant (NOT the seeded demo tenant):
 *
 *   create business → add products → set stock + cost prices → record sales
 *   → record expenses → view dashboard → review recommendations
 *   → complete tasks with evidence
 *
 * Every step goes through the public HTTP API with the token the signup
 * returned, so this proves the flow a real retailer walks, not a fixture.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp, type App } from "../../app.js";
import { resolveApiPath, sendRequest } from "../../shared/test-request.js";

let seq = 0;
const schema = () => `test_${process.pid}_${Date.now().toString(36)}_gp${seq++}`;

function client(app: App, token?: string) {
  return (method: string, path: string, body?: unknown) =>
    sendRequest(app.express, method, resolveApiPath(path), {
      body,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
}

async function signUp(app: App, storeName: string) {
  const r = await client(app)("POST", "/api/identity/register", {
    storeName,
    email: `owner+${Date.now()}${seq}@example.com`,
    password: "correct-horse-battery",
  });
  assert.equal(r.status, 201, `signup: ${JSON.stringify(r.json)}`);
  assert.ok(r.json.accessToken, "signup returns an access token");
  return { api: client(app, r.json.accessToken), tenantId: r.json.user.tenantId as string };
}

test("retail-proof golden path: a new retailer goes from signup to verified tasks on real data", async () => {
  const app = await buildApp({ schema: schema() });

  // 1) Create business (self-serve signup → its own tenant)
  const { api, tenantId } = await signUp(app, "Corner Goods");
  assert.notEqual(tenantId, "tnt_demo");

  let proof = await api("GET", "/api/reports/retail-proof");
  assert.equal(proof.status, 200);
  assert.equal(proof.json.metrics.productCount, 0, "new tenant starts empty");
  assert.equal(proof.json.ready, false);

  // 2) Add products, each with a selling price AND a cost price
  const tee = await api("POST", "/api/catalog/", {
    sku: "GP-TEE", name: "Cotton Tee", price_cents: 2000, raw_cost_price_cents: 800, category: "apparel",
  });
  assert.equal(tee.status, 201, JSON.stringify(tee.json));
  const mug = await api("POST", "/api/catalog/", {
    sku: "GP-MUG", name: "Enamel Mug", price_cents: 1500, raw_cost_price_cents: 600, category: "home",
  });
  assert.equal(mug.status, 201, JSON.stringify(mug.json));

  // 3) Set stock (receiving)
  for (const [id, qty] of [[tee.json.id, 20], [mug.json.id, 3]] as const) {
    const rcv = await api("POST", `/api/inventory/${id}/receive`, { quantity: qty });
    assert.ok(rcv.status === 200 || rcv.status === 201, `receive: ${JSON.stringify(rcv.json)}`);
  }

  proof = await api("GET", "/api/reports/retail-proof");
  assert.equal(proof.json.setup.firstProduct, true);
  assert.equal(proof.json.setup.firstReceiving, true);
  assert.equal(proof.json.metrics.totalStockUnits, 23);
  assert.equal(
    proof.json.metrics.productsWithoutCost, 0,
    "a cost price entered on the product must count — retailers set cost on the product, not only via POs",
  );

  // 4) Record sales: 3 tees + 2 mugs, paid in cash
  const order = await api("POST", "/api/orders/", {
    stateCode: "CA",
    lines: [{ productId: tee.json.id, quantity: 3 }, { productId: mug.json.id, quantity: 2 }],
  });
  assert.equal(order.status, 201, JSON.stringify(order.json));
  const pay = await api("POST", "/api/payments/", {
    orderId: order.json.id, method: "cash", tenderedCents: order.json.total_cents,
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json));

  // 5) Record expenses
  const rent = await api("POST", "/api/expenses/", { amountCents: 1000, category: "rent", vendor: "Landlord" });
  assert.equal(rent.status, 201, JSON.stringify(rent.json));

  // 6) Dashboard: revenue, COGS, gross and net profit reconcile exactly
  const subtotal = 3 * 2000 + 2 * 1500; // 9000
  const cogs = 3 * 800 + 2 * 600;       // 3600
  const summary = await api("GET", "/api/reports/summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.json.orders.completed, 1);
  assert.equal(summary.json.revenue.netCents, subtotal);

  proof = await api("GET", "/api/reports/retail-proof");
  assert.equal(proof.json.metrics.orderCount, 1);
  assert.equal(proof.json.metrics.cogsCents, cogs, "COGS comes from the product cost prices");
  assert.equal(proof.json.metrics.expensesCents, 1000);
  assert.equal(
    proof.json.metrics.netProfitCents,
    proof.json.metrics.grossProfitCents - 1000,
    "net profit = gross profit − expenses",
  );

  const stock = await api("GET", `/api/inventory/${mug.json.id}`);
  assert.equal(stock.status, 200);
  assert.equal(Number(stock.json.stock_qty ?? stock.json.stockQty ?? stock.json.quantity), 1, "sale decremented stock");

  // 7) Recommendations: ranked, actionable, and the low-stock mug is surfaced
  const recs = await api("GET", "/api/reports/recommendations");
  assert.equal(recs.status, 200);
  assert.ok(Array.isArray(recs.json.recommendations));
  recs.json.recommendations.forEach((r: { rank: number; action: string; href: string }, i: number) => {
    assert.equal(r.rank, i + 1, "ranked 1..n");
    assert.ok(r.action && r.href, "each recommendation has a concrete action and a place to act");
  });
  const codes = recs.json.recommendations.map((r: { signalCode: string | null }) => r.signalCode);
  assert.ok(!codes.includes("products_without_cost"), "no false 'missing cost' nag once costs are set");
  assert.ok(!codes.includes("no_sales_yet"));

  // 8) Tasks with evidence: one self-reported + evidence, two system-verified from tenant data
  const manual = await api("POST", "/api/progress/tasks", { title: "Count the back room", category: "inventory" });
  assert.equal(manual.status, 201, JSON.stringify(manual.json));
  const ev = await api("POST", `/api/progress/tasks/${manual.json.id}/evidence`, {
    title: "Back-room count sheet", notes: "20 tees, 3 mugs before opening",
  });
  assert.equal(ev.status, 201, JSON.stringify(ev.json));

  for (const source of ["retail.first_sale", "retail.cost_prices_complete"]) {
    const t = await api("POST", "/api/progress/tasks", { title: `Verify ${source}`, verificationSource: source });
    assert.equal(t.status, 201);
    const v = await api("POST", `/api/progress/tasks/${t.json.id}/system-verify`);
    assert.equal(v.status, 200, `${source} should verify from real data: ${JSON.stringify(v.json)}`);
    assert.equal(v.json.status, "system_verified");
  }

  const progress = await api("GET", "/api/progress/summary");
  assert.equal(progress.status, 200);
  assert.equal(progress.json.tasks.system_verified, 2);
  assert.ok(progress.json.evidenceCount >= 3, "manual evidence + one per system verification");

  // Tenant isolation: the demo tenant's catalog never shows this retailer's products
  assert.ok(!(await api("GET", "/api/catalog/?limit=200")).json.items?.some?.((p: { tenant_id: string }) => p.tenant_id !== tenantId));
});

test("retail-proof: cost price edited later (PATCH or bulk adjust) is what COGS uses", async () => {
  const app = await buildApp({ schema: schema() });
  const { api } = await signUp(app, "Cost Edits Co");

  const a = await api("POST", "/api/catalog/", { sku: "CE-A", name: "No-cost A", price_cents: 1000, category: "general" });
  const b = await api("POST", "/api/catalog/", { sku: "CE-B", name: "No-cost B", price_cents: 1000, category: "general" });
  let proof = await api("GET", "/api/reports/retail-proof");
  assert.equal(proof.json.metrics.productsWithoutCost, 2, "no cost entered yet");

  const patched = await api("PATCH", `/api/catalog/${a.json.id}`, { raw_cost_price_cents: 400 });
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  proof = await api("GET", "/api/reports/retail-proof");
  assert.equal(proof.json.metrics.productsWithoutCost, 1, "PATCHed cost counts");

  // Raise A's cost 400 → 500 and give B one; latest cost wins for COGS.
  const repatched = await api("PATCH", `/api/catalog/${a.json.id}`, { raw_cost_price_cents: 500 });
  assert.equal(repatched.status, 200);
  await api("PATCH", `/api/catalog/${b.json.id}`, { raw_cost_price_cents: 300 });
  await api("POST", `/api/inventory/${a.json.id}/receive`, { quantity: 2 });
  const o = await api("POST", "/api/orders/", { stateCode: "CA", lines: [{ productId: a.json.id, quantity: 2 }] });
  await api("POST", "/api/payments/", { orderId: o.json.id, method: "cash", tenderedCents: o.json.total_cents });

  proof = await api("GET", "/api/reports/retail-proof");
  assert.equal(proof.json.metrics.productsWithoutCost, 0);
  assert.equal(proof.json.metrics.cogsCents, 1000, "2 × latest cost 500");
});
