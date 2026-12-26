/**
 * accounting_sync — QuickBooks Online / Xero daily ledger sync (Lightspeed parity).
 * Owner-only: connecting and mapping an external general ledger.
 */
import { z } from "zod";
import type { PosModule } from "../types.js";
import { handler, parseBody, HttpError } from "../../shared/http.js";
import { requireRole } from "../../gateway/auth.js";
import type { AuthPayload } from "../../gateway/auth.js";
import { AccountingSyncService } from "./service.js";

const MIGRATION = `
CREATE TABLE IF NOT EXISTS accounting_connections (
  tenant_id           TEXT NOT NULL,
  provider            TEXT NOT NULL CHECK (provider IN ('quickbooks','xero')),
  status              TEXT NOT NULL CHECK (status IN ('connected','error')),
  remote_company_id   TEXT NOT NULL,
  remote_company_name TEXT,
  access_token        TEXT NOT NULL,   -- AES-256-GCM at rest (WEBHOOK_SECRET_KEY)
  refresh_token       TEXT NOT NULL,   -- AES-256-GCM at rest
  expires_at          BIGINT NOT NULL,
  connected_at        BIGINT NOT NULL,
  last_error          TEXT,
  PRIMARY KEY (tenant_id, provider)
);
CREATE TABLE IF NOT EXISTS accounting_oauth_states (
  state      TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  provider   TEXT NOT NULL,
  actor_id   TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounting_account_mappings (
  tenant_id      TEXT NOT NULL,
  provider       TEXT NOT NULL,
  ascend_code    TEXT NOT NULL,
  remote_account TEXT NOT NULL,
  PRIMARY KEY (tenant_id, provider, ascend_code)
);
CREATE TABLE IF NOT EXISTS accounting_sync_runs (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  provider     TEXT NOT NULL,
  business_day TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('posted','failed','empty')),
  remote_id    TEXT,
  debit_cents  BIGINT NOT NULL DEFAULT 0,
  line_count   INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  updated_at   BIGINT NOT NULL,
  CONSTRAINT accounting_sync_runs_day_uq UNIQUE (tenant_id, provider, business_day)
);
`;

const tenantId = (res: { locals: Record<string, unknown> }) => (res.locals["auth"] as AuthPayload).tenantId;
const userId = (res: { locals: Record<string, unknown> }) => (res.locals["auth"] as AuthPayload).userId;

export const accountingSyncModule: PosModule = {
  name: "accounting-sync",
  migrations: [MIGRATION],
  register({ db, router }) {
    const service = new AccountingSyncService(db);
    const owner = requireRole("owner");
    const p = (req: { params: unknown }) => String((req.params as Record<string, string>)["provider"]);

    router.get("/connections", owner, handler(async (_req, res) => {
      res.json({ items: await service.status(tenantId(res)) });
    }));
    router.post("/:provider/connect", owner, handler(async (req, res) => {
      res.status(201).json(await service.startConnect(tenantId(res), p(req), userId(res)));
    }));
    router.post("/:provider/callback", owner, handler(async (req, res) => {
      const body = parseBody(z.object({
        code: z.string().min(1).max(2000), state: z.string().min(1).max(200), realmId: z.string().regex(/^\d{1,32}$/).optional(),
      }), req.body);
      res.json(await service.completeConnect(tenantId(res), p(req), body, userId(res)));
    }));
    router.delete("/:provider", owner, handler(async (req, res) => {
      await service.disconnect(tenantId(res), p(req));
      res.status(204).end();
    }));
    router.get("/:provider/mappings", owner, handler(async (req, res) => {
      res.json(await service.getMappings(tenantId(res), p(req)));
    }));
    router.put("/:provider/mappings", owner, handler(async (req, res) => {
      const body = parseBody(z.object({ mappings: z.record(z.string().max(20), z.string().max(100)) }), req.body);
      if (Object.keys(body.mappings).length > 300) throw new HttpError(400, "validation_error", "too many mappings");
      res.json(await service.setMappings(tenantId(res), p(req), body.mappings));
    }));
    router.post("/:provider/sync", owner, handler(async (req, res) => {
      const body = parseBody(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.body);
      res.json(await service.syncDay(tenantId(res), p(req), body.day));
    }));
    router.get("/:provider/runs", owner, handler(async (req, res) => {
      res.json({ items: await service.listRuns(tenantId(res), p(req)) });
    }));
  },
};

export { AccountingSyncService } from "./service.js";
