/**
 * Daily ledger → QuickBooks Online / Xero sync (Lightspeed parity).
 *
 * Each store-local business day, Ascend's own double-entry ledger
 * (journal_entries — cross-domain READ, ADR-002) is summarised per account and
 * posted to the connected provider as ONE balanced journal, through the
 * tenant's account mapping. A day syncs at most once (accounting_sync_runs is
 * unique per tenant/provider/day, and the provider call carries a deterministic
 * idempotency key), so retries can never double-post.
 */
import { randomBytes } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { DB } from "../../shared/db.js";
import { HttpError } from "../../shared/http.js";
import { encryptSecret, decryptSecret } from "../webhooks/service.js";
import {
  authorizeUrl, exchangeCode, refreshTokens, xeroTenant, postJournal, isConfigured,
  type ProviderId, type RemoteJournalLine, PROVIDERS,
} from "./providers.js";

const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;

interface ConnectionRow {
  tenant_id: string;
  provider: ProviderId;
  status: "connected" | "error";
  remote_company_id: string;
  remote_company_name: string | null;
  access_token: string;
  refresh_token: string;
  expires_at: string | number;
  connected_at: string | number;
  last_error: string | null;
}

export interface SyncRun {
  id: string;
  provider: ProviderId;
  business_day: string;
  status: "posted" | "failed" | "empty";
  remote_id: string | null;
  debit_cents: number;
  line_count: number;
  error: string | null;
  updated_at: number;
}

/** UTC epoch-ms bounds of a local calendar day in an IANA timezone. */
export function localDayBounds(day: string, timeZone: string): { start: number; end: number } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, "validation_error", "day must be YYYY-MM-DD");
  const [cy, cm, cd] = day.split("-").map(Number) as [number, number, number];
  const check = new Date(Date.UTC(cy, cm - 1, cd));
  if (check.getUTCFullYear() !== cy || check.getUTCMonth() !== cm - 1 || check.getUTCDate() !== cd) {
    throw new HttpError(400, "validation_error", `${day} is not a real date`);
  }
  const offsetAt = (utcMs: number): number => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(utcMs));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - utcMs;
  };
  const toUtc = (localMidnight: number) => {
    // Two passes settle DST transitions (offset at the guess vs. at the answer).
    let utc = localMidnight - offsetAt(localMidnight);
    utc = localMidnight - offsetAt(utc);
    return utc;
  };
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return { start: toUtc(Date.UTC(y, m - 1, d)), end: toUtc(Date.UTC(y, m - 1, d + 1)) };
}

