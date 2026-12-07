# TrustMoney Order Worker — Project Status & Roadmap

> سند مرجع وضعیت پروژه، تاریخچه تصمیم‌ها، کارهای تکمیل‌شده و مسیر تا آماده‌سازی/انتشار.  
> آخرین بازبینی مستندات: 2026-12-07 (تطبیق main، CI و قرارداد Engine V3)  
> وضعیت کلی: **Pre-production hardening — blocked on Engine hosting and external runtime gates**

## 1. هدف و نقطه شروع پروژه

Order Worker برای قرار گرفتن بین اپ Flutter و TrustMoney Engine ساخته شده است. هدف آن ایجاد یک ورودی کنترل‌شده برای چهار عملیات سفارش است؛ نه اجرای منطق معاملاتی و نه نگه‌داری اطلاعات مالی.

مسیر موردنظر:

```text
Flutter
  |
  | Supabase JWT
  v
Cloudflare Order Worker
  |-- verify JWT via Supabase public JWKS
  |-- enforce CORS / body limits / rate limit
  |-- validate and rebuild allowlisted OrderIntent
  |-- derive user_id from signed JWT sub
  |-- attach correlation ID
  |
  | X-Worker-Token (application-level authentication)
  v
TrustMoney Engine
  |-- authoritative account/order ownership and state checks
  |-- authoritative order processing and financial calculations
  v
Supabase persistence / Engine operational store
```

Worker تنها gateway سفارشات است و endpoint داخلی Engine آن:
`POST /internal/v1/order-intents`

چهار operation پشتیبانی‌شده:
- `place_order`
- `modify_order`
- `cancel_order`
- `close_order`

## 2. مرزبندی معماری و تصمیم‌های قطعی

- [x] Worker فقط gateway سفارشات است؛ نه gateway واریز/برداشت.
- [x] Engine مرجع نهایی مالکیت حساب/سفارش، وضعیت حساب و تصمیم معاملاتی است.
- [x] Worker نباید به جداول معاملاتی Supabase مانند `trading_accounts` دسترسی مستقیم داشته باشد.
- [x] Worker نباید `SUPABASE_SERVICE_ROLE_KEY` داشته باشد.
- [x] هویت کاربر فقط از claim امضاشده `sub` در Supabase JWT استخراج می‌شود؛ `user_id` ارسالی کلاینت قابل اعتماد نیست.
- [x] Worker محاسبات معاملاتی، مارجین، PnL یا Liquidation انجام نمی‌دهد.
- [x] قیمت‌ها خارج از این Worker و از مسیر مستقل Price Worker توزیع می‌شوند.
- [x] درخواست مبهم Engine به‌صورت موفقیت قطعی گزارش نمی‌شود و Worker retry خودکار ندارد.
- [x] تاریخچه سفارش و داده مالی در Worker ذخیره نمی‌شود؛ Durable Object فقط برای rate limiting است.
- [x] هیچ جدول جدید Supabase یا تغییر schema برای Order Worker در این مراحل ایجاد نشده است.

**مرزبندی جریان مالی:** واریز، برداشت و balance adjustment خارج از Order Worker هستند. طبق معماری TrustMoney، این رویدادهای مالی در صف durable سمت Supabase قرار می‌گیرند و Engine آن‌ها را پردازش می‌کند؛ README این مخزن نباید این جریان را «Supabase مستقیم و بدون Engine» توصیف کند.

## 3. تاریخچه کارهای انجام‌شده

تمام موارد زیر در نهایت از طریق PRهای #1 و #2 در `main` ادغام شده‌اند. ادغام کد به معنی Deploy یا Production readiness نیست.

### Stage 1 — Worker / Engine boundary
- [x] حذف lookup مستقیم Worker از `trading_accounts`.
- [x] حذف نیاز به `SUPABASE_SERVICE_ROLE_KEY`.
- [x] تأیید JWT با Supabase JWKS و استخراج `user_id` از `sub`.
- [x] واگذاری account/order ownership و trading authorization به Engine.
- [x] مستندسازی محدوده Worker به‌عنوان gateway چهار عملیات سفارش.

### Stage 2 — Engine contract alignment
- [x] پذیرش UUIDهای معتبر مستقل از نسخه، شامل UUIDv7.
- [x] اعتبارسنجی Decimal بدون تبدیل به JavaScript Number و بدون از دست رفتن دقت.
- [x] ساخت payload با allowlist صریح فیلدهای مجاز.
- [x] پوشش چهار operation و حفظ status/body پاسخ Engine.

