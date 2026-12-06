/**
 * TrustMoney Order Worker
 * ------------------------------------------------------------------------
 * Sits between the Flutter client and the Python Engine's internal API.
 *
 *   Flutter  --(Supabase JWT)-->  THIS WORKER  --(X-Worker-Token)-->  Engine
 *                                      |
 *                                      +--(service_role, read-only)--> Supabase
 *
 * Responsibilities (and ONLY these — see "Non-goals" below):
 *   1. Authenticate the caller (verify the Supabase access-token JWT).
 *   2. Authorize the caller (the account_id in the request must belong to
 *      the authenticated user_id — looked up directly in Supabase, never
 *      trusted from the client body).
 *   3. Validate the order-intent shape against the EXACT same rules the
 *      Engine's Pydantic model enforces (so a bad request fails fast at the
 *      edge instead of burning an Engine round-trip).
 *   4. Rate-limit per user to blunt accidental/abusive hammering.
 *   5. Forward the validated intent to the Engine with the worker secret,
 *      and relay the Engine's response back verbatim.
 *
 * Non-goals (enforced, not just documented):
 *   - This worker NEVER touches deposits/withdrawals or any balance
 *     mutation. Only place_order / modify_order / cancel_order / close_order
 *     are accepted; everything else is rejected at validation time.
 *   - This worker never stores trading state or owns trading calculations.
 *     Its only durable state is the per-user rate-limit counter in a dedicated
 *     Durable Object. The Engine remains the sole trading-decision authority.
 */

export interface Env {
  ENGINE_BASE_URL: string; // e.g. https://engine.internal.trustmoney.example
  ENGINE_WORKER_TOKEN: string; // secret; must match the Engine's `worker_token`
  SUPABASE_URL: string; // e.g. https://jjzrgbbobhpjjduegeal.supabase.co
  SUPABASE_SERVICE_ROLE_KEY: string; // secret; server-side only, bypasses RLS
  ALLOWED_ORIGIN?: string; // Comma-separated exact origins; omit for native-only clients
  RATE_LIMITER?: DurableObjectNamespace;
  APP_ENV?: "development" | "production";
}

// ---------------------------------------------------------------------------
// Constants mirrored 1:1 from src/trustmoney_engine/api/app.py's OrderIntent.
// Keep these in lockstep with the Engine's Pydantic model — a drift here is
// a correctness bug, not a style choice.
// ---------------------------------------------------------------------------
const ALLOWED_OPERATIONS = new Set([
  "place_order",
  "modify_order",
  "cancel_order",
  "close_order",
]);
const ALLOWED_SIDES = new Set(["buy", "sell"]);
const ALLOWED_ORDER_TYPES = new Set(["market", "limit", "stop"]);
const MODIFIABLE_FIELDS = ["size", "pending_price", "stop_loss", "take_profit"] as const;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const RATE_LIMIT_WINDOW_SECONDS = 10;
const RATE_LIMIT_MAX_REQUESTS = 20; // per user, per window
const MAX_REQUEST_BODY_BYTES = 16 * 1024;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function json(body: unknown, status: number, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

async function readBoundedBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_REQUEST_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function allowedOrigins(env: Env): Set<string> {
  return new Set((env.ALLOWED_ORIGIN ?? "").split(",").map((origin) => origin.trim()).filter(Boolean));
}

function requestOriginAllowed(request: Request, env: Env): boolean {
  const origin = request.headers.get("origin");
  return origin === null || allowedOrigins(env).has(origin);
}

function corsHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get("origin");
  const headers: Record<string, string> = { vary: "origin" };
  if (origin !== null && allowedOrigins(env).has(origin)) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-methods"] = "POST, OPTIONS";
    headers["access-control-allow-headers"] = "authorization, content-type";
    headers["access-control-max-age"] = "600";
  }
  return headers;
}

/** A decimal string the Engine's Decimal parser will accept: finite, no NaN/Infinity tokens. */
function isValidDecimalString(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false;
  if (!/^-?\d+(\.\d+)?$/.test(value.trim())) return false;
  return true;
}

