# AUDIT 2026-12-08T23:45:00Z — Lightspeed-parity wave 1

**Session:** Claude (cloud) on `feature/lightspeed-parity-wave1`, cut from `origin/develop` @ `42834c9` (PR #253 merged).
**Directive (Sri, 2026-12-08):** work on the gaps from the previous audit's Lightspeed map — checkout speed
(SCALABILITY.md §5), cash count by denomination, tips, QuickBooks/Xero, email/SMS marketing.
Method: ECC `tdd-workflow` (tests first or regression-proven), `verification-loop`, then two independent
ECC reviewer agents (`security-reviewer`, `code-reviewer`) whose findings were fixed in-branch.

## Status by item

| Item | Status | Evidence |
|---|---|---|
| Checkout off the request path | `built_verified` (in-process) | `profile-checkout.ts`, worker ON: c=8 71.8→31.6 ms; c=32 263→102 ms, 123→312 checkouts/s. `checkout-queued.test.ts` (queued-not-inline, idempotent redelivery, bounded drain). HTTP load-profile rerun vs 200 ms budget still open. |
| Cash count by denomination | `built_verified` | 4 backend + 2 web tests; USD/CAD/EUR/GBP/AUD sets; server tallies, mismatch 400, breakdown stored. |
| Tips | `built_verified` | 5 backend + 2 web tests; ledger Dr Cash / Cr Revenue / Cr 2300 Tips Payable; tips report by staff/tender. |
| QuickBooks Online + Xero | `built_unverified` (live) | 6 tests vs fakes with documented request/response shapes. Needs `QBO_*`/`XERO_*` OAuth apps + a sandbox company to verify live. |
| Klaviyo email/SMS | `built_unverified` (live) | 7 tests vs fakes; consent-gated end to end. Needs a Klaviyo test account to verify live. |

## Real bugs found along the way (all fixed, each with a regression test proven to fail on the old code)

1. **Ledger under-posted every cash sale that gave change.** `payment.captured` posted `amountCents − changeCents`,
   but `amountCents` is already the amount owed: a $90 sale paid with $100 posted $80 to Cash and Revenue.
2. **Loyalty under-awarded the same way** (found by the code-review agent): 80 points instead of 90.
3. **Card amounts were never checked against the gateway** (security-review agent, HIGH): the recorded card
   amount wasn't compared with what Stripe collected, and an intent wasn't bound to an order or single-use.
   With tips this became "record a tip the card never paid". Now: amount_received must match, intent metadata
   must name the tenant+order, unique `stripe_intent_id`.
4. `createKick` burst bug (caught by its own test): 50 sales started 50 drain loops instead of ≤4.

## Review findings fixed in-branch

Security: Klaviyo contact data per consented channel only; Klaviyo free-text error detail not stored (PII);
OAuth refresh serialized under a row lock (rotating refresh tokens); OAuth state bound to the starting owner,
expired states purged, `realmId` digits-only; counted-cash cap.
Correctness: Redis fan-out no longer enqueues one workflow job per replica; abandoned workflow instances (>10 min)
retried instead of skipped; `job_queue` retention for `workflow_run`/`marketing_push` (7 days); calendar
"yesterday" across a 23-hour DST day; impossible dates rejected; tip-on-refund behaviour documented.

## Open follow-ups (recorded, not fixed)

| Item | Why open |
|---|---|
| Serverless job starvation | `/jobs/tick` drains ≤100 jobs/tick in `run_at` order; a `workflow_run` backlog can delay daily jobs where no in-process worker runs. Render (persistent) is unaffected. Per-type budget needed before serverless use. |
| Stale `running` job reclaim | `QueueConsumer.poll` never reclaims a job stuck in `running` after a crash (pre-existing, all job types). |
| Tips on refunded orders | Refund reverses the order total only; the tip stays in 2300 and in the tips report. Needs a product decision. |
| Cash tips are client-asserted | Capped at 100% of the order and attributed to the cashier; reconcile via drawer variance. |
| Consent provenance | No per-channel source/timestamp of how consent was captured (TCPA-style evidence for SMS). |
| Older failed accounting days | Nightly sweep retries only yesterday; earlier failed days need "Sync now". |
| Live provider verification | QBO/Xero/Klaviyo need real credentials — see status table. |

## Verification gate

backend typecheck ✓ · hygiene ✓ · gap:scan ✓ · table:scan ✓ (173 tables) · targeted suites after review fixes
133/133 ✓ · full `npm test` on the final commit — see LOOP_STATE entry · smoke ✓ (wave start) ·
web typecheck ✓ · lint ✓ (0 warnings) · vitest 315/315 ✓ · web build ✓.
