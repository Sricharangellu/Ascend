import { createHash } from "node:crypto";
import { v7 as uuidv7 } from "uuid";
import type { DB } from "../../shared/db.js";
import type { EventBus } from "../../shared/events.js";
import { Money, type Cents } from "../../shared/money.js";
import { notFound, badRequest, conflict, HttpError } from "../../shared/http.js";
import { writeAudit } from "../../shared/audit.js";
import { stripeGatewayAdapter } from "./stripe.js";
import type { PaymentGatewayAdapter } from "./gateway.js";
import { moduleLogger } from "../../shared/logger.js";

const log = moduleLogger("payments");

// Reliability Phase 4a #4: this module talks to `gateway`, the seam
// interface (see gateway.ts) — never to the Stripe SDK directly. Swapping or
// adding a payment gateway means changing this one line, not this file's
// checkout logic.
let gateway: PaymentGatewayAdapter = stripeGatewayAdapter;
/** Test seam: substitute the gateway (never called by production code). */
export function setPaymentGatewayForTests(g: PaymentGatewayAdapter | null): void {
  gateway = g ?? stripeGatewayAdapter;
}

export type PaymentMethod = "cash" | "card" | "split" | "store_credit" | "gift_card";
export type PaymentStatus = "captured" | "declined" | "queued_offline";

export interface PaymentRecord {
  id: string;
  tenant_id: string;
  order_id: string;
  method: PaymentMethod;
  amount_cents: Cents;
  cash_cents: Cents;
  card_cents: Cents;
  change_cents: Cents;
  /** Gratuity charged on top of the order (not revenue, not taxed — Tips Payable). */
  tip_cents: Cents;
  /** Staff member who took the payment (tips report attribution). */
  collected_by: string | null;
  /** Gateway intent this payment consumed — unique, so an intent pays once. */
  stripe_intent_id?: string | null;
  card_last4: string | null;
  auth_code: string | null;
  status: PaymentStatus;
  created_at: number;
}

export interface CapturePaymentInput {
  orderId: string;
  method: PaymentMethod;
  cashCents?: Cents;
  cardCents?: Cents;
  tenderedCents?: Cents;
  /** Optional gratuity on top of the order total (cash, card, split only). */
  tipCents?: Cents;
  /** Idempotency key: a retried capture with the same key returns the cached result without re-charging. */
  idempotencyKey?: string;
  /**
   * Required for card / split payments when STRIPE_SECRET_KEY is configured.
   * The Stripe PaymentIntent ID that was already processed by the Terminal reader.
   * The backend retrieves this intent to get real last4 and authorization code.
   */
  stripePaymentIntentId?: string;
  /** Required for store_credit payments — the customer whose balance to deduct. */
  customerId?: string;
  /** Required for gift_card payments — human-readable card code (e.g. GC-XXXX-XXXX-XXXX). */
  giftCardCode?: string;
}

interface OrderRow {
  total_cents: number;
  status: string;
}

const CLOSED_ORDER_STATUSES = new Set(["completed", "refunded", "voided", "paid"]);

// Dev-only simulation — never runs in production (guarded below).
function simulateCardRead(): { last4: string; authCode: string } {
  const last4 = String(Math.floor(Math.random() * 10000)).padStart(4, "0");
  const token = uuidv7().replace(/-/g, "").slice(0, 12).toUpperCase();
  return { last4, authCode: `SIM-${token}` };
}

/**
 * Resolve card data from a Stripe PaymentIntent that was already processed
 * by a Terminal reader. In dev without Stripe configured, falls back to
 * simulation. In production without Stripe configured, throws 503.
 */
async function resolveCardFromStripe(
  stripePaymentIntentId: string | undefined,
  amountCents: Cents,
  bind: { tenantId: string; orderId: string },
): Promise<{ cardCents: Cents; last4: string | null; authCode: string | null }> {
  if (gateway.isConfigured()) {
    if (!stripePaymentIntentId) {
      throw badRequest(
        "stripePaymentIntentId is required for card payments when Stripe is configured.",
      );
    }
    const intent = await gateway.retrieveIntent(stripePaymentIntentId);
    if (intent.status !== "succeeded") {
      throw badRequest(
        `Stripe PaymentIntent ${stripePaymentIntentId} has status '${intent.status}' — only 'succeeded' intents can be recorded.`,
      );
    }
    // The recorded card amount must be exactly what the card was charged, and
    // the intent must have been created for THIS order — otherwise a cashier
    // could record a tip (or a sale) the card never paid, or replay another
    // order's intent.
    if (intent.metadata["tenantId"] !== bind.tenantId || intent.metadata["orderId"] !== bind.orderId) {
      throw new HttpError(409, "intent_mismatch", `PaymentIntent ${stripePaymentIntentId} was not created for this order`);
    }
    if (intent.amountReceivedCents !== amountCents) {
      throw new HttpError(409, "amount_mismatch",
        `card was charged ${intent.amountReceivedCents ?? 0} but ${amountCents} is being recorded`);
    }
    return { cardCents: amountCents, last4: intent.last4, authCode: intent.authCode };
  }

  if (process.env["NODE_ENV"] === "production") {
    throw new HttpError(
      503,
      "payment_unconfigured",
      "Card payments require STRIPE_SECRET_KEY to be set. Contact your administrator.",
    );
  }

  log.warn("STRIPE_SECRET_KEY not set — using card simulation (dev only)");
  const { last4, authCode } = simulateCardRead();
  return { cardCents: amountCents, last4, authCode };
}

