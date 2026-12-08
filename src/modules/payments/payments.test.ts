import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp, type App } from "../../app.js";

// Per-test schema isolation against the shared Postgres instance.
let __seq = 0;
const __schema = () => `test_${process.pid}_${Date.now().toString(36)}_${__seq++}`;
import type { DomainEvent } from "../../shared/types.js";

interface SeedOpts {
  id: string;
  totalCents: number;
  status?: string;
}

async function seedOrder(app: App, opts: SeedOpts): Promise<void> {
  const now = Date.now();
  await app.db.query(
    `INSERT INTO orders
       (id, tenant_id, order_number, state_code, status, subtotal_cents,
        discount_cents, tax_cents, total_cents, customer_id, created_at, updated_at)
     VALUES (?, 'tnt_demo', ?, 'CA', ?, ?, 0, 0, ?, NULL, ?, ?)`,
    [opts.id, `ON-${opts.id}`, opts.status ?? "open", opts.totalCents, opts.totalCents, now, now],
  );
}

/** Inject a POST /api/payments/ capture via the service path (HTTP-free). */
function capture(app: App, body: unknown, role: string = "owner") {
  // Exercise the real service through the registered route handler by calling
  // the module service indirectly is awkward; instead use a lightweight
  // in-process request against the express app.
  return request(app, "POST", "/api/payments/", body, role);
}

interface HttpResult {
  status: number;
  body: any;
}

function request(
  app: App,
  method: string,
  path: string,
  body?: unknown,
  role: string = "owner",
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    Promise.all([import("node:http"), import("jsonwebtoken")]).then(([{ default: http }, { default: jwt }]) => {
      const token = jwt.sign(
        { sub: `usr_demo_${role}`, tenantId: "tnt_demo", role },
        process.env.JWT_SECRET ?? "test-secret-finder-pos",
        { expiresIn: "1h" },
      );
      const reqPath =
        path.startsWith("/api/") && !path.startsWith("/api/v1/") && !path.startsWith("/api/identity/")
          ? path.replace("/api/", "/api/v1/")
          : path;
      const server = app.express.listen(0, () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const data = body === undefined ? undefined : JSON.stringify(body);
        const req = http.request(
          {
            host: "127.0.0.1",
            port,
            method,
            path: reqPath,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              ...(data ? { "content-length": Buffer.byteLength(data) } : {}),
            },
          },
          (res) => {
            let raw = "";
            res.on("data", (c) => (raw += c));
            res.on("end", () => {
              server.close();
              resolve({
                status: res.statusCode ?? 0,
                body: raw ? JSON.parse(raw) : undefined,
              });
            });
          },
        );
        req.on("error", (e) => {
          server.close();
          reject(e);
        });
        if (data) req.write(data);
        req.end();
      });
    });
  });
}

test("exact cash payment captures with no change", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_exact", totalCents: 1000 });

  const res = await capture(app, {
    orderId: "ord_exact",
    method: "cash",
    tenderedCents: 1000,
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.method, "cash");
  assert.equal(res.body.amount_cents, 1000);
  assert.equal(res.body.cash_cents, 1000);
  assert.equal(res.body.change_cents, 0);
  assert.equal(res.body.status, "captured");
  assert.match(res.body.id, /^pay_/);
});

test("cashier can capture a payment (unguarded by design — TenderScreen calls this on every routine sale)", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_cashier_capture", totalCents: 1000 });

  const res = await capture(app, {
    orderId: "ord_cashier_capture",
    method: "cash",
    tenderedCents: 1000,
  }, "cashier");

  assert.equal(res.status, 201);
  assert.equal(res.body.status, "captured");
});

test("cash payment with change computes change correctly", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_change", totalCents: 1000 });

  const res = await capture(app, {
    orderId: "ord_change",
    method: "cash",
    tenderedCents: 1500,
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.change_cents, 500);
  assert.equal(res.body.cash_cents, 1500);
  assert.equal(res.body.amount_cents, 1000);
});

test("insufficient cash is rejected with 400", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_short", totalCents: 1000 });

  const res = await capture(app, {
    orderId: "ord_short",
    method: "cash",
    tenderedCents: 500,
  });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "bad_request");
});

test("card payment captures with auth code and last4", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_card", totalCents: 2599 });

  const res = await capture(app, {
    orderId: "ord_card",
    method: "card",
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.method, "card");
  assert.equal(res.body.card_cents, 2599);
  assert.equal(res.body.amount_cents, 2599);
  assert.equal(res.body.change_cents, 0);
  assert.equal(res.body.status, "captured");
  assert.ok(res.body.auth_code, "auth_code present");
  assert.match(res.body.auth_code, /^SIM-/);
  assert.match(res.body.card_last4, /^\d{4}$/);
});

