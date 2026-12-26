/**
 * marketing — consent-gated Klaviyo email/SMS sync (Lightspeed parity).
 * Connecting is owner-only; every send happens on the job queue.
 */
import { z } from "zod";
import type { PosModule } from "../types.js";
import { handler, parseBody } from "../../shared/http.js";
import { requireRole, type AuthPayload } from "../../gateway/auth.js";
import { MarketingService } from "./service.js";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS marketing_integrations (
  tenant_id      TEXT NOT NULL,
  provider       TEXT NOT NULL CHECK (provider IN ('klaviyo')),
  api_key        TEXT NOT NULL,   -- AES-256-GCM at rest (WEBHOOK_SECRET_KEY)
  list_id        TEXT NOT NULL,
  list_name      TEXT,
  status         TEXT NOT NULL CHECK (status IN ('active','error')),
  last_error     TEXT,
  last_synced_at BIGINT,
  connected_at   BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, provider)
);
`;

const tenantId = (res: { locals: Record<string, unknown> }) => (res.locals["auth"] as AuthPayload).tenantId;

export const marketingModule: PosModule = {
  name: "marketing",
  migrations: [MIGRATION],
  register({ db, events, router }) {
    const service = new MarketingService(db);
    const owner = requireRole("owner");

    // Consent changed at the counter → (un)subscribe in Klaviyo, off-request.
    events.on("customer.marketing_consent_changed", async (e) => {
      if ((e as { _origin?: string })._origin) return; // Redis replay: origin instance already enqueued
      const p = e.payload as { tenantId: string; customerId: string; email: boolean; sms: boolean; previous: { email: boolean; sms: boolean } };
      await service.enqueue(p.tenantId, { kind: "consent", customerId: p.customerId, email: p.email, sms: p.sms, previous: p.previous });
    });
    // A paid order → "Placed Order" for consenting customers (consent re-checked when the job runs).
    events.on("payment.captured", async (e) => {
      if ((e as { _origin?: string })._origin) return;
      const p = e.payload as { tenantId?: string; orderId?: string };
      if (p.tenantId && p.orderId) await service.enqueue(p.tenantId, { kind: "order", orderId: p.orderId });
    });

    router.get("/klaviyo", owner, handler(async (_req, res) => {
      res.json(await service.status(tenantId(res)));
    }));
    router.put("/klaviyo", owner, handler(async (req, res) => {
      const body = parseBody(z.object({
        apiKey: z.string().regex(/^pk_[A-Za-z0-9]{10,}$/, "use a Klaviyo private API key (starts with pk_)"),
        listId: z.string().regex(/^[A-Za-z0-9]{4,32}$/, "Klaviyo list ID"),
      }), req.body);
      res.json(await service.connect(tenantId(res), body.apiKey, body.listId));
    }));
    router.delete("/klaviyo", owner, handler(async (_req, res) => {
      await service.disconnect(tenantId(res));
      res.status(204).end();
    }));
    router.post("/klaviyo/backfill", owner, handler(async (_req, res) => {
      res.status(202).json(await service.backfill(tenantId(res)));
    }));
  },
};

export { MarketingService, MARKETING_PUSH } from "./service.js";