/**
 * Stable fingerprint of the meaningful capture inputs (everything that affects
 * the charge except the idempotency key itself). Reusing a key with a request
 * whose fingerprint differs is a client error, not a safe retry.
 */
/** A tip over this share of the order is almost certainly a keying error. */
const MAX_TIP_RATIO = 1;

/** Tips apply to cash/card/split only and are capped at 100% of the order. */
function validateTip(tip: number, owed: number, method: PaymentMethod): number {
  if (tip === 0) return 0;
  if (!Number.isInteger(tip) || tip < 0) throw badRequest("tipCents must be a non-negative whole number of cents");
  if (method === "store_credit" || method === "gift_card") {
    throw new HttpError(400, "tip_not_supported", `tips can't be paid with ${method.replace("_", " ")}`);
  }
  if (tip > owed * MAX_TIP_RATIO) {
    throw new HttpError(400, "tip_too_large", `tip ${tip} is more than the order total ${owed}`);
  }
  return tip;
}

function captureFingerprint(input: CapturePaymentInput): string {
  const canonical = JSON.stringify({
    orderId: input.orderId,
    method: input.method,
    cashCents: input.cashCents ?? 0,
    cardCents: input.cardCents ?? 0,
    tenderedCents: input.tenderedCents ?? 0,
    tipCents: input.tipCents ?? 0,
    customerId: input.customerId ?? null,
    giftCardCode: input.giftCardCode?.trim().toUpperCase() ?? null,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

interface GiftCardRow {
  id: string;
  code: string;
  balance_cents: number;
  status: string;
}

/** Shape persisted in idempotency_keys.response. */
interface IdempotencyEnvelope {
  fingerprint: string;
  record: PaymentRecord;
}

function isEnvelope(value: unknown): value is IdempotencyEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { fingerprint?: unknown }).fingerprint === "string" &&
    typeof (value as { record?: unknown }).record === "object"
  );
}

export class PaymentsService {
  constructor(
    private readonly db: DB,
    private readonly events: EventBus,
  ) {}

  /** Resolve the amount owed from the orders table, enforcing existence/status and tenant. */
  private async loadOrderOwed(orderId: string, tenantId: string): Promise<Cents> {
    const order = await this.db.one<OrderRow>(
      "SELECT total_cents, status FROM orders WHERE id = @id AND tenant_id = @tenantId",
      { id: orderId, tenantId },
    );
    if (!order) {
      throw notFound(`order ${orderId} not found`);
    }
    if (CLOSED_ORDER_STATUSES.has(order.status)) {
      throw conflict(`order ${orderId} is ${order.status} and cannot be paid`);
    }
    return order.total_cents;
  }

