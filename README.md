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
- هیچ داده‌ای را خودش ذخیره نمی‌کنه؛ کاملاً stateless هست (به‌جز شمارنده‌ی rate-limit).
- به SQLite یا منطق معاملاتی دسترسی نداره؛ فقط یک gateway اعتبارسنج و فورواردکننده‌ست.

---

## What it actually does (technical summary)

| # | Step | Detail |
|---|------|--------|
| 1 | **Authenticate** | Verifies ES256 (P-256) JWT signatures against Supabase's `/auth/v1/.well-known/jwks.json`, including `kid` selection, expiry, optional `nbf`, UUID subject, `role`, exact Supabase `iss`, and `aud=authenticated`. Public verification keys are cached in-memory for five minutes and refreshed once when an unknown `kid` is seen. |
| 2 | **Rate limit** | Per `user_id`, via KV. Production mode fails closed with HTTP 503 if `RATE_LIMIT_KV` is not bound. KV increments are best-effort under simultaneous requests; use a Durable Object/native rate-limit binding if strict atomic limits are required. |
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
- یک اکانت Cloudflare (برای Workers + در صورت نیاز KV)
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

wrangler secret put SUPABASE_JWT_SECRET
# از: Supabase Dashboard → Project Settings → API → JWT Settings → JWT Secret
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

### ۶) فعال‌سازی الزامی Rate-Limit برای Production

```bash
wrangler kv:namespace create RATE_LIMIT_KV
```

خروجیِ `id` را در بخش `[[kv_namespaces]]` قرار بده و کامنت را بردار. در حالت `APP_ENV = "production"` نبودن این binding باعث پاسخ 503 می‌شود. KV شمارنده را تقریبی نگه می‌دارد و برای محدودیت اتمیک در بار هم‌زمان، Durable Object یا Rate Limiting binding لازم است.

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

## کارهای امنیتی و زیرساختی‌ای که در آینده می‌تونی روشون کار کنی

| اولویت | مورد | چرا مهمه |
|---|---|---|
| 🔴 بالا | **محدود کردن KV fallback حافظه‌ای** — الان اگر KV بایند نشه، rate-limit فقط داخل همون isolate کار می‌کنه و بین edge locations مختلف sync نیست. برای تولید، KV یا Durable Object رو الزامی کن (نه اختیاری). |
| 🔴 بالا | **جلوگیری از replay روی request_id** — الان idempotency نهاییِ `request_id` رو خودِ موتور/Supabase تضمین می‌کنه، ولی خودِ Worker چک نمی‌کنه که یک JWT معتبرِ ربوده‌شده نتونه چند بار همون درخواست رو با request_id های جدید بفرسته. یک nonce-cache کوتاه‌مدت (KV، چند دقیقه TTL) روی ترکیب `user_id + request_id` اضافه کن. |
| 🟠 متوسط | **پشتیبانی از کلیدهای signing آینده** — پروژه فعلی از ES256/P-256 استفاده می‌کند و Worker همین الگوریتم را با JWKS بررسی می‌کند. اگر الگوریتم/منحنی دیگری در آینده فعال شد، باید پشتیبانی و تست صریح آن اضافه شود. |
| 🟠 متوسط | **قرار دادن Engine پشت Cloudflare Access یا mTLS** — الان تنها لایه‌ی محافظتیِ مسیر Worker→Engine یک هدر مخفی ثابته (`X-Worker-Token`). اگر این توکن لو بره، هرکسی که به `ENGINE_BASE_URL` دسترسی شبکه داشته باشه می‌تونه مستقیم به موتور بزنه. اضافه کردن mTLS یا Cloudflare Access Service Token یک لایه‌ی دفاعی مستقل اضافه می‌کنه. |
| 🟠 متوسط | **چرخش دوره‌ای سکرت‌ها (`ENGINE_WORKER_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`)** — الان runbook مشخصی برای rotation نداریم؛ یک رویه‌ی زمان‌بندی‌شده (مثلاً هر ۹۰ روز) + امکان overlap دو توکن هم‌زمان در موتور تعریف کن تا rotation بدون downtime ممکن بشه. |
| 🟡 پایین | **لاگ‌گیری و alerting ساخت‌یافته** — الان خطاها فقط در پاسخ HTTP برمی‌گردن. اتصال به Cloudflare Logpush یا یک سرویس observability (مثل Sentry/Logtail) برای دیدن الگوهای حمله (مثلاً یک user_id که مدام ۴۰۳ می‌گیره) کمک بزرگی به تشخیص زودهنگام می‌کنه. |
| 🟡 پایین | **هم‌گام نگه‌داشتن schema اعتبارسنجی با موتور به‌صورت خودکار** — چون الان دستی (byte-for-byte) با `OrderIntent` در `app.py` سینک نگه داشته می‌شه، یک تست CI مشترک (مثلاً یک فایل JSON Schema که هم پایتون هم TypeScript از روش validate کنن) ریسک drift بین دو ریپو رو از بین می‌بره. |
| 🟡 پایین | **محدود کردن CORS دقیق‌تر** — اگر اپ وب ندارید، `ALLOWED_ORIGIN` رو کاملاً حذف/محدود کن و مسیر OPTIONS رو فقط برای دامنه‌های شناخته‌شده باز بذار. |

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
- [x] Fail-closed برای نبود KV در `APP_ENV=production`
- [x] تست‌های واحد برای احراز هویت، CORS، اعتبارسنجی payload، مالکیت حساب و فوروارد
- [x] GitHub Actions برای TypeScript typecheck و unit tests
- [ ] اجرای CI سبز و اصلاح هر خطای احتمالی
- [ ] تأیید الگوریتم واقعی امضای JWT در پروژه `trustmoney_tm`
- [ ] اگر پروژه از signing key نامتقارن استفاده می‌کند، پیاده‌سازی و تست JWKS؛ نسخه فعلی فقط HS256 را می‌پذیرد
- [ ] ایجاد KV namespace واقعی و ثبت ID آن در Wrangler
- [ ] جایگزینی مقادیر نمونه با Engine URL و Flutter Web Origin واقعی
- [ ] تنظیم دو Secret در Cloudflare؛ هرگز در Git قرار نگیرند
- [ ] تست سرتاسری با Engine مستقرشده و بررسی سفارش در Supabase/SQLite

**محدودیت مهم:** تست‌های این مخزن شبیه‌سازی‌شده‌اند و Engine یا Supabase واقعی را فراخوانی نمی‌کنند. تا زمان استقرار Engine، تست end-to-end ممکن نیست. همچنین KV برای شمارش درخواست‌های هم‌زمان تضمین اتمیک نمی‌دهد؛ در صورت نیاز به سقف دقیق باید از Durable Object یا Rate Limiting binding استفاده شود.
