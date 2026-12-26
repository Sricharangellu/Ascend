/**
 * QuickBooks Online + Xero adapters for the daily ledger sync.
 *
 * Built against the providers' documented OAuth 2.0 + REST APIs:
 *   QBO  — https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/journalentry
 *   Xero — https://developer.xero.com/documentation/api/accounting/manualjournals
 * Exercised in tests against recorded-shape fakes; NOT yet verified against a
 * live company file (needs real client credentials — see accounting_sync/README).
 */
import { HttpError } from "../../shared/http.js";

export type ProviderId = "quickbooks" | "xero";
export const PROVIDERS: readonly ProviderId[] = ["quickbooks", "xero"];

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

/** One balanced journal line, already mapped to the provider's account. */
export interface RemoteJournalLine {
  remoteAccount: string;
  debitCents: number;
  creditCents: number;
  description: string;
}

export interface RemoteJournal {
  date: string; // YYYY-MM-DD, store-local business day
  reference: string; // deterministic per tenant/day — doubles as idempotency key
  memo: string;
  lines: RemoteJournalLine[];
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let http: Fetch = (url, init) => fetch(url, init);
/** Test seam: swap the HTTP client (never used in production code paths). */
export function setAccountingHttp(f: Fetch | null): void {
  http = f ?? ((url, init) => fetch(url, init));
}

interface ProviderConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

function config(provider: ProviderId): ProviderConfig {
  const prefix = provider === "quickbooks" ? "QBO" : "XERO";
  const clientId = process.env[`${prefix}_CLIENT_ID`];
  const clientSecret = process.env[`${prefix}_CLIENT_SECRET`];
  const appUrl = (process.env["APP_URL"] ?? "http://localhost:3000").replace(/\/$/, "");
  if (!clientId || !clientSecret) {
    throw new HttpError(503, "provider_unconfigured",
      `${provider === "quickbooks" ? "QuickBooks" : "Xero"} isn't set up on this server: set ${prefix}_CLIENT_ID and ${prefix}_CLIENT_SECRET.`);
  }
  return { clientId, clientSecret, redirectUri: `${appUrl}/integrations/accounting/callback` };
}

export function isConfigured(provider: ProviderId): boolean {
  const prefix = provider === "quickbooks" ? "QBO" : "XERO";
  return Boolean(process.env[`${prefix}_CLIENT_ID`] && process.env[`${prefix}_CLIENT_SECRET`]);
}

const QBO_AUTHORIZE = "https://appcenter.intuit.com/connect/oauth2";
const QBO_TOKEN = "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer";
const qboApiBase = () => process.env["QBO_ENVIRONMENT"] === "production"
  ? "https://quickbooks.api.intuit.com"
  : "https://sandbox-quickbooks.api.intuit.com";
const XERO_AUTHORIZE = "https://login.xero.com/identity/connect/authorize";
const XERO_TOKEN = "https://identity.xero.com/connect/token";
const XERO_API = "https://api.xero.com";

export function authorizeUrl(provider: ProviderId, state: string): string {
  const c = config(provider);
  const params = new URLSearchParams({
    client_id: c.clientId,
    response_type: "code",
    redirect_uri: c.redirectUri,
    state,
    scope: provider === "quickbooks"
      ? "com.intuit.quickbooks.accounting"
      : "openid offline_access accounting.transactions accounting.settings.read",
  });
  return `${provider === "quickbooks" ? QBO_AUTHORIZE : XERO_AUTHORIZE}?${params.toString()}`;
}

async function tokenRequest(provider: ProviderId, body: Record<string, string>): Promise<TokenSet> {
  const c = config(provider);
  const res = await http(provider === "quickbooks" ? QBO_TOKEN : XERO_TOKEN, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(body).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string };
  if (!res.ok || !json.access_token || !json.refresh_token) {
    throw new HttpError(502, "provider_auth_failed", `${provider} token request failed (${res.status}${json.error ? `: ${json.error}` : ""})`);
  }
  return { accessToken: json.access_token, refreshToken: json.refresh_token, expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000 };
}

export function exchangeCode(provider: ProviderId, code: string): Promise<TokenSet> {
  return tokenRequest(provider, { grant_type: "authorization_code", code, redirect_uri: config(provider).redirectUri });
}

/** Both providers rotate refresh tokens: always persist the returned one. */
export function refreshTokens(provider: ProviderId, refreshToken: string): Promise<TokenSet> {
  return tokenRequest(provider, { grant_type: "refresh_token", refresh_token: refreshToken });
}

/** Xero: one user can authorize several organisations; we bind to the first one returned. */
export async function xeroTenant(accessToken: string): Promise<{ id: string; name: string }> {
  const res = await http(`${XERO_API}/connections`, { headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" } });
  const list = (await res.json().catch(() => [])) as Array<{ tenantId?: string; tenantName?: string }>;
  const first = Array.isArray(list) ? list.find((t) => t.tenantId) : undefined;
  if (!res.ok || !first?.tenantId) throw new HttpError(502, "provider_auth_failed", "Xero returned no organisation for this connection");
  return { id: first.tenantId, name: first.tenantName ?? "Xero organisation" };
}

const dollars = (cents: number) => Math.round(cents) / 100;

/** Post one balanced journal; returns the provider's id. Idempotent per `reference`. */
export async function postJournal(provider: ProviderId, token: string, remoteCompanyId: string, j: RemoteJournal): Promise<string> {
  if (provider === "quickbooks") {
    // requestid makes the create idempotent on Intuit's side for retries.
    const url = `${qboApiBase()}/v3/company/${encodeURIComponent(remoteCompanyId)}/journalentry?minorversion=75&requestid=${encodeURIComponent(j.reference)}`;
    const res = await http(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        TxnDate: j.date,
        DocNumber: j.reference.slice(0, 21), // QBO DocNumber max length
        PrivateNote: j.memo,
        Line: j.lines.map((l) => ({
          DetailType: "JournalEntryLineDetail",
          Amount: dollars(l.debitCents || l.creditCents),
          Description: l.description,
          JournalEntryLineDetail: { PostingType: l.debitCents > 0 ? "Debit" : "Credit", AccountRef: { value: l.remoteAccount } },
        })),
      }),
    });
    const json = (await res.json().catch(() => ({}))) as { JournalEntry?: { Id?: string }; Fault?: { Error?: Array<{ Message?: string; Detail?: string }> } };
    if (!res.ok || !json.JournalEntry?.Id) {
      const why = json.Fault?.Error?.[0];
      throw new HttpError(502, "provider_rejected", `QuickBooks rejected the journal (${res.status}${why ? `: ${why.Message ?? ""} ${why.Detail ?? ""}`.trimEnd() : ""})`);
    }
    return json.JournalEntry.Id;
  }