  async capture(input: CapturePaymentInput, tenantId: string, actorId = "system"): Promise<PaymentRecord> {
    // Payment idempotency: if a key is provided and we already processed it,
    // return the cached result without re-charging (Wave 1 requirement). The
    // stored response is fingerprinted with the original request, so a key
    // replayed with a DIFFERENT request (e.g. another order or amount) is
    // rejected rather than silently served the wrong payment.
    const fingerprint = input.idempotencyKey ? captureFingerprint(input) : undefined;
    if (input.idempotencyKey) {
      const existing = await this.db.one<{ response: string }>(
        "SELECT response FROM idempotency_keys WHERE tenant_id = @tenantId AND key = @key",
        { tenantId, key: input.idempotencyKey },
      );
      if (existing) {
        const parsed = JSON.parse(existing.response) as unknown;
        if (isEnvelope(parsed)) {
          if (parsed.fingerprint !== fingerprint) {
            throw conflict(
              `idempotency key '${input.idempotencyKey}' was already used with a different request`,
            );
          }
          return parsed.record;
        }
        // Legacy rows stored the bare PaymentRecord (pre-fingerprint); honor
        // them as a safe replay rather than failing.
        return parsed as PaymentRecord;
      }
    }

    const owed = await this.loadOrderOwed(input.orderId, tenantId);
    const tip = validateTip(input.tipCents ?? 0, owed, input.method);
    // What the customer actually pays: the order plus any tip.
    const due = Money.add(owed, tip);

    let cashCents = 0;
    let cardCents = 0;
    let changeCents = 0;
    let cardLast4: string | null = null;
    let authCode: string | null = null;
    const status: PaymentStatus = "captured";

    switch (input.method) {
      case "cash": {
        // Accept cashCents (frontend TenderScreen field) or legacy tenderedCents.
        const tendered = input.cashCents ?? input.tenderedCents ?? 0;
        if (tendered < due) {
          throw badRequest(`insufficient cash: tendered ${tendered} < owed ${due}`);
        }
        cashCents = tendered;
        changeCents = Money.sub(tendered, due);
        break;
      }

      case "card": {
        if (due <= 0) {
          throw badRequest(`cannot charge card for non-positive amount ${due}`);
        }
        const cardResult = await resolveCardFromStripe(input.stripePaymentIntentId, due, { tenantId, orderId: input.orderId });
        cardCents = cardResult.cardCents;
        cardLast4 = cardResult.last4;
        authCode = cardResult.authCode;
        break;
      }

      case "split": {
        const cash = input.cashCents ?? 0;
        const card = input.cardCents ?? 0;
        if (cash < 0 || card < 0) {
          throw badRequest("split amounts must be non-negative");
        }
        const total = Money.add(cash, card);
        if (total < due) {
          throw badRequest(`split tender ${total} is less than owed ${due}`);
        }
        if (card > due) {
          throw badRequest(
            `card tender ${card} exceeds owed ${due}; change is returned as cash only`,
          );
        }
        changeCents = Money.sub(total, due);
        cashCents = cash;
        cardCents = card;
        if (card > 0) {
          const cardResult = await resolveCardFromStripe(input.stripePaymentIntentId, card, { tenantId, orderId: input.orderId });
          cardLast4 = cardResult.last4;
          authCode = cardResult.authCode;
        }
        break;
      }

      case "store_credit": {
        if (!input.customerId) throw badRequest("customerId is required for store_credit payments");
        // Deduct atomically from the customer's balance; throws if insufficient.
        const sc = await this.db.one<{ store_credit_cents: number }>(
          "SELECT store_credit_cents FROM customers WHERE id = @id AND tenant_id = @t FOR UPDATE",
          { id: input.customerId, t: tenantId },
        );
        if (!sc) throw notFound(`customer '${input.customerId}' not found`);
        const balance = Number(sc.store_credit_cents);
        if (balance < owed) {
          throw new HttpError(
            400,
            "insufficient_store_credit",
            `Store credit balance ${balance} is less than order total ${owed}.`,
          );
        }
        await this.db.query(
          "UPDATE customers SET store_credit_cents = store_credit_cents - @delta WHERE id = @id AND tenant_id = @t",
          { delta: owed, id: input.customerId, t: tenantId },
        );
        cashCents = owed; // treat store credit as "cash" for accounting columns
        break;
      }

      case "gift_card": {
        // Full-order tender only (v1) — same constraint as store_credit.
        // Balance drawdown runs inside the payment transaction below so a
        // failed payment insert cannot orphan a redemption.
        if (!input.giftCardCode?.trim()) {
          throw badRequest("giftCardCode is required for gift_card payments");
        }
        cashCents = owed;
        break;
      }

      default: {
        const exhaustive: never = input.method;
        throw badRequest(`unsupported payment method ${String(exhaustive)}`);
      }
    }

    const record: PaymentRecord = {
      id: `pay_${uuidv7()}`,
      tenant_id: tenantId,
      order_id: input.orderId,
      method: input.method,
      amount_cents: owed,
      cash_cents: cashCents,
      card_cents: cardCents,
      change_cents: changeCents,
      tip_cents: tip,
      collected_by: actorId === "system" ? null : actorId,
      stripe_intent_id: gateway.isConfigured() ? input.stripePaymentIntentId ?? null : null,
      card_last4: cardLast4,
      auth_code: authCode,
      status,
      created_at: Date.now(),
    };

    // The capture event is STAGED inside the payment transaction (ACPA M1.4):
    // its outbox row commits atomically with the payment insert, so a crash
    // after commit can no longer lose the downstream revenue posting, order
    // completion, or loyalty award — the reconciler redelivers them.
    type GiftRedeemEvent = {
      id: string;
      code: string;
      amountCents: number;
      balanceCents: number;
    };
    // Object holder avoids TS control-flow narrowing of a closed-over `let` to `never`
    // after assignment inside the async tx callback.
    const giftRedeemHolder: { event: GiftRedeemEvent | null } = { event: null };

    const stagedEvent = await this.db.withTenant(tenantId).tx(async (tdb) => {
      if (input.method === "gift_card") {
        const code = input.giftCardCode!.trim().toUpperCase();
        const card = await tdb.one<GiftCardRow>(
          "SELECT id, code, balance_cents, status FROM gift_cards WHERE code = @code AND tenant_id = @tenantId FOR UPDATE",
          { code, tenantId },
        );
        if (!card) throw notFound(`gift card '${code}' not found`);
        if (card.status === "void") {
          throw new HttpError(409, "card_void", "gift card is void");
        }
        if (card.status === "redeemed" || card.balance_cents <= 0) {
          throw new HttpError(400, "insufficient_balance", `gift card '${code}' has no remaining balance`);
        }
        if (card.balance_cents < owed) {
          throw new HttpError(
            400,
            "insufficient_balance",
            `Gift card balance ${card.balance_cents} is less than order total ${owed}.`,
          );
        }
        const balance = card.balance_cents - owed;
        const nextStatus = balance === 0 ? "redeemed" : "active";
        await tdb.query(
          "UPDATE gift_cards SET balance_cents = @balance, status = @status, updated_at = @now WHERE id = @id AND tenant_id = @tenantId",
          { balance, status: nextStatus, now: Date.now(), id: card.id, tenantId },
        );
        giftRedeemHolder.event = {
          id: card.id,
          code: card.code,
          amountCents: owed,
          balanceCents: balance,
        };
      }

      await tdb.query(
        `INSERT INTO payments
           (id, tenant_id, order_id, method, amount_cents, cash_cents, card_cents,
            change_cents, tip_cents, collected_by, stripe_intent_id, card_last4, auth_code, status, created_at)
         VALUES
           (@id, @tenant_id, @order_id, @method, @amount_cents, @cash_cents, @card_cents,
            @change_cents, @tip_cents, @collected_by, @stripe_intent_id, @card_last4, @auth_code, @status, @created_at)`,
        record as unknown as Record<string, unknown>,
      );

      // Store the idempotency key so retries return the same record.
      if (input.idempotencyKey && fingerprint) {
        const now = Date.now();
        await tdb.query(
          `INSERT INTO idempotency_keys (id, tenant_id, key, response, created_at, expires_at)
           VALUES (@id, @tenantId, @key, @response, @created_at, @expires_at)
           ON CONFLICT (tenant_id, key) DO NOTHING`,
          {
            id: `idk_${uuidv7()}`,
            tenantId,
            key: input.idempotencyKey,
            response: JSON.stringify({ fingerprint, record } satisfies IdempotencyEnvelope),
            created_at: now,
            expires_at: now + 24 * 60 * 60 * 1000, // 24h TTL
          },
        );
      }

      return this.events.stage(
        tdb,
        "payment.captured",
        {
          id: record.id,
          tenantId,
          orderId: record.order_id,
          method: record.method,
          amountCents: record.amount_cents,
          changeCents: record.change_cents,
          tipCents: record.tip_cents,
        },
        record.id,
      );
    });

    // Transaction committed — run the synchronous consumers (revenue posting,
    // order completion, loyalty). Gift-card redeem is published after commit
    // (same pattern as GiftCardsService.redeem) so the outbox writer is not
    // starved while the payment tx still holds the pool connection.
    if (giftRedeemHolder.event) {
      const redeemed = giftRedeemHolder.event;
      await this.events.publish(
        "gift_card.redeemed",
        {
          id: redeemed.id,
          tenantId,
          code: redeemed.code,
          amountCents: redeemed.amountCents,
          balanceCents: redeemed.balanceCents,
          orderId: record.order_id,
          paymentId: record.id,
        },
        redeemed.id,
      );
    }
    await this.events.dispatchStaged(stagedEvent);

    await writeAudit(this.db, {
      tenantId,
      actorId,
      action: "payment.captured",
      entityType: "payment",
      entityId: record.id,
      after: { orderId: record.order_id, method: record.method, amountCents: record.amount_cents },
    });

    return record;
  }