function isPositiveDecimalString(value: unknown): value is string {
  return isValidDecimalString(value) && Number.isFinite(Number(value)) && Number(value) > 0;
}

// ---------------------------------------------------------------------------
// Supabase JWT verification using the project's published ES256 JWKS.
// The JWKS endpoint contains public verification keys only; no signing secret
// is stored in Worker configuration. Keys are cached briefly per isolate.
// ---------------------------------------------------------------------------

interface SupabaseJwtClaims {
  sub: string;
  role?: string;
  exp: number;
  aud?: string | string[];
  iss?: string;
  nbf?: number;
}

interface SupabaseJwk {
  kty: string;
  crv?: string;
  alg?: string;
  use?: string;
  key_ops?: string[];
  kid?: string;
  x?: string;
  y?: string;
}

interface SupabaseJwks {
  keys: SupabaseJwk[];
}

let jwksCache: { url: string; expiresAt: number; keys: SupabaseJwk[] } | null = null;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;

function base64UrlToUint8Array(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) throw new Error("malformed_base64url");
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = padded.length % 4 === 0 ? "" : "=".repeat(4 - (padded.length % 4));
  const raw = atob(padded + pad);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function base64UrlToJson<T>(input: string): T {
  return JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(input))) as T;
}

async function fetchSupabaseJwks(supabaseUrl: string, forceRefresh = false): Promise<SupabaseJwk[]> {
  const url = `${supabaseUrl.replace(/\/$/, "")}/auth/v1/.well-known/jwks.json`;
  if (!forceRefresh && jwksCache && jwksCache.url === url && jwksCache.expiresAt > Date.now()) {
    return jwksCache.keys;
  }

  const response = await fetch(url, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error("jwks_fetch_failed");
  const payload = (await response.json()) as SupabaseJwks;
  if (!payload || !Array.isArray(payload.keys)) throw new Error("invalid_jwks");

  const keys = payload.keys.filter((key) =>
    key.kty === "EC" &&
    key.crv === "P-256" &&
    key.alg === "ES256" &&
    key.use === "sig" &&
    Array.isArray(key.key_ops) &&
    key.key_ops.includes("verify") &&
    typeof key.kid === "string" &&
    typeof key.x === "string" &&
    typeof key.y === "string"
  );
  if (keys.length === 0) throw new Error("no_supported_jwks_keys");
  jwksCache = { url, keys, expiresAt: Date.now() + JWKS_CACHE_TTL_MS };
  return keys;
}

async function findVerificationKey(supabaseUrl: string, kid: string): Promise<CryptoKey> {
  let keys = await fetchSupabaseJwks(supabaseUrl);
  let jwk = keys.find((candidate) => candidate.kid === kid);
  // A newly rotated key may not be in the short-lived cache; refresh once.
  if (!jwk) {
    keys = await fetchSupabaseJwks(supabaseUrl, true);
    jwk = keys.find((candidate) => candidate.kid === kid);
  }
  if (!jwk) throw new Error("unknown_signing_key");

  return crypto.subtle.importKey(
    "jwk",
    jwk as JsonWebKey,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
}

async function verifySupabaseJwt(token: string, supabaseUrl: string): Promise<SupabaseJwtClaims> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("malformed_token");
  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) throw new Error("malformed_token");

  const header = base64UrlToJson<{ alg?: string; kid?: string; typ?: string }>(headerB64);
  if (header.alg !== "ES256" || typeof header.kid !== "string" || header.kid.length === 0) {
    throw new Error("unsupported_signing_algorithm");
  }

  const key = await findVerificationKey(supabaseUrl, header.kid);
  const signature = base64UrlToUint8Array(signatureB64);
  const signedData = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    signature,
    signedData
  );
  if (!valid) throw new Error("bad_signature");

  const claims = base64UrlToJson<SupabaseJwtClaims>(payloadB64);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp <= nowSeconds) {
    throw new Error("token_expired");
  }
  if (typeof claims.nbf === "number" && claims.nbf > nowSeconds) {
    throw new Error("token_not_yet_valid");
  }
  if (!claims.sub || !UUID_RE.test(claims.sub)) {
    throw new Error("missing_subject");
  }
  if (claims.role !== "authenticated") throw new Error("wrong_role");

  const expectedIssuer = `${supabaseUrl.replace(/\/$/, "")}/auth/v1`;
  if (claims.iss !== expectedIssuer) throw new Error("wrong_issuer");
  if (claims.aud !== "authenticated" && !(Array.isArray(claims.aud) && claims.aud.includes("authenticated"))) {
    throw new Error("wrong_audience");
  }
  return claims;
}