  const res = await http(`${XERO_API}/api.xro/2.0/ManualJournals`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`, "xero-tenant-id": remoteCompanyId,
      "idempotency-key": j.reference, "content-type": "application/json", accept: "application/json",
    },
    body: JSON.stringify({
      ManualJournals: [{
        Date: j.date,
        Status: "POSTED",
        Narration: `${j.memo} (${j.reference})`,
        // Xero: positive LineAmount = debit, negative = credit.
        JournalLines: j.lines.map((l) => ({
          AccountCode: l.remoteAccount,
          LineAmount: l.debitCents > 0 ? dollars(l.debitCents) : -dollars(l.creditCents),
          Description: l.description,
        })),
      }],
    }),
  });
  const json = (await res.json().catch(() => ({}))) as { ManualJournals?: Array<{ ManualJournalID?: string }>; Message?: string; Elements?: Array<{ ValidationErrors?: Array<{ Message?: string }> }> };
  const id = json.ManualJournals?.[0]?.ManualJournalID;
  if (!res.ok || !id) {
    const why = json.Elements?.[0]?.ValidationErrors?.[0]?.Message ?? json.Message;
    throw new HttpError(502, "provider_rejected", `Xero rejected the journal (${res.status}${why ? `: ${why}` : ""})`);
  }
  return id;
}
