import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import worker, { UserRateLimiter } from "../src/worker";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const REQUEST_ID = "33333333-3333-4333-8333-333333333333";
const SUPABASE_URL = "https://jjzrgbbobhpjjduegeal.supabase.co";
const SIGNING_KID = "unit-test-es256-key";

function base64url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replaceAll("+", "-").replaceAll("/", "_");
}

const keyPairPromise = crypto.subtle.generateKey(
  { name: "ECDSA", namedCurve: "P-256" },
  true,
  ["sign", "verify"]
);
const publicJwkPromise = keyPairPromise.then(async (pair) => ({
  ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
  alg: "ES256",
  use: "sig",
  key_ops: ["verify"],
  kid: SIGNING_KID,
}));

async function makeToken(
  overrides: Record<string, unknown> = {},
  headerOverrides: Record<string, unknown> = {}
): Promise<string> {
  const pair = await keyPairPromise;
  const header = base64url(new TextEncoder().encode(JSON.stringify({
    alg: "ES256",
    typ: "JWT",
    kid: SIGNING_KID,
    ...headerOverrides,
  })));
  const payload = base64url(new TextEncoder().encode(JSON.stringify({
    sub: USER_ID,
    role: "authenticated",
    aud: "authenticated",
    iss: `${SUPABASE_URL}/auth/v1`,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  })));
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    pair.privateKey,
    new TextEncoder().encode(`${header}.${payload}`)
  ));
  return `${header}.${payload}.${base64url(signature)}`;
}

const validIntent = {
  request_id: REQUEST_ID,
  account_id: ACCOUNT_ID,
  operation: "place_order",
  symbol: "XAUUSD",
  side: "buy",
  order_type: "market",
  size: "0.10",
};

const env = {
  ENGINE_BASE_URL: "https://engine.test.invalid",
  ENGINE_WORKER_TOKEN: "engine-worker-secret-value-at-least-32-chars",
  SUPABASE_URL,
  ALLOWED_ORIGIN: "https://app.test.invalid",
  APP_ENV: "development" as const,
};


function createMockLimiterState() {
  let windowStart: number | null = null;
  let count = 0;
  return {
    storage: {
      sql: {
        exec(query: string, ...values: unknown[]) {
          if (query.includes("CREATE TABLE")) return { toArray: () => [] };
          assert.match(query, /INSERT INTO rate_limit_counter/);
          const requestedWindow = Number(values[0]);
          const maximum = Number(values[1]);
          if (windowStart !== requestedWindow) {
            windowStart = requestedWindow;
            count = 1;
            return { toArray: () => [{ request_count: count }] };
          }
          if (count >= maximum) return { toArray: () => [] };
          count += 1;
          return { toArray: () => [{ request_count: count }] };
        },
      },
    },
  };
}

const originalFetch = globalThis.fetch;
beforeEach(async () => {
  const jwk = await publicJwkPromise;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (String(input) === `${env.ENGINE_BASE_URL}/internal/v1/order-intents`) {
      return new Response(JSON.stringify({ state: "accepted_for_processing" }), { status: 202 });
    }
    throw new Error("unexpected_network_request");
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; });

function request(token: string, body: unknown = validIntent, headers: Record<string, string> = {}): Request {
  return new Request("https://worker.test.invalid/v1/order-intents", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("rejects requests without a bearer token before network access", async () => {
  const response = await worker.fetch(new Request("https://worker.test.invalid/v1/order-intents", { method: "POST" }), env);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "missing_bearer_token" });
});

test("rejects an Origin outside the exact allowlist", async () => {
  const response = await worker.fetch(new Request("https://worker.test.invalid/v1/order-intents", {
    method: "OPTIONS",
    headers: { origin: "https://attacker.test.invalid" },
  }), env);
  assert.equal(response.status, 403);
});

test("accepts a correctly signed Supabase ES256 JWT using the published JWKS", async () => {
  const token = await makeToken();
  const response = await worker.fetch(request(token), env);
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { state: "accepted_for_processing" });
});