test("split tender splits cash + card and applies change to cash overage", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_split", totalCents: 3000 });

  const res = await capture(app, {
    orderId: "ord_split",
    method: "split",
    cashCents: 1200,
    cardCents: 2000,
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.method, "split");
  assert.equal(res.body.cash_cents, 1200);
  assert.equal(res.body.card_cents, 2000);
  assert.equal(res.body.change_cents, 200); // 3200 tendered - 3000 owed
  assert.equal(res.body.amount_cents, 3000);
  assert.ok(res.body.auth_code, "card portion has auth code");
});

test("split tender below owed is rejected", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_split_short", totalCents: 3000 });

  const res = await capture(app, {
    orderId: "ord_split_short",
    method: "split",
    cashCents: 500,
    cardCents: 1000,
  });

  assert.equal(res.status, 400);
});

test("split tender that overcharges the card is rejected (change is cash-only)", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_split_overcard", totalCents: 5000 });

  // Card alone exceeds owed. Capturing this would report $10 cash change that
  // was never tendered, so it must be rejected.
  const res = await capture(app, {
    orderId: "ord_split_overcard",
    method: "split",
    cashCents: 0,
    cardCents: 6000,
  });

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "bad_request");
});

test("split tender with card at exactly owed and overage from cash captures", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_split_cashover", totalCents: 5000 });

  // Card == owed, plus extra cash. Change must equal the cash overage only.
  const res = await capture(app, {
    orderId: "ord_split_cashover",
    method: "split",
    cashCents: 1000,
    cardCents: 5000,
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.cash_cents, 1000);
  assert.equal(res.body.card_cents, 5000);
  assert.equal(res.body.change_cents, 1000); // overage drawn from cash
  assert.ok(res.body.change_cents <= res.body.cash_cents);
});

test("unknown order returns 404", async () => {
  const app = await buildApp({ schema: __schema() });

  const res = await capture(app, {
    orderId: "ord_nope",
    method: "cash",
    tenderedCents: 1000,
  });

  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, "not_found");
});

test("already completed order returns 409 conflict", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_done", totalCents: 1000, status: "completed" });

  const res = await capture(app, {
    orderId: "ord_done",
    method: "cash",
    tenderedCents: 1000,
  });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, "conflict");
});

test("payment.captured event fires on successful capture", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_evt", totalCents: 1000 });

  const received: DomainEvent[] = [];
  app.events.on("payment.captured", (e) => { received.push(e); });

  const res = await capture(app, {
    orderId: "ord_evt",
    method: "cash",
    tenderedCents: 1200,
  });

  assert.equal(res.status, 201);
  assert.equal(received.length, 1);
  const payload = received[0].payload as {
    id: string;
    orderId: string;
    method: string;
    amountCents: number;
    changeCents: number;
  };
  assert.equal(payload.orderId, "ord_evt");
  assert.equal(payload.method, "cash");
  assert.equal(payload.amountCents, 1000);
  assert.equal(payload.changeCents, 200);
  assert.equal(payload.id, res.body.id);
});

test("GET /:id fetches a payment, 404 when missing", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_get", totalCents: 1000 });

  const created = await capture(app, {
    orderId: "ord_get",
    method: "cash",
    tenderedCents: 1000,
  });
  const id = created.body.id as string;

  const found = await request(app, "GET", `/api/payments/${id}`);
  assert.equal(found.status, 200);
  assert.equal(found.body.id, id);

  const missing = await request(app, "GET", "/api/payments/pay_missing");
  assert.equal(missing.status, 404);
});

test("GET /?orderId= lists payments for an order", async () => {
  const app = await buildApp({ schema: __schema() });
  // Two distinct orders, each paid once. (A captured payment completes its
  // order via the payment.captured -> order.markCompleted flow, so the same
  // order cannot be fully paid twice — see the 409 test above.)
  await seedOrder(app, { id: "ord_list_a", totalCents: 500 });
  await seedOrder(app, { id: "ord_list_b", totalCents: 700 });

  await capture(app, { orderId: "ord_list_a", method: "cash", tenderedCents: 500 });
  await capture(app, { orderId: "ord_list_b", method: "cash", tenderedCents: 700 });

  const listA = await request(app, "GET", "/api/payments/?orderId=ord_list_a");
  assert.equal(listA.status, 200);
  assert.equal(Array.isArray(listA.body), true);
  assert.equal(listA.body.length, 1);
  assert.equal(listA.body[0].order_id, "ord_list_a");

  const listB = await request(app, "GET", "/api/payments/?orderId=ord_list_b");
  assert.equal(listB.body.length, 1);
});

