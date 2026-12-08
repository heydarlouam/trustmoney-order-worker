# Integration Contract v1 — what this Worker must keep true

The normative contract lives in
[`trustmoney_engine_v3/docs/INTEGRATION_CONTRACT_V1.md`](https://github.com/heydarlouam/trustmoney_engine_v3/blob/main/docs/INTEGRATION_CONTRACT_V1.md).
This file lists only the parts this repository owns, so a change here can be
checked without opening the other two repositories.

## 1. Position in the system

```text
Flutter ──Supabase JWT──► Order Worker ──X-Worker-Token──► Engine /internal/v1/order-intents
```

- The Worker authenticates the caller and derives `user_id` **only** from the
  verified JWT `sub`.
- The Worker validates the intent shape, applies the per-user rate limit, and
  relays the Engine's response verbatim.
- The Engine — not this Worker — verifies account ownership, margin, market
  state, order state and every trading rule.
- This Worker never touches Supabase trading tables, never holds
  `SUPABASE_SERVICE_ROLE_KEY`, never computes money, and never accepts deposits,
  withdrawals or balance adjustments.

## 2. Request body (must stay identical to the Engine's `OrderIntent`)

`request_id`, `user_id`, `account_id`, `operation`, `order_id`, `symbol`,
`side`, `order_type`, `size`, `pending_price`, `stop_loss`, `take_profit`.

- `operation` ∈ `place_order | modify_order | cancel_order | close_order`.
- `size`, `pending_price`, `stop_loss`, `take_profit` travel as **decimal
  strings**. A JavaScript `Number` conversion loses precision and is a
  correctness bug.
- `place_order` requires `symbol`, `side` (`buy|sell`), `order_type`
  (`market|limit|stop`) and `size`.
- The three mutation operations require `order_id`; `modify_order` requires at
  least one of `size`, `pending_price`, `stop_loss`, `take_profit`.
- The allowlist is intentional: an unexpected field is dropped, not forwarded.

## 3. Ordering and identity rules

- One intentional user action = one new `request_id` (UUID). Three intentional
  identical buys are three requests.
- A network retry reuses the original `request_id` **and** the exact original
  payload.
- The same `request_id` with a different user, operation or payload is a
  conflict (`409`), never a retry.
- `202` means durably accepted for processing, not filled.
- Engine timeout / transport failure → `502` with `outcome=unknown`; the Worker
  does not retry, and the client replays the same `request_id`.

## 4. Boundaries that are easy to break by accident

| Rule | Why |
|---|---|
| No Engine redirect is followed on a request carrying `X-Worker-Token` | it would leak the service token to a third party |
| Bounded response bodies (request 16 KiB, JWKS 64 KiB, Engine 64 KiB) | a hostile upstream must not exhaust Worker memory |
| `APP_ENV` is mandatory and fail-closed; production requires HTTPS and exact origins | an omitted value must never silently select development behaviour |
| JWKS infrastructure failure → `503`; invalid JWT → `401` | callers and operators must be able to tell them apart |
| Rate limit is a Durable Object with an atomic SQLite counter | two isolates must not each allow the full window |

## 5. Compatibility checks before merging a change here

1. `npm ci && npm audit --audit-level=high && npm run typecheck && npm test`.
2. `npx wrangler deploy --dry-run`.
3. Diff the request body against `OrderIntent` in
   `trustmoney_engine_v3/src/trustmoney_engine/api/app.py`. Any difference is a
   correctness bug in one of the two repositories.
4. Confirm the Engine path (`/internal/v1/order-intents`) and the header name
   (`X-Worker-Token`) are unchanged; a rename needs a coordinated deploy on both
   sides.
5. Nothing in this repository reads prices, and it must stay that way.

## 6. End-to-end acceptance for this gateway

Run against a staging Engine with a real JWT:

1. `place_order` market → `202`, order appears and fills on the Engine side.
2. `place_order` limit → `202`, no fill until the trigger price is reached.
3. `modify_order` (SL/TP and size) → `202` and the Engine reflects the change.
4. `cancel_order`, `close_order` → `202` and the expected terminal state.
5. Insufficient margin → Engine error relayed unchanged.
6. Closed or `unknown` market → Engine rejection relayed unchanged; no order is
   created.
7. Duplicate `request_id` with the identical payload → the original response.
8. Same `request_id`, different payload → `409`.
9. Engine unreachable → `502` with `outcome=unknown`, then a client replay with
   the same `request_id` produces exactly one order.
10. Wrong/expired JWT → `401`; JWKS unreachable → `503`.
11. 21 requests in 10 seconds for one user → rate limited; another user is
    unaffected.