test("accepts Engine-compatible UUID versions and exponent-form decimal strings", async () => {
  const token = await makeToken({ sub: "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa" });
  const calls: RequestInit[] = [];
  const jwk = await publicJwkPromise;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    calls.push(init ?? {});
    return new Response(JSON.stringify({ state: "accepted_for_processing" }), { status: 202 });
  }) as typeof fetch;
  const response = await worker.fetch(request(token, {
    ...validIntent,
    request_id: "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa",
    account_id: "bbbbbbbb-bbbb-8bbb-abbb-bbbbbbbbbbbb",
    size: "1e-3",
  }), env);
  assert.equal(response.status, 202);
  const forwarded = JSON.parse(String(calls[0]?.body));
  assert.equal(forwarded.user_id, "aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa");
  assert.equal(forwarded.size, "1e-3");
});

test("forwards all four Engine operations with operation-specific fields", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  const forwarded: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    forwarded.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({ accepted: true }), { status: 202 });
  }) as typeof fetch;

  const orderId = "44444444-4444-4444-8444-444444444444";
  const intents = [
    validIntent,
    { request_id: REQUEST_ID, account_id: ACCOUNT_ID, operation: "modify_order",
      order_id: orderId, stop_loss: "2300.5" },
    { request_id: REQUEST_ID, account_id: ACCOUNT_ID, operation: "cancel_order", order_id: orderId },
    { request_id: REQUEST_ID, account_id: ACCOUNT_ID, operation: "close_order", order_id: orderId },
  ];
  for (const intent of intents) {
    const response = await worker.fetch(request(token, {
      ...intent, ignored_client_field: "must_not_be_forwarded",
    }), env);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { accepted: true });
  }
  assert.deepEqual(forwarded.map((intent) => intent.operation),
    ["place_order", "modify_order", "cancel_order", "close_order"]);
  assert.equal(forwarded.every((intent) => intent.user_id === USER_ID), true);
  assert.equal(forwarded.some((intent) => "ignored_client_field" in intent), false);
  assert.equal(forwarded[1]?.stop_loss, "2300.5");
});

test("preserves Engine status and response body for authorization, conflict, and unavailable errors", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  const cases = [
    { status: 401, body: { detail: "unauthorized_worker" } },
    { status: 409, body: { detail: "market_closed" } },
    { status: 503, body: { detail: "order_intake_unavailable" } },
  ];
  for (const expected of cases) {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      return new Response(JSON.stringify(expected.body), { status: expected.status });
    }) as typeof fetch;
    const response = await worker.fetch(request(token), env);
    assert.equal(response.status, expected.status);
    assert.deepEqual(await response.json(), expected.body);
  }
});

test("rejects wrong JWT issuer and audience after signature verification", async () => {
  const wrongIssuer = await makeToken({ iss: "https://attacker.invalid/auth/v1" });
  const issuerResponse = await worker.fetch(request(wrongIssuer), env);
  assert.equal(issuerResponse.status, 401);

  const wrongAudience = await makeToken({ aud: "anon" });
  const audienceResponse = await worker.fetch(request(wrongAudience), env);
  assert.equal(audienceResponse.status, 401);
});

test("rejects non-ES256 algorithms and unknown signing key IDs", async () => {
  const wrongAlgorithm = await makeToken({}, { alg: "HS256" });
  assert.equal((await worker.fetch(request(wrongAlgorithm), env)).status, 401);

  const unknownKid = await makeToken({}, { kid: "unknown-key-id" });
  assert.equal((await worker.fetch(request(unknownKid), env)).status, 401);
});

test("rejects a tampered ES256 signature", async () => {
  const token = await makeToken();
  const parts = token.split(".");
  parts[2] = `${parts[2]![0] === "A" ? "B" : "A"}${parts[2]!.slice(1)}`;
  assert.equal((await worker.fetch(request(parts.join(".")), env)).status, 401);
});