  async get(id: string, tenantId: string): Promise<PaymentRecord> {
    const row = await this.db.one<PaymentRecord>(
      "SELECT * FROM payments WHERE id = @id AND tenant_id = @tenantId",
      { id, tenantId },
    );
    if (!row) {
      throw notFound(`payment ${id} not found`);
    }
    return row;
  }

  async listByOrder(orderId: string, tenantId: string): Promise<PaymentRecord[]> {
    return this.db.query<PaymentRecord>(
      "SELECT * FROM payments WHERE order_id = @orderId AND tenant_id = @tenantId ORDER BY created_at ASC",
      { orderId, tenantId },
    );
  }

  /**
   * Create a Stripe PaymentIntent for a Terminal card payment (server-driven flow).
   * The intent is presented to the registered reader so the customer can tap/insert.
   * Returns the intent ID and status so the frontend can poll for completion.
   *
   * Requires STRIPE_SECRET_KEY and STRIPE_TERMINAL_READER_ID env vars.
   */
  /** Tips taken in [from, to], by staff member and by tender. */
  async tipsReport(tenantId: string, from: number, to: number): Promise<{
    from: number; to: number; totalTipsCents: number; paymentCount: number;
    byMethod: Array<{ method: string; tipsCents: number; count: number }>;
    byStaff: Array<{ userId: string | null; tipsCents: number; count: number }>;
  }> {
    const params = { t: tenantId, from, to };
    const where = "tenant_id = @t AND tip_cents > 0 AND status = 'captured' AND created_at >= @from AND created_at <= @to";
    const byMethod = await this.db.query<{ method: string; tips: string; n: string }>(
      `SELECT method, SUM(tip_cents)::text AS tips, COUNT(*)::text AS n FROM payments WHERE ${where} GROUP BY method ORDER BY SUM(tip_cents) DESC`, params);
    const byStaff = await this.db.query<{ collected_by: string | null; tips: string; n: string }>(
      `SELECT collected_by, SUM(tip_cents)::text AS tips, COUNT(*)::text AS n FROM payments WHERE ${where} GROUP BY collected_by ORDER BY SUM(tip_cents) DESC LIMIT 200`, params);
    const methods = byMethod.map((r) => ({ method: r.method, tipsCents: Number(r.tips), count: Number(r.n) }));
    return {
      from, to,
      totalTipsCents: methods.reduce((t, m) => t + m.tipsCents, 0),
      paymentCount: methods.reduce((t, m) => t + m.count, 0),
      byMethod: methods,
      byStaff: byStaff.map((r) => ({ userId: r.collected_by, tipsCents: Number(r.tips), count: Number(r.n) })),
    };
  }