// ---------------------------------------------------------------------------
// Account ownership check — the client's `account_id` is never trusted on
// its own. We look it up in Supabase with the service-role key (read-only
// here) and confirm it belongs to the JWT's user_id, is active, and is not
// mid/post-liquidation.
// ---------------------------------------------------------------------------

interface TradingAccountRow {
  id: string;
  user_id: string;
  is_active: boolean;
  liquidation_status: "active" | "liquidating" | "liquidated";
}

async function fetchOwnedActiveAccount(
  env: Env,
  userId: string,
  accountId: string
): Promise<TradingAccountRow | null> {
  const url =
    `${env.SUPABASE_URL}/rest/v1/trading_accounts` +
    `?select=id,user_id,is_active,liquidation_status` +
    `&id=eq.${encodeURIComponent(accountId)}` +
    `&user_id=eq.${encodeURIComponent(userId)}` +
    `&limit=1`;

  const res = await fetch(url, {
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`,
      accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`supabase_account_lookup_failed_${res.status}`);
  }
  const rows = (await res.json()) as TradingAccountRow[];
  return rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Strict per-user rate limiting.
// Each authenticated user maps to one globally unique Durable Object. A
// single SQLite UPSERT decides and increments the fixed-window counter;
// the SQL statement is atomic and does not yield between read and write.
// ---------------------------------------------------------------------------

export class UserRateLimiter {
  constructor(private readonly ctx: DurableObjectState, _env?: Env) {
    this.ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS rate_limit_counter (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        window_start_ms INTEGER NOT NULL,
        request_count INTEGER NOT NULL
      )`
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/check") {
      return new Response("Not found", { status: 404 });
    }
    return Response.json(this.check());
  }

  check(nowMs = Date.now()): { allowed: boolean; remaining: number } {
    const windowMs = RATE_LIMIT_WINDOW_SECONDS * 1000;
    const windowStartMs = Math.floor(nowMs / windowMs) * windowMs;
    const rows = this.ctx.storage.sql.exec<{ request_count: number }>(
      `INSERT INTO rate_limit_counter (id, window_start_ms, request_count)
       VALUES (1, ?, 1)
       ON CONFLICT(id) DO UPDATE SET
         window_start_ms = excluded.window_start_ms,
         request_count = CASE
           WHEN rate_limit_counter.window_start_ms = excluded.window_start_ms
             THEN rate_limit_counter.request_count + 1
           ELSE 1
         END
       WHERE rate_limit_counter.window_start_ms <> excluded.window_start_ms
          OR rate_limit_counter.request_count < ?
       RETURNING request_count`,
      windowStartMs,
      RATE_LIMIT_MAX_REQUESTS
    ).toArray();

    if (rows.length === 0) return { allowed: false, remaining: 0 };
    const count = rows[0]!.request_count;
    return {
      allowed: true,
      remaining: Math.max(0, RATE_LIMIT_MAX_REQUESTS - count),
    };
  }
}

const memoryBuckets = new Map<string, { count: number; resetAt: number }>();

async function isRateLimited(env: Env, userId: string): Promise<boolean> {
  if (env.RATE_LIMITER) {
    const id = env.RATE_LIMITER.idFromName(userId);
    const response = await env.RATE_LIMITER.get(id).fetch(
      new Request("https://rate-limiter.internal/check", { method: "POST" })
    );
    if (!response.ok) throw new Error("rate_limit_durable_object_failed");
    const result = (await response.json()) as { allowed: boolean };
    return !result.allowed;
  }

  if (env.APP_ENV === "production") {
    throw new Error("production_rate_limit_store_missing");
  }

  // Local-only fallback. Never used in production.
  const now = Date.now();
  const bucket = memoryBuckets.get(userId);
  if (!bucket || bucket.resetAt <= now) {
    memoryBuckets.set(userId, {
      count: 1,
      resetAt: now + RATE_LIMIT_WINDOW_SECONDS * 1000,
    });
    return false;
  }
  bucket.count += 1;
  return bucket.count > RATE_LIMIT_MAX_REQUESTS;
}

