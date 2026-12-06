# Order Worker — Pre-production Hardening Report

**Repository:** `heydarlouam/trustmoney-order-worker`  
**Branch:** `preproduction-hardening`  
**Pull request:** [#1 — Pre-production hardening for TrustMoney Order Worker](https://github.com/heydarlouam/trustmoney-order-worker/pull/1)  
**Scope:** Gateway hardening and strict per-user rate limiting  
**Deployment status:** Not deployed; PR remains Draft and unmerged.

## 1. Scope and architecture

This Worker is only the order-intent gateway between Flutter and TrustMoney Engine. It is not a deposit/withdrawal gateway and does not own trading calculations or trading persistence. It authenticates requests, validates order intents, checks account ownership, rate-limits authenticated users, and forwards accepted intents to Engine.

No Supabase schema/table changes were made. No production secrets were added to Git. No merge or Cloudflare deployment was performed.

## 2. Implemented controls

### CORS and request body
- Exact comma-separated Origin allowlist; wildcard is not supported.
- Requests with an unapproved Origin are rejected.
- Requires JSON object payloads.
- Enforces a 16 KiB streaming body limit.
- Returns English machine-readable error identifiers.

### Supabase JWT
- Uses the project's confirmed ES256 / P-256 signing configuration.
- Verifies signatures against Supabase `/auth/v1/.well-known/jwks.json`.
- Checks `alg`, `kid`, signature, `exp`, optional `nbf`, UUID `sub`, `role=authenticated`, exact issuer, and authenticated audience.
- Caches JWKS for five minutes and refreshes once for an unknown `kid`.

### Account ownership and Engine forwarding
- Reads `trading_accounts` through Supabase REST using the server-side service-role key.
- Requires account ID and JWT subject to match, account to be active, and liquidation status to be `active`.
- Discards client-supplied `user_id`; forwarded identity comes from JWT `sub`.
- Forwards the rebuilt intent to Engine using `X-Worker-Token` with an 8-second timeout.

### Strict rate limiting
- Policy remains **20 requests per authenticated user per fixed 10-second window**.
- Each verified user ID maps deterministically to its own `UserRateLimiter` Durable Object.
- The Durable Object uses SQLite-backed durable storage.
- A single SQLite `INSERT ... ON CONFLICT ... WHERE ... RETURNING` statement both increments the counter and decides whether the request is allowed. The SQL statement is synchronous and atomic; it does not yield between reading and updating the counter.
- The 20th request in a window is allowed; the 21st and subsequent requests are rejected with HTTP 429.
- The next fixed 10-second window starts with a fresh count.
- Different user IDs route to different Durable Objects and have independent counters.
- In `APP_ENV=production`, a missing Durable Object binding fails closed with HTTP 503. The in-memory fallback exists only for local development.
- Wrangler defines the Durable Object binding and a `new_sqlite_classes` migration. No KV namespace or manual namespace ID is required.

## 3. Tests and CI

The unit suite covers the existing authentication, CORS, payload, ownership, forwarding, inactive-account, oversized-body, and production fail-closed paths, plus:
1. A 50-call concurrent limiter exercise: exactly 20 allowed and 30 rejected.
2. Fixed-window rollover.
3. Per-user counter isolation.

**Test boundary:** The Node unit tests use a deterministic mock for the Durable Object SQLite interface. They validate the limiter's SQL contract and application behavior, but they are not a substitute for executing the Durable Object in Cloudflare's actual runtime. CI additionally runs Wrangler's dry-run bundle/configuration validation, including the Durable Object binding and migration. A live Cloudflare runtime test remains outstanding because this phase does not deploy.

## 4. Cloudflare configuration

`wrangler.toml` now declares:
- Binding: `RATE_LIMITER`
- Class: `UserRateLimiter`
- SQLite migration tag: `v1`

Tooling was updated to Wrangler 4 and current Cloudflare Worker type definitions so the Durable Object and SQLite APIs are type-checked.

The following Production values remain placeholders and must be configured only after review:
- `ENGINE_BASE_URL`
- `SUPABASE_URL`
- `ALLOWED_ORIGIN`

The following secrets must be set directly in Cloudflare and must never be committed:
- `ENGINE_WORKER_TOKEN`
- `SUPABASE_SERVICE_ROLE_KEY`

## 5. Production gates still open

- [ ] Replace the three non-secret configuration placeholders with verified values.
- [ ] Configure the two Cloudflare secrets.
- [ ] Deploy Engine V3 and confirm its worker-token configuration.
- [ ] Deploy the Worker and verify the Durable Object migration in Cloudflare.
- [ ] **At deployment time:** run the live Cloudflare Runtime verification for the Durable Object, including concurrent requests (20 allowed, 21st rejected), fixed-window rollover, and per-user isolation. This test is intentionally deferred until the deployment phase; do not deploy solely to run it now.
- [ ] Run end-to-end place, modify, cancel, and close order tests against the deployed Engine.
- [ ] Review Engine network protection (Cloudflare Access or mTLS).
- [ ] Define secret rotation and structured operational logging/alerting.

## 6. Operational constraints

- Order Worker remains trading-orders-only; deposits and withdrawals are outside its scope.
- Supabase is read-only from this Worker for account ownership lookup.
- Engine remains the sole trading and financial calculation authority.
- No new Supabase tables or migrations are required.
- No Cloudflare deployment, production configuration change, PR merge, or change to `main` was performed.
- Keep PR #1 as Draft until the remaining Production gates are resolved and reviewed.

## 7. Completion decision

**The strict rate-limit implementation, source-level tests, and CI validation are complete.** The successful CI run [47702676886](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47702676886) passed TypeScript typecheck, all 13 unit tests, and Wrangler dry-run bundle plus Durable Object migration validation. The tested implementation commit was `7025ad6ba40426a204b05ef70e91c44b55a40fac`.

Production readiness is not claimed. A real Cloudflare runtime test is explicitly deferred to the deployment phase, as recorded in the Production checklist above. The other Production gates also remain outstanding.