test("rejects non-JSON content types and malformed operation payloads", async () => {
  const token = await makeToken();
  const contentTypeResponse = await worker.fetch(request(token, validIntent, { "content-type": "text/plain" }), env);
  assert.equal(contentTypeResponse.status, 415);

  const badIntent = { ...validIntent, size: "Infinity" };
  const payloadResponse = await worker.fetch(request(token, badIntent), env);
  assert.equal(payloadResponse.status, 422);
});

test("forwards the verified JWT subject and client account ID without querying trading tables", async () => {
  const token = await makeToken();
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const jwk = await publicJwkPromise;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    if (url === `${env.ENGINE_BASE_URL}/internal/v1/order-intents`) {
      return new Response(JSON.stringify({ state: "accepted_for_processing" }), { status: 202 });
    }
    throw new Error("unexpected_network_request");
  }) as typeof fetch;

  const response = await worker.fetch(request(token, {
    ...validIntent,
    user_id: "99999999-9999-4999-8999-999999999999",
  }), env);
  assert.equal(response.status, 202);
  const engineCalls = calls.filter((call) => call.url === `${env.ENGINE_BASE_URL}/internal/v1/order-intents`);
  assert.equal(engineCalls.length, 1);
  assert.equal(calls.some((call) => call.url.includes("/rest/v1/")), false);
  const forwarded = JSON.parse(String(engineCalls[0]?.init?.body));
  assert.equal(forwarded.user_id, USER_ID);
  assert.equal(forwarded.account_id, ACCOUNT_ID);
  assert.equal(new Headers(engineCalls[0]?.init?.headers).get("x-worker-token"), "engine-worker-secret-value-at-least-32-chars");
});

test("relays Engine authorization and account-state errors without a Supabase account lookup", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    return new Response(JSON.stringify({ detail: "account_not_active" }), { status: 409 });
  }) as typeof fetch;
  const response = await worker.fetch(request(token), env);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { detail: "account_not_active" });
});

test("rejects a request body larger than 16 KiB", async () => {
  const token = await makeToken();
  const oversized = { ...validIntent, padding: "x".repeat(17 * 1024) };
  const response = await worker.fetch(request(token, oversized), env);
  assert.equal(response.status, 413);
});

test("Durable Object allows exactly 20 concurrent requests in one user window", async () => {
  const state = createMockLimiterState() as unknown as DurableObjectState;
  const limiter = new UserRateLimiter(state);
  const results = await Promise.all(
    Array.from({ length: 50 }, () => limiter.check(100_000))
  );
  assert.equal(results.filter((result) => result.allowed).length, 20);
  assert.equal(results.filter((result) => !result.allowed).length, 30);
});

test("Durable Object resets the fixed window and isolates separate users", () => {
  const firstUser = new UserRateLimiter(createMockLimiterState() as unknown as DurableObjectState);
  const secondUser = new UserRateLimiter(createMockLimiterState() as unknown as DurableObjectState);
  for (let i = 0; i < 20; i += 1) assert.equal(firstUser.check(100_000).allowed, true);
  assert.equal(firstUser.check(100_000).allowed, false);
  assert.equal(firstUser.check(110_000).allowed, true);
  assert.equal(secondUser.check(100_000).allowed, true);
});

test("fails closed in production when the Durable Object binding is absent", async () => {
  const token = await makeToken();
  const productionEnv = { ...env, APP_ENV: "production" as const };
  const response = await worker.fetch(request(token), productionEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "rate_limit_unavailable" });
});


test("does not follow Engine redirects or forward the worker token to a redirect target", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  const engineCalls: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    engineCalls.push({ url, init });
    return new Response(null, {
      status: 307,
      headers: { location: "https://attacker.example/collect" },
    });
  }) as typeof fetch;

  const response = await worker.fetch(request(token), env);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "engine_redirect_rejected_outcome_unknown",
    request_id: REQUEST_ID,
    outcome: "unknown",
    retry_with_same_request_id: true,
  });
  assert.equal(engineCalls.length, 1);
  assert.equal(engineCalls[0]?.init?.redirect, "manual");
  assert.equal(
    new Headers(engineCalls[0]?.init?.headers).get("x-worker-token"),
    "engine-worker-secret-value-at-least-32-chars"
  );
  assert.equal(engineCalls.some((call) => call.url.includes("attacker.example")), false);
});