// ---------------------------------------------------------------------------
// Order-intent payload validation — mirrors OrderIntent.validate_operation_shape
// in src/trustmoney_engine/api/app.py exactly. If that model ever changes,
// this must change with it.
// ---------------------------------------------------------------------------

interface OrderIntentBody {
  request_id?: unknown;
  user_id?: unknown; // never trusted from the client; always overwritten with the JWT subject
  account_id?: unknown;
  operation?: unknown;
  order_id?: unknown;
  symbol?: unknown;
  side?: unknown;
  order_type?: unknown;
  size?: unknown;
  pending_price?: unknown;
  stop_loss?: unknown;
  take_profit?: unknown;
}

function validateOrderIntent(body: OrderIntentBody): string | null {
  if (typeof body.request_id !== "string" || !UUID_RE.test(body.request_id)) {
    return "request_id_must_be_a_uuid";
  }
  if (typeof body.account_id !== "string" || !UUID_RE.test(body.account_id)) {
    return "account_id_must_be_a_uuid";
  }
  if (typeof body.operation !== "string" || !ALLOWED_OPERATIONS.has(body.operation)) {
    return "operation_must_be_one_of_place_modify_cancel_close_order";
  }

  if (body.operation === "place_order") {
    if (typeof body.symbol !== "string" || body.symbol.trim() === "") {
      return "place_order_requires_symbol";
    }
    if (typeof body.side !== "string" || !ALLOWED_SIDES.has(body.side)) {
      return "place_order_requires_valid_side";
    }
    if (typeof body.order_type !== "string" || !ALLOWED_ORDER_TYPES.has(body.order_type)) {
      return "place_order_requires_valid_order_type";
    }
    if (!isPositiveDecimalString(body.size)) {
      return "place_order_requires_positive_size";
    }
    if (body.order_type !== "market") {
      if (body.pending_price === undefined || !isPositiveDecimalString(body.pending_price)) {
        return "pending_order_requires_positive_pending_price";
      }
    }
    for (const field of ["stop_loss", "take_profit"] as const) {
      const value = body[field];
      if (value !== undefined && value !== null && !isPositiveDecimalString(value)) {
        return `${field}_must_be_a_positive_decimal_string_when_present`;
      }
    }
    return null;
  }

  // modify_order / cancel_order / close_order all require order_id.
  if (typeof body.order_id !== "string" || !UUID_RE.test(body.order_id)) {
    return "order_id_required_for_order_mutation";
  }

  if (body.operation === "modify_order") {
    const providedFields = MODIFIABLE_FIELDS.filter(
      (field) => body[field] !== undefined
    );
    if (providedFields.length === 0) {
      return "modify_order_requires_at_least_one_modifiable_field";
    }
    if ("size" in body && body.size !== undefined && !isPositiveDecimalString(body.size)) {
      return "pending_order_terms_cannot_be_null_or_invalid";
    }
    if (
      "pending_price" in body &&
      body.pending_price !== undefined &&
      !isPositiveDecimalString(body.pending_price)
    ) {
      return "pending_order_terms_cannot_be_null_or_invalid";
    }
    for (const field of ["stop_loss", "take_profit"] as const) {
      const value = body[field];
      if (value !== undefined && value !== null && !isPositiveDecimalString(value)) {
        return `${field}_must_be_a_positive_decimal_string_when_present`;
      }
    }
  }

  return null;
}

/** Strips keys that are `undefined` so `model_dump(exclude_unset=True)` semantics are matched. */
function dropUndefined(body: OrderIntentBody): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Engine forwarding
// ---------------------------------------------------------------------------

