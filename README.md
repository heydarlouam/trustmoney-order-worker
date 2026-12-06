# TrustMoney Order Worker

> گیتوی لبه‌ی شبکه (edge gateway) بین اپ فلاتر و **TrustMoney Engine** — روی Cloudflare Workers.

[![Runtime](https://img.shields.io/badge/runtime-Cloudflare%20Workers-f38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![Language](https://img.shields.io/badge/language-TypeScript-3178c6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Status](https://img.shields.io/badge/status-pre--production-yellow)]()

---

## این سیستم چیکار می‌کنه؟

این یک **Cloudflare Worker** است که بین کلاینت **Flutter** و **موتور پایتون (TrustMoney Engine)** قرار می‌گیره. فلاتر هیچ‌وقت مستقیم به موتور وصل نمی‌شه؛ هر درخواست ثبت/ویرایش/لغو/بستنِ سفارش باید از این ورکر رد بشه.

```mermaid
sequenceDiagram
    participant F as Flutter App
    participant W as Order Worker (Cloudflare)
    participant S as Supabase (read-only lookup)
    participant E as Python Engine

    F->>W: POST /v1/order-intents  (Authorization: Bearer <Supabase JWT>)
    W->>W: 1) اعتبارسنجی امضای JWT (ES256 از طریق JWKS + issuer/audience)
    W->>W: 2) Rate limit بر اساس user_id
    W->>W: 3) اعتبارسنجی شکل payload (مطابق مدل Engine)
    W->>S: 4) آیا account_id متعلق به همین user_id و فعال است؟
    S-->>W: بله / خیر
    W->>E: 5) فوروارد با هدر X-Worker-Token
    E-->>W: 202 Accepted / خطا
    W-->>F: همون پاسخ Engine
```

### چرا این لایه لازمه؟

موتور در کد خودش (`src/trustmoney_engine/api/app.py`) فقط یک کار را تضمین می‌کنه: اگر هدر `X-Worker-Token` درست باشه، payload رو می‌پذیره. موتور **خودش تشخیص نمی‌ده کاربرِ واقعیِ پشتِ درخواست کیست** و **خودش مالکیتِ `account_id` رو نسبت به `user_id` چک نمی‌کنه بدون اینکه جایی این کار انجام شده باشه**. اگر این احراز هویت و این چک مالکیت را حذف کنیم، هر کسی که توکن ورکر رو (که قرار است مخفی بماند) به دست بیاره می‌تونه به اسم هر کاربر دیگری سفارش ثبت کنه. پس این ورکر دقیقاً همین شکاف رو پر می‌کنه؛ موتور هم‌چنان تنها مرجعِ تصمیم‌گیریِ معاملاتی باقی می‌مونه.

### این ورکر چیکار **نمی‌کنه** (عمدی)

- هیچ درخواست **deposit / withdraw** رو قبول نمی‌کنه — طبق معماریِ خودِ پروژه (`docs/`), واریز و برداشت فقط باید از مسیر Supabase مستقیم انجام بشه، نه از این Worker.
- هیچ داده معاملاتی یا مالی را ذخیره نمی‌کند؛ فقط شمارنده‌ی Rate Limit را در SQLite داخلی Durable Object نگه می‌دارد.
- به SQLite عملیاتی Engine یا منطق معاملاتی دسترسی ندارد؛ فقط شمارنده‌ی محدودیت درخواست را در Durable Object نگه می‌دارد و سفارش معتبر را به Engine فوروارد می‌کند.

---

## What it actually does (technical summary)

| # | Step | Detail |
|---|------|--------|
| 1 | **Authenticate** | Verifies ES256 (P-256) JWT signatures against Supabase's `/auth/v1/.well-known/jwks.json`, including `kid` selection, expiry, optional `nbf`, UUID subject, `role`, exact Supabase `iss`, and `aud=authenticated`. Public verification keys are cached in-memory for five minutes and refreshed once when an unknown `kid` is seen. |
| 2 | **Rate limit** | Strict per-user fixed window: 20 requests per 10 seconds. A SQLite-backed Durable Object is selected by authenticated `user_id`; one atomic SQLite UPSERT enforces the limit across concurrent requests. Missing production binding fails closed with HTTP 503. |
| 3 | **Validate shape** | Requires JSON, caps the request body at 16 KiB, requires an object payload, and validates operation-specific fields and finite positive decimal strings. |
| 4 | **Authorize ownership** | Looks up `account_id` directly in `public.trading_accounts` via the Supabase REST API with the service-role key (read-only) and confirms it belongs to the JWT's `user_id`, `is_active = true`, and `liquidation_status = 'active'`. The client's claimed `user_id` is **always discarded** — the JWT subject wins. |
| 5 | **Forward** | Sends the validated, server-rebuilt intent to `POST {ENGINE_BASE_URL}/internal/v1/order-intents` with the `X-Worker-Token` secret header, an 8s timeout, and relays the Engine's status/body verbatim. |

Source of truth for the contract this worker mirrors: `src/trustmoney_engine/api/app.py` (`OrderIntent` model) in the Engine repository. **If that model changes, `src/worker.ts`'s validation must change with it** — there is no shared schema file between the two repos yet (see roadmap below).

---

## ساختار پروژه

```
trustmoney-order-worker/
├── src/
│   └── worker.ts        # کل منطق ورکر (تک‌فایلی و خودکفا)
├── wrangler.toml         # تنظیمات دیپلوی و متغیرهای غیرمحرمانه
├── package.json
├── tsconfig.json
├── .dev.vars.example     # قالب سکرت‌ها برای اجرای محلی
└── README.md
```

---

## پیش‌نیازها

- Node.js نسخه ۲۲ (برای اجرای تست و CI)
- یک اکانت Cloudflare با دسترسی Workers و Durable Objects
- دسترسی به پروژه‌ی Supabase همین سیستم (`trustmoney_tm`)
- مقدار `worker_token` که در زمان راه‌اندازی موتور پایتون (پارامتر `worker_token` در `create_app(...)`) ست شده

---

## راه‌اندازی — مرحله‌به‌مرحله

### ۱) نصب وابستگی‌ها

```bash
cd trustmoney-order-worker
npm install
```

### ۲) مقداردهی متغیرهای غیرمحرمانه (`wrangler.toml`)

فایل `wrangler.toml` رو باز کن و این سه مقدار رو با مقادیر واقعی خودت جایگزین کن:

| متغیر | از کجا بیارم |
|---|---|
| `ENGINE_BASE_URL` | آدرسی که موتور پایتون پشتش دیپلوی شده (ترجیحاً پشت یک شبکه‌ی خصوصی/Cloudflare Tunnel، **نه** یک آدرس عمومی بدون محدودیت) |
| `SUPABASE_URL` | Supabase Dashboard → Project Settings → API → **Project URL** |
| `ALLOWED_ORIGIN` | فهرست Originهای دقیق و مجاز، با کاما جداشده؛ برای اپ native می‌تواند خالی باشد. مقدار `*` پشتیبانی نمی‌شود. |

### ۳) ست کردن سکرت‌ها (هرگز داخل `wrangler.toml` یا گیت نرن)

```bash
wrangler login

wrangler secret put ENGINE_WORKER_TOKEN
# مقدار: همون worker_token که موتور پایتون با آن بالا آمده (env/secret خودِ موتور)

wrangler secret put SUPABASE_SERVICE_ROLE_KEY
# از: Supabase Dashboard → Project Settings → API → service_role key (secret)

```

> ⚠️ فقط `service_role` و `ENGINE_WORKER_TOKEN` به‌عنوان secret در Worker تنظیم می‌شوند. اعتبارسنجی JWT با کلید عمومی JWKS انجام می‌شود؛ نیازی به قرار دادن JWT Secret در Worker نیست.

### ۴) اجرای محلی برای تست

```bash
cp .dev.vars.example .dev.vars
# مقادیر واقعی رو داخل .dev.vars بریز (این فایل gitignore شده)
npm run dev
```

### ۵) تایپ‌چک و دیپلوی

```bash
npm run typecheck
npm run deploy
```

بعد از دیپلوی، آدرس نهایی چیزی شبیه `https://trustmoney-order-worker.<your-subdomain>.workers.dev` می‌شه. این آدرس رو در تنظیمات اپ فلاتر به‌عنوان base URL سفارش‌ها قرار بده (مسیر: `POST /v1/order-intents`).

### ۶) Rate Limit اتمیک

Rate Limit با یک SQLite-backed Durable Object در `wrangler.toml` تعریف شده است. Binding با نام `RATE_LIMITER` و migration کلاس `UserRateLimiter` همراه Worker منتشر می‌شود؛ ساخت KV namespace یا ثبت شناسه‌ی دستی لازم نیست.

- کلید هویت: شناسه‌ی کاربر تأییدشده از JWT (`sub`)
- سیاست: حداکثر ۲۰ درخواست در هر پنجره‌ی ثابت ۱۰ ثانیه‌ای
- ذخیره‌سازی: SQLite داخلی Durable Object؛ یک UPSERT اتمیک هم‌زمان شمارنده را افزایش و تصمیم مجاز/رد را برمی‌گرداند.
- نبود Binding در Production: پاسخ 503 و عدم ارسال سفارش به Engine
- پاسخ سقف پرشده: HTTP 429

در محیط محلی، اگر Binding به‌صورت محلی اجرا نشود، فقط fallback حافظه‌ای برای توسعه وجود دارد؛ این fallback هرگز در Production فعال نمی‌شود.

---

## تست سریع بعد از دیپلوی

```bash
curl -X POST https://<your-worker>.workers.dev/v1/order-intents \
  -H "Authorization: Bearer <یک JWT معتبر Supabase>" \
  -H "Content-Type: application/json" \
  -d '{
    "request_id": "11111111-1111-4111-8111-111111111111",
    "account_id": "22222222-2222-4222-8222-222222222222",
    "operation": "place_order",
    "symbol": "XAUUSD",
    "side": "buy",
    "order_type": "market",
    "size": "0.10"
  }'
```

پاسخ‌های احتمالی: `202` (پذیرفته شد)، `401` (توکن نامعتبر)، `403` (مالک حساب نیست)، `409` (حساب فعال نیست)، `422` (شکل payload نادرست)، `429` (rate limit)، `502` (موتور در دسترس نیست).

---

## نکات امنیتی مهمی که الان رعایت شده

- ✅ `user_id` هیچ‌وقت از بدنه‌ی کلاینت خونده نمی‌شه — فقط از `sub` داخل JWT.
- ✅ مالکیت `account_id` قبل از فوروارد، مستقل و سمت سرور چک می‌شه (نه صرفاً اعتماد به کلاینت).
- ✅ اعتبارسنجیِ decimal (رد کردن `NaN`/`Infinity`/مقادیر منفی) دقیقاً هم‌تراز با موتور.
- ✅ تایم‌اوت صریح (۸ ثانیه) روی فراخوانی موتور تا یک Engine کند کل ورکر رو قفل نکنه.
- ✅ سکرت‌ها هیچ‌جا در کد یا کانفیگ غیرمحرمانه قرار ندارن.

## موارد باقی‌مانده برای سخت‌سازی و Production

موارد زیر در این شاخه به‌عنوان انجام‌شده علامت نمی‌خورند؛ هرکدام باید در فاز مستقل بررسی، پیاده‌سازی و تست شوند:

| اولویت | مورد باقی‌مانده | وضعیت / دلیل |
|---|---|---|

| 🔴 بالا | تنظیمات واقعی Cloudflare | تنظیم مقادیر واقعی `ENGINE_BASE_URL`، `SUPABASE_URL` و `ALLOWED_ORIGIN` هنوز انجام نشده است. Durable Object namespace از طریق Wrangler migration تعریف شده و در Deploy ساخته می‌شود. |
| 🔴 بالا | تنظیم Secretهای Production | دو Secret با نام‌های `ENGINE_WORKER_TOKEN` و `SUPABASE_SERVICE_ROLE_KEY` باید مستقیماً در Cloudflare تنظیم شوند؛ هیچ مقداری نباید در Git قرار بگیرد. |
| 🔴 بالا | تست End-to-End | پس از استقرار Engine V3 و پیکربندی Worker باید ثبت/ویرایش/لغو/بستن سفارش با حساب واقعی آزمایشی بررسی شود. |
| 🟠 متوسط | محافظت مستقل مسیر Worker به Engine | بررسی Cloudflare Access یا mTLS برای افزودن لایه‌ای مستقل در کنار `X-Worker-Token`. |
| 🟠 متوسط | Runbook چرخش Secretها | روش امن rotation برای `ENGINE_WORKER_TOKEN` و `SUPABASE_SERVICE_ROLE_KEY` باید تعریف و تمرین شود. |
| 🟡 پایین | Logging و alerting ساخت‌یافته | اتصال Logpush یا ابزار observability و تعریف هشدارهای عملیاتی. |
| 🟡 پایین | جلوگیری از replay در لایه Gateway | نیازمندی و راهکار nonce/idempotency در Gateway باید با idempotency موتور و Supabase هماهنگ شود؛ نباید فقط یک cache موازی و ناسازگار اضافه شود. |
| 🟡 پایین | جلوگیری از drift قرارداد سفارش | اعتبارسنجی TypeScript باید با مدل `OrderIntent` در Engine همگام بماند؛ در حال حاضر schema مشترک خودکار بین دو مخزن وجود ندارد. |

مواردی که در همین فاز تکمیل شده‌اند — از جمله allowlist دقیق CORS، اعتبارسنجی ES256/JWKS، محدودیت بدنه و CI — در جدول Production gate پایین ثبت شده‌اند و در این فهرست تکرار نشده‌اند.

---

## لایسنس و مالکیت

این Worker بخشی از زیرساخت پروژه‌ی **TrustMoney** است و مستقل از ریپوی موتور (`trustmoney_engine_v3`) نگه‌داری می‌شه؛ قرارداد بین این دو، مستندسازی‌شده در بخش «What it actually does» بالاست و باید هم‌زمان با تغییرات `OrderIntent` در موتور به‌روزرسانی بشه.

---

## وضعیت آماده‌سازی و Gateهای قبل از Production

این شاخه برای سخت‌سازی و تست پیش‌تولید است؛ به معنی انتشار یا تأیید Production نیست.

- [x] محدودسازی CORS به Originهای دقیق و رد Origin ناشناخته
- [x] محدودیت اندازه بدنه به 16 KiB و الزام `application/json`
- [x] اعتبارسنجی JWT شامل امضا، انقضا، subject، issuer و audience
- [x] ردکردن مقادیر Decimal غیرمتناهی یا غیرمثبت
- [x] Fail-closed برای نبود Durable Object binding در `APP_ENV=production`
- [x] Rate Limit اتمیک ۲۰ درخواست در پنجره ثابت ۱۰ ثانیه با Durable Object و SQLite UPSERT
- [x] تست‌های هم‌زمانی، مرز پنجره و جداسازی کاربران برای Rate Limiter
- [x] تست‌های واحد برای احراز هویت، CORS، اعتبارسنجی payload، مالکیت حساب و فوروارد
- [x] GitHub Actions برای TypeScript typecheck و unit tests
- [x] اجرای CI سبز و اصلاح هر خطای احتمالی
- [x] تأیید الگوریتم واقعی پروژه `trustmoney_tm`: ES256 / P-256
- [x] پیاده‌سازی اعتبارسنجی ES256 از JWKS و تست امضا، `kid`، issuer، audience و الگوریتم
- [x] تعریف SQLite-backed Durable Object و migration در Wrangler؛ ساخت namespace هنگام Deploy
- [ ] جایگزینی مقادیر نمونه با Engine URL و Flutter Web Origin واقعی
- [ ] تنظیم دو Secret در Cloudflare؛ هرگز در Git قرار نگیرند
- [ ] **هنگام Deploy:** تست زنده Durable Object در Cloudflare؛ ارسال درخواست‌های هم‌زمان (۲۰ مجاز و درخواست ۲۱ رد شود)، بررسی شروع پنجره جدید و استقلال شمارنده کاربران. این تست عمداً تا مرحله Deploy به تعویق افتاده و برای اجرای آن اکنون Deploy نمی‌کنیم.
- [ ] تست سرتاسری با Engine مستقرشده و بررسی سفارش در Supabase/SQLite

**محدودیت مهم:** تست‌های این مخزن شبیه‌سازی‌شده‌اند و Engine یا Supabase واقعی را فراخوانی نمی‌کنند. تا زمان استقرار Engine، تست end-to-end ممکن نیست. تست‌های Rate Limiter در محیط Node با mock از SQLite statement اجرا می‌شوند؛ صحت رفتار در Runtime واقعی Cloudflare باید در مرحله Deploy با تست زنده تأیید شود؛ این مورد در چک‌لیست Deploy ثبت شده و عمداً به همان مرحله موکول شده است.