/** Count the payment rows for an order (asserts no duplicate charge). */
async function paymentCount(app: App, orderId: string): Promise<number> {
  const row = await app.db.one<{ n: number }>(
    "SELECT COUNT(*) AS n FROM payments WHERE order_id = ? AND tenant_id = 'tnt_demo'",
    [orderId],
  );
  return Number(row?.n ?? 0);
}

test("retried capture with same idempotency key returns the cached payment and does NOT re-charge", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_idem", totalCents: 1000 });

  const first = await capture(app, {
    orderId: "ord_idem",
    method: "cash",
    tenderedCents: 1000,
    idempotencyKey: "idem-key-1",
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.status, "captured");
  assert.equal(await paymentCount(app, "ord_idem"), 1);

  // Replay the exact same request (e.g. a network retry). The capture must
  // short-circuit on the idempotency key and return the original record byte
  // for byte — crucially without inserting a second payments row.
  const retry = await capture(app, {
    orderId: "ord_idem",
    method: "cash",
    tenderedCents: 1000,
    idempotencyKey: "idem-key-1",
  });
  assert.equal(retry.status, 201);
  assert.equal(retry.body.id, first.body.id, "retry must return the same payment id");
  assert.deepEqual(retry.body, first.body, "retry must return the identical record");
  assert.equal(await paymentCount(app, "ord_idem"), 1, "no second payment may be created");
});

test("a fresh idempotency key on an already-paid order is not served from cache (409)", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_idem2", totalCents: 1000 });

  const first = await capture(app, {
    orderId: "ord_idem2",
    method: "cash",
    tenderedCents: 1000,
    idempotencyKey: "idem-A",
  });
  assert.equal(first.status, 201);

  // The first capture completed the order. A DIFFERENT key is a distinct
  // request, so it must miss the cache and hit the closed-order guard rather
  // than silently returning the prior payment.
  const other = await capture(app, {
    orderId: "ord_idem2",
    method: "cash",
    tenderedCents: 1000,
    idempotencyKey: "idem-B",
  });
  assert.equal(other.status, 409);
  assert.equal(await paymentCount(app, "ord_idem2"), 1);
});

test("reusing an idempotency key with a DIFFERENT request is rejected (409) and does not re-charge", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_idem3a", totalCents: 1000 });
  await seedOrder(app, { id: "ord_idem3b", totalCents: 2000 });

  const first = await capture(app, {
    orderId: "ord_idem3a",
    method: "cash",
    tenderedCents: 1000,
    idempotencyKey: "idem-reuse",
  });
  assert.equal(first.status, 201);

  // Same key, different order/amount: this is a client error (the key was
  // already bound to a different request), not a safe replay. It must 409
  // rather than silently returning the first order's payment, and must not
  // create a payment against the second order.
  const conflicting = await capture(app, {
    orderId: "ord_idem3b",
    method: "cash",
    tenderedCents: 2000,
    idempotencyKey: "idem-reuse",
  });
  assert.equal(conflicting.status, 409);
  assert.equal(await paymentCount(app, "ord_idem3b"), 0);

  // The genuine retry (identical request) still returns the original record.
  const replay = await capture(app, {
    orderId: "ord_idem3a",
    method: "cash",
    tenderedCents: 1000,
    idempotencyKey: "idem-reuse",
  });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, first.body.id);
  assert.equal(await paymentCount(app, "ord_idem3a"), 1);
});

test("gift_card tender captures and draws down balance atomically", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_gc_ok", totalCents: 1500 });

  const issued = await request(app, "POST", "/api/v1/giftcards/", { amountCents: 5000 }, "manager");
  assert.equal(issued.status, 201);
  const code = issued.body.code as string;

  const res = await capture(app, {
    orderId: "ord_gc_ok",
    method: "gift_card",
    giftCardCode: code,
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.method, "gift_card");
  assert.equal(res.body.amount_cents, 1500);
  assert.equal(res.body.status, "captured");

  const card = await request(app, "GET", `/api/v1/giftcards/${code}`, undefined, "cashier");
  assert.equal(card.status, 200);
  assert.equal(card.body.balance_cents, 3500);
  assert.equal(card.body.status, "active");
});