async function forwardToEngine(
  env: Env,
  intent: Record<string, unknown>
): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const engineResponse = await fetch(
      `${env.ENGINE_BASE_URL}/internal/v1/order-intents`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-worker-token": env.ENGINE_WORKER_TOKEN,
        },
        body: JSON.stringify(intent),
        signal: controller.signal,
      }
    );
    const text = await engineResponse.text();
    return new Response(text, {
      status: engineResponse.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "AbortError";
    return json(
      {
        error: timedOut ? "engine_timeout" : "engine_unreachable",
      },
      502
    );
  } finally {
    clearTimeout(timeout);
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!requestOriginAllowed(request, env)) {
      return json({ error: "origin_not_allowed" }, 403, { vary: "origin" });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    if (url.pathname !== "/v1/order-intents" || request.method !== "POST") {
      return json({ error: "not_found" }, 404, corsHeaders(request, env));
    }

    // 1) Authenticate: require a valid Supabase access token.
    const authHeader = request.headers.get("authorization") ?? "";
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (!bearerMatch) {
      return json({ error: "missing_bearer_token" }, 401, corsHeaders(request, env));
    }

    const rawToken = bearerMatch[1];
    if (!rawToken) {
      return json({ error: "missing_bearer_token" }, 401, corsHeaders(request, env));
    }
    let claims: SupabaseJwtClaims;
    try {
      claims = await verifySupabaseJwt(rawToken, env.SUPABASE_URL);
    } catch {
      return json({ error: "invalid_or_expired_token" }, 401, corsHeaders(request, env));
    }
    const userId = claims.sub;

    // 2) Rate limit per authenticated user (after auth, so an attacker can't
    //    burn the budget of a user_id they don't control).
    try {
      if (await isRateLimited(env, userId)) {
        return json({ error: "rate_limited" }, 429, corsHeaders(request, env));
      }
    } catch {
      return json({ error: "rate_limit_unavailable" }, 503, corsHeaders(request, env));
    }

    // 3) Parse + shape-validate a bounded JSON object.
    const contentType = request.headers.get("content-type") ?? "";
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) {
      return json({ error: "content_type_must_be_application_json" }, 415, corsHeaders(request, env));
    }
    const declaredLength = Number(request.headers.get("content-length") ?? "0");
    if (declaredLength > MAX_REQUEST_BODY_BYTES) {
      return json({ error: "request_body_too_large" }, 413, corsHeaders(request, env));
    }
    let body: OrderIntentBody;
    try {
      const rawBody = await readBoundedBody(request);
      if (rawBody === null) {
        return json({ error: "request_body_too_large" }, 413, corsHeaders(request, env));
      }
      const parsed: unknown = JSON.parse(rawBody);
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json({ error: "json_body_must_be_an_object" }, 400, corsHeaders(request, env));
      }
      body = parsed as OrderIntentBody;
    } catch {
      return json({ error: "invalid_json_body" }, 400, corsHeaders(request, env));
    }

    const shapeError = validateOrderIntent(body);
    if (shapeError) {
      return json({ error: shapeError }, 422, corsHeaders(request, env));
    }

    // 4) Authorization: the body's user_id is NEVER taken from the client.
    //    It is always the JWT subject. The account_id the client claims
    //    must resolve to an active, non-liquidated account owned by that user.
    let account: TradingAccountRow | null;
    try {
      account = await fetchOwnedActiveAccount(env, userId, body.account_id as string);
    } catch {
      return json({ error: "ownership_check_unavailable" }, 503, corsHeaders(request, env));
    }
    if (!account) {
      return json({ error: "account_not_found_or_not_owned" }, 403, corsHeaders(request, env));
    }
    if (!account.is_active || account.liquidation_status !== "active") {
      return json({ error: "account_not_tradable" }, 409, corsHeaders(request, env));
    }

    // 5) Build the exact intent the Engine expects and forward it.
    const intent = dropUndefined({
      ...body,
      user_id: userId, // server-derived, overrides anything the client sent
      account_id: account.id,
    });

    const engineResponse = await forwardToEngine(env, intent);
    const headers = new Headers(engineResponse.headers);
    for (const [key, value] of Object.entries(corsHeaders(request, env))) {
      headers.set(key, value as string);
    }
    return new Response(engineResponse.body, {
      status: engineResponse.status,
      headers,
    });
  },
};