test("does not retry ambiguous Engine timeouts and returns the original request_id", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  let engineCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    engineCalls += 1;
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    throw error;
  }) as typeof fetch;

  const response = await worker.fetch(request(token), env);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "engine_timeout_outcome_unknown",
    request_id: REQUEST_ID,
    outcome: "unknown",
    retry_with_same_request_id: true,
  });
  assert.equal(engineCalls, 1);
});

test("does not retry Engine transport failures and marks acceptance as unknown", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  let engineCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    engineCalls += 1;
    throw new TypeError("fetch failed");
  }) as typeof fetch;

  const response = await worker.fetch(request(token), env);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "engine_unreachable_outcome_unknown",
    request_id: REQUEST_ID,
    outcome: "unknown",
    retry_with_same_request_id: true,
  });
  assert.equal(engineCalls, 1);
});



test("limits unknown-kid forced JWKS refreshes before authentication", async () => {
  const token = await makeToken({}, { kid: "attacker-controlled-unknown-kid" });
  const isolatedUrl = "https://jwks-unknown-kid-cooldown-test.jjzrgbbobhpjjduegeal.supabase.co";
  let jwksCalls = 0;
  globalThis.fetch = (async () => {
    jwksCalls += 1;
    return new Response(JSON.stringify({ keys: [await publicJwkPromise] }), { status: 200 });
  }) as typeof fetch;

  const isolatedEnv = { ...env, SUPABASE_URL: isolatedUrl };
  const first = await worker.fetch(request(token), isolatedEnv);
  assert.equal(first.status, 401);
  assert.equal(jwksCalls, 2);
  const second = await worker.fetch(request(token), isolatedEnv);
  assert.equal(second.status, 401);
  assert.equal(jwksCalls, 2);
});

test("rejects oversized JWKS responses without parsing or caching them", async () => {
  const token = await makeToken();
  const isolatedUrl = "https://jwks-oversized-body-test.jjzrgbbobhpjjduegeal.supabase.co";
  globalThis.fetch = (async () =>
    new Response("x".repeat(65 * 1024), { status: 200 })
  ) as typeof fetch;
  const response = await worker.fetch(request(token), { ...env, SUPABASE_URL: isolatedUrl });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "authentication_service_unavailable" });
});

test("rejects oversized Engine responses as unknown without relaying the body", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }
    return new Response("sensitive-upstream-body-".repeat(4000), { status: 202 });
  }) as typeof fetch;
  const response = await worker.fetch(request(token), env);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "engine_response_too_large_outcome_unknown",
    request_id: REQUEST_ID,
    outcome: "unknown",
    retry_with_same_request_id: true,
  });
});

test("returns 503 when the Supabase JWKS endpoint is unavailable", async () => {
  const token = await makeToken();
  // Use a distinct URL so the module-level JWKS cache cannot bypass this outage test.
  const outageEnv = { ...env, SUPABASE_URL: `https://jwks-http-outage-test.jjzrgbbobhpjjduegeal.supabase.co` };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    assert.equal(String(input), `${outageEnv.SUPABASE_URL}/auth/v1/.well-known/jwks.json`);
    return new Response("unavailable", { status: 503 });
  }) as typeof fetch;
  const response = await worker.fetch(request(token), outageEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "authentication_service_unavailable" });
});

test("returns 503 when the Supabase JWKS request times out", async () => {
  const token = await makeToken();
  // Force a cache miss; the mock models AbortSignal even if it is already aborted.
  const timeoutEnv = { ...env, SUPABASE_URL: `https://jwks-timeout-test.jjzrgbbobhpjjduegeal.supabase.co` };
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    return await new Promise<Response>((_resolve, reject) => {
      const abort = () => {
        const error = new Error("The operation was aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (init?.signal?.aborted) {
        abort();
      } else {
        init?.signal?.addEventListener("abort", abort, { once: true });
      }
    });
  }) as typeof fetch;
  const response = await worker.fetch(request(token), timeoutEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "authentication_service_unavailable" });
});