test("gift_card tender rejects insufficient balance without creating a payment", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_gc_short", totalCents: 5000 });

  const issued = await request(app, "POST", "/api/v1/giftcards/", { amountCents: 1000 }, "manager");
  assert.equal(issued.status, 201);
  const code = issued.body.code as string;

  const res = await capture(app, {
    orderId: "ord_gc_short",
    method: "gift_card",
    giftCardCode: code,
  });
  assert.equal(res.status, 400);
  assert.equal(await paymentCount(app, "ord_gc_short"), 0);

  const card = await request(app, "GET", `/api/v1/giftcards/${code}`, undefined, "cashier");
  assert.equal(card.body.balance_cents, 1000);
});

test("gift_card tender requires giftCardCode", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_gc_nocode", totalCents: 1000 });
  const res = await capture(app, { orderId: "ord_gc_nocode", method: "gift_card" });
  assert.equal(res.status, 400);
});

// ── Tips (Lightspeed parity) + ledger posting with change ──────────────────
async function journalFor(app: App, paymentId: string) {
  const rows = await app.db.query<{ account_code: string; debit_cents: string; credit_cents: string }>(
    "SELECT account_code, debit_cents::text, credit_cents::text FROM journal_entries WHERE doc_type = 'pos_payment' AND doc_id = @id ORDER BY account_code",
    { id: paymentId });
  return Object.fromEntries(rows.map((r) => [r.account_code, Number(r.debit_cents) - Number(r.credit_cents)]));
}

test("cash sale with change posts the full sale, not sale − change (regression)", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_change", totalCents: 9000 });
  const r = await capture(app, { orderId: "ord_change", method: "cash", cashCents: 10000 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.change_cents, 1000);
  // A $90 sale paid with $100: cash +9000, revenue 9000. It used to post 8000.
  assert.deepEqual(await journalFor(app, r.body.id), { "1000": 9000, "4000": -9000 });
});

test("cash tip: customer pays order + tip, change is from the total, tip goes to Tips Payable", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_tip_cash", totalCents: 4000 });
  const short = await capture(app, { orderId: "ord_tip_cash", method: "cash", cashCents: 4500, tipCents: 600 });
  assert.equal(short.status, 400, "tender must cover order + tip");

  const r = await capture(app, { orderId: "ord_tip_cash", method: "cash", cashCents: 5000, tipCents: 600 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.amount_cents, 4000, "order amount (revenue) excludes the tip");
  assert.equal(r.body.tip_cents, 600);
  assert.equal(r.body.change_cents, 400, "5000 − (4000 + 600)");
  assert.equal(r.body.collected_by, "usr_demo_owner");
  assert.deepEqual(await journalFor(app, r.body.id), { "1000": 4600, "2300": -600, "4000": -4000 });
});

test("split tip: card may cover order + tip; tip limits and unsupported tenders are rejected", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_tip_split", totalCents: 3000 });
  const tooBig = await capture(app, { orderId: "ord_tip_split", method: "split", cashCents: 7000, cardCents: 0, tipCents: 3001 });
  assert.equal(tooBig.status, 400);
  assert.equal(tooBig.body.error.code, "tip_too_large");

  const r = await capture(app, { orderId: "ord_tip_split", method: "split", cashCents: 1000, cardCents: 2500, tipCents: 500 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.change_cents, 0);
  assert.equal(r.body.tip_cents, 500);

  await seedOrder(app, { id: "ord_tip_gc", totalCents: 1000 });
  const gc = await capture(app, { orderId: "ord_tip_gc", method: "gift_card", giftCardCode: "GC-X", tipCents: 100 });
  assert.equal(gc.status, 400);
  assert.equal(gc.body.error.code, "tip_not_supported");
});

test("tips report: totals by tender and by staff, manager-only, window-bounded", async () => {
  const app = await buildApp({ schema: __schema() });
  await seedOrder(app, { id: "ord_tr_1", totalCents: 2000 });
  await seedOrder(app, { id: "ord_tr_2", totalCents: 2000 });
  await seedOrder(app, { id: "ord_tr_3", totalCents: 2000 });
  await capture(app, { orderId: "ord_tr_1", method: "cash", cashCents: 2300, tipCents: 300 }, "cashier");
  await capture(app, { orderId: "ord_tr_2", method: "split", cashCents: 2000, cardCents: 500, tipCents: 500 }, "cashier");
  await capture(app, { orderId: "ord_tr_3", method: "cash", cashCents: 2000 }, "manager"); // no tip

  const denied = await request(app, "GET", "/api/payments/tips", undefined, "cashier");
  assert.equal(denied.status, 403);

  const rep = await request(app, "GET", "/api/payments/tips", undefined, "manager");
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.equal(rep.body.totalTipsCents, 800);
  assert.equal(rep.body.paymentCount, 2, "untipped payments excluded");
  assert.deepEqual(rep.body.byStaff, [{ userId: "usr_demo_cashier", tipsCents: 800, count: 2 }]);
  assert.deepEqual(rep.body.byMethod.map((m: { method: string }) => m.method).sort(), ["cash", "split"]);

  const past = await request(app, "GET", `/api/payments/tips?from=0&to=${Date.now() - 3_600_000}`, undefined, "manager");
  assert.equal(past.body.totalTipsCents, 0, "outside the window");
});

