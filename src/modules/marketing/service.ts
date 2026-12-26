/**
 * Email/SMS marketing sync to Klaviyo (Lightspeed parity), consent-gated.
 *
 * Rules that hold everywhere in this file:
 *  - A customer is sent to Klaviyo only while email_marketing_consent or
 *    sms_marketing_consent is true; withdrawing consent unsubscribes them.
 *  - Nothing here runs on a checkout or customer request: handlers only enqueue
 *    a `marketing_push` job (one INSERT); the job consumer talks to Klaviyo.
 */
import type { DB } from "../../shared/db.js";
import { HttpError } from "../../shared/http.js";
import { encryptSecret, decryptSecret } from "../webhooks/service.js";
import { QueueProducer } from "../../orchestration/queues/queue-producer.js";
import { getList, upsertProfile, setSubscription, trackPlacedOrder, e164, type KlaviyoProfile } from "./klaviyo.js";

export const MARKETING_PUSH = "marketing_push";
const BACKFILL_LIMIT = 5000;

export type MarketingJob =
  | { kind: "consent"; customerId: string; email: boolean; sms: boolean; previous: { email: boolean; sms: boolean } }
  | { kind: "order"; orderId: string };

interface IntegrationRow {
  tenant_id: string;
  api_key: string;
  list_id: string;
  list_name: string | null;
  status: "active" | "error";
  last_error: string | null;
  last_synced_at: string | number | null;
}

interface CustomerRow {
  id: string;
  name: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  email_marketing_consent: boolean;
  sms_marketing_consent: boolean;
}

export class MarketingService {
  private readonly queue: QueueProducer;
  constructor(private readonly db: DB) {
    this.queue = new QueueProducer(db);
  }

  private integration(tenantId: string): Promise<IntegrationRow | undefined> {
    return this.db.one<IntegrationRow>("SELECT * FROM marketing_integrations WHERE tenant_id = @t AND provider = 'klaviyo'", { t: tenantId });
  }

  async status(tenantId: string) {
    const i = await this.integration(tenantId);
    const consenting = await this.db.one<{ email: string; sms: string }>(
      `SELECT COUNT(*) FILTER (WHERE email_marketing_consent)::text AS email, COUNT(*) FILTER (WHERE sms_marketing_consent)::text AS sms
         FROM customers WHERE tenant_id = @t`, { t: tenantId });
    return {
      provider: "klaviyo" as const,
      connected: Boolean(i),
      status: i?.status ?? null,
      listId: i?.list_id ?? null,
      listName: i?.list_name ?? null,
      lastError: i?.last_error ?? null,
      lastSyncedAt: i?.last_synced_at ? Number(i.last_synced_at) : null,
      consenting: { email: Number(consenting?.email ?? 0), sms: Number(consenting?.sms ?? 0) },
    };
  }

  /** Save a private API key + list after proving both work against Klaviyo. */
  async connect(tenantId: string, apiKey: string, listId: string) {
    const listName = await getList(apiKey, listId);
    await this.db.query(
      `INSERT INTO marketing_integrations (tenant_id, provider, api_key, list_id, list_name, status, last_error, connected_at)
       VALUES (@t,'klaviyo',@k,@l,@n,'active',NULL,@now)
       ON CONFLICT (tenant_id, provider) DO UPDATE SET api_key=EXCLUDED.api_key, list_id=EXCLUDED.list_id,
         list_name=EXCLUDED.list_name, status='active', last_error=NULL, connected_at=EXCLUDED.connected_at`,
      { t: tenantId, k: encryptSecret(apiKey), l: listId, n: listName, now: Date.now() });
    return this.status(tenantId);
  }

  async disconnect(tenantId: string): Promise<void> {
    await this.db.query("DELETE FROM marketing_integrations WHERE tenant_id = @t AND provider = 'klaviyo'", { t: tenantId });
  }

  /** Called from event handlers: enqueue only (cheap), and only when connected. */
  async enqueue(tenantId: string, job: MarketingJob): Promise<boolean> {
    if (!(await this.integration(tenantId))) return false;
    await this.queue.enqueue({ type: MARKETING_PUSH, tenantId, payload: job, maxAttempts: 5 });
    return true;
  }

  /** Queue every consenting customer once (e.g. right after connecting). */
  async backfill(tenantId: string): Promise<{ queued: number }> {
    if (!(await this.integration(tenantId))) throw new HttpError(409, "not_connected", "Connect Klaviyo first");
    const rows = await this.db.query<{ id: string; email_marketing_consent: boolean; sms_marketing_consent: boolean }>(
      `SELECT id, email_marketing_consent, sms_marketing_consent FROM customers
        WHERE tenant_id = @t AND (email_marketing_consent OR sms_marketing_consent)
        ORDER BY created_at LIMIT ${BACKFILL_LIMIT}`, { t: tenantId });
    for (const r of rows) {
      await this.queue.enqueue({
        type: MARKETING_PUSH, tenantId, maxAttempts: 5,
        payload: { kind: "consent", customerId: r.id, email: r.email_marketing_consent, sms: r.sms_marketing_consent, previous: { email: false, sms: false } } satisfies MarketingJob,
      });
    }
    return { queued: rows.length };
  }

