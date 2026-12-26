/**
 * Klaviyo client (email + SMS marketing) — built against Klaviyo's documented
 * JSON:API (https://developers.klaviyo.com/en/reference/api_overview), pinned
 * to one API revision. Exercised in tests against fakes with the documented
 * shapes; NOT yet verified against a live Klaviyo account.
 */
import { HttpError } from "../../shared/http.js";

const BASE = "https://a.klaviyo.com/api";
const REVISION = "2024-10-15";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let http: Fetch = (url, init) => fetch(url, init);
/** Test seam: swap the HTTP client. */
export function setKlaviyoHttp(f: Fetch | null): void {
  http = f ?? ((url, init) => fetch(url, init));
}

export interface KlaviyoProfile {
  externalId: string; // Ascend customer id
  email: string | null;
  phone: string | null; // E.164 only — Klaviyo rejects anything else
  firstName: string | null;
  lastName: string | null;
}

async function call(apiKey: string, method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await http(`${BASE}${path}`, {
    method,
    headers: {
      authorization: `Klaviyo-API-Key ${apiKey}`,
      revision: REVISION,
      accept: "application/vnd.api+json",
      ...(body ? { "content-type": "application/vnd.api+json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const json = (await res.json().catch(() => ({}))) as { errors?: Array<{ detail?: string; title?: string }> };
  if (!res.ok) {
    const why = json.errors?.[0];
    const code = res.status === 401 || res.status === 403 ? "provider_auth_failed" : "provider_rejected";
    // Only the generic title: Klaviyo's `detail` can echo the email/phone sent,
    // and this message is stored on the integration and shown in the UI.
    throw new HttpError(502, code, `Klaviyo ${method} ${path.split("/")[1]} failed (${res.status}${why?.title ? `: ${why.title}` : ""})`);
  }
  return json;
}

/** E.164 or nothing: a malformed number would fail the whole Klaviyo request. */
export function e164(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = phone.replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

/** Confirms the key works and the list exists; returns the list name. */
export async function getList(apiKey: string, listId: string): Promise<string> {
  const json = (await call(apiKey, "GET", `/lists/${encodeURIComponent(listId)}`)) as { data?: { attributes?: { name?: string } } };
  return json.data?.attributes?.name ?? listId;
}

/** Create-or-update the profile (keyed by email/phone/external_id). Returns Klaviyo's profile id. */
export async function upsertProfile(apiKey: string, p: KlaviyoProfile): Promise<string> {
  const json = (await call(apiKey, "POST", "/profile-import", {
    data: {
      type: "profile",
      attributes: {
        external_id: p.externalId,
        ...(p.email ? { email: p.email } : {}),
        ...(p.phone ? { phone_number: p.phone } : {}),
        ...(p.firstName ? { first_name: p.firstName } : {}),
        ...(p.lastName ? { last_name: p.lastName } : {}),
        properties: { source: "Ascend POS" },
      },
    },
  })) as { data?: { id?: string } };
  if (!json.data?.id) throw new HttpError(502, "provider_rejected", "Klaviyo returned no profile id");
  return json.data.id;
}

/** Subscribe (consent given) or unsubscribe (consent withdrawn) one profile on one channel set. */
export async function setSubscription(
  apiKey: string, listId: string, p: { email: string | null; phone: string | null }, channels: { email: boolean; sms: boolean }, subscribe: boolean,
): Promise<void> {
  const subs: Record<string, unknown> = {};
  if (channels.email && p.email) subs["email"] = { marketing: { consent: subscribe ? "SUBSCRIBED" : "UNSUBSCRIBED" } };
  if (channels.sms && p.phone) subs["sms"] = { marketing: { consent: subscribe ? "SUBSCRIBED" : "UNSUBSCRIBED" } };
  if (Object.keys(subs).length === 0) return;
  const kind = subscribe ? "profile-subscription-bulk-create-job" : "profile-subscription-bulk-delete-job";
  await call(apiKey, "POST", subscribe ? "/profile-subscription-bulk-create-jobs" : "/profile-subscription-bulk-delete-jobs", {
    data: {
      type: kind,
      attributes: {
        profiles: {
          data: [{
            type: "profile",
            attributes: {
              ...(p.email && channels.email ? { email: p.email } : {}),
              ...(p.phone && channels.sms ? { phone_number: p.phone } : {}),
              subscriptions: subs,
            },
          }],
        },
      },
      relationships: { list: { data: { type: "list", id: listId } } },
    },
  });
}

/** "Placed Order" metric — unique_id = order id, so a retried send is deduplicated by Klaviyo. */
export async function trackPlacedOrder(
  apiKey: string, p: KlaviyoProfile,
  order: { id: string; number: string; totalCents: number; occurredAt: number; items: Array<{ name: string; sku: string | null; quantity: number; priceCents: number }> },
): Promise<void> {
  await call(apiKey, "POST", "/events", {
    data: {
      type: "event",
      attributes: {
        properties: {
          OrderId: order.id,
          OrderNumber: order.number,
          ItemNames: order.items.map((i) => i.name),
          Items: order.items.map((i) => ({ ProductName: i.name, SKU: i.sku, Quantity: i.quantity, ItemPrice: i.priceCents / 100 })),
        },
        value: order.totalCents / 100,
        unique_id: order.id,
        time: new Date(order.occurredAt).toISOString(),
        metric: { data: { type: "metric", attributes: { name: "Placed Order" } } },
        profile: { data: { type: "profile", attributes: { external_id: p.externalId, ...(p.email ? { email: p.email } : {}), ...(p.phone ? { phone_number: p.phone } : {}) } } },
      },
    },
  });
}
