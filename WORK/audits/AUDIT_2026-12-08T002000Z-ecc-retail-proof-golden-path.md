# AUDIT 2026-12-08T00:20:00Z — ECC toolkit + retail-proof golden path + Lightspeed parity map

**Session:** Claude (cloud) on `feature/ecc-lightspeed-parity`, cut from `origin/develop` @ `e693cd8`.
**Directive (Sri, 2026-12-07):** use the skills from [affaan-m/ECC](https://github.com/affaan-m/ECC)
to build the end-to-end application, aiming at a scalable enterprise POS like Lightspeed;
scope chosen: retail proof flow, ECC installed + its workflows run, launch to staging.

## 1. ECC toolkit — `built_verified` (install), see `.claude/README.md`

`install.sh --target claude-project --no-hooks` with the rules/agents/commands/workflow-quality/
framework-language/database/security modules, then pruned to this stack: 47 skills, 25 agents,
22 commands, common+typescript+react+web rules. Not installed: hooks (auto-run scripts),
ECC `settings.json` (disables co-author attribution), other-language/unrelated skills.
`.claude/AGENTS.md` renamed `ECC-AGENTS.md` so `AGENTS.md` stays unique (CI guard).
Hygiene link-check now exempts vendored `.claude/` only; secret scanning still covers it.

ECC workflows actually used this session: **tdd-workflow** (golden-path test written first, ran RED),
**verification-loop** (gate below), **code-reviewer + security-reviewer + database-reviewer**
(independent review agent on the fix; §3).

## 2. Retail-proof golden path — `built_verified`

New `src/modules/reports/retail-proof-golden-path.test.ts` walks AGENTS.md's release gate on a
**fresh self-serve tenant** (not `tnt_demo`), entirely through HTTP with the signup token:
signup → 2 products with cost → receive 23 units → mixed cash sale → rent expense →
summary + retail-proof (revenue, COGS, gross, net reconcile exactly) → stock decremented →
ranked recommendations with actions → manual task + evidence → `retail.first_sale` and
`retail.cost_prices_complete` system-verified → progress summary.

**Real bug found (RED on first run):** a cost price typed on the product
(`products.raw_cost_price_cents`) was invisible to COGS, retail-proof, and progress, which read
`product_costs` — written only by PO receiving / `submitProductCost`. A retailer who set costs
saw "2 products without cost", COGS 0, overstated profit, and could never verify
`retail.cost_prices_complete`.

**Fix (ADR-002-compliant):** catalog publishes `product.cost_set {tenantId, productId, costCents}`
on create / update / bulk cost adjust (after commit, gated by `publishEvent`); purchasing (owner of
`product_costs`) subscribes and upserts, skipping Redis-bridged replays (`_origin`); migration
`BACKFILL_PRODUCT_COSTS_FROM_CATALOG` seeds existing catalog costs without overwriting PO landed
costs. Second test covers PATCH and re-PATCH (latest cost wins).

## 3. Independent review (ECC reviewer agents) — no CRITICAL/HIGH

Fixed in this branch: cost event now respects `publishEvent:false` (no pre-commit publish inside
variant transactions); `_origin` guard against cross-instance replay. Open, recorded not fixed:

| Sev | Finding | Status |
|---|---|---|
| MEDIUM | Two cost sources drift: PO receive updates `product_costs` but not `raw_cost_price_cents`, so a bulk "+5% cost" computes from the stale catalog value, and "set 800" when catalog already says 800 is a no-op that leaves the PO cost in force. `insights/service.ts:187` still computes COGS from `raw_cost_price_cents`. | `planned` — needs a decision: catalog cost = "default cost" vs. single cost field |
| LOW | Clearing a cost (null/0) leaves the previous `product_costs` row in force | `planned` — needs a policy (source column) |
| LOW | `product.cost_set` is not an outbox-durable type; a crash between commit and dispatch loses the sync (backfill runs once) | `planned` |

## 4. Verification gate

hygiene ✓ · gap:scan ✓ · table:scan ✓ (168 tables, no collisions) · backend typecheck ✓ ·
targeted suites (reports, catalog, purchasing, progress, insights, ai_assistant, inventory) 289/289 ✓,
re-run after review fixes 189/189 ✓ · full `npm test` — see LOOP_STATE entry · web typecheck ✓ ·
web lint ✓ (0 warnings) · web build ✓. Local Postgres 16 used (embedded-postgres can't initdb as root
in this sandbox).

## 5. Staging — `partial` (pipeline works, backend host missing)

Last `staging` push (run 32544324355): every quality gate green, frontend deployed, **Testing smoke
test failed** — no testing-tier backend exists. Added a staging-only `render.yaml` (service
`ascend-staging`, `branch: staging`, `/readyz` health check, secrets `sync:false`/`generateValue`).
**NEEDS-SRI:** apply the blueprint in Render, fill testing-DB secrets, set `STAGING_BACKEND_URL`.

## 6. Lightspeed Retail (X-Series) parity map — grep-level, NOT verified

Presence of code only (`grep` hits in non-test module files), so every row is at most
`built_unverified` until a test proves the flow:

- **Present in code:** multi-outlet + registers, offline sync, variants, margin/markup pricing,
  stock transfers, cycle counts, POs + receiving, reorder suggestions, demand forecasting, service
  orders, quotes, layby/deposits, loyalty, gift cards, discounts/promotions, customer-group pricing,
  ecommerce sync, SSO, MFA, Stripe Terminal, store credit, serial numbers, returns/refunds, receipts.
- **No code found:** cash count by denomination at register close, tips, email/SMS marketing
  integration (Klaviyo-style); accounting connectors (QuickBooks/Xero) — one reference only.
- **Enterprise-scale blocker (already documented, still OPEN):** `docs/architecture/SCALABILITY.md`
  §5 — POS checkout runs the workflow engine + accounting posting synchronously inside
  `POST /orders` (90% of request time; 1,224 ms p50 under load vs. 200 ms budget). This, not features,
  is the main gap between Ascend and Lightspeed-class scale. Recommended next cycle.
