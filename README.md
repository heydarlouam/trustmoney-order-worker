# TrustMoney Order Worker

> درگاه سفارش بین اپ Flutter و TrustMoney Engine روی Cloudflare Workers.

[![Runtime](https://img.shields.io/badge/runtime-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Language](https://img.shields.io/badge/language-TypeScript-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Status](https://img.shields.io/badge/status-pre--production-yellow)]()

> **وضعیت فعلی: Pre-production — هنوز Production-ready نیست.**  
> Stageهای 1 تا 7 و سخت‌سازی کد Worker در Stage 8 پیاده‌سازی شده‌اند و CI آخرین `main` موفق است. قرارداد API با Engine V3 از روی کد هر دو مخزن تطبیق داده شده؛ تست زنده و E2E هنوز انجام نشده‌اند. PRهای کد #1 و #2 و PRهای مستندات #3 و #4 در `main` ادغام شده‌اند. CI پس از ادغام PR #4 نیز موفق بوده است.

## مرجع اصلی وضعیت و برنامه پروژه

برای حفظ تاریخچه، تصمیم‌های معماری، کارهای انجام‌شده، شواهد تست، موارد باز و نقشه راه، سند زیر مرجع وضعیت پروژه است و باید در پایان هر Stage به‌روزرسانی شود:

**[وضعیت فعلی و نقشه راه تا Production](docs/PROJECT_STATUS_AND_ROADMAP.md)**

### داشبورد مراحل

| مرحله | وضعیت |
|---|---|
| Stage 1–7 — پیاده‌سازی و سخت‌سازی اولیه | [x] تکمیل و CI تأیید شده |
| Stage 8 — سخت‌سازی کد Worker (redirect، bounded responses، JWKS refresh) | [x] تکمیل و CI تأیید شده |
| Stage 8 — امنیت شبکه‌ای ingress بین Worker و Engine | [ ] به درخواست کاربر تا مرحله بعدی به تعویق افتاده؛ پیش از Production بازبینی می‌شود |
| Stage 9 — اتصال و E2E در Staging | [ ] باز |
| Stage 10 — Replay-stable idempotency در Engine | [~] PR #26 در `production-readiness` ادغام شده و کدهای منتخب در `integration/engine-refactor` جمع شده‌اند؛ تست نهایی و E2E هنوز Gate است |
| Stage 11 — تست Durable Object در Runtime واقعی | [ ] باز |
| Stage 12 — Logpush و Monitoring | [ ] باز |
| Stage 13 — تنظیمات و Secret Management | [ ] باز |
| Stage 14 — Final Review و Deploy کنترل‌شده | [ ] باز؛ PRهای کد و مستندات ادغام شده‌اند، انتشار انجام نشده و نیازمند تأیید صریح است |

**یادآوری:** سخت‌سازی کد Worker به معنی Production-ready بودن نیست. ingress شبکه‌ای، E2E، idempotency سمت Engine، Runtime واقعی و کنترل‌های عملیاتی هنوز gate دارند. PRهای #1 تا #4 در `main` ادغام شده‌اند. Deploy انجام نشده است.

سخت‌سازی CI به‌صورت cross-cutting تکمیل شده است: اجرای اجباری `npm audit --audit-level=high`، لغو runهای superseded در هر PR/branch و timeout ده‌دقیقه‌ای برای Job کیفیت.


گزارش فنی جزئیات سخت‌سازی نیز در [PREPRODUCTION_HARDENING.md](docs/PREPRODUCTION_HARDENING.md) قرار دارد.

## هدف و مسئولیت Worker

این Worker تنها gateway چهار عملیات سفارش است:
- place_order
- modify_order
- cancel_order
- close_order

مسیر ورودی کلاینت: POST /v1/order-intents  
مسیر داخلی Engine: POST /internal/v1/order-intents

~~~mermaid
sequenceDiagram
    participant F as Flutter
    participant W as Cloudflare Order Worker
    participant E as TrustMoney Engine
    F->>W: OrderIntent + Supabase JWT
    W->>W: Verify JWT / CORS / Rate limit / Validate
    W->>E: Allowlisted intent + JWT-derived user_id
    E->>E: Authoritative ownership and trading checks
    E-->>W: Engine status and response
    W-->>F: Relayed Engine response
~~~

### مرزبندی‌های قطعی

- Worker هویت کاربر را با Supabase public JWKS و JWT معتبر بررسی می‌کند؛ user_id فقط از claim امضاشده sub استخراج می‌شود.
- Engine مرجع نهایی مالکیت حساب و سفارش، وضعیت حساب و تمام تصمیم‌ها و محاسبات معاملاتی است.
- Worker به جداول معاملاتی Supabase دسترسی مستقیم ندارد و نباید SUPABASE_SERVICE_ROLE_KEY داشته باشد.
- Worker منطق سفارش، محاسبات مالی، PnL، Margin یا Liquidation را اجرا نمی‌کند.
- قیمت‌ها از مسیر مستقل BiQuote → Price Worker توزیع می‌شوند؛ Order Worker مسئول قیمت نیست.
- Worker فقط برای سفارش است؛ deposit، withdrawal و balance adjustment خارج از محدوده آن هستند و مستقیماً با RPCهای احراز هویت‌شده Supabase انجام می‌شوند. Engine هیچ `financial_events` را Poll/Claim/Lease/Apply نمی‌کند؛ این جدول دفتر Audit/Idempotency/Result در Supabase است.
- Worker تاریخچه معاملاتی یا مالی نگه نمی‌دارد؛ Durable Object این پروژه برای rate limiting است.

## قابلیت‌های پیاده‌سازی‌شده تا Stage 7

- [x] احراز هویت Supabase JWT با ES256/P-256 و JWKS.
- [x] کنترل issuer، audience، expiry، nbf، UUID subject و role.
- [x] حذف Worker-side trading account lookup و Service Role dependency.
- [x] استخراج هویت فقط از JWT و بازسازی payload با allowlist.
- [x] اعتبارسنجی UUID و Decimal بدون اتلاف دقت JavaScript Number.
- [x] محدودیت body برابر 16 KiB و CORS با Originهای دقیق.
- [x] Rate limit اتمیک 20 درخواست در پنجره ثابت 10 ثانیه با SQLite-backed Durable Object.
- [x] timeout صریح Engine و گزارش outcome نامشخص با HTTP 502؛ بدون retry خودکار.
- [x] تفکیک خطای JWKS infrastructure با HTTP 503 از JWT نامعتبر با HTTP 401.
- [x] نصب reproducible وابستگی‌ها با npm ci و lockfile.
- [x] اعتبارسنجی fail-closed تنظیمات Runtime.
- [x] Correlation ID و Structured Logging با redaction اطلاعات حساس.
- [x] مستندسازی محدودیت‌های امنیت شبکه و عملیات باقی‌مانده.

## وضعیت تست آخرین نسخه ثبت‌شده

آخرین CI کامل و تأییدشده روی main مربوط به commit `16dff27ac8866c52065f44b252529d4e127998dc` است؛ PR #5 نیز CI مستقل موفق داشته است.

- `npm ci`: passed.
- `npm audit --audit-level=high`: passed.
- TypeScript typecheck: passed.
- Unit tests: **37 passed** (test source count); CI unit-test step passed.
- Wrangler dry-run bundle: passed.
- Durable Object migration validation: passed.

CI روی commit نهایی مستندات:
- [Post-merge main CI run 47737579913](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47737579913) — success on exact post-PR-#4 SHA؛ تمام مراحل install، audit، typecheck، unit tests و Wrangler dry-run موفق.

این شواهد CI و تست واحد هستند؛ تست Cloudflare Runtime واقعی، اتصال زنده Engine یا E2E نیستند.
## GitHub و انتشار

- [PR #1](https://github.com/heydarlouam/trustmoney-order-worker/pull/1) — merged.
- [PR #2](https://github.com/heydarlouam/trustmoney-order-worker/pull/2) — merged.
- [PR #3](https://github.com/heydarlouam/trustmoney-order-worker/pull/3) — merged.
- [PR #4](https://github.com/heydarlouam/trustmoney-order-worker/pull/4) — merged.
- [PR #5](https://github.com/heydarlouam/trustmoney-order-worker/pull/5) — merged.
- PRهای #1 و #2 (کد) و #3، #4 و #5 (مستندات) در `main` ادغام شده‌اند.
- شاخه‌های قدیمی `preproduction-hardening` و `operational-security-hardening` حذف شده‌اند. شاخه‌های مستندات ادغام‌شده هنوز در GitHub موجودند و باید جداگانه حذف شوند.
- Post-merge main CI run `47737579913`: success.
- PR #5 CI run [47737737443](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47737737443): success.
- Deploy انجام نشده است.

وضعیت بالا snapshot آخرین بازبینی مستندات است؛ پیش از هر اقدام باید SHA و وضعیت PRها دوباره بررسی شود.

## راه‌اندازی محلی برای توسعه

نیازمند Node.js 22:

~~~bash
npm ci
cp .dev.vars.example .dev.vars
# مقادیر توسعه را فقط در فایل محلی gitignored تنظیم کنید.
npm run dev
~~~

بررسی‌های محلی:

~~~bash
npm run typecheck
npm test
~~~

متغیرهای غیرمحرمانه موردنیاز:
- ENGINE_BASE_URL: آدرس Engine.
- SUPABASE_URL: فقط برای دریافت public JWKS.
- ALLOWED_ORIGIN: Originهای دقیق مجاز.
- APP_ENV: اجباری؛ فقط `development` یا `production` پذیرفته می‌شود. در نمونه محلی `development` و در `wrangler.toml` مقدار `production` تنظیم شده است. مقدار خالی/حذف‌شده یا ناشناخته با HTTP 503 و `worker_configuration_invalid` رد می‌شود.

Secret:
- ENGINE_WORKER_TOKEN: فقط از secret manager محیط اجرا تنظیم شود؛ حداقل ۳۲ کاراکتر مطابق Engine V3؛ هرگز در Git، README، Issue یا Chat قرار نگیرد.

Worker تنظیمات را fail-closed اعتبارسنجی می‌کند. در production URLهای سرویس باید HTTPS باشند و wildcard CORS مجاز نیست. X-Worker-Token احراز هویت application-level است و به‌تنهایی اثبات نمی‌کند که Engine از نظر شبکه‌ای فقط از Worker قابل دسترسی است.

**توجه:** دستور Deploy در این README عمداً ارائه نشده است؛ انتشار فقط پس از تکمیل gateهای نقشه راه و دریافت تأیید صریح انجام می‌شود.

## قرارداد Timeout و Retry

اگر ارتباط با Engine timeout یا transport failure داشته باشد، Worker پاسخ HTTP 502 با outcome=unknown می‌دهد. این به معنی رد قطعی یا پذیرش قطعی سفارش نیست.

در صورت retry سمت کلاینت:
- همان request_id قبلی استفاده شود.
- payload باید دقیقاً یکسان باشد.
- Worker retry خودکار انجام نمی‌دهد.
- اصلاحات Engine PRهای #24، #25 و #26 در `production-readiness` ادغام شده‌اند و نسخه‌های منتخب در `integration/engine-refactor` جمع شده‌اند. پذیرش نهایی، اجرای تست‌ها و E2E هنوز Gate هستند؛ PR #27 superseded شده و نباید جداگانه ادغام شود. وضعیت کلی در [چک‌لیست اصلی Engine](https://github.com/heydarlouam/trustmoney_engine_v3/blob/integration/engine-refactor/PRODUCTION_MASTER_CHECKLIST.md) پیگیری می‌شود.

## مجوز تغییر و انتشار

هر Stage باید جداگانه بررسی، پیاده‌سازی، تست و مستند شود. هیچ Merge، Deploy، تغییر Production، تغییر Engine/Supabase یا تغییر تنظیمات Cloudflare account بدون تأیید صریح انجام نمی‌شود.


آخرین اصلاح امنیتی کد در commit `aeb189ec549801eca08567d0f35d3eca1cee09c1`:
- جلوگیری از دنبال‌کردن HTTP Redirect در درخواست حاوی `X-Worker-Token`.
- پاسخ 3xx موتور بدون افشای `Location` به خطای `engine_redirect_rejected_outcome_unknown` تبدیل می‌شود.
- CI شاخه main پس از ادغام: 37 تست، TypeScript، dependency audit، Wrangler dry-run و اعتبارسنجی DO migration همگی موفق.