test("returns 503 for malformed JWKS key entries", async () => {
  const token = await makeToken();
  const malformedEnv = { ...env, SUPABASE_URL: `https://jwks-malformed-entry-test.jjzrgbbobhpjjduegeal.supabase.co` };
  globalThis.fetch = (async () => new Response(JSON.stringify({ keys: [null] }), { status: 200 })) as typeof fetch;
  const response = await worker.fetch(request(token), malformedEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "authentication_service_unavailable" });
});

test("returns 503 when the published JWKS contains unusable signing key material", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  const malformedEnv = { ...env, SUPABASE_URL: `https://jwks-invalid-key-material-test.jjzrgbbobhpjjduegeal.supabase.co` };
  const invalidJwk = { ...jwk, x: "!" };
  globalThis.fetch = (async () => new Response(JSON.stringify({ keys: [invalidJwk] }), { status: 200 })) as typeof fetch;
  const response = await worker.fetch(request(token), malformedEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "authentication_service_unavailable" });
});

test("keeps invalid JWTs as 401 when JWKS retrieval succeeds", async () => {
  const token = await makeToken({ exp: Math.floor(Date.now() / 1000) - 10 });
  const jwk = await publicJwkPromise;
  globalThis.fetch = (async () => new Response(JSON.stringify({ keys: [jwk] }), { status: 200 })) as typeof fetch;
  const response = await worker.fetch(request(token), env);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "invalid_or_expired_token" });
});


test("fails closed before authentication when production Engine URL is not HTTPS", async () => {
  const token = await makeToken();
  const invalidEnv = {
    ...env,
    APP_ENV: "production" as const,
    ENGINE_BASE_URL: "http://engine.production.test.invalid",
    RATE_LIMITER: undefined,
  };
  const response = await worker.fetch(request(token), invalidEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "worker_configuration_invalid" });
});

test("rejects placeholder production service URLs", async () => {
  const token = await makeToken();
  const invalidEnv = {
    ...env,
    APP_ENV: "production" as const,
    ENGINE_BASE_URL: "https://engine.internal.example.com",
  };
  const response = await worker.fetch(request(token), invalidEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "worker_configuration_invalid" });
});

test("rejects malformed or non-origin CORS configuration before authentication", async () => {
  const token = await makeToken();
  const invalidEnv = { ...env, ALLOWED_ORIGIN: "https://app.test.invalid/unexpected-path" };
  const response = await worker.fetch(request(token), invalidEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "worker_configuration_invalid" });
});

test("rejects an insecure Supabase JWKS URL before authentication", async () => {
  const token = await makeToken();
  const invalidEnv = { ...env, SUPABASE_URL: "http://jjzrgbbobhpjjduegeal.supabase.co" };
  const response = await worker.fetch(request(token), invalidEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "worker_configuration_invalid" });
});

test("rejects empty and shorter-than-32-character Engine worker tokens", async () => {
  const token = await makeToken();
  for (const workerToken of ["   ", "short-secret"]) {
    const invalidEnv = { ...env, ENGINE_WORKER_TOKEN: workerToken };
    const response = await worker.fetch(request(token), invalidEnv);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "worker_configuration_invalid" });
  }
});

test("fails closed when APP_ENV is missing or is not an allowed environment", async () => {
  const token = await makeToken();
  const missingEnv = Object.fromEntries(
    Object.entries(env).filter(([key]) => key !== "APP_ENV")
  ) as unknown as typeof env;
  const missingResponse = await worker.fetch(request(token), missingEnv);
  assert.equal(missingResponse.status, 503);
  assert.deepEqual(await missingResponse.json(), { error: "worker_configuration_invalid" });

  const invalidEnv = { ...env, APP_ENV: "staging" as "development" };
  const invalidResponse = await worker.fetch(request(token), invalidEnv);
  assert.equal(invalidResponse.status, 503);
  assert.deepEqual(await invalidResponse.json(), { error: "worker_configuration_invalid" });
});