  async createTerminalIntent(orderId: string, tenantId: string, tipCents = 0, cardPortionCents?: number): Promise<{
    intentId: string;
    status: string;
    readerId: string;
  }> {
    if (!gateway.isConfigured()) {
      throw new HttpError(
        503,
        "payment_unconfigured",
        "Card payments require STRIPE_SECRET_KEY to be set.",
      );
    }

    const readerId = process.env["STRIPE_TERMINAL_READER_ID"];
    if (!readerId) {
      throw new HttpError(
        503,
        "payment_unconfigured",
        "STRIPE_TERMINAL_READER_ID is not set. Register a Terminal reader in your Stripe dashboard and set this env var.",
      );
    }

    const owed = await this.loadOrderOwed(orderId, tenantId);
    // The reader charges order + tip (or, for split, just the card portion);
    // capture() then requires amount_received to equal what it records, and
    // the bound tenant/order to match.
    const due = Money.add(owed, validateTip(tipCents, owed, "card"));
    const amount = cardPortionCents ?? due;
    if (!Number.isInteger(amount) || amount <= 0 || amount > due) {
      throw badRequest(`card amount must be between 1 and ${due}`);
    }
    return gateway.createTerminalIntent(amount, readerId, { tenantId, orderId });
  }

  /**
   * Poll the current status of a Stripe PaymentIntent.
   * The frontend calls this repeatedly until status = "succeeded" or a terminal error.
   */
  async getTerminalIntentStatus(intentId: string): Promise<{
    status: string;
    last4: string | null;
    authCode: string | null;
  }> {
    if (!gateway.isConfigured()) {
      throw new HttpError(503, "payment_unconfigured", "Card payments require STRIPE_SECRET_KEY.");
    }
    return gateway.retrieveIntent(intentId);
  }

  /**
   * Cancel a Stripe PaymentIntent that was presented to a reader but not yet paid.
   * Called when the customer presses Cancel on the frontend.
   */
  async cancelTerminalIntent(intentId: string): Promise<void> {
    if (!gateway.isConfigured()) return;
    await gateway.cancelIntent(intentId);
  }
}
