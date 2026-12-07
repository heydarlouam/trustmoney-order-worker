# Order Worker — Pre-production Hardening Report

> **Current status override (2026-12-07):** This report contains historical stage-by-stage notes. PR #1 and PR #2 have since been merged, and PR #3 synchronized the post-merge documentation. PR #4 and PR #5 completed the documentation refresh and are merged. Last fully verified post-merge main baseline is `16dff27ac8866c52065f44b252529d4e127998dc`, CI [47737579913](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47737579913) passed; PR #5 head CI [47737737443](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47737737443) also passed. No Cloudflare Worker deployment has been performed. No Cloudflare Worker deployment has been performed. Engine replay-stable work is in Draft PR #26, stacked on Draft PR #25 and #24; PR #27 is closed and unmerged. Engine V3 hosting is not provisioned, so live E2E and Runtime checks remain blocked.

**Repository:** `heydarlouam/trustmoney-order-worker`  
**Historical implementation branch:** `operational-security-hardening` (stacked on `preproduction-hardening`). PR #1 and PR #2 were subsequently merged; PR #3 synchronized post-merge documentation.  
**Pull requests:** [#1 — Pre-production hardening](https://github.com/heydarlouam/trustmoney-order-worker/pull/1); [#2 — Operational and security hardening](https://github.com/heydarlouam/trustmoney-order-worker/pull/2)  
**Scope:** Order gateway hardening, Engine contract alignment, ambiguous-outcome handling, JWKS availability, and strict per-user rate limiting  
**Deployment status:** Not deployed; no Cloudflare Worker deployment has been performed.

## 1. Scope and architecture

This Worker is only the order-intent gateway between Flutter and TrustMoney Engine. It is not a deposit/withdrawal gateway and does not own trading calculations or trading persistence. It authenticates requests, derives user identity from the verified JWT subject, performs bounded shape validation, rate-limits authenticated users, and forwards order intents to Engine. Engine owns account/order authorization and trading decisions.

At the time this historical implementation report was first written, no merge or Cloudflare deployment had been performed. PR #1 and PR #2 were subsequently merged. No Supabase schema/table changes were made and no production secrets were added to Git.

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

### Identity boundary and Engine forwarding
- Verifies the end-user JWT and derives `user_id` exclusively from the verified JWT `sub` claim.
- Discards any client-supplied `user_id`; it cannot override the verified identity.
- Does not query `trading_accounts` or any other trading table.
- Does not carry or use a Supabase service-role key.
- Forwards the request's `account_id` and the JWT-derived `user_id` to Engine using `X-Worker-Token` with an 8-second timeout.
- Engine owns account bootstrap, user/account identity matching, account-state checks, order ownership checks, and all trading decisions.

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

The unit suite covers authentication, CORS, payload validation, JWT-derived identity forwarding, Engine error pass-through, oversized-body handling, and production fail-closed rate limiting, plus:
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

The only Worker secret required for this gateway must be set directly in Cloudflare and must never be committed:
- `ENGINE_WORKER_TOKEN`

`SUPABASE_URL` remains a non-secret variable used only to fetch public JWKS verification keys.

### Runtime environment selection — fail-closed

- `APP_ENV` is mandatory and must be exactly `development` or `production`.
- A missing or unknown value returns HTTP 503 `worker_configuration_invalid` before authentication or rate limiting.
- The Worker must never infer Development mode from an omitted environment variable; otherwise the local in-memory rate-limit fallback and development-only HTTP exception could become reachable in a misconfigured deployment.
- `.dev.vars.example` explicitly sets `APP_ENV=development`; the committed `wrangler.toml` production vars explicitly set `APP_ENV=production`.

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
- Supabase is used only as the source of public JWKS for JWT verification; the Worker performs no Supabase REST data access.
- No Supabase service-role credential is present in Worker code, local secret templates, or deployment configuration.
- Engine remains the sole trading and financial calculation authority.
- No new Supabase tables or migrations are required.
- Historical note: at the time this Stage 1 report was written, no Cloudflare deployment, production configuration change, PR merge, or change to `main` had been performed. PR #1 and PR #2 were later merged.
- The current open PR and deployment status is recorded in the Current status override at the top of this report.

## 7. Stage 1 — Worker/Engine responsibility boundary

**Completed on the preproduction branch.**

- Removed the Worker-side Supabase REST lookup of `trading_accounts`.
- Removed `SUPABASE_SERVICE_ROLE_KEY` from the Worker environment type, local secret template, Wrangler instructions, and deployment documentation.
- Kept `SUPABASE_URL` only for retrieving public JWKS verification keys.
- The Worker overwrites any client-provided `user_id` with the verified JWT `sub`; the request's `account_id` is forwarded unchanged.
- Engine remains authoritative: it bootstraps account state for the supplied user identity, checks the account identity against `account_id`, checks account eligibility for new orders, and verifies order/user/account identity for order mutations.
- Added/updated tests proving the JWT identity wins, no Supabase REST trading-table request is made, and Engine authorization/account-state responses are passed through.
- Updated README, local configuration template, Wrangler comments, this report, and PR #1 description.

Implementation commit `5057687dfab9343507b0f14ad058ac8316c9d3d3` introduced the removal of the Worker-side Supabase account authorization lookup. Follow-up test coverage was added in `825192472d0f7184ff5b0f9ae614ec52dbe7b644`, and the final identity-forwarding test adjustment is `0ffe2bbec4208fa852c5b158cf068a260c0d6905`.

Verification for the final code/test state at `0ffe2bbec4208fa852c5b158cf068a260c0d6905`:
- GitHub Actions run [47704631522](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47704631522): passed.
- GitHub Actions run [47704637492](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47704637492): passed.
- TypeScript typecheck, all 13 unit tests, and Wrangler dry-run/migration validation passed.

Documentation follow-ups `b67ec392574165192fc013a2d4b20e08d7f3e880` and `c24bac6022bba45ae40592b46dcbce1891e552f6` also passed CI; the latest report commit was verified by runs [47704772472](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47704772472) and [47704776586](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47704776586).

## 8. Overall completion decision

**The strict rate-limit implementation, source-level tests, and CI validation are complete.** The successful CI run [47702676886](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47702676886) passed TypeScript typecheck, all 13 unit tests, and Wrangler dry-run bundle plus Durable Object migration validation. The tested implementation commit was `7025ad6ba40426a204b05ef70e91c44b55a40fac`.

Production readiness is not claimed. A real Cloudflare runtime test is explicitly deferred to the deployment phase, as recorded in the Production checklist above. The other Production gates also remain outstanding.

## 9. Stage 2 — Engine contract alignment and operation coverage

**Implementation completed on the preproduction branch; GitHub Actions verification is recorded below.**

The Worker contract was compared directly with the Engine V3 OrderIntent model in src/trustmoney_engine/api/app.py and the intake Decimal parsing path.

Changes:
- UUID validation now accepts canonical UUIDs regardless of version/variant bits, including UUIDv7, instead of incorrectly restricting IDs to versions 1–5.
- Positive decimal-string validation now supports exponent notation and never converts values through JavaScript Number; this avoids IEEE-754 precision loss and false overflow/underflow rejection.
- The Worker rebuilds the forwarded payload from the explicit Engine field allowlist. Unknown client properties are not forwarded.
- The verified JWT sub remains the only source of user_id; account_id and order identifiers are forwarded for authoritative Engine checks.
- Added tests for UUIDv7 and exponent-form decimals, all four supported operations (place_order, modify_order, cancel_order, close_order), and Engine response status/body pass-through for 401, 409, and 503.
- No Engine API, Supabase schema, financial workflow, price feed, or Cloudflare deployment changes were made.

Verification for commit 9e810ab32d177a909e7d2f934b9f43e3ce9405a1:
- GitHub Actions run [47706453737](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47706453737) — TypeScript typecheck, unit tests, and Wrangler dry-run/Durable Object migration validation all passed.
- Unit suite increased from 13 to 16 test cases.
- The workflow completed with conclusion success.

This stage does not claim live Engine end-to-end execution. Engine V3 has not yet been deployed to a reachable production URL, and Cloudflare runtime verification remains deferred to the deployment stage.


## 10. Stage 3 — Engine timeout, transport failure, and duplicate-delivery semantics

**Completed on the preproduction branch; CI verification is recorded after the run.**

- The Worker makes one Engine POST attempt per incoming client request. It does not automatically retry the order-intent POST after a timeout, abort, or transport failure.
- An aborted or rejected fetch is an ambiguous outcome: Engine may have received and durably accepted the request before the connection failed. The Worker therefore returns HTTP 502 with an explicit unknown-outcome error, the original `request_id`, and `retry_with_same_request_id: true`.
- Timeout response identifier: `engine_timeout_outcome_unknown`.
- Transport response identifier: `engine_unreachable_outcome_unknown`.
- A client retry must reuse the exact same `request_id` and identical order-intent payload. It must not create a new request ID merely because the previous response was lost.
- Engine V3's `SQLiteStore.accept_request` stores a durable receipt keyed by `request_id`. Repeating the same ID, user, operation, and payload at the receipt boundary returns the original acceptance response; reusing the ID with a different identity or payload is rejected. This is the idempotency boundary; the Worker does not attempt to implement a second receipt store.
- **Known Engine-side limitation:** the current `POST /internal/v1/order-intents` route performs mutable market-state prechecks before calling `accept_request`. If market state changes after an initially accepted request but before a same-ID retry, the retry may receive a precheck 409 instead of the original 202, even though the original request remains durably queued. This does not create a second request, but the response is not replay-stable. Fully replay-stable idempotency requires an Engine-side change to resolve existing request receipts before mutable prechecks; that change is outside this Worker-only stage.
- Deterministic unit tests verify both timeout and transport-failure response semantics and assert exactly one Engine call in each case.
- No automatic retry/backoff, request replay cache, Supabase change, Engine API change, or Cloudflare deployment was introduced.

**Important client behavior:** treat HTTP 502 with `outcome=unknown` as “acceptance not confirmed,” not as proof that the order was rejected. If retrying, resend the exact original intent with its original `request_id`.


## 11. Stage 4 — JWKS availability and authentication failure semantics

- Added a four-second timeout to Supabase JWKS retrieval, including forced refresh after an unknown signing key ID.
- JWKS network errors, non-success HTTP responses, invalid JSON, malformed key-set payloads, and unsupported/empty key sets are treated as authentication infrastructure failures.
- Authentication infrastructure failures return HTTP 503 with the English error identifier `authentication_service_unavailable`; they are no longer misreported as invalid user credentials.
- Invalid, expired, malformed, wrongly signed, or unknown-key JWTs continue to return HTTP 401 when JWKS retrieval itself succeeds.
- Added deterministic tests for JWKS HTTP failure, JWKS timeout, malformed key entries, unusable published signing-key material, and invalid-token classification.
- Corrected README's account-ownership explanation and documented actual status semantics.
- Dependency reproducibility was addressed in Stage 5: a Node 22/npm 10 lockfile is committed as `package-lock.json`, and CI now uses `npm ci`.
- Production URL/secrets, Cloudflare runtime checks, Engine end-to-end tests, network access hardening, observability and secret rotation remain deployment/operations gates; they are not claimed complete in this stage.


## 12. Stage 5 — Reproducible Node dependency installation

- Generated and committed `package-lock.json` using the repository's Node 22 CI environment: Node.js `22.23.5`, npm `10.9.9`.
- The lockfile uses npm lockfile format version 3 and records exact resolved package versions, registry URLs, and integrity hashes for the dependency tree.
- The lockfile was generated with `npm install --package-lock-only --ignore-scripts --no-audit --no-fund`; this resolves the dependency tree without running package install scripts.
- Updated the main CI workflow to use `npm ci`, so CI installs only the committed dependency graph and fails if `package.json` and `package-lock.json` drift.
- Removed the temporary one-time lockfile-generation workflow after successful generation. The permanent CI workflow retains read-only repository permissions.
- Verification passed on final commit `cea1e59347e157f6dc83e0109b3196ca52024fef`: `npm ci` installed 87 packages and audited 88 with 0 vulnerabilities; TypeScript passed; all 23 unit tests passed; Wrangler 4.171.0 dry-run and Durable Object migration validation passed.
- GitHub Actions push run [47715715027](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47715715027) and PR run [47715720002](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47715720002) both completed successfully on the final implementation commit.
- No application source, Engine contract, Supabase schema, Cloudflare production configuration, or deployment behavior was changed in this stage.


## 13. Stage 6 — Runtime configuration validation and Engine transport security review

### Implemented

- Added fail-closed runtime configuration validation before JWT authentication and order processing.
- Invalid/missing service URLs, malformed exact CORS origins, missing/placeholder Engine worker credentials, Engine worker tokens shorter than 32 characters, and unknown `APP_ENV` values return HTTP 503 with the English error identifier `worker_configuration_invalid`; response bodies do not disclose configuration values or secrets.
- `ENGINE_BASE_URL` must use HTTPS. HTTP is accepted only for loopback Engine URLs in non-production development.
- `SUPABASE_URL` must use HTTPS in all environments.
- Service URLs reject embedded credentials, query strings, fragments, and unexpected paths. Production rejects example-domain placeholders and the sample Supabase project reference.
- `ALLOWED_ORIGIN` accepts exact serialized HTTP(S) origins only; wildcard values, credentials, paths, and production example-domain placeholders are rejected.
- Engine endpoint construction now uses URL resolution for the fixed `/internal/v1/order-intents` path rather than string concatenation.
- Updated README setup guidance to use `npm ci` and documented the runtime validation behavior and remaining network-security gate.

### Security review finding — network-level Engine protection remains open

- The Worker currently sends `X-Worker-Token` to Engine over HTTPS. This is application-level shared-secret authentication.
- The Worker does not currently send Cloudflare Access service-token headers, and no mTLS client identity is configured in this repository.
- Repository inspection cannot establish whether the deployed Engine origin independently enforces Cloudflare Access, mTLS, a private tunnel policy, or equivalent network restrictions. This must be verified against the actual Cloudflare Access application and Engine ingress configuration before production.
- Do not treat the presence of `X-Worker-Token` or an `internal` hostname as proof that the Engine endpoint is network-private.
- Enabling Cloudflare Access service-token forwarding requires confirming the Engine ingress is protected by the matching Access application and agreeing the required headers/secrets. It was intentionally not guessed or enabled in this Worker-only stage.
- No Engine repository, Engine ingress, Cloudflare account setting, production secret, or deployment was changed.

### Verification

- Final implementation commit: `d49ab68aea478e023c40ec20dad9900e1e7377f5`.
- GitHub Actions push run [47722333519](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47722333519) and pull-request run [47722338831](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47722338831) completed successfully.
- `npm ci`: 87 packages installed; 88 audited; 0 vulnerabilities.
- TypeScript typecheck passed.
- Unit tests: 30 passed, 0 failed.
- Wrangler dry-run and Durable Object migration validation passed.
- These are CI/runtime-bundle checks, not a live Cloudflare deployment or a live Engine connectivity test.


## 14. Stage 7 — Request correlation and safe structured logging

### Implemented

- Added a gateway-generated UUID correlation ID for every request handled by the Worker. Client-provided `x-correlation-id` values are intentionally ignored to prevent caller-controlled identifiers from being treated as trusted trace IDs.
- Returned the generated ID in the response's `x-correlation-id` header and exposed that response header for browser clients.
- Forwarded the same ID to Engine using the `x-correlation-id` request header. This is additive transport metadata; it does not change the OrderIntent JSON contract or the Engine endpoint. Engine-side log ingestion of this header requires a separate Engine change and is not claimed complete here.
- Added one structured JSON completion event per Worker request: `order_worker.request.completed`.
- The event contains only correlation ID, HTTP method, fixed request path, response status, elapsed milliseconds, and a coarse outcome classification.
- HTTP 5xx completion events use `console.error`; other outcomes use `console.log`.
- Added a generic HTTP 500 fallback for unexpected uncaught handler errors. Raw exception objects and messages are never logged or returned.
- No JWT, Authorization header, Worker secret, request body, user/account/order identifiers, trading symbol, or Engine response body is included in application logs.
- Added deterministic tests proving the generated ID is not caller-controlled, is forwarded to Engine, is returned to the caller, representative credentials and trading payload values do not appear in success logs, and upstream 5xx response bodies are not copied into application logs.

### Verification boundary

- Unit coverage validates the Worker logging contract and redaction behavior; it does not prove Cloudflare account-level log retention, Logpush delivery, alert routing, or external observability integrations.
- Logpush, centralized retention, dashboards, and alert thresholds remain operational configuration tasks and are not claimed complete.
- No Cloudflare account settings, production secrets, Engine code/ingress, Supabase resources, merge, or deployment were changed.


## 15. Stage 6 corrective hardening — mandatory APP_ENV

A post-implementation security review found that an omitted `APP_ENV` was implicitly treated as Development. That could allow a misconfigured deployment to use the development-only in-memory rate limiter and loopback HTTP exception.

Correction:
- `APP_ENV` is required in the Worker environment contract.
- Only `development` and `production` are accepted.
- Missing or unknown values fail closed with HTTP 503 `worker_configuration_invalid`.
- `.dev.vars.example` explicitly sets `APP_ENV=development`; `wrangler.toml` explicitly sets `APP_ENV=production`.
- Added a regression test for missing and unknown values.

Verification on implementation commit `f05f8376b96ec045ca4d6ed64c1b6ce48633bcb4`:
- Push CI [47730316439](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730316439): passed.
- Pull-request CI [47730320620](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730320620): passed.
- `npm ci`: 87 packages installed; 88 audited; 0 vulnerabilities.
- TypeScript typecheck: passed.
- Unit tests: **33 passed, 0 failed**.
- Wrangler 4.171.0 dry-run and Durable Object migration validation: passed.

This verifies the code on the PR branch only. It does not claim live Cloudflare Runtime, Engine E2E, merge, or deployment.


### Engine worker-token length alignment

Engine V3 defines `engine_worker_token` with a minimum length of 32 characters. The Worker now enforces the same minimum at runtime and rejects shorter values with HTTP 503 `worker_configuration_invalid`, rather than forwarding a credential that Engine itself would reject at startup/configuration. Regression coverage includes blank and short values.

## Stage 8 code-level hardening — Engine redirect protection

The Engine request carries the shared `X-Worker-Token`. The Worker now sets Fetch `redirect: "manual"` for this outbound request, so an Engine or intermediary 3xx response cannot cause the credential-bearing POST to be followed to another URL. Any 3xx response is converted to HTTP 502 `engine_redirect_rejected_outcome_unknown`; the `Location` value is not exposed and the caller is instructed to retry only with the same `request_id`. This preserves the no-automatic-retry and unknown-outcome contract.

A regression test asserts manual redirect mode, exactly one Engine fetch, no request to the redirect destination, and the unknown-outcome response. Verification: push CI [47730718756](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730718756) and PR CI [47730723861](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730723861) both passed. TypeScript passed; **34 tests passed, 0 failed**; Wrangler dry-run and Durable Object migration validation passed; dependency audit found 0 vulnerabilities.


## Stage 8 follow-up — upstream response bounds and JWKS refresh abuse resistance

A final Worker-side audit identified two resource-exhaustion surfaces and one unauthenticated amplification path. The Worker now:

- Caps the streamed Supabase JWKS response at 64 KiB; oversized or unreadable JWKS documents fail closed as `authentication_service_unavailable` and are not cached.
- Caps the streamed Engine response at 64 KiB. An oversized Engine response is not relayed; the Worker returns HTTP 502 `engine_response_too_large_outcome_unknown` with the original `request_id` and the same-ID retry instruction. No automatic retry is performed.
- Throttles unknown-`kid` forced JWKS refreshes to one per Worker isolate and Supabase project per 30 seconds. The cooldown timestamp is set before awaiting the network call, preventing concurrent unknown-`kid` requests from each forcing a refresh. Unknown keys remain rejected; this does not weaken JWT verification.

Regression tests cover unknown-`kid` refresh amplification, oversized JWKS responses, and oversized Engine responses. These changes do not alter the order-intent endpoint, accepted operations, Engine authority, or Supabase data model.


## Cross-cutting CI hardening — dependency audit and execution controls

The GitHub Actions quality workflow now runs `npm audit --audit-level=high` immediately after the reproducible `npm ci` installation. Dependency vulnerabilities at High or Critical severity therefore fail CI instead of relying on a manually invoked audit.

The workflow also:
- Uses a concurrency group per pull request or branch and cancels superseded runs, reducing unnecessary Actions consumption.
- Applies a 10-minute job timeout to prevent a stuck quality job from consuming runner time indefinitely.
- Retains the existing read-only `contents: read` permission, TypeScript check, unit tests, Wrangler dry-run bundle, and Durable Object migration validation.

Verification on workflow commit `ac5fb5c1b768398f695068675e82d9ad1d5b7a02`:
- Push CI [47731808867](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47731808867): passed.
- Pull-request CI [47731813984](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47731813984): passed.
- The dependency audit, TypeScript, unit tests, and Wrangler/DO validation steps all completed successfully in both runs.

This stage changes CI only. It does not change Worker runtime behavior, Cloudflare configuration, Engine, Supabase, or deployment state.


## Final branch and main verification — 2026-12-07

The implementation was merged through PR #1 and PR #2. PR #3 then synchronized the post-merge documentation. Current `main` is `a6bbec493c3deba49602c5e6a7f24b2570684be4`; Main push CI run [47734614060](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47734614060) completed successfully on that exact SHA. Its install, dependency audit, TypeScript, unit-test, and Wrangler dry-run / Durable Object migration steps all succeeded. The test source contains 37 test cases. The remaining `docs/post-merge-status-sync` branch is not part of `main`. This verifies CI and bundle validation only; it does not prove live Cloudflare Runtime or E2E. No deployment was performed. Engine hosting is not yet provisioned, so live ingress and E2E remain blocked. Replay-stable order-intent handling is tracked in Engine PR #26; PR #27 is superseded and closed.