test("rejects placeholder Supabase project references in production", async () => {
  const token = await makeToken();
  const invalidEnv = {
    ...env,
    APP_ENV: "production" as const,
    SUPABASE_URL: "https://YOUR-PROJECT-REF.supabase.co",
  };
  const response = await worker.fetch(request(token), invalidEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "worker_configuration_invalid" });
});

test("rejects example placeholder values for the Engine worker secret", async () => {
  const token = await makeToken();
  const invalidEnv = { ...env, ENGINE_WORKER_TOKEN: "replace-with-the-engine-secret" };
  const response = await worker.fetch(request(token), invalidEnv);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "worker_configuration_invalid" });
});


test("adds a trusted correlation ID and emits metadata-only structured logs", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  const logLines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  let engineCorrelationId: string | null = null;

  console.log = (...args: unknown[]) => { logLines.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { logLines.push(args.map(String).join(" ")); };
  try {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      engineCorrelationId = new Headers(init?.headers).get("x-correlation-id");
      return new Response(JSON.stringify({ state: "accepted_for_processing" }), { status: 202 });
    }) as typeof fetch;

    const response = await worker.fetch(request(token, validIntent, {
      "x-correlation-id": "attacker-controlled-correlation-id",
    }), env);
    const responseCorrelationId = response.headers.get("x-correlation-id");
    assert.equal(response.status, 202);
    assert.ok(responseCorrelationId);
    assert.match(responseCorrelationId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(responseCorrelationId, "attacker-controlled-correlation-id");
    assert.equal(engineCorrelationId, responseCorrelationId);

    assert.equal(logLines.length, 1);
    const event = JSON.parse(logLines[0]!) as Record<string, unknown>;
    assert.equal(event.event, "order_worker.request.completed");
    assert.equal(event.correlation_id, responseCorrelationId);
    assert.equal(event.method, "POST");
    assert.equal(event.path, "/v1/order-intents");
    assert.equal(event.status, 202);
    assert.equal(typeof event.duration_ms, "number");
    assert.equal(event.outcome, "completed");

    const serializedLogs = logLines.join("\\n");
    for (const sensitiveValue of [
      token,
      "engine-worker-secret-value-at-least-32-chars",
      USER_ID,
      ACCOUNT_ID,
      REQUEST_ID,
      "XAUUSD",
      "0.10",
      "attacker-controlled-correlation-id",
    ]) {
      assert.equal(serializedLogs.includes(sensitiveValue), false);
    }
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});


test("logs Engine 5xx outcomes as metadata only without exposing upstream error bodies", async () => {
  const token = await makeToken();
  const jwk = await publicJwkPromise;
  const errorLogs: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => { errorLogs.push(args.map(String).join(" ")); };
  console.log = () => undefined;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      return new Response(JSON.stringify({
        detail: "sensitive-upstream-diagnostic",
        credential: "upstream-private-value",
      }), { status: 503 });
    }) as typeof fetch;

    const response = await worker.fetch(request(token), env);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      detail: "sensitive-upstream-diagnostic",
      credential: "upstream-private-value",
    });
    assert.equal(errorLogs.length, 1);
    const event = JSON.parse(errorLogs[0]!) as Record<string, unknown>;
    assert.equal(event.event, "order_worker.request.completed");
    assert.equal(event.status, 503);
    assert.equal(event.outcome, "error");
    const serializedLogs = errorLogs.join("\\n");
    assert.equal(serializedLogs.includes("sensitive-upstream-diagnostic"), false);
    assert.equal(serializedLogs.includes("upstream-private-value"), false);
    assert.equal(serializedLogs.includes("engine-worker-secret-value-at-least-32-chars"), false);
    assert.equal(serializedLogs.includes(token), false);
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
});
