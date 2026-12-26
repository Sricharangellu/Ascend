/**
 * SCALABILITY.md §5 — the checkout workflow runs OFF the POST /orders request.
 *
 * order.created must only enqueue a durable `workflow_run` job; the workflow
 * (validate → accounting request → loyalty event → checkout.completed) runs on
 * the job consumer. The oversell-guarding stock decrement stays synchronous.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../../app.js";
import { makeRequest } from "../../shared/test-request.js";

const call = makeRequest("owner");
import { createKick } from "../index.js";

let seq = 0;
const schema = () => `test_${process.pid}_${Date.now().toString(36)}_cq${seq++}`;

async function sell(app: Awaited<ReturnType<typeof buildApp>>) {
  const p = await call(app.express, "POST", "/api/catalog/", { sku: `CQ-${seq}-${Date.now()}`, name: "Queued tee", price_cents: 2500 });
  assert.equal(p.status, 201, JSON.stringify(p.json));
  await call(app.express, "POST", `/api/inventory/${p.json.id}/receive`, { quantity: 5 });
  const o = await call(app.express, "POST", "/api/orders/", { stateCode: "CA", lines: [{ productId: p.json.id, quantity: 2 }] });
  assert.equal(o.status, 201, JSON.stringify(o.json));
  return { productId: p.json.id as string, orderId: o.json.id as string };
}

test("checkout: order.created enqueues the checkout workflow instead of running it in the request", async () => {
  const app = await buildApp({ schema: schema() });
  const completed: string[] = [];
  app.events.on("checkout.completed", (e) => { completed.push((e.payload as { orderId: string }).orderId); });

  const { productId, orderId } = await sell(app);

  // Synchronous: the order and the stock decrement are already there.
  const stock = await call(app.express, "GET", `/api/inventory/${productId}`);
  assert.equal(Number(stock.json.stock_qty ?? stock.json.stockQty), 3, "oversell guard stays on the request path");

  // Deferred: no workflow ran yet, one durable job waits.
  const before = await app.db.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM workflow_instances WHERE type = 'checkout' AND correlation_id = @id", { id: orderId });
  assert.equal(before[0]?.n, "0", "workflow did not run inside the request");
  const jobs = await app.db.query<{ status: string }>(
    "SELECT status FROM job_queue WHERE type = 'workflow_run' AND payload LIKE @like", { like: `%${orderId}%` });
  assert.deepEqual(jobs.map((j) => j.status), ["pending"]);
  assert.deepEqual(completed, []);

  // The consumer runs it.
  assert.ok((await app.drainJobs()) >= 1);
  const after = await app.db.query<{ status: string }>(
    "SELECT status FROM workflow_instances WHERE type = 'checkout' AND correlation_id = @id", { id: orderId });
  assert.deepEqual(after.map((r) => r.status), ["completed"]);
  assert.deepEqual(completed, [orderId], "checkout.completed still fires, once");

  // Idempotent: a redelivered job for the same order does not run it twice.
  await app.db.query("UPDATE job_queue SET status = 'pending' WHERE type = 'workflow_run' AND payload LIKE @like", { like: `%${orderId}%` });
  await app.drainJobs();
  assert.deepEqual(completed, [orderId], "re-run of the same correlation is a no-op");
});

test("createKick: coalesces a burst into bounded drain loops that empty the queue", async () => {
  let queue = 25;
  let concurrent = 0;
  let maxConcurrent = 0;
  const consumer = {
    async poll(batch = 5): Promise<number> {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => setTimeout(r, 2));
      const n = Math.min(batch, queue);
      queue -= n;
      concurrent--;
      return n;
    },
  };
  const kick = createKick(consumer, 3);
  for (let i = 0; i < 50; i++) kick();
  for (let i = 0; i < 100 && queue > 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(queue, 0, "burst fully drained");
  assert.ok(maxConcurrent <= 3, `at most 3 concurrent drain loops (saw ${maxConcurrent})`);

  // A kick after the burst still drains new work.
  queue = 7;
  kick();
  for (let i = 0; i < 100 && queue > 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(queue, 0);
});