// ── Security review 2026-12-08: the recorded card amount must be what the card paid ──
import { setPaymentGatewayForTests } from "./service.js";

function fakeGateway(intents: Record<string, { amountReceivedCents: number; metadata: Record<string, string> }>) {
  setPaymentGatewayForTests({
    name: "fake",
    isConfigured: () => true,
    async createTerminalIntent() { return { intentId: "pi_new", status: "requires_payment_method", readerId: "rdr" }; },
    async retrieveIntent(id: string) {
      const i = intents[id];
      return { status: i ? "succeeded" : "canceled", last4: "4242", authCode: "A1", amountReceivedCents: i?.amountReceivedCents ?? null, metadata: i?.metadata ?? {} };
    },
    async cancelIntent() {},
  });
}

test("card capture: amount, order binding and single use of the gateway intent are enforced", async () => {
  const app = await buildApp({ schema: __schema() });
  try {
    await seedOrder(app, { id: "ord_pi_1", totalCents: 100 });
    await seedOrder(app, { id: "ord_pi_2", totalCents: 100 });
    fakeGateway({
      pi_100: { amountReceivedCents: 100, metadata: { tenantId: "tnt_demo", orderId: "ord_pi_1" } },
      pi_200: { amountReceivedCents: 200, metadata: { tenantId: "tnt_demo", orderId: "ord_pi_1" } },
    });

    // A $1 charge can't be recorded as $1 + a $1 tip.
    const inflated = await capture(app, { orderId: "ord_pi_1", method: "card", tipCents: 100, stripePaymentIntentId: "pi_100" });
    assert.equal(inflated.status, 409);
    assert.equal(inflated.body.error.code, "amount_mismatch");

    // Another order's intent can't pay this one.
    const foreign = await capture(app, { orderId: "ord_pi_2", method: "card", stripePaymentIntentId: "pi_100" });
    assert.equal(foreign.status, 409);
    assert.equal(foreign.body.error.code, "intent_mismatch");

    // Matching charge records, with the tip the card really paid.
    const ok = await capture(app, { orderId: "ord_pi_1", method: "card", tipCents: 100, stripePaymentIntentId: "pi_200" });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.tip_cents, 100);

    // The same intent can't be recorded twice (even with a fresh idempotency key).
    await seedOrder(app, { id: "ord_pi_3", totalCents: 100 });
    const replay = await capture(app, { orderId: "ord_pi_1", method: "card", tipCents: 100, stripePaymentIntentId: "pi_200", idempotencyKey: "k-new" });
    assert.notEqual(replay.status, 201, "one payment per intent");
  } finally {
    setPaymentGatewayForTests(null);
  }
});

test("loyalty: a cash sale with change earns points on the full sale (regression)", async () => {
  const app = await buildApp({ schema: __schema() });
  await app.db.query(
    "INSERT INTO customers (id, tenant_id, name, points, created_at, updated_at) VALUES ('cus_loy_change', 'tnt_demo', 'Loyal', 0, @n, @n)",
    { n: Date.now() });
  const cust = { id: "cus_loy_change" };
  const before = await app.db.one<{ points: string }>("SELECT points::text FROM customers WHERE id = @id", { id: cust!.id });
  const now = Date.now();
  await app.db.query(
    `INSERT INTO orders (id, tenant_id, order_number, state_code, status, subtotal_cents, discount_cents, tax_cents, total_cents, customer_id, created_at, updated_at)
     VALUES ('ord_loy_change', 'tnt_demo', 'ON-loy', 'CA', 'open', 9000, 0, 0, 9000, @c, @now, @now)`, { c: cust!.id, now });
  const r = await capture(app, { orderId: "ord_loy_change", method: "cash", cashCents: 10000 });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const after = await app.db.one<{ points: string }>("SELECT points::text FROM customers WHERE id = @id", { id: cust!.id });
  assert.equal(Number(after!.points) - Number(before!.points), 90, "$90 sale = 90 points (was 80: change subtracted twice)");
});
