# TrustMoney Order Worker — وضعیت فعلی و نقشه راه

> **وضعیت بین‌مخزنی:** برای وضعیت جامع Engine و تصمیم‌های ادغام شاخه‌ها، مرجع واحد [`PRODUCTION_MASTER_CHECKLIST.md`](https://github.com/heydarlouam/trustmoney_engine_v3/blob/integration/engine-refactor/PRODUCTION_MASTER_CHECKLIST.md) است. این سند فقط وضعیت اختصاصی Order Worker را نگه می‌دارد؛ وضعیت Engine در ادامه به‌روزرسانی شده است.

> آخرین بازبینی: 2026-12-07  
> مخزن: `heydarlouam/trustmoney-order-worker`  
> وضعیت: **کد مستقل Worker آماده؛ انتشار و تست زنده به محیط‌های خارجی وابسته است.**

## 1. معماری و محدوده

Order Worker تنها Gateway چهار عملیات سفارش بین Flutter و TrustMoney Engine است:

- `POST /v1/order-intents` از سمت کلاینت
- `POST /internal/v1/order-intents` در Engine
- عملیات: `place_order`, `modify_order`, `cancel_order`, `close_order`

Worker احراز هویت JWT، CORS، اعتبارسنجی ورودی، rate limiting و forward امن درخواست را انجام می‌دهد. Engine مرجع نهایی مالکیت حساب/سفارش، وضعیت حساب و تمام تصمیم‌ها و محاسبات معاملاتی است.

Worker:
- به جداول معاملاتی Supabase دسترسی مستقیم ندارد.
- از `SUPABASE_SERVICE_ROLE_KEY` استفاده نمی‌کند.
- منطق معاملاتی، PnL، Margin، Liquidation یا قیمت‌گذاری اجرا نمی‌کند.
- مسئول deposit، withdrawal یا balance adjustment نیست.
- هیچ retry خودکار برای درخواست سفارش انجام نمی‌دهد.

قیمت‌ها از مسیر مستقل BiQuote → Price Worker توزیع می‌شوند.

## 2. آخرین وضعیت GitHub و CI

### Order Worker

- PRهای کد #1 و #2 و PRهای مستندات #3، #4 و #5 در main ادغام شده‌اند.
- آخرین main با CI کامل و موفق: `16dff27ac8866c52065f44b252529d4e127998dc`، run [47737579913](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47737579913).
- PR #5 نیز روی head خودش با run [47737737443](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47737737443) موفق بوده است.
- CI شامل install، dependency audit، TypeScript، unit tests، Wrangler dry-run و اعتبارسنجی Durable Object migration است.
- مجموعه تست فعلی شامل 37 test case است.
- این شواهد تست واحد و bundle/config validation هستند؛ تست Runtime واقعی Cloudflare یا E2E نیستند.

### Engine V3 — وابستگی‌های بین‌مخزنی

آخرین `main` بررسی‌شده: `512469677b600cc34ce549c7817d7a1ea9fe1473`.

در Engine V3:
- `POST /internal/v1/order-intents` وجود دارد.
- `X-Worker-Token` با مقایسه constant-time بررسی می‌شود.
- مدل ورودی شامل `request_id`, `user_id`, `account_id`, `operation` و فیلدهای operation-specific است.
- تنظیم پیش‌فرض HTTP host برابر `127.0.0.1` و port برابر `8080` است؛ این مقادیر کد هستند، نه اثبات تنظیمات یک سرور مستقرشده.
- مسیر موجود ابتدا بعضی precheckهای mutable بازار را انجام می‌دهد و سپس receipt درخواست را ثبت/resolve می‌کند؛ بنابراین replay-stable idempotency هنوز روی Engine main اثبات نشده است.

وضعیت به‌روز زنجیره Engine در ممیزی 2026-12-08:
- PRهای Engine #24 تا #29 در شاخه `production-readiness` ادغام شده‌اند؛ هنوز نباید فرض کرد که همه این commitها وارد Engine `main` شده‌اند.
- PR #26 شامل replay-stable idempotency است و در `production-readiness` وجود دارد.
- PR #27 superseded توسط PR #26 است و نباید جداگانه ادغام شود.
- PR #30 (Price Worker protocol v1) همچنان Draft/open است؛ کدهای منتخب Engine آن به شاخه `integration/engine-refactor` منتقل شده‌اند. تست نهایی و پذیرش زنده هنوز انجام نشده است.

این زنجیره متعلق به مخزن Engine است و نباید از مخزن Order Worker Merge شود. مرجع جاری شاخه‌ها، تصمیم‌های انتقال و تست نهایی، چک‌لیست اصلی Engine است.

## 3. قابلیت‌های تکمیل‌شده در Worker

| قابلیت | وضعیت |
|---|---|
| Supabase JWT/JWKS verification | تکمیل |
| استخراج user_id فقط از JWT subject معتبر | تکمیل |
| حذف lookup مستقیم trading_accounts و Service Role | تکمیل |
| allowlist payload و اعتبارسنجی UUID/Decimal | تکمیل |
| پشتیبانی چهار operation سفارش | تکمیل |
| CORS دقیق و محدودیت body | تکمیل |
| Durable Object per-user rate limit | پیاده‌سازی و CI bundle validation؛ Runtime واقعی هنوز تست نشده |
| Timeout و transport failure به‌صورت outcome unknown | تکمیل |
| عدم retry خودکار در Worker | تکمیل |
| جلوگیری از دنبال‌کردن redirect دارای credential | تکمیل |
| محدودسازی اندازه پاسخ JWKS و Engine | تکمیل |
| کنترل refresh amplification برای JWKS | تکمیل |
| Correlation ID و structured logging با redaction | تکمیل |
| dependency audit، typecheck، unit test و Wrangler dry-run در CI | تکمیل |

**نتیجه بازبینی کد:** در کد مستقل Worker نقصی که برای تکمیل قرارداد فعلی نیازمند تغییر runtime code باشد پیدا نشد. اضافه‌کردن retry store یا منطق معاملاتی به Worker راه‌حل مناسبی نیست.

## 4. کارهای باقی‌مانده و موانع واقعی

| مورد | وضعیت فعلی | شرط بسته‌شدن |
|---|---|---|
| Replay-stable idempotency | وابسته به Engine | تکمیل زنجیره PR #24 → #25 → #26، تست و اثبات replay |
| Engine server / staging | هنوز تهیه نشده | راه‌اندازی Engine V3 روی محیط قابل دسترس با port/config درست |
| Network ingress | به تصمیم بعدی موکول شده | بعداً طراحی و اعمال policy واقعی در hosting edge؛ صرف header در Worker کافی نیست |
| Cloudflare Worker deploy | انجام نشده | vars واقعی، secret امن، DO migration و اجازه انتشار |
| Durable Object live test | انجام نشده | deploy در محیط آزمایشی و تست concurrency/window/isolation |
| Worker→Engine E2E | انجام نشده | Engine staging در دسترس و credentials هماهنگ |
| Logpush/monitoring | راه‌اندازی نشده | Cloudflare account، مقصد log، retention و alert |
| Secret rotation/runbook | باقی‌مانده | تعیین محیط‌ها و اجرای rotation کنترل‌شده |
| Production release | انجام نشده | عبور از gateها، CI نهایی، تأیید و برنامه rollback |

## 5. تصمیم‌های اجرایی فعلی

1. امنیت پیشرفته شبکه‌ای فعلاً طبق تصمیم مالک به مرحله بعد موکول شده است؛ این تعویق به معنی حذف کنترل‌های امنیتی موجود Worker نیست.
2. سرور Engine V3 هنوز تهیه نشده است؛ URL یا سرویس زنده‌ای برای E2E در دسترس نیست.
3. هیچ placeholder در `wrangler.toml` با مقدار حدسی جایگزین نمی‌شود.
4. هیچ secret در Git یا Chat ثبت نمی‌شود.
5. هیچ Deploy یا تغییر Cloudflare account بدون اجازه صریح انجام نمی‌شود.
6. هیچ تغییر خارج از محدوده Order Worker، از جمله Merge زنجیره PRهای Engine، بدون بررسی و تأیید مستقل انجام نمی‌شود.
7. خطاها و شناسه‌های API باید انگلیسی بمانند.

## 6. ترتیب ادامه تا آماده‌سازی Staging

1. تکمیل شاخه `integration/engine-refactor` در Engine V3، اجرای تست نهایی در انتهای توسعه و اثبات replay-stable idempotency؛ سپس پذیرش E2E.
2. تهیه و راه‌اندازی سرور Engine V3.
3. تعیین مقادیر واقعی Staging و هماهنگی Worker token از مسیر امن.
4. انتشار آزمایشی Worker و بررسی Durable Object migration/runtime.
5. تست E2E هر چهار operation، مالکیت کاربر، timeout، retry با همان request_id و پاسخ‌های Engine.
6. تکمیل observability و runbookها.
7. بازبینی نهایی و برنامه انتشار/rollback.

هر مرحله باید با تست و شواهد بسته شود؛ موردی که به محیط یا سرویس واقعی نیاز دارد با تست mock به‌عنوان Done ثبت نمی‌شود.

## 7. معیار آماده‌بودن برای Production

- [ ] replay-stable idempotency در Engine روی main و با تست معتبر
- [ ] Engine V3 مستقر و قابل دسترس در محیط Staging
- [ ] policy امنیت شبکه‌ای ingress در مرحله پیش از Production بررسی و enforce شده
- [ ] چهار operation در E2E موفق
- [ ] Durable Object در Cloudflare Runtime واقعی تست شده
- [ ] Logpush، correlation، dashboard و alert بررسی شده‌اند
- [ ] secret/configuration و rotation runbook آماده است
- [ ] CI روی SHA انتشار موفق
- [ ] تأیید صریح برای Merge/Deploy و rollback plan

**جمع‌بندی:** توسعه مستقل Order Worker و تست‌های CI آن تکمیل شده‌اند. باقی‌مانده‌های اصلی، وابستگی Engine، تهیه محیط اجرا، تست Runtime واقعی و آماده‌سازی عملیاتی هستند؛ در حال حاضر هیچ ادعایی مبنی بر Staging یا Production readiness نداریم.