/** Store-local calendar date (YYYY-MM-DD) of an instant. */
export function localDay(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

export class AccountingSyncService {
  constructor(private readonly db: DB) {}

  private assertProvider(p: string): ProviderId {
    if (!PROVIDERS.includes(p as ProviderId)) throw new HttpError(404, "not_found", `unknown accounting provider '${p}'`);
    return p as ProviderId;
  }

  /** The business timezone: the tenant's first outlet, else UTC. */
  async timezone(tenantId: string): Promise<string> {
    const row = await this.db.one<{ timezone: string }>(
      "SELECT timezone FROM outlets WHERE tenant_id = @t ORDER BY created_at ASC LIMIT 1", { t: tenantId }).catch(() => null);
    return row?.timezone || "UTC";
  }

  async status(tenantId: string) {
    const rows = await this.db.query<ConnectionRow>("SELECT * FROM accounting_connections WHERE tenant_id = @t", { t: tenantId });
    return PROVIDERS.map((p) => {
      const c = rows.find((r) => r.provider === p);
      return {
        provider: p,
        configured: isConfigured(p),
        connected: Boolean(c),
        status: c?.status ?? null,
        companyName: c?.remote_company_name ?? null,
        connectedAt: c ? Number(c.connected_at) : null,
        lastError: c?.last_error ?? null,
      };
    });
  }

  /** Step 1 of OAuth: a one-time state bound to this tenant + provider. */
  async startConnect(tenantId: string, providerRaw: string, actorId: string): Promise<{ authorizeUrl: string }> {
    const provider = this.assertProvider(providerRaw);
    const state = randomBytes(24).toString("base64url");
    const url = authorizeUrl(provider, state); // throws 503 when the server has no client credentials
    await this.db.query("DELETE FROM accounting_oauth_states WHERE created_at < @cutoff", { cutoff: Date.now() - STATE_TTL_MS });
    await this.db.query(
      `INSERT INTO accounting_oauth_states (state, tenant_id, provider, actor_id, created_at) VALUES (@s,@t,@p,@a,@now)`,
      { s: state, t: tenantId, p: provider, a: actorId, now: Date.now() });
    return { authorizeUrl: url };
  }

  /** Step 2: the browser comes back with ?code&state(&realmId) and the app posts them here. */
  async completeConnect(tenantId: string, providerRaw: string, input: { code: string; state: string; realmId?: string }, actorId: string) {
    const provider = this.assertProvider(providerRaw);
    // One-time, and bound to the tenant AND the owner who started the flow.
    const claimed = await this.db.query<{ created_at: string }>(
      "DELETE FROM accounting_oauth_states WHERE state = @s AND tenant_id = @t AND provider = @p AND actor_id = @a RETURNING created_at",
      { s: input.state, t: tenantId, p: provider, a: actorId });
    const row = claimed[0];
    if (!row || Date.now() - Number(row.created_at) > STATE_TTL_MS) {
      throw new HttpError(400, "invalid_state", "This connection link has expired or was already used — start again.");
    }
    if (provider === "quickbooks" && !input.realmId) throw new HttpError(400, "validation_error", "realmId is required for QuickBooks");

    const tokens = await exchangeCode(provider, input.code);
    const company = provider === "xero"
      ? await xeroTenant(tokens.accessToken)
      : { id: input.realmId as string, name: null };
    const now = Date.now();
    await this.db.query(
      `INSERT INTO accounting_connections
         (tenant_id, provider, status, remote_company_id, remote_company_name, access_token, refresh_token, expires_at, connected_at, last_error)
       VALUES (@t,@p,'connected',@cid,@cname,@at,@rt,@exp,@now,NULL)
       ON CONFLICT (tenant_id, provider) DO UPDATE SET
         status='connected', remote_company_id=EXCLUDED.remote_company_id, remote_company_name=EXCLUDED.remote_company_name,
         access_token=EXCLUDED.access_token, refresh_token=EXCLUDED.refresh_token, expires_at=EXCLUDED.expires_at,
         connected_at=EXCLUDED.connected_at, last_error=NULL`,
      { t: tenantId, p: provider, cid: company.id, cname: company.name,
        at: encryptSecret(tokens.accessToken), rt: encryptSecret(tokens.refreshToken), exp: tokens.expiresAt, now });
    return { provider, connected: true, companyName: company.name };
  }

  async disconnect(tenantId: string, providerRaw: string): Promise<void> {
    const provider = this.assertProvider(providerRaw);
    await this.db.query("DELETE FROM accounting_connections WHERE tenant_id = @t AND provider = @p", { t: tenantId, p: provider });
  }

  async getMappings(tenantId: string, providerRaw: string) {
    const provider = this.assertProvider(providerRaw);
    const rows = await this.db.query<{ ascend_code: string; remote_account: string }>(
      "SELECT ascend_code, remote_account FROM accounting_account_mappings WHERE tenant_id = @t AND provider = @p ORDER BY ascend_code",
      { t: tenantId, p: provider });
    // Show every Ascend account that has ever carried a posting, mapped or not.
    const used = await this.db.query<{ account_code: string; account_name: string }>(
      `SELECT DISTINCT account_code, account_name FROM journal_entries WHERE tenant_id = @t ORDER BY account_code LIMIT 500`, { t: tenantId });
    return {
      provider,
      mappings: Object.fromEntries(rows.map((r) => [r.ascend_code, r.remote_account])),
      ledgerAccounts: used.map((u) => ({ code: u.account_code, name: u.account_name })),
    };
  }

  async setMappings(tenantId: string, providerRaw: string, mappings: Record<string, string>) {
    const provider = this.assertProvider(providerRaw);
    await this.db.withTenant(tenantId).tx(async (tdb) => {
      await tdb.query("DELETE FROM accounting_account_mappings WHERE tenant_id = @t AND provider = @p", { t: tenantId, p: provider });
      for (const [code, remote] of Object.entries(mappings)) {
        if (!remote.trim()) continue;
        await tdb.query(
          "INSERT INTO accounting_account_mappings (tenant_id, provider, ascend_code, remote_account) VALUES (@t,@p,@c,@r)",
          { t: tenantId, p: provider, c: code, r: remote.trim() });
      }
    });
    return this.getMappings(tenantId, provider);
  }

  /** A valid access token, refreshed (and the rotated refresh token saved) when near expiry. */
  private async accessToken(c: ConnectionRow): Promise<string> {
    if (Number(c.expires_at) - REFRESH_SKEW_MS > Date.now()) return decryptSecret(c.access_token);
    // Providers rotate refresh tokens, so two concurrent refreshes would leave
    // the loser's (stored) token dead. Lock the row, re-read, refresh once.
    return this.db.withTenant(c.tenant_id).tx(async (tdb) => {
      const fresh = await tdb.one<ConnectionRow>(
        "SELECT * FROM accounting_connections WHERE tenant_id=@t AND provider=@p FOR UPDATE", { t: c.tenant_id, p: c.provider });
      if (!fresh) throw new HttpError(409, "not_connected", `${c.provider} is not connected`);
      if (Number(fresh.expires_at) - REFRESH_SKEW_MS > Date.now()) return decryptSecret(fresh.access_token); // a peer refreshed
      const t = await refreshTokens(c.provider, decryptSecret(fresh.refresh_token));
      await tdb.query(
        "UPDATE accounting_connections SET access_token=@at, refresh_token=@rt, expires_at=@exp WHERE tenant_id=@t AND provider=@p",
        { at: encryptSecret(t.accessToken), rt: encryptSecret(t.refreshToken), exp: t.expiresAt, t: c.tenant_id, p: c.provider });
      return t.accessToken;
    });
  }

  /**
   * Post one business day to one provider. Re-syncing a posted day returns the
   * existing run (never double-posts); a failed or empty day can be retried.
   */
  async syncDay(tenantId: string, providerRaw: string, day: string): Promise<SyncRun> {
    const provider = this.assertProvider(providerRaw);
    const conn = await this.db.one<ConnectionRow>(
      "SELECT * FROM accounting_connections WHERE tenant_id = @t AND provider = @p", { t: tenantId, p: provider });
    if (!conn) throw new HttpError(409, "not_connected", `${provider} is not connected`);

    const existing = await this.db.one<SyncRun>(
      "SELECT * FROM accounting_sync_runs WHERE tenant_id=@t AND provider=@p AND business_day=@d", { t: tenantId, p: provider, d: day });
    if (existing?.status === "posted") return normalizeRun(existing);

    const tz = await this.timezone(tenantId);
    const { start, end } = localDayBounds(day, tz);
    const totals = await this.db.query<{ account_code: string; account_name: string; net: string }>(
      `SELECT account_code, MAX(account_name) AS account_name, SUM(debit_cents - credit_cents)::text AS net
         FROM journal_entries
        WHERE tenant_id = @t AND created_at >= @start AND created_at < @end
        GROUP BY account_code HAVING SUM(debit_cents - credit_cents) <> 0
        ORDER BY account_code`,
      { t: tenantId, start, end });

    const reference = `ASC-${day.replaceAll("-", "")}-${tenantId.slice(-6)}`;
    if (totals.length === 0) return this.recordRun(tenantId, provider, day, { status: "empty", remoteId: null, debit: 0, lines: 0, error: null });

    const map = (await this.getMappings(tenantId, provider)).mappings;
    const missing = totals.filter((r) => !map[r.account_code]).map((r) => `${r.account_code} ${r.account_name}`);
    if (missing.length) {
      const msg = `Map these Ascend accounts to ${provider} accounts first: ${missing.join(", ")}`;
      await this.recordRun(tenantId, provider, day, { status: "failed", remoteId: null, debit: 0, lines: 0, error: msg });
      throw new HttpError(409, "mapping_missing", msg);
    }

    const lines: RemoteJournalLine[] = totals.map((r) => {
      const net = Number(r.net);
      return {
        remoteAccount: map[r.account_code]!,
        debitCents: net > 0 ? net : 0,
        creditCents: net < 0 ? -net : 0,
        description: `${r.account_name} — Ascend daily summary`,
      };
    });
    const debit = lines.reduce((t, l) => t + l.debitCents, 0);
    const credit = lines.reduce((t, l) => t + l.creditCents, 0);
    if (debit !== credit) {
      // Every Ascend posting is balanced, so this means the ledger itself is broken — never send it.
      const msg = `Ledger for ${day} is out of balance (debits ${debit} ≠ credits ${credit}); not sent.`;
      await this.recordRun(tenantId, provider, day, { status: "failed", remoteId: null, debit, lines: lines.length, error: msg });
      throw new HttpError(422, "ledger_unbalanced", msg);
    }

    try {
      const token = await this.accessToken(conn);
      const remoteId = await postJournal(provider, token, conn.remote_company_id, {
        date: day, reference, memo: `Ascend sales & ledger summary for ${day}`, lines,
      });
      await this.db.query("UPDATE accounting_connections SET status='connected', last_error=NULL WHERE tenant_id=@t AND provider=@p", { t: tenantId, p: provider });
      return this.recordRun(tenantId, provider, day, { status: "posted", remoteId, debit, lines: lines.length, error: null });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.db.query("UPDATE accounting_connections SET status='error', last_error=@e WHERE tenant_id=@t AND provider=@p", { e: msg, t: tenantId, p: provider });
      await this.recordRun(tenantId, provider, day, { status: "failed", remoteId: null, debit, lines: lines.length, error: msg });
      throw err;
    }
  }

  /** Nightly sweep: post yesterday (store-local) for every connection. Per-tenant failures are recorded, not thrown. */
  async syncYesterdayForAll(now = Date.now()): Promise<{ attempted: number; posted: number }> {
    const conns = await this.db.query<{ tenant_id: string; provider: ProviderId }>(
      "SELECT tenant_id, provider FROM accounting_connections LIMIT 5000");
    let posted = 0;
    for (const c of conns) {
      const tz = await this.timezone(c.tenant_id);
      // Calendar yesterday: one ms before today's local midnight (now − 24 h
      // skips the 23-hour spring-forward day in the hour after midnight).
      const day = localDay(localDayBounds(localDay(now, tz), tz).start - 1, tz);
      try {
        const run = await this.syncDay(c.tenant_id, c.provider, day);
        if (run.status === "posted") posted++;
      } catch { /* recorded on the run + connection */ }
    }
    return { attempted: conns.length, posted };
  }

  async listRuns(tenantId: string, providerRaw: string, limit = 30): Promise<SyncRun[]> {
    const provider = this.assertProvider(providerRaw);
    const rows = await this.db.query<SyncRun>(
      "SELECT * FROM accounting_sync_runs WHERE tenant_id=@t AND provider=@p ORDER BY business_day DESC LIMIT @l",
      { t: tenantId, p: provider, l: Math.min(Math.max(limit, 1), 366) });
    return rows.map(normalizeRun);
  }

  private async recordRun(
    tenantId: string, provider: ProviderId, day: string,
    r: { status: SyncRun["status"]; remoteId: string | null; debit: number; lines: number; error: string | null },
  ): Promise<SyncRun> {
    const now = Date.now();
    const rows = await this.db.query<SyncRun>(
      `INSERT INTO accounting_sync_runs (id, tenant_id, provider, business_day, status, remote_id, debit_cents, line_count, error, updated_at)
       VALUES (@id,@t,@p,@d,@s,@rid,@deb,@n,@e,@now)
       ON CONFLICT (tenant_id, provider, business_day) DO UPDATE SET
         status=EXCLUDED.status, remote_id=EXCLUDED.remote_id, debit_cents=EXCLUDED.debit_cents,
         line_count=EXCLUDED.line_count, error=EXCLUDED.error, updated_at=EXCLUDED.updated_at
       WHERE accounting_sync_runs.status <> 'posted'
       RETURNING *`,
      { id: `acs_${uuidv7()}`, t: tenantId, p: provider, d: day, s: r.status, rid: r.remoteId, deb: r.debit, n: r.lines, e: r.error, now });
    const row = rows[0] ?? (await this.db.one<SyncRun>(
      "SELECT * FROM accounting_sync_runs WHERE tenant_id=@t AND provider=@p AND business_day=@d", { t: tenantId, p: provider, d: day }));
    return normalizeRun(row as SyncRun);
  }
}

function normalizeRun(r: SyncRun): SyncRun {
  return { ...r, debit_cents: Number(r.debit_cents), line_count: Number(r.line_count), updated_at: Number(r.updated_at) };
}