  /** Job handler. Re-reads current consent so a stale job can never subscribe someone who has since opted out. */
  async run(tenantId: string, rawPayload: string | MarketingJob): Promise<void> {
    const job = (typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload) as MarketingJob;
    const integ = await this.integration(tenantId);
    if (!integ) return; // disconnected since — nothing to do
    const apiKey = decryptSecret(integ.api_key);
    try {
      if (job.kind === "consent") await this.pushConsent(tenantId, apiKey, integ.list_id, job);
      else await this.pushOrder(tenantId, apiKey, job.orderId);
      await this.db.query(
        "UPDATE marketing_integrations SET status='active', last_error=NULL, last_synced_at=@now WHERE tenant_id=@t AND provider='klaviyo'",
        { now: Date.now(), t: tenantId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.db.query("UPDATE marketing_integrations SET status='error', last_error=@e WHERE tenant_id=@t AND provider='klaviyo'", { e: msg, t: tenantId });
      throw err; // job queue retries with backoff
    }
  }

  private async customer(tenantId: string, id: string): Promise<CustomerRow | undefined> {
    return this.db.one<CustomerRow>(
      `SELECT id, name, first_name, last_name, email, phone, email_marketing_consent, sms_marketing_consent
         FROM customers WHERE id = @id AND tenant_id = @t`, { id, t: tenantId });
  }

  /** Contact details are included per channel ONLY with that channel's consent. */
  private profile(c: CustomerRow): KlaviyoProfile {
    const [first, ...rest] = (c.name ?? "").trim().split(/\s+/);
    return {
      externalId: c.id,
      email: c.email_marketing_consent ? c.email?.trim() || null : null,
      phone: c.sms_marketing_consent ? e164(c.phone) : null,
      firstName: c.first_name ?? (first || null),
      lastName: c.last_name ?? (rest.join(" ") || null),
    };
  }

  private async pushConsent(tenantId: string, apiKey: string, listId: string, job: Extract<MarketingJob, { kind: "consent" }>) {
    const c = await this.customer(tenantId, job.customerId);
    if (!c) return;
    const p = this.profile(c);
    const now = { email: c.email_marketing_consent, sms: c.sms_marketing_consent };
    const withdrawn = { email: job.previous.email && !now.email, sms: job.previous.sms && !now.sms };
    if (withdrawn.email || withdrawn.sms) {
      // Unsubscribing needs the address that WAS subscribed; it is only ever
      // sent on the unsubscribe call for the channel being withdrawn.
      const target = { email: withdrawn.email ? c.email?.trim() || null : null, phone: withdrawn.sms ? e164(c.phone) : null };
      await setSubscription(apiKey, listId, target, withdrawn, false);
    }
    if (now.email || now.sms) {
      await upsertProfile(apiKey, p);
      await setSubscription(apiKey, listId, p, now, true);
    }
  }

  private async pushOrder(tenantId: string, apiKey: string, orderId: string) {
    const order = await this.db.one<{ id: string; order_number: string; total_cents: string; customer_id: string | null; created_at: string }>(
      "SELECT id, order_number, total_cents::text, customer_id, created_at::text FROM orders WHERE id = @id AND tenant_id = @t", { id: orderId, t: tenantId });
    if (!order?.customer_id) return;
    const c = await this.customer(tenantId, order.customer_id);
    if (!c || !(c.email_marketing_consent || c.sms_marketing_consent)) return; // consent is checked at send time, too
    const lines = await this.db.query<{ name: string; quantity: number; unit_cents: string; sku: string | null }>(
      `SELECT l.name, l.quantity, l.unit_cents::text, p.sku FROM order_lines l
         LEFT JOIN products p ON p.id = l.product_id AND p.tenant_id = l.tenant_id
        WHERE l.order_id = @id AND l.tenant_id = @t ORDER BY l.id LIMIT 200`, { id: orderId, t: tenantId });
    const p = this.profile(c);
    await upsertProfile(apiKey, p);
    await trackPlacedOrder(apiKey, p, {
      id: order.id, number: order.order_number, totalCents: Number(order.total_cents), occurredAt: Number(order.created_at),
      items: lines.map((l) => ({ name: l.name, sku: l.sku, quantity: Number(l.quantity), priceCents: Number(l.unit_cents) })),
    });
  }
}
