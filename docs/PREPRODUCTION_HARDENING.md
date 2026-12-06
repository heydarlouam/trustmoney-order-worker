# Order Worker — Pre-production Hardening Report

**Repository:** `heydarlouam/trustmoney-order-worker`  
**Branch:** `preproduction-hardening`  
**Pull request:** [#1 — Pre-production hardening for TrustMoney Order Worker](https://github.com/heydarlouam/trustmoney-order-worker/pull/1)  
**Status:** Code and unit-test phase complete; Production gates remain open.  
**Last verified commit before this documentation update:** `fbfb29a85ae9835e2ef09bbe45969da007a9f771`

## 1. Scope and architecture

This Worker is only the order-intent gateway between Flutter and TrustMoney Engine. It is not a deposit/withdrawal gateway and does not own trading calculations or persistence. It performs authentication, request validation, account ownership lookup, rate limiting, and forwarding to Engine.

No Supabase schema/table changes were made. No production secret was added to Git. No merge or Cloudflare deployment was performed.

## 2. Implemented controls

### CORS
- Allows only exact Origins listed in comma-separated `ALLOWED_ORIGIN`.
- Does not support wildcard `*`.
- Rejects requests with an Origin outside the allowlist.
- Requests without an Origin are accepted for native/non-browser clients; browser CORS behavior remains allowlist-based.

### Request body
- Requires `application/json`.
- Requires a JSON object (not null, array, or primitive).
- Enforces a 16 KiB cap using bounded streaming reads; oversized declared or streamed bodies are rejected.
- Returns English machine-readable error identifiers.

### Supabase JWT
- The active project signing configuration was confirmed as ES256 / P-256.
- Verifies JWT signatures using public keys from `/auth/v1/.well-known/jwks.json`.
- Requires `alg=ES256`, a known `kid`, supported EC/P-256 verification JWK, valid signature, unexpired `exp`, valid optional `nbf`, UUID `sub`, `role=authenticated`, exact project issuer, and `aud=authenticated`.
- Caches JWKS in each Worker isolate for five minutes and forces one refresh when a `kid` is not found.
- Does not store or require the Supabase JWT signing secret in Worker configuration.

### Account ownership and forwarding
- Reads the account from Supabase `trading_accounts` using the server-side service-role key.
- Requires account ID and JWT subject to match, account to be active, and liquidation status to be `active`.
- Discards any client-supplied `user_id`; forwarded identity is derived from JWT `sub`.
- Forwards only the validated/rebuilt intent to Engine using `X-Worker-Token` and an 8-second timeout.

### Numeric input
- Rejects non-finite and non-positive decimal strings for applicable fields.

### Rate limiting
- Current policy: 20 requests per authenticated user per 10-second window.
- Uses KV when the binding exists.
- In `APP_ENV=production`, absence of `RATE_LIMIT_KV` fails closed with HTTP 503.
- In non-production without KV, an in-memory per-isolate fallback is used.
- **Important limitation:** KV uses separate `get` and `put` operations; simultaneous requests can race. This is best-effort throttling, not an atomic hard quota. A strict limiter remains a separate required hardening task.

## 3. Tests and CI

The unit test suite contains 11 tests covering:
1. Missing bearer token.
2. Rejection of non-allowlisted Origin.
3. Acceptance of a correctly signed ES256 JWT through mocked JWKS.
4. Wrong issuer and audience.
5. Wrong algorithm and unknown `kid`.
6. Tampered signature.
7. Invalid content type and invalid numeric payload.
8. Account ownership and JWT-derived identity forwarding.
9. Inactive account rejection.
10. Oversized request body.
11. Production fail-closed behavior when KV is missing.

Latest verified GitHub Actions run: [47701282038](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47701282038). Both TypeScript typecheck and unit tests completed successfully.

**Test boundary:** Tests use generated ES256 keypairs and mocked JWKS/Supabase/Engine responses. They do not prove behavior with a real user access token, live Supabase account lookup, deployed Engine, or Cloudflare runtime.

## 4. Files changed in the implementation

- `src/worker.ts` — gateway controls and ES256/JWKS verifier.
- `tests/worker.test.ts` — unit tests.
- `package.json` — test and check scripts/development dependencies.
- `.github/workflows/ci.yml` — typecheck and unit-test CI.
- `wrangler.toml` — production mode and documented configuration placeholders.
- `.dev.vars.example` — removed obsolete JWT secret variable.
- `README.md` — setup, security behavior, limitations, and Production gates.

## 5. Production readiness checklist

### Completed in this code phase
- [x] Exact CORS allowlist and wildcard rejection.
- [x] JSON object requirement and 16 KiB body limit.
- [x] ES256/P-256 verification through Supabase JWKS.
- [x] JWT claim validation (subject, role, issuer, audience, expiry, optional not-before).
- [x] Account ownership and active/non-liquidating status check.
- [x] Server-derived user identity for Engine forwarding.
- [x] Decimal finite/positive validation.
- [x] Production fail-closed when KV binding is absent.
- [x] 11 unit tests.
- [x] GitHub Actions typecheck and unit-test workflow.
- [x] README and this report updated.

### Still required before Production
- [ ] Choose and implement atomic/strict rate limiting (Durable Object or a verified suitable Cloudflare native feature).
- [ ] Create the actual Cloudflare KV namespace if retained for current/best-effort rate limiting, and bind its real ID.
- [ ] Replace `ENGINE_BASE_URL`, `SUPABASE_URL`, and `ALLOWED_ORIGIN` placeholders with verified values.
- [ ] Configure `ENGINE_WORKER_TOKEN` and `SUPABASE_SERVICE_ROLE_KEY` as Cloudflare secrets.
- [ ] Deploy Engine V3 and confirm its worker-token configuration matches.
- [ ] Run end-to-end tests for place, modify, cancel, and close order operations.
- [ ] Review Engine network protection (Cloudflare Access or mTLS).
- [ ] Define secret rotation and structured operational logging/alerting.

## 6. Operational constraints and decisions
- Order Worker remains trading-orders-only; deposits and withdrawals are outside its scope.
- Supabase remains read-only from this Worker for account ownership lookup.
- The Engine remains the trading/financial calculation authority.
- No new Supabase tables or migrations are required by this phase.
- No Cloudflare deployment, production configuration change, PR merge, or change to `main` was performed.
- Keep PR #1 as Draft until the remaining Production gates are resolved and reviewed.

## 7. Completion decision

**The implemented code-hardening scope is complete and CI-verified. The Worker itself is not Production-ready.** The next work item should be selected only after this report is reviewed; strict rate limiting is still an explicit open gate, not a completed feature.