### Stage 3 — Timeout و تحویل مبهم
- [x] فقط یک تلاش Engine POST برای هر درخواست ورودی؛ بدون retry خودکار.
- [x] پاسخ HTTP 502 با outcome=unknown برای timeout و transport failure.
- [x] اعلام retry فقط با همان `request_id` و payload دقیقاً یکسان.
- [x] تست اینکه در timeout/transport failure فقط یک فراخوانی Engine انجام می‌شود.
- [ ] محدودیت replay-stability سمت Engine هنوز باید رفع شود؛ شرح Stage 10.

### Stage 4 — JWKS و معنای خطاهای احراز هویت
- [x] timeout چهارثانیه‌ای دریافت JWKS.
- [x] تفکیک خطای زیرساخت احراز هویت (503) از JWT نامعتبر (401).
- [x] تست JWKS unavailable، timeout، JSON/key set خراب و token نامعتبر.

### Stage 5 — وابستگی‌های قابل تکرار
- [x] ایجاد `package-lock.json` با Node.js 22.23.5 و npm 10.9.9.
- [x] استفاده از `npm ci` در CI.
- [x] حذف workflow موقت تولید lockfile.

### Stage 6 — اعتبارسنجی Runtime Config و بازبینی انتقال به Engine
- [x] اعتبارسنجی fail-closed تنظیمات قبل از پردازش درخواست.
- [x] الزام HTTPS برای URLهای سرویس؛ استثنای loopback فقط برای توسعه Engine.
- [x] رد URLهای نمونه/نامعتبر، Origin نامعتبر و Worker token خالی، نمونه‌ای یا کوتاه‌تر از حداقل ۳۲ کاراکتر.
- [x] اجباری‌کردن `APP_ENV`؛ مقدار حذف‌شده یا ناشناخته نباید به‌صورت ضمنی Development تلقی شود.
- [x] ساخت امن endpoint ثابت `/internal/v1/order-intents`.
- [x] ثبت این یافته امنیتی: `X-Worker-Token` به‌تنهایی محدودیت شبکه‌ای Engine را اثبات نمی‌کند.
- [ ] Cloudflare Access یا mTLS در Engine ingress هنوز بررسی/اعمال/تأیید نشده است.

### Stage 7 — Correlation ID و Structured Logging امن
- [x] تولید UUID مستقل در Worker برای هر درخواست؛ نادیده گرفتن correlation ID ورودی کلاینت.
- [x] برگرداندن `x-correlation-id` به کلاینت و forward کردن همان مقدار به Engine.
- [x] رویداد JSON با نام `order_worker.request.completed`.
- [x] حذف JWT، Authorization، secret، body، شناسه‌های کاربر/حساب/سفارش، symbol و Engine response body از log.
- [x] تست redaction و correlation propagation.
- [ ] ingestion این header در logهای Engine هنوز جداگانه باید پیاده‌سازی شود.
- [ ] Logpush، نگه‌داری مرکزی، dashboard و alerting هنوز راه‌اندازی نشده‌اند.

## 4. شواهد تست و وضعیت CI

شواهد CI تاریخی شاخه توسعه پیش از Merge (برای سابقه):

- Commit: `f05f8376b96ec045ca4d6ed64c1b6ce48633bcb4`
- `npm ci`: تعداد 87 package نصب؛ 88 package بررسی؛ 0 vulnerability.
- TypeScript typecheck: موفق.
- Unit tests: **33 passed, 0 failed**.
- Wrangler 4.171.0 dry-run bundle: موفق.
- Durable Object migration validation: موفق.
- CI push: [47730316439](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730316439)
- CI PR: [47730320620](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730320620)

**محدودیت شواهد:** این‌ها تست‌های CI، unit و bundle validation هستند؛ تست زنده Cloudflare Runtime، اتصال واقعی به Engine یا E2E با Supabase محسوب نمی‌شوند.

## 5. وضعیت GitHub پس از ادغام

| مورد | وضعیت |
|---|---|
| `main` | شامل PRهای #1/#2 و docs PR #3؛ SHA فعلی `a6bbec493c3deba49602c5e6a7f24b2570684be4` |
| PR #1 | Merged — commit `515c7a5751196f3c2316f4b4272f86f98ffe5c97` |
| PR #2 | Merged — commit `cd4da97ae81327064be89642800cdca2e94b51b6` |
| شاخه‌های `preproduction-hardening` و `operational-security-hardening` | حذف شده؛ `docs/post-merge-status-sync` هنوز کنار `main` باقی است |
| Main CI | run [47734614060](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47734614060) روی SHA فعلی موفق؛ همه مراحل quality موفق |
| Cloudflare Deploy | انجام نشده |

