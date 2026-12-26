/**
 * QuickBooks Online / Xero daily ledger sync.
 *
 * The providers are faked at the HTTP layer (setAccountingHttp) with the
 * response shapes from their API docs; requests are captured and asserted, so
 * these tests prove what Ascend SENDS — not that a live company accepts it.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { buildApp, type App } from "../../app.js";
import { makeRequest } from "../../shared/test-request.js";
import { setAccountingHttp } from "./providers.js";
import { localDayBounds, localDay } from "./service.js";

const call = makeRequest("owner");
let seq = 0;
const schema = () => `test_${process.pid}_${Date.now().toString(36)}_as${seq++}`;

process.env["QBO_CLIENT_ID"] = "qbo-id";
process.env["QBO_CLIENT_SECRET"] = "qbo-secret";
process.env["XERO_CLIENT_ID"] = "xero-id";
process.env["XERO_CLIENT_SECRET"] = "xero-secret";
after(() => setAccountingHttp(null));

interface Captured { url: string; method: string; headers: Record<string, string>; body: string }

function fakeProviders(opts: { expiresIn?: number } = {}) {
  const calls: Captured[] = [];
  let tokenN = 0;
  setAccountingHttp(async (url, init) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url, method: init?.method ?? "GET", headers, body: String(init?.body ?? "") });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.includes("/tokens/bearer") || url.includes("identity.xero.com/connect/token")) {
      tokenN++;
      return json(200, { access_token: `at_${tokenN}`, refresh_token: `rt_${tokenN}`, expires_in: opts.expiresIn ?? 3600, token_type: "bearer" });
    }
    if (url === "https://api.xero.com/connections") return json(200, [{ tenantId: "xero-org-1", tenantName: "Corner Goods Ltd" }]);
    if (url.includes("/journalentry")) return json(200, { JournalEntry: { Id: "qbo-je-77" } });
    if (url.includes("/ManualJournals")) return json(200, { ManualJournals: [{ ManualJournalID: "xero-mj-9" }] });
    return json(404, {});
  });
  return calls;
}

async function postLedger(app: App, at: number, legs: Array<[string, string, number, number]>) {
  let i = 0;
  for (const [code, name, debit, credit] of legs) {
    await app.db.query(
      `INSERT INTO journal_entries (id, tenant_id, entry_group, doc_type, doc_id, account_code, account_name, debit_cents, credit_cents, memo, created_at)
       VALUES (@id,'tnt_demo',@g,'pos_payment',@g,@c,@n,@d,@cr,'t',@at)`,
      { id: `je_t_${at}_${i++}_${Math.random()}`, g: `g_${at}`, c: code, n: name, d: debit, cr: credit, at });
  }
}

async function connect(app: App, provider: "quickbooks" | "xero") {
  const start = await call(app.express, "POST", `/api/v1/accounting-sync/${provider}/connect`);
  assert.equal(start.status, 201, JSON.stringify(start.json));
  const state = new URL(start.json.authorizeUrl).searchParams.get("state")!;
  const cb = await call(app.express, "POST", `/api/v1/accounting-sync/${provider}/callback`, {
    code: "auth-code-1", state, ...(provider === "quickbooks" ? { realmId: "9130356781234" } : {}),
  });
  assert.equal(cb.status, 200, JSON.stringify(cb.json));
  return state;
}

test("local business day: Chicago day boundaries are UTC-6 in winter and DST-correct", () => {
  const winter = localDayBounds("2026-12-07", "America/Chicago");
  assert.equal(new Date(winter.start).toISOString(), "2026-12-07T06:00:00.000Z");
  assert.equal(winter.end - winter.start, 86_400_000);
  const springForward = localDayBounds("2026-03-08", "America/Chicago");
  assert.equal(springForward.end - springForward.start, 23 * 3_600_000, "DST day is 23 hours");
  assert.equal(localDay(Date.parse("2026-12-08T03:00:00Z"), "America/Chicago"), "2026-12-07", "9 pm local is still the 7th");
});

test("QuickBooks: OAuth connect, mapping required, one balanced journal per day, idempotent", async () => {
  const app = await buildApp({ schema: schema() });
  const calls = fakeProviders();

  const start = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/connect");
  const url = new URL(start.json.authorizeUrl);
  assert.equal(url.origin + url.pathname, "https://appcenter.intuit.com/connect/oauth2");
  assert.equal(url.searchParams.get("scope"), "com.intuit.quickbooks.accounting");
  const state = url.searchParams.get("state")!;

  // A wrong state is rejected; the right one is single-use.
  const bad = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/callback", { code: "c", state: "forged", realmId: "r" });
  assert.equal(bad.status, 400);
  const ok = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/callback", { code: "auth-code-1", state, realmId: "9130356781234" });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const replay = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/callback", { code: "auth-code-1", state, realmId: "9130356781234" });
  assert.equal(replay.status, 400, "state is one-time");

  const tokenCall = calls.find((c) => c.url.includes("/tokens/bearer"))!;
  assert.match(tokenCall.body, /grant_type=authorization_code/);
  assert.equal(tokenCall.headers["authorization"], `Basic ${Buffer.from("qbo-id:qbo-secret").toString("base64")}`);

  // Tokens are never stored in the clear when an encryption key is set (here: dev, so just check shape is returned, not leaked).
  const status = await call(app.express, "GET", "/api/v1/accounting-sync/connections");
  const qbo = status.json.items.find((i: { provider: string }) => i.provider === "quickbooks");
  assert.equal(qbo.connected, true);
  assert.equal(JSON.stringify(status.json).includes("at_1"), false, "tokens never returned by the API");

  // A day of sales: $90 cash sale with a $6 tip, $10 refund.
  const day = "2026-12-07";
  const noon = localDayBounds(day, "UTC").start + 12 * 3_600_000;
  await postLedger(app, noon, [["1000", "Cash", 9600, 0], ["4000", "Sales Revenue", 0, 9000], ["2300", "Tips Payable", 0, 600]]);
  await postLedger(app, noon + 1000, [["4000", "Sales Revenue", 1000, 0], ["1000", "Cash", 0, 1000]]);
  await postLedger(app, noon + 86_400_000, [["1000", "Cash", 500, 0], ["4000", "Sales Revenue", 0, 500]]); // next day — excluded

  const unmapped = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/sync", { day });
  assert.equal(unmapped.status, 409);
  assert.equal(unmapped.json.error.code, "mapping_missing");
  assert.match(unmapped.json.error.message, /2300 Tips Payable/);

  const m = await call(app.express, "PUT", "/api/v1/accounting-sync/quickbooks/mappings", { mappings: { "1000": "35", "4000": "79", "2300": "92" } });
  assert.equal(m.status, 200);
  assert.deepEqual(m.json.ledgerAccounts.map((a: { code: string }) => a.code), ["1000", "2300", "4000"]);

  const synced = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/sync", { day });
  assert.equal(synced.status, 200, JSON.stringify(synced.json));
  assert.equal(synced.json.status, "posted");
  assert.equal(synced.json.remote_id, "qbo-je-77");

  const post = calls.filter((c) => c.url.includes("/journalentry"));
  assert.equal(post.length, 1);
  assert.match(post[0]!.url, /^https:\/\/sandbox-quickbooks\.api\.intuit\.com\/v3\/company\/9130356781234\/journalentry\?minorversion=75&requestid=ASC-20261207-/);
  assert.equal(post[0]!.headers["authorization"], "Bearer at_1");
  const je = JSON.parse(post[0]!.body);
  assert.equal(je.TxnDate, day);
  // Net per account for the day: Cash +8600, Revenue −8000, Tips −600.
  assert.deepEqual(
    je.Line.map((l: { Amount: number; JournalEntryLineDetail: { PostingType: string; AccountRef: { value: string } } }) =>
      [l.JournalEntryLineDetail.AccountRef.value, l.JournalEntryLineDetail.PostingType, l.Amount]),
    [["35", "Debit", 86], ["92", "Credit", 6], ["79", "Credit", 80]],
  );

  const again = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/sync", { day });
  assert.equal(again.json.status, "posted");
  assert.equal(calls.filter((c) => c.url.includes("/journalentry")).length, 1, "a posted day is never re-sent");

  const runs = await call(app.express, "GET", "/api/v1/accounting-sync/quickbooks/runs");
  assert.equal(runs.json.items[0].business_day, day);

  const cashier = await call(app.express, "GET", "/api/v1/accounting-sync/connections", undefined, "cashier");
  assert.equal(cashier.status, 403, "owner-only");
});

test("Xero: binds the organisation, posts a manual journal with signed amounts, refreshes an expired token", async () => {
  const app = await buildApp({ schema: schema() });
  const calls = fakeProviders({ expiresIn: 0 }); // tokens already expired → must refresh before posting
  await connect(app, "xero");

  const status = await call(app.express, "GET", "/api/v1/accounting-sync/connections");
  assert.equal(status.json.items.find((i: { provider: string }) => i.provider === "xero").companyName, "Corner Goods Ltd");

  const day = "2026-12-06";
  const noon = localDayBounds(day, "UTC").start + 12 * 3_600_000;
  await postLedger(app, noon, [["1000", "Cash", 2500, 0], ["4000", "Sales Revenue", 0, 2500]]);
  await call(app.express, "PUT", "/api/v1/accounting-sync/xero/mappings", { mappings: { "1000": "090", "4000": "200" } });

  const synced = await call(app.express, "POST", "/api/v1/accounting-sync/xero/sync", { day });
  assert.equal(synced.status, 200, JSON.stringify(synced.json));
  assert.equal(synced.json.remote_id, "xero-mj-9");

  const refresh = calls.filter((c) => c.url.includes("identity.xero.com/connect/token")).map((c) => c.body);
  assert.ok(refresh.some((b) => b.includes("grant_type=refresh_token") && b.includes("refresh_token=rt_1")), "expired token refreshed with the stored refresh token");
  const mj = calls.find((c) => c.url.endsWith("/ManualJournals"))!;
  assert.equal(mj.headers["xero-tenant-id"], "xero-org-1");
  assert.equal(mj.headers["authorization"], "Bearer at_2", "uses the refreshed token");
  assert.match(mj.headers["idempotency-key"]!, /^ASC-20261206-/);
  const body = JSON.parse(mj.body).ManualJournals[0];
  assert.equal(body.Status, "POSTED");
  assert.deepEqual(body.JournalLines.map((l: { AccountCode: string; LineAmount: number }) => [l.AccountCode, l.LineAmount]), [["090", 25], ["200", -25]]);
});

test("empty day records 'empty'; unconfigured server returns 503; provider failure is recorded and retryable", async () => {
  const app = await buildApp({ schema: schema() });
  fakeProviders();
  await connect(app, "quickbooks");
  const empty = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/sync", { day: "2026-01-02" });
  assert.equal(empty.json.status, "empty");

  const day = "2026-01-03";
  await postLedger(app, localDayBounds(day, "America/Los_Angeles").start + 3_600_000, [["1000", "Cash", 100, 0], ["4000", "Sales Revenue", 0, 100]]);
  await call(app.express, "PUT", "/api/v1/accounting-sync/quickbooks/mappings", { mappings: { "1000": "35", "4000": "79" } });
  setAccountingHttp(async () => new Response(JSON.stringify({ Fault: { Error: [{ Message: "Account is inactive" }] } }), { status: 400 }));
  const failed = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/sync", { day });
  assert.equal(failed.status, 502);
  assert.match(failed.json.error.message, /Account is inactive/);
  const conn = (await call(app.express, "GET", "/api/v1/accounting-sync/connections")).json.items.find((i: { provider: string }) => i.provider === "quickbooks");
  assert.equal(conn.status, "error");

  fakeProviders();
  const retried = await call(app.express, "POST", "/api/v1/accounting-sync/quickbooks/sync", { day });
  assert.equal(retried.json.status, "posted", "a failed day can be retried");

  const saved = process.env["XERO_CLIENT_ID"];
  delete process.env["XERO_CLIENT_ID"];
  const unconfigured = await call(app.express, "POST", "/api/v1/accounting-sync/xero/connect");
  process.env["XERO_CLIENT_ID"] = saved;
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.json.error.code, "provider_unconfigured");
});

test("OAuth tokens are encrypted at rest when WEBHOOK_SECRET_KEY is set", async () => {
  const app = await buildApp({ schema: schema() });
  fakeProviders();
  process.env["WEBHOOK_SECRET_KEY"] = "a".repeat(64);
  try {
    await connect(app, "quickbooks");
    const row = await app.db.one<{ access_token: string; refresh_token: string }>(
      "SELECT access_token, refresh_token FROM accounting_connections WHERE tenant_id = 'tnt_demo' AND provider = 'quickbooks'");
    assert.match(row!.access_token, /^v1:/);
    assert.match(row!.refresh_token, /^v1:/);
    assert.ok(!row!.access_token.includes("at_1"));
  } finally {
    delete process.env["WEBHOOK_SECRET_KEY"];
  }
});

test("dates: impossible days rejected; nightly 'yesterday' survives a 23-hour DST day", async () => {
  assert.throws(() => localDayBounds("2026-02-31", "UTC"), /not a real date/);
  // 00:30 local on Mar 9 2026 in New York (after the 23-hour Mar 8): yesterday is Mar 8.
  const now = Date.parse("2026-03-09T04:30:00Z");
  const tz = "America/New_York";
  assert.equal(localDay(localDayBounds(localDay(now, tz), tz).start - 1, tz), "2026-03-08");
});
