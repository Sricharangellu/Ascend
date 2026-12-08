import type { PosModule, ModuleContext } from "../types.js";
import { PaymentsService } from "./service.js";
import { registerRoutes } from "./routes.js";
import { dropLegacyNoTenant } from "../../shared/migrate.js";

// Mirrors db/migrations/0002_commerce.sql — db/ is the canonical DDL owner.
const MIGRATION = `
CREATE TABLE IF NOT EXISTS payments (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  order_id      TEXT NOT NULL,
  method        TEXT NOT NULL,
  amount_cents  BIGINT NOT NULL,
  cash_cents    BIGINT NOT NULL DEFAULT 0,
  card_cents    BIGINT NOT NULL DEFAULT 0,
  change_cents  BIGINT NOT NULL DEFAULT 0,
  card_last4    TEXT,
  auth_code     TEXT,
  status        TEXT NOT NULL,
  created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS payments_tenant_order_idx ON payments (tenant_id, order_id);
`;

// PROD-8: FK — payments must reference a real order.
const ADD_PAYMENT_FK = `
DO $$
BEGIN
  ALTER TABLE payments
    ADD CONSTRAINT fk_payments_order
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;
EXCEPTION WHEN duplicate_object THEN NULL;
END;
$$;
`;

export const paymentsModule: PosModule = {
  name: "payments",
  migrations: [
    dropLegacyNoTenant("payments"), MIGRATION, ADD_PAYMENT_FK,
    // Tips (Lightspeed parity): gratuity is tracked apart from the order amount,
    // with who collected it for the tips report.
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS tip_cents BIGINT NOT NULL DEFAULT 0;
     ALTER TABLE payments ADD COLUMN IF NOT EXISTS collected_by TEXT;
     CREATE INDEX IF NOT EXISTS payments_tenant_tips_idx ON payments (tenant_id, created_at) WHERE tip_cents > 0;`,
    // One payment per gateway intent: a succeeded intent can't be recorded twice
    // (security review 2026-12-08 — intent replay across orders).
    `ALTER TABLE payments ADD COLUMN IF NOT EXISTS stripe_intent_id TEXT;
     CREATE UNIQUE INDEX IF NOT EXISTS payments_stripe_intent_uq ON payments (stripe_intent_id) WHERE stripe_intent_id IS NOT NULL;`,
  ],
  register(ctx: ModuleContext): void {
    const service = new PaymentsService(ctx.db, ctx.events);
    registerRoutes(ctx.router, service);
  },
};

export { PaymentsService } from "./service.js";
export type {
  PaymentRecord,
  PaymentMethod,
  PaymentStatus,
  CapturePaymentInput,
} from "./service.js";