PRها: [#1](https://github.com/heydarlouam/trustmoney-order-worker/pull/1) و [#2](https://github.com/heydarlouam/trustmoney-order-worker/pull/2).

این وضعیت از GitHub در 2026-12-07 بررسی شده است؛ پیش از هر انتشار، SHA و CI باید مجدداً بررسی شوند.

## 6. نقشه راه باقی‌مانده تا Production

### تطبیق قرارداد Worker با Engine V3 — بازبینی 2026-12-07
- [x] Engine V3 روی `main` مسیر `POST /internal/v1/order-intents` را با `X-Worker-Token` ارائه می‌کند.
- [x] نام فیلدهای `OrderIntent`، چهار operation و فیلدهای شناسه با payload allowlist در Worker تطبیق داده شدند.
- [x] CI آخرین Worker main (`a6bbec4`) موفق است؛ 37 تست واحد در فایل تست و تمام مراحل CI سبز هستند.
- [ ] تست زنده Worker→Engine و E2E؛ تا زمان تهیه و راه‌اندازی سرور Engine قابل انجام نیست.
- [ ] replay-stable کامل؛ وابسته به ادغام Engine PR #26.

**وضعیت فعلی:** در بازبینی کد Worker، نقص مستقلی که نیازمند تغییر runtime code باشد پیدا نشد. کارهای باز Worker عمدتاً وابستگی Engine، راه‌اندازی محیط و تست واقعی هستند.

هر Stage باید مستقل انجام شود: بررسی → تصمیم → پیاده‌سازی → تست → مستندسازی → بازبینی. تا بسته‌شدن یک Stage سراغ Stage بعدی نمی‌رویم.

### Stage 8 — محافظت شبکه‌ای Worker → Engine
**وضعیت: [ ] به تعویق افتاده طبق تصمیم کاربر؛ فعلاً مانع تکمیل کدنویسی Worker نیست و پیش از Production دوباره بررسی می‌شود.**

- [ ] بررسی read-only کد Engine و مسیر ingress فعلی.
- [ ] مشخص کردن اینکه Engine پشت Cloudflare Access، Tunnel، firewall یا ingress عمومی است.
- [ ] طراحی Cloudflare Access Service Token به‌عنوان گزینه پیشنهادی اولیه.
- [ ] تأیید اینکه Engine ingress همان Access policy را enforce می‌کند.
- [ ] توافق روی headerهای Access و مسیر امن نگه‌داری secret.
- [ ] افزودن forwarding در Worker فقط پس از اثبات و هماهنگی سمت مقصد.
- [ ] تست منفی: درخواست بدون Access identity رد شود.
- [ ] تست مثبت: فقط درخواست دارای هویت سرویس مجاز به endpoint برسد.
- [ ] مستندسازی و بستن Stage.

**قید:** فعلاً فقط بررسی read-only مجاز است. تغییر Engine، Cloudflare account، Access policy، ingress، secret یا Production نیازمند تأیید صریح جداگانه است. صرفاً اضافه‌کردن header در Worker امنیت ایجاد نمی‌کند مگر Engine ingress آن را enforce کند.

### Stage 9 — اتصال واقعی و E2E در Staging
**وضعیت: [ ] باز — پس از آماده‌شدن مسیر امن**

- [ ] تست `place_order` برای Market، Limit و Stop.
- [ ] تست `modify_order` برای فیلدهای مجاز از جمله SL/TP.
- [ ] تست `cancel_order`.
- [ ] تست `close_order`.
- [ ] تست مالکیت: کاربر A نتواند سفارش/حساب کاربر B را تغییر دهد.
- [ ] تست حفظ status/body پاسخ Engine در Worker.
- [ ] تست timeout و نتیجه unknown؛ بدون موفقیت کاذب.
- [ ] تست سه سفارش مستقل با سه `request_id` متفاوت.
- [ ] ثبت نتایج و شناسه‌های تست غیرحساس؛ عدم استفاده از حساب Production.

### Stage 10 — Replay-stable Idempotency در هماهنگی با Engine
**وضعیت: [ ] باز — وابسته به Engine PR #26؛ PR #27 بسته و به‌عنوان superseded اعلام شده است.**

- [ ] تکمیل و ادغام Engine PR #26 (Draft/open و روی stack وابسته به PRهای قبلی)؛ PR #27 به‌تنهایی نباید merge شود.
- [ ] اطمینان از اینکه receipt تکراری پیش از precheckهای mutable بازار resolve می‌شود؛ این رفتار در PR #26 پیاده‌سازی شده اما هنوز روی Engine main نیست.
- [ ] همان `request_id` و payload یکسان، پاسخ پذیرش اولیه را بازپخش کند.
- [ ] استفاده مجدد از همان ID با user/operation/payload متفاوت رد شود.
- [ ] تست تغییر وضعیت بازار بین درخواست اولیه و retry.
- [ ] عدم افزودن retry خودکار یا receipt store موازی در Worker.
- [ ] ثبت شواهد و هماهنگ‌سازی قرارداد client retry.

### Stage 11 — تست Runtime واقعی Durable Object
**وضعیت: [ ] باز — Staging**

- [ ] بررسی migration و binding در محیط Staging.
- [ ] تست درخواست‌های هم‌زمان و مرز rate limit (۲۰ مجاز، درخواست ۲۱ رد).
- [ ] تست آغاز پنجره جدید.
- [ ] تست جداسازی شمارنده کاربران.
- [ ] تست restart/recovery و خطاهای runtime.
- [ ] ثبت نتایج زنده؛ تست mock به‌تنهایی کافی نیست.

### Stage 12 — Observability عملیاتی
**وضعیت: [ ] باز**

- [ ] بررسی خروجی log واقعی Cloudflare.
- [ ] راه‌اندازی Logpush با حداقل retention موردنیاز.
- [ ] مقصد مرکزی امن برای logها.
- [ ] dashboard برای status، duration و outcome.
- [ ] alert برای 5xx، timeout و JWKS failures.
- [ ] هم‌بستگی logهای Worker و Engine با `x-correlation-id`.
- [ ] بررسی redaction در مسیر کامل جمع‌آوری log.

### Stage 13 — پیکربندی و مدیریت Secretها
**وضعیت: [ ] باز — فقط پس از عبور از gateهای Staging**

- [ ] تعیین URLهای واقعی و محیط‌های مجزا.
- [ ] تعیین دقیق CORS Originهای مجاز.
- [ ] ثبت Secretها فقط از مسیر امن Cloudflare/Engine؛ نه در Git، Issue یا Chat.
- [ ] تدوین و تمرین rotation برای Worker token و Access service token.
- [ ] تأیید APP_ENV و fail-closed بودن تنظیمات.
- [ ] بازبینی دسترسی‌های عملیاتی و حداقل سطح دسترسی.

### Stage 14 — Final Review، Merge و انتشار کنترل‌شده
**وضعیت: [ ] باز — نیازمند اجازه صریح**

- [ ] بازبینی نهایی diff و تمام PRها.
- [ ] اجرای CI نهایی روی commitهای دقیق مورد انتشار.
- [ ] تأیید ترتیب Merge: PR #1 سپس PR #2.
- [ ] دریافت اجازه صریح پیش از هر Merge.
- [ ] برنامه Deploy و rollback.
- [ ] دریافت اجازه صریح پیش از Deploy.
- [ ] Smoke test پس از Deploy.
- [ ] پایش log/alert و تأیید سلامت.
- [ ] ثبت نسخه، commit SHA، زمان و نتیجه انتشار.

## 7. معیار «آماده Production»

تا وقتی همه موارد زیر با شواهد بسته نشده‌اند، پروژه Production-ready نیست:

- [ ] مسیر شبکه‌ای Engine فقط هویت Worker را بپذیرد و این محدودیت در ingress enforce شده باشد.
- [ ] E2E چهار operation در Staging موفق باشد.
- [ ] Replay-stable idempotency در Engine اثبات شده باشد.
- [ ] Durable Object در Cloudflare Runtime واقعی تست شده باشد.
- [ ] Logpush/alerting و correlation end-to-end فعال و بررسی شده باشند.
- [ ] Secret rotation و configuration runbook آماده باشد.
- [ ] Final review و CI روی SHA انتشار موفق باشد.
- [ ] Merge و Deploy با تأیید صریح مالک پروژه انجام شده باشد.
- [ ] Smoke test و rollback plan آماده و بررسی شده باشند.

## 8. قواعد ادامه کار

1. در هر لحظه فقط روی Stage جاری کار می‌کنیم.
2. Stage با کدنویسی تمام نمی‌شود؛ تست و مستندات و شواهد هم لازم است.
3. هیچ موردی صرفاً به‌خاطر نوشته‌شدن در برنامه، تیک تکمیل نمی‌خورد.
4. بررسی read-only از تغییر عملیاتی جداست.
5. هیچ Merge، Deploy، تغییر Production، تغییر Engine/Supabase یا تغییر Cloudflare account بدون تأیید صریح انجام نمی‌شود.
6. خطاها و شناسه‌های API/Worker در محصول باید انگلیسی بمانند؛ مستندات پروژه می‌توانند فارسی باشند.
7. این فایل مرجع وضعیت و برنامه است؛ بعد از هر Stage باید به‌روزرسانی شود.

---

**وضعیت فعلی در یک جمله:** Stage 1 تا 7 در شاخه‌های توسعه پیاده‌سازی و CI آن‌ها تأیید شده؛ Stage 8 هنوز باز است و پروژه هنوز به اتصال عملیاتی Staging، تأیید Production یا انتشار نرسیده است.


## 9. Snapshot تکمیلی برای شروع مرحله بعد (2026-12-07)

این بخش در بازبینی 2026-12-07 اضافه شده تا نقطه شروع ادامه کار روشن باشد:

- **Baseline توسعه:** پیاده‌سازی Worker و سخت‌سازی اولیه در Stage 1 تا Stage 7.
- **آخرین شواهد ثبت‌شده:** commit `f05f8376b96ec045ca4d6ed64c1b6ce48633bcb4`، تعداد 32 تست موفق، TypeScript موفق، npm audit بدون vulnerability، Wrangler dry-run و DO migration validation موفق.
- **وضعیت انتشار:** PR #1 و PR #2 در آخرین snapshot باز و Draft؛ PR #2 روی PR #1 ساخته شده؛ main بدون این تغییرات؛ هیچ Merge یا Deploy انجام نشده است.
- **مهم‌ترین ریسک حل‌نشده:** امنیت شبکه‌ای ingress موتور هنوز اثبات نشده و `X-Worker-Token` به‌تنهایی network isolation نیست.
- **اقدام بعدی مجاز:** ادامه Stage 8 با بررسی read-only مسیر ingress در Runflare؛ میزبان مشخص شده اما public/private بودن origin و policy شبکه هنوز اثبات نشده است. هر تغییر واقعی نیازمند تأیید جداگانه است.

### ترتیب وابستگی Stage 9 و Stage 10

Stage 9 و Stage 10 دو خروجی جدا دارند اما تست E2E مربوط به replay در Stage 9 نباید به‌عنوان تأیید idempotency تلقی شود. تست پایه چهار operation و اتصال Staging در Stage 9 انجام می‌شود؛ تست قطعی same-ID replay پس از رفع وابستگی Engine در Stage 10 انجام و سپس به مجموعه E2E اضافه می‌شود. در تمام مراحل Worker بدون retry خودکار باقی می‌ماند.

### ثبت تغییر سند

- 2026-12-07: وضعیت Stage 1–7، شواهد CI، وضعیت PRها، محدودیت‌های عملیاتی و برنامه Stage 8–14 بازبینی و تثبیت شد. این سند مرجع زنده است؛ SHAها و وضعیت PR قبل از تصمیم انتشار باید دوباره از GitHub خوانده شوند.


## 10. Stage 8 — Read-only Engine ingress audit (2026-12-07)

**Read-only repository inspection completed; Runflare is identified as the intended host, but ingress security acceptance remains BLOCKED pending actual network-policy evidence.**

### Engine mainline facts inspected

Repository: `heydarlouam/trustmoney_engine_v3`, branch `main`.

- `src/trustmoney_engine/api/app.py` exposes `POST /internal/v1/order-intents` and authenticates it only by comparing the supplied `X-Worker-Token` with the configured `worker_token` using constant-time comparison.
- The FastAPI route does not itself validate Cloudflare Access service-token headers, client certificates, mTLS identity, source network, or a trusted proxy identity.
- `/health` and `/ready` are separate routes and do not require the Worker token in the application code.
- `src/trustmoney_engine/config.py` defines `http_host` defaulting to `127.0.0.1` and `http_port` defaulting to `8080`; repository code alone does not establish the deployed override or externally reachable listener.
- `src/trustmoney_engine/main.py` constructs the FastAPI app with `TM_ENGINE_WORKER_TOKEN`-backed settings. No Engine deployment manifest/container/reverse-proxy configuration was found at the inspected common root paths (`Dockerfile`, `docker-compose.yml`, `fly.toml`, `render.yaml`, `railway.toml`, `Procfile`).
- The Worker token is an application shared secret. It does not prove that the Engine origin is private or that only Cloudflare can reach it.

### Owner-provided hosting context (2026-12-07)

- Intended host: Runflare.
- Engine runs in Docker and uses internal port `8080` (owner-provided clarification; this audit has not inspected the live service configuration).
- The previously observed `docmon` service panel referred to the older Engine and its port 8000; it is not the V3 Engine port and must not be used as its configuration baseline.

### What cannot be verified from the repository

- Actual Runflare ingress exposure, public/private origin status, listener binding, firewall/IP restrictions, reverse proxy, Cloudflare Tunnel, Cloudflare Access application/policy, mTLS, and origin bypass protection.
- Whether Access identity headers are stripped/replaced at ingress and cryptographically validated before the request reaches FastAPI.
- Whether `/health` and `/ready` are intentionally public or restricted at the hosting edge.

### Security conclusion

**Do not add Access headers to the Worker yet.** Forwarding headers without an enforcing Engine-side ingress policy would create no security boundary. The current code-level `X-Worker-Token` check is useful defense-in-depth, but network isolation is not proven.

### Preferred target design

1. Place the Engine origin behind a private Cloudflare Tunnel or an origin firewall that denies direct public access.
2. Enforce a Cloudflare Access Service Auth policy for the Engine hostname/path and issue a dedicated service token for the Order Worker.
3. Configure the Worker to send the exact Access client-id/client-secret headers only after the Engine ingress policy is active and tested.
4. Keep `X-Worker-Token` as a separate application-level credential; store and rotate both credentials independently.
5. Verify direct-origin requests and requests without Access identity are rejected; verify the Worker service identity succeeds. Verify health/readiness exposure separately.
6. Do not rely on an untrusted client-supplied Access header. The enforcement point must validate it before forwarding to the Engine.

### Required evidence to continue

The Engine hosting provider has now been identified by the owner as **Runflare**, with the Engine intended to run in Docker on port `8080`. The actual deployed ingress topology is still not verified: we still need the effective exposed URL/port, whether the origin is public or private, firewall/IP restrictions, and any Cloudflare Access/Tunnel policy. A non-secret description or redacted configuration evidence is sufficient. Never paste service-token values, Worker tokens, private keys, or other secrets into chat or GitHub.

### Related Engine release dependencies observed

- Engine PR #27 (`fix/order-intent-replay-idempotency`) remains Open / Draft / unmerged. Mainline `app.py` still performs mutable market-state checks before `store.accept_request`; replay-stable idempotency is therefore not yet present on Engine main.
- Engine PR #29 (`fix/tick-queue-backpressure-engine`) remains Open / Draft / unmerged and explicitly says CI validation and implementation fixes are still in progress. This is a separate Engine release dependency, not an Order Worker code change.
- These PR statuses and SHAs are snapshots as of 2026-12-07 and must be rechecked before release decisions.

### Stage 8 disposition

- [x] Read-only inspection of Engine route, configuration, and current mainline behavior.
- [x] Confirmed application-level Worker token validation exists.
- [x] Confirmed repository code does not prove Access/mTLS/private-origin enforcement.
- [x] Identify the intended Engine host as Runflare and the Engine container port as 8080 (owner-provided; runtime settings not independently verified).
- [ ] Obtain the actual Runflare ingress/network policy evidence.
- [ ] Agree and enforce the ingress security policy at the actual hosting edge.
- [ ] Add Worker Access header forwarding only after enforcement is proven.
- [ ] Run negative and positive ingress identity tests.

**Stage 8 is not closed. No Engine, Cloudflare account, ingress, secret, production configuration, merge, or deployment changes were made by this audit.**


## 11. Stage 6 corrective hardening — mandatory APP_ENV (2026-12-07)

### Finding

A read-only review of `src/worker.ts` found that `APP_ENV` was optional. When omitted, runtime validation treated the Worker as non-production. That could unintentionally enable the development-only HTTP loopback exception and in-memory rate-limit fallback, bypassing the intended production fail-closed behavior.

### Correction on `operational-security-hardening`

- `APP_ENV` is now required in the Worker environment contract.
- Runtime configuration accepts exactly `development` or `production`; missing, empty, or unknown values fail with HTTP 503 `worker_configuration_invalid`.
- `ENGINE_WORKER_TOKEN` must be at least 32 characters, matching Engine V3 configuration validation.
- Local `.dev.vars.example` explicitly selects `development`; committed `wrangler.toml` already explicitly selects `production`.
- Added a regression test covering both missing and unknown values.
- No order-intent payload, Engine API, Supabase schema, rate-limit policy, Cloudflare account configuration, production secret, merge, or deployment behavior was otherwise changed.

**Verification — commit `f05f8376b96ec045ca4d6ed64c1b6ce48633bcb4`:**
- Push CI [47730316439](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730316439): passed.
- Pull-request CI [47730320620](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730320620): passed.
- `npm ci`: 87 packages installed; 88 audited; 0 vulnerabilities.
- TypeScript typecheck: passed.
- Unit tests: **33 passed, 0 failed**.
- Wrangler 4.171.0 dry-run and Durable Object migration validation: passed.

The corrective code is CI-verified on the PR branch. Live Cloudflare Runtime, Engine E2E, merge, and deployment remain unverified/not performed.


### Engine credential contract cross-check (2026-12-07)

A direct read of Engine V3 `main` `src/trustmoney_engine/config.py` confirmed `engine_worker_token: str = Field(min_length=32)`. The Worker runtime validator now enforces the same 32-character minimum. Blank and short-token regression cases are covered.

**Verification — commit `f05f8376b96ec045ca4d6ed64c1b6ce48633bcb4`:**
- Push CI [47730316439](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730316439): passed.
- Pull-request CI [47730320620](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730320620): passed.
- TypeScript typecheck: passed.
- Unit tests: **33 passed, 0 failed**.
- Wrangler 4.171.0 dry-run and Durable Object migration validation: passed.
- Dependency audit in CI: 0 vulnerabilities.

This is PR-branch verification; no live Cloudflare Runtime, Engine E2E, merge, or deployment is claimed.


## Stage 8 code-level hardening — prevent credential forwarding on redirects

- [x] Set `redirect: "manual"` on the credential-bearing Engine POST.
- [x] Reject all Engine 3xx responses without following or exposing `Location`.
- [x] Report an unknown outcome and require any retry to reuse the same request ID.
- [x] Add a regression test asserting one outbound request and no redirect-target request.
- [x] Verify the implementation commit with CI before closing this code-level item.

This is independent of Runflare ingress configuration. It does not replace private-origin or Access enforcement.


### Stage 8 redirect protection verification (2026-12-07)

Implementation commit: `aeb189ec549801eca08567d0f35d3eca1cee09c1`.

- Push CI [47730718756](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730718756): passed.
- PR CI [47730723861](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47730723861): passed.
- Dependency audit: 0 vulnerabilities.
- TypeScript: passed.
- Unit tests: **34 passed, 0 failed**.
- Wrangler dry-run and Durable Object migration validation: passed.

The redirect-protection code-level item is complete. Runflare ingress isolation and Access enforcement remain a separate blocked Stage 8 item; no deployment or merge was performed.


## Stage 8 Worker-side audit follow-up — completed

Latest audit on `operational-security-hardening` added bounded upstream response handling and protection against attacker-triggered JWKS refresh amplification:

- Supabase JWKS response bodies are streamed with a 64 KiB maximum; oversized/malformed/unavailable documents fail closed as `authentication_service_unavailable`.
- Engine response bodies are streamed with a 64 KiB maximum; oversized responses return HTTP 502 `engine_response_too_large_outcome_unknown` with the original request ID and same-ID retry instruction. No automatic retry is introduced.
- Unknown JWT `kid` values remain invalid. A forced JWKS refresh is limited to once per 30 seconds per Worker isolate and configured Supabase project; the cooldown is set before awaiting the request.
- Three regression tests cover unknown-`kid` refresh amplification, oversized JWKS responses, and oversized Engine responses.

Verification on final audit commit `56b171eb7e062f71ad1d62905be9a5666d015d90`:
- Push CI: [47731258668](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47731258668) — passed.
- Pull request CI: [47731261360](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47731261360) — passed.
- TypeScript typecheck, unit tests, Wrangler dry-run bundle, and Durable Object migration validation all passed.

This completes the Worker-code audit follow-up. Runflare Engine-origin ingress isolation/Access enforcement remains an external pre-production gate. No merge, deployment, Cloudflare account configuration, or Engine/Supabase changes were made.


## Cross-cutting CI hardening — completed

- [x] Add mandatory `npm audit --audit-level=high` to the normal GitHub Actions quality workflow.
- [x] Cancel superseded runs within the same PR/branch concurrency group to reduce wasted Actions minutes.
- [x] Bound each quality job to 10 minutes.
- [x] Preserve read-only repository permissions and existing typecheck, unit-test, Wrangler bundle, and Durable Object migration checks.

Verification on `ac5fb5c1b768398f695068675e82d9ad1d5b7a02`:
- Push CI [47731808867](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47731808867): passed.
- Pull-request CI [47731813984](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47731813984): passed.
- Dependency audit, TypeScript, unit tests, and Wrangler/DO validation passed.

Scope: CI workflow only. No Worker runtime, Cloudflare account, Engine, Supabase, merge, or deployment changes.


## 12. وضعیت جدید تکمیل پروژه — تأیید مالک درباره سرور Engine (2026-12-07)

مالک پروژه تأیید کرد که هنوز برای Engine V3 سرور تهیه نشده است، چون کد Engine در حال تکمیل است. بنابراین هر اشاره قبلی به Runflare به‌عنوان مقصد فعال یا مستقرشده باید صرفاً «میزبان احتمالی آینده» تلقی شود؛ هیچ Engine endpoint زنده‌ای برای اتصال Order Worker در اختیار نیست.

### تصمیم اجرایی

- Stage 8 (network ingress): **BLOCKED** تا زمان تهیه و پیکربندی سرور واقعی Engine. هیچ Access header یا تنظیم ingress حدسی به Worker اضافه نمی‌شود.
- Stage 9 (Staging E2E): **BLOCKED** تا زمان آماده‌شدن Engine و محیط Staging. هیچ سفارش آزمایشی به سرویس ناموجود ارسال نمی‌شود.
- Stage 10 (replay-stable idempotency): **ENGINE DEPENDENCY**؛ نیازمند تکمیل و اثبات تغییر Engine و سپس تست same-request replay.
- Stage 11 (live Durable Object runtime): **EXTERNAL RUNTIME GATE**؛ کد و migration در CI بررسی شده‌اند، اما تست واقعی Cloudflare هنوز انجام نشده است.
- Stage 12 (Logpush/monitoring): **CLOUDFLARE ACCOUNT GATE**؛ طراحی/کد Worker به‌تنهایی فعال‌بودن Logpush، retention، مقصد مرکزی یا alert را اثبات نمی‌کند.
- Stage 13 (secrets/configuration): **ENVIRONMENT GATE**؛ مقادیر واقعی باید بعد از مشخص‌شدن staging/production و از secret manager تنظیم شوند؛ هیچ secret در Git یا Chat قرار نمی‌گیرد.
- Stage 14 (final review/merge/deploy): باز می‌ماند و هر Merge/Deploy همچنان به اجازه صریح مالک نیاز دارد.

### کارهای مستقل از Engine که در این مخزن قابل تأییدند

- Stage 1–7 و سخت‌سازی Worker در Stage 8 پیاده‌سازی شده‌اند.
- تست‌های موجود در `tests/worker.test.ts`: **37 test cases**.
- CI مربوط به PR روی head دقیق `4508b15dede77b1b304652dbe15aea47b9283c7f` با موفقیت تمام شده است: [47732586013](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47732586013).
- Push run همان SHA، [47732580530](https://github.com/heydarlouam/trustmoney-order-worker/actions/runs/47732580530)، در آخرین بررسی هنوز `pending` و بدون job تخصیص‌یافته بود؛ این را موفق یا ناموفق اعلام نمی‌کنیم.
- PR #1 و PR #2 همچنان Open/Draft هستند؛ `main` بدون تغییر است؛ هیچ Merge یا Deploy انجام نشده است.

### نقطه ادامه

تا زمانی که Engine server آماده نشده، کار مخزن Order Worker به بازبینی کد/قرارداد، رفع ایرادهای مستقل، تکمیل runbookها و آماده‌سازی تست‌های قابل اجرای Staging محدود می‌شود. موارد وابسته به سرویس واقعی به‌عنوان Blocked باقی می‌مانند و نباید برای بستن ظاهری Roadmap تیک بخورند.
