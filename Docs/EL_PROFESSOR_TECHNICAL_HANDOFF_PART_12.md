# الجزء 12 — المصادقة والأمن (Authentication & Security) (القسم الثاني عشر)

> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخص التنفيذي

- المصادقة كلها في GoTrue مستضاف ذاتياً. التسجيل الذاتي مغلق في GoTrue وفي Kong، والحسابات تُنشأ فقط من دوال Edge تحمل مفتاح الخدمة، أو من GoTrue عند Google. استعادة كلمة المرور والدعوة وتأكيد التسجيل تمر برموز OTP من ست أرقام، مخزّنة بـHMAC، ومحدودة لكل عنوان ولكل IP.
- عزل المستأجرين في PostgreSQL قوي ومُختبر. `get_active_company_id()` يحرس كل جدول أعمال، والمنصّة لا تصل إلى بيانات شركة إلا عبر سياق مدقَّق، وعُدّة RLS تعمل في CI. لم أجد مساراً يقرأ فيه مستخدم شركة بيانات شركة أخرى. هذا «غير مؤكد ضد قاعدة البيانات الحية».
- البنود الخمسة المطلوبة:
  - كلمة المرور المؤقتة: IMPLEMENTED.
  - العلَم `must_change_password`: IMPLEMENTED.
  - إعادة التعيين بيد المدير: IMPLEMENTED.
  - التغيير الإجباري عند أول دخول: PARTIALLY IMPLEMENTED، في الواجهة فقط.
  - منع الوصول قبل التغيير: PARTIALLY IMPLEMENTED، فالـAPI مفتوح والعلَم يمسحه المستخدم بنفسه عن قصد.
- أهم مخاطرة (ISSUE 12-01، P1): `manage-users` يعمل بمفتاح الخدمة ولا يفحص حالة المتصل ولا حالة شركته، والتعطيل لا يحظر حساب GoTrue. فمدير معطَّل أو شركة موقوفة ما زال يدير المستخدمين عبر الـAPI. وإعادة التعيين تعيد تفعيل الحساب المعطَّل (12-03).
- ثغرات متوسطة:
  - لا CSP مع جلسة في `localStorage`.
  - `company-signup` العامة بلا حد معدل، وتحذف تسجيلاً غير مؤكد لعنوان آخر.
  - لا حد أدنى لطول كلمة المرور على الخادم عند الإنشاء.
  - أفعال مدير الشركة على المستخدمين بلا تدقيق.
- لا مفتاح خدمة ولا سر خادم في المصدر. توجد قيمة بشكل JWT في ملف `.env.production` المتتبَّع عمداً، وهي مفتاح anon العام حسب سجل git.
- CLAUDE.md متقادم في موضعين: قاعدة `amr` تقبل passkey، و`extract-receipt` صار مُبوَّباً.


## 0. النطاق والمنهج

يوثّق هذا الجزء المصادقة والأمن في El-Professor كما هما في الشجرة المدقَّقة `staging @ 2018fe6`. القواعد المتّبعة:

- ✅ كل ادعاء مهم مستند إلى `path:line` في `2018fe6`. الملفات التي استشهدتُ بها هنا لم تتغيّر بين `2018fe6` و`9ca6e33`، عدا `supabase/functions/platform-staff/index.ts` و`supabase/functions/_shared/platform-staff-routes.ts` و`tests/rls/matrix.sql` و`CLAUDE.md`، وقد قرأتُها بـ`git show 2018fe6:<path>`.
- ✅ **تحرّكت شجرة العمل أثناء التدقيق** إلى `9ca6e33` (دُمج #446 `e93cbfe` و#447 `fd24da2` و#445 `9ca6e33`). هذه الدمجات غيّرت كتابات المنصّة (توليد الفواتير ورموز الإحالة صارت RPCs مدقَّقة، وأُزيل مسار `/set-role` من `platform-staff`، وأُضيفت رافعة إيقاف سحب Uber). ما يلي يصف `2018fe6`، ويذكر الفرق حيث يمسّ الأمن.
- لا أكرّر ما وثّقه جزءان آخران بالتفصيل، بل أحيل إليهما:
  - **PART_03** (الجداول): §2 أعمدة الاستئجار، §11 جداول `app_private` (حالة OTP والتسجيل والطاقم والتدقيق).
  - **PART_04** (الدوال والسياسات): §2 دوال الاستئجار (`get_active_company_id` و`get_user_company_id`)، §6 هوية المنصّة والقدرات، §8 OTP والتسجيل وGoogle، §12 التخزين، §13 دوال Edge.
  - **PART_01**: ISSUE 01-01 (لا CSP والجلسة في `localStorage`)، 01-06 (الدوال العامة خلف مفتاح anon وحده)، 01-16 (النسخة الاحتياطية الليلية لا تشمل `app_private`).
- لا قيمة سرية في هذا الملف. حيث وُجدت قيمة مكتوبة في الكود أقول «توجد قيمة مكتوبة في `path:line`» فقط.
- قاعدة البيانات الحية والمكدّسات غير قابلة للوصول. كل ما يخص السياسات والصلاحيات مستنتج من سلسلة `supabase/migrations/` ومن `tests/fixtures/schema.sql`، وهو «غير مؤكد ضد قاعدة البيانات الحية».

## 1. مكوّنات المصادقة وإعداداتها

النظام يستعمل **Supabase مستضافاً ذاتياً**، لا مشروعاً سحابياً. المصادقة كلها في GoTrue، والتفويض في PostgreSQL (RLS ودوال SECURITY DEFINER) وفي دوال Edge.

| المكوّن | المصدر | الدور الأمني |
|---|---|---|
| GoTrue (Supabase Auth) | `deploy/docker-compose.yml:169` (الصورة)، `:195` (الـentrypoint) | إصدار الجلسات، كلمات المرور، Google، Passkeys، الرسائل |
| Kong 2.8.1 | `deploy/docker-compose.yml:910`، `deploy/kong.yml` | توجيه `/auth/v1` و`/rest/v1` و`/storage/v1` و`/functions/v1` و`/export/v1`، CORS، `key-auth` على REST، إغلاق مسارات إنشاء الحسابات |
| PostgREST | `deploy/docker-compose.yml:123` | ينفّذ كل `.from()` تحت RLS بأدوار `anon` و`authenticated` و`service_role` |
| موجّه Edge (`main`) | `supabase/functions/main/index.ts` | يتحقق من توقيع الـJWT ويوزّع متغيرات البيئة على كل دالة |
| Caddy (مملوك لمشروع ridy) | `deploy/caddy/elprofessor.caddy` | TLS، ترويسات الأمن، كتابة `X-Client-IP` من عنوان الاتصال |
| nginx (الواجهة) | `deploy/nginx-spa.conf` | تقديم الحزمة الثابتة، `Cache-Control` فقط |

### 1.1 إعدادات GoTrue المهمة أمنياً

| الإعداد | القيمة | الموضع | ملاحظة |
|---|---|---|---|
| `GOTRUE_DISABLE_SIGNUP` | `'true'` (ثابت) | `deploy/docker-compose.yml:217` | لا تسجيل ذاتي عبر GoTrue. يفتحه الـentrypoint فقط إذا كان Google مفعّلاً حرفياً بـ`true` |
| تبديل Google في الـentrypoint | يضبط `GOTRUE_DISABLE_SIGNUP=false` و`GOTRUE_MAILER_AUTOCONFIRM=false` عند `true` فقط، ويخرج برمز 64 لأي قيمة أخرى | `:195` | ✅ يمنع حالة «Google مفعّل والتسجيل مغلق والتأكيد التلقائي مفعّل» |
| `GOTRUE_MAILER_AUTOCONFIRM` | `'true'` | `:281` | يصبح `false` عند تفعيل Google (عبر الـentrypoint) |
| `GOTRUE_JWT_EXP` | `${JWT_EXPIRY:-3600}` | `:207` | رمز الوصول ساعة افتراضياً |
| `GOTRUE_URI_ALLOW_LIST` | `APP_URL/auth/callback` و`/auth/set-password` | `:205` | قائمة إعادة التوجيه مقيّدة |
| `GOTRUE_RATE_LIMIT_HEADER` | `X-Client-IP` | `:244` | الحدود لكل عنوان IP (انظر §7) |
| `GOTRUE_MAILER_URLPATHS_*` | `/auth/v1/verify` | `:304-307` | ✅ يطابق ما يقوله CLAUDE.md |
| إشعارات تغيير كلمة المرور/البريد من GoTrue | افتراضياً `false` | `:350-351` | الإشعار ببريد قديم يرسله الكود نفسه (`sendEmailChangedNotice`، `supabase/functions/_shared/otp.ts:335`) |
| Google | `GOTRUE_EXTERNAL_GOOGLE_*` | `:369-372` | ❓ حالته على الإنتاج يقرّرها `.env` على المضيف، وهو خارج المستودع |
| Passkeys | `GOTRUE_PASSKEY_ENABLED: ${PASSKEY_SIGNIN_ENABLED:-false}` | `:406` | الحد `GOTRUE_RATE_LIMIT_PASSKEY` يغطي `options` فقط، والتعليق `:401-405` يقرّ بأن `authentication/verify` بلا حد ولا captcha |
| الهاتف، المستخدم المجهول، SAML، الربط اليدوي | `'false'` حرفياً | `:418-421` | ✅ |
| `GOTRUE_SECURITY_SB_FORWARDED_FOR_ENABLED` | `'false'` | `:439` | ✅ لو فُعّل لأمكن تزوير عنوان IP وكسر كل الحدود (التعليق `:425-438`) |
| `GOTRUE_CUSTOM_OAUTH_ENABLED` | `'false'` | `:450` | ✅ |
| الحد الأدنى لطول كلمة المرور، MFA، إعادة المصادقة عند تغيير كلمة المرور | **غير مضبوطة** | — | ✅ لا يوجد `GOTRUE_PASSWORD_MIN_LENGTH` ولا `GOTRUE_MFA_*` ولا `GOTRUE_SECURITY_UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION` في الملف. 🔎 تسري قيم GoTrue الافتراضية (حد أدنى قصير، بلا MFA). ❓ القيمة الافتراضية الدقيقة في v2.190.0 لم أتحقق منها |

### 1.2 مسارات GoTrue المغلقة في Kong

✅ `deploy/kong.yml:60-74` يعرّف خدمة `auth-v1-closed` تردّ **403** على `/auth/v1/signup` و`/auth/v1/otp` و`/auth/v1/magiclink`، عبر `request-termination`، وعنوانها المنبعي منفذ مغلق `http://127.0.0.1:1/` حتى يفشل المسار بـ502 لو ضاع الـplugin. التعليق `:44-55` يذكر أن Kong يطبّع المسار قبل المطابقة، فتصل إليها الصيغ المشفّرة أيضاً. بقية `/auth/v1/` مفتوحة (`:79-84`) لأن تسجيل الدخول والتجديد والاستعادة وردّ Google يجب أن تعمل بلا جلسة.

الحالة: **IMPLEMENTED**.

## 2. إنشاء المستخدمين (User Creation)

✅ لا يُنشأ أي حساب عبر `/auth/v1/signup` (مغلق في Kong وفي GoTrue، §1). كل الحسابات تُنشأ بالـadmin API لـGoTrue من دوال Edge تحمل مفتاح الخدمة، أو بواسطة GoTrue نفسه في حالة Google. لا يوجد trigger يكتب `user_profiles` عند إنشاء الحساب: `handle_new_user()` معرّفة ولا يستدعيها شيء (PART_04 §8.4، ISSUE 04-11)، فكل مسار يكتب الملف الشخصي بنفسه.

| المسار | الدالة والموضع | من يستطيع | كلمة المرور | ما يُكتب | الحالة |
|---|---|---|---|---|---|
| تسجيل شركة بكلمة مرور | `supabase/functions/company-signup/index.ts:80-139` (دالة **عامة**، `PUBLIC_FUNCTIONS`، `supabase/functions/main/index.ts:81`) | أي شخص يحمل مفتاح anon (المضمَّن في الحزمة) | يختارها المسجِّل، **8 أحرف على الأقل** (`:96-98`) | `createUser(email_confirm:false)` `:114-119`، ثم `signup_create_company` (الشركة + ملف مالك `pending_invite` + صف `app_private.pending_signups`) `:129-131`، ثم رمز `signup_verify` `:133` | IMPLEMENTED |
| إكمال التسجيل | `supabase/functions/otp-verify/index.ts:119-126` و`:138-141` | من يملك الرمز | — | تأكيد البريد بالـadmin API، ثم `signup_complete` (تفعيل المالك واسترداد رمز الخصم)، ثم جلسة | IMPLEMENTED |
| تسجيل عبر Google | `oauth-account` (ليست عامة) و`oauth_signup_create_company` (PART_04 §8.3) | حساب Google أنشأه GoTrue | بلا كلمة مرور | trigger `mark_pending_oauth_signup` يسجّل الحساب، ثم الشركة والمالك `active` عبر `app_private.signup_insert_company` | IMPLEMENTED (التفعيل يقرّره `.env` على المضيف) |
| موظف تضيفه الشركة | `supabase/functions/manage-users/index.ts:316-448` (المسار `create`) | مدير الشركة، أو حساب منصّة داخل جلسة دعم على تلك الشركة | مؤقتة يختارها المدير، أو `crypto.randomUUID()` مع دعوة (`:338-341`) | `createUser(email_confirm:true)` `:350-355`، ملف `active` أو `pending_invite` `:370-381`، ثم رمز `invite_activate` `:406-411` | IMPLEMENTED |
| عضو فريق المنصّة | `git show 2018fe6:supabase/functions/platform-staff/index.ts` السطور `179-300` (المسار `invite`) | قدرة `staff.manage` (المالك فقط) | `crypto.randomUUID()` لا يعرفها أحد (`:202-207`) | ملف `pending_invite` بلا شركة ودور `viewer`، ثم `platform_staff_add` بتوكن المتصل، ثم رمز `invite_activate`؛ أي فشل يحذف الحساب المُنشأ (`:225`) | IMPLEMENTED |

ملاحظات:

- ✅ `company-signup` تستدعي `signup_discard_unverified(p_email)` قبل `createUser` (`company-signup/index.ts:110-111`). معنى ذلك أن من يرسل طلب تسجيل لعنوان شخص آخر يحذف تسجيله الجاري غير المؤكد. الضرر محدود (يعيد الشخص التسجيل) لكنه مسار إزعاج متاح لأي حامل لمفتاح anon. 🔎
- ✅ إنشاء الحساب والشركة في `company-signup` **غير محدود المعدل**: الحد الوحيد هو حد إصدار رمز OTP (`otp_issue`)، ويأتي **بعد** `createUser` و`signup_create_company` (`:114-133`). فطلبات متكررة بعناوين مختلفة تنشئ حسابات وشركات غير مؤكدة حتى يحذفها التنظيف اليومي `purge_unverified_signups` (`deploy/otp-housekeeping.sh`، PART_03 §11.2). تعليق الموجّه يقرّ بأن الدوال العامة بلا حد معدل (`supabase/functions/main/index.ts:60-80`). 🔎 مسار إغراق بقاعدة البيانات وبحصة البريد.
- ✅ `manage-users` تأخذ `role` من جسم الطلب دون قائمة مسموح بها (`manage-users/index.ts:370-381`)، والسطر المهم هو `role_id` الذي يحسبه `roleIdFor()` (`:206`). الاسم النصي `role` في `user_profiles` يُعاد كتابته من `roles.name` بالـtrigger `sync_user_profile_role` (PART_04 §8.4)، فـ🔎 أثر القيمة الحرّة محدود بما يقرؤه ذلك الـtrigger. ✅ `roleIdFor()` (`manage-users/index.ts:212-222`) يبحث عن دور الشركة ثم دور النظام بالاسم، ويعيد NULL لاسم غير معروف دون رفض، فيُكتب الملف بـ`role_id` فارغ ونص `role` كما أُرسل. 🔎 لا تصعيد فوق مستوى المتصل، لأن النص الوحيد الذي يقرؤه `is_company_admin()` كسلطة هو `admin`، والمدير يملك إنشاء مدير أصلاً؛ لكنه ملف بدور غير متسق.

## 3. تسجيل الدخول والخروج واستعادة كلمة المرور ورموز OTP

### 3.1 تسجيل الدخول

| الطريقة | الموضع | ما يحدث بعدها |
|---|---|---|
| بريد وكلمة مرور (`/login`) | `src/contexts/AuthContext.tsx:652-690`، `signInWithPassword` في `:661` | يسجّل اختيار «Angemeldet bleiben» (`:668`)، ثم `checkProfileAccess()` (`:669`)؛ أي سبب حجب غير «بانتظار الموافقة/مرفوضة» يُخرج الجلسة فوراً (`:675-683`) |
| Google | `src/lib/googleSignIn.ts:241` (`signInWithOAuth`)، والتسوية في `AuthContext.tsx:585-640` | `oauth-account` (`reconcile`) يقرر المسار، و`googleSignInRefusal()` (`src/lib/adminGate.ts`) يُخرج حساب المنصّة (`AuthContext.tsx:624-625`) |
| Passkey | `src/lib/passkeyFlows.ts:104-140` | لا ينشئ حساباً (تعليق الإعداد `deploy/docker-compose.yml:379-388`)؛ يسري عليه حكم الجلسة كما في كلمة المرور |

🔎 الحجب بعد تسجيل الدخول **في المتصفح**: GoTrue يصدر الرموز قبل أن يسأل `checkProfileAccess()` عن الحالة، ثم يُنهي الـSPA الجلسة. من يستدعي `POST /auth/v1/token` مباشرة يحتفظ برمز صالح لحساب «معطَّل» في `user_profiles.status`، لأن التعطيل في المنتج لا يحظر الحساب في GoTrue (§4.4). الحاجز الحقيقي في القاعدة: `get_active_company_id()` يعيد NULL لحساب حالته `inactive` أو `suspended` أو `deactivated` (PART_04 §2)، فلا يقرأ جداول الأعمال ولا يكتبها. ✅ أما `checkProfileAccess()` نفسه فـ**يفشل مفتوحاً** عند الخطأ (`AuthContext.tsx:466-468`)، ويعوّضه أن `loadUserProfileOnce` يضبط `userBlockReason` في كل تحميل (`:357-359`).

### 3.2 تسجيل الخروج

✅ `signOutWithScope('global' | 'local')` (`AuthContext.tsx:701-757`):

- زر «Abmelden» وكل خروج تطلبه شاشة: `global`، أي إبطال كل جلسات الحساب (`:757`).
- خروج تفرضه قاعدة الجلسة (خمول أو انتهاء 30 يوماً): `local`، لهذا المتصفح فقط (`:765`).
- إن رفضت الشبكة طلب `/logout` يُحذف التخزين المحلي يدوياً (`AUTH_STORAGE_KEY = 'receipt-app-auth'`، `src/lib/supabase.ts:68`، والمعالجة `AuthContext.tsx:718-746`).

### 3.3 استعادة كلمة المرور (Passwort vergessen)

✅ المسار لا يستعمل رابط GoTrue ولا `resetPasswordForEmail` (لا يوجد في `src/`). التسلسل:

1. `ForgotPasswordPage` يطلب رمز `password_reset` (`src/pages/ForgotPasswordPage.tsx:51`) من الدالة العامة `otp-request`.
2. `otp-request` تردّ على الأغراض العامة الثلاثة (`signup_verify` و`password_reset` و`invite_activate`، `supabase/functions/_shared/otp-core.ts:34-35`) بالجواب نفسه أياً كانت حالة الحساب، ولا تجيب قبل `PUBLIC_RESPONSE_FLOOR_MS = 1500` (`otp-core.ts:83`)، فلا تكشف وجود العنوان.
3. `otp-verify` تتحقق من الرمز وتصدر جلسة (`supabase/functions/otp-verify/index.ts:98-104`) عبر `issueSession()` (`supabase/functions/_shared/otp.ts:267-300`)، وهي المستدعي الوحيد لـ`generateLink` وتتحقق من أن المعرّف المحلول هو المستخدم نفسه (`:276-280`).
4. الشاشة `SetPasswordPage` تستدعي `supabase.auth.updateUser({ password })` وتصفّر `must_change_password` (`src/pages/SetPasswordPage.tsx:150-175`).

🔎 مسار GoTrue الأصلي `/auth/v1/recover` ما زال مفتوحاً في Kong (`deploy/kong.yml:79-84`)، ويرسل قالب `recovery` الخاص بـGoTrue. يحدّه `GOTRUE_RATE_LIMIT_EMAIL_SENT` وعنوان IP (§7). لا يضرّ لكنه طريق ثانٍ غير مستعمل في الواجهة.

### 3.4 رموز OTP

| البند | القيمة | الموضع |
|---|---|---|
| التخزين | `HMAC-SHA256(OTP_PEPPER, challenge:code)` فقط، لا الرمز | PART_04 §8.1، `app_private.otp_challenges` (`supabase/migrations/20260915100000_otp_schema.sql:55`) |
| الصلاحية | 10 دقائق | `supabase/migrations/20260916130010_platform_staff_rpcs.sql:222` (آخر تعريف لـ`otp_issue`) |
| التهدئة | 60 ثانية | `:223` |
| الحد لكل عنوان | 5 في الساعة | `:224` |
| الحد لكل IP | 20 في الساعة | `:225` |
| المحاولات | 5، تُعدّ **قبل** المقارنة | `supabase/migrations/20260915100100_otp_rpcs.sql:360` |
| أقصى عمر لإثبات كلمة المرور قبل `email_change` | 600 ثانية | `supabase/functions/_shared/otp-core.ts:53`، يُفرض في `supabase/functions/otp-request/index.ts:104-105` |
| حجم الجسم وطول البريد | 4096 بايت، 254 حرفاً | `otp-core.ts:43-44` |

✅ الأغراض الموثَّقة (`email_change` و`platform_login`) تتحقق من الرمز داخل الدالة: `verifyAuthenticatedCaller` (`supabase/functions/_shared/otp.ts:314-331`) يسأل GoTrue (`auth.getUser`) فيثبت أن الجلسة ما زالت قائمة. ✅ تغيير بريد حساب المنصّة لا يمر برمز، بل بإثبات كلمة مرور حديث فقط (`supabase/functions/platform-staff/email-change.ts:130-131`، `supabase/functions/_shared/platform-email-change.ts:96-99`)، كما يقول CLAUDE.md.

الحالة: **IMPLEMENTED**.

## 4. كلمة المرور المؤقتة وتغيير كلمة المرور الإجباري وإعادة التعيين بيد المدير

هذا القسم يجيب على البنود الخمسة التي طلب الموجز التحقق منها بالتحديد.

### 4.1 الخلاصة

| البند | الحالة | الدليل |
|---|---|---|
| **Temporäres Passwort** (كلمة مرور مؤقتة يختارها المدير) | **IMPLEMENTED** | الواجهة: خيار «كلمة مرور مؤقتة» في `src/components/UserManagement.tsx:209-236`، وتشترط 8 أحرف (`:129-131`). الخادم: `use_temp_password` في `supabase/functions/manage-users/index.ts:338-341` |
| **`must_change_password`** (العلَم) | **IMPLEMENTED** كعلَم في `user_profiles` | يُضبط `true` عند الإنشاء بكلمة مؤقتة (`manage-users/index.ts:370-381`) وعند الإعادة بيد المدير (`:589-592`)؛ يُقرأ في `src/contexts/AuthContext.tsx:334` ويُكشف كـ`mustChangePassword` (`:779`)؛ شارة في قائمة المستخدمين (`UserManagement.tsx:812-813`) |
| **Forced Password Change on First Login** | **PARTIALLY IMPLEMENTED** (الواجهة فقط) | `MustChangePasswordGuard` في `src/App.tsx:179-188` يحوّل كل مسار إلى `/set-new-password` (`PASSWORD_CHANGE_ALLOWED_PATHS`، `:177`)، ويلفّ الموجّه المصادَق عليه في `:677-681` |
| **Password Reset by Admin** | **IMPLEMENTED** | المسار `reset-password` في `manage-users/index.ts:571-596`: 8 أحرف على الأقل (`:575-577`)، `auth.admin.updateUserById` (`:583-586`)، ثم `must_change_password: true` و`status: 'active'` (`:589-592`)؛ صف تدقيق لا يحمل كلمة المرور (`:580`) |
| **Restriction of App Access Before Password Change** | **PARTIALLY IMPLEMENTED** (الواجهة فقط، الـAPI مفتوح) | لا يوجد أي شرط على `must_change_password` في سياسة أو دالة أو دالة Edge (§4.3) |

### 4.2 كيف يعمل المسار

1. المدير يضيف موظفاً ويختار كلمة مرور مؤقتة. `manage-users` ينشئ الحساب مؤكَّداً (`email_confirm: true`)، والملف `active`، و`must_change_password = true`.
2. الموظف يسجّل الدخول بكلمة المرور المؤقتة. `loadUserProfileOnce` يقرأ العلَم، و`MustChangePasswordGuard` يحوّله إلى `/set-new-password`.
3. `SetPasswordPage` يستدعي `supabase.auth.updateUser({ password })` ثم يحدّث الملف إلى `must_change_password: false` مع `.select('user_id')` ليتأكد من أن صفاً تغيّر (`src/pages/SetPasswordPage.tsx:150-175`). تغيير كلمة المرور من «Mein Konto» يصفّر العلَم أيضاً (`src/pages/AccountPage.tsx:281-283`).

### 4.3 لماذا القيد في الواجهة فقط

- ✅ سياسة `user_profiles_update` تسمح للمستخدم بتعديل صفّه: `USING/WITH CHECK (user_id = auth.uid() OR …)` (`supabase/migrations/20260921110000_platform_shell_writes_need_support_session.sql:161-173`).
- ✅ حارس الامتيازات `enforce_user_profile_privilege_guard()` (آخر تعريف: `supabase/migrations/20260919130000_platform_amr_check.sql:524-656`) يحمي `user_id` و`company_id` و`is_super_admin` و`role`/`role_id` و`status`، **ولا يذكر `must_change_password`**.
- ✅ القرار مقصود ومكتوب: `supabase/migrations/20260917130000_unified_tenant_policies.sql:191-193` يقول إن العلَم «تذكير صحي لا حدّ تفويض» وإن المستخدم يستطيع مسحه بنفسه، ويحيل إلى `supabase/migrations/20260908110000_restrict_user_profile_writes_to_admins.sql:22,43`.
- 🔎 النتيجة: مستخدم بكلمة مرور مؤقتة يملك من أول دخول كل صلاحياته عبر PostgREST ودوال Edge، ويستطيع أن يرسل `PATCH user_profiles?user_id=eq.<نفسه>` بـ`must_change_password=false` فيتجاوز الشاشة دون تغيير كلمة المرور. كلمة المرور المؤقتة يعرفها المدير، فهي تبقى صالحة إلى أن يغيّرها المستخدم.
- هذا يطابق ما وصفه `Docs/audit/FINDINGS.md` في البند 36، ولم يُغلق إلا شقّه الخاص بـ`status` (§16).

💡 إن أراد المالك أن يكون التغيير الإجباري حدّاً أمنياً فعلاً، فالمكان الطبيعي هو `get_active_company_id()` (حساب عليه العلَم لا يقرأ جداول الأعمال) مع منع المستخدم من مسح العلَم بنفسه إلا عبر مسار يغيّر كلمة المرور. هذا قرار منتج لا إصلاح تقني صغير، لأن القرار الحالي مكتوب ومقصود.

### 4.4 ثغرات في `manage-users` تمسّ إعادة التعيين والتعطيل

- ✅ **كلمة المرور المؤقتة بلا حد أدنى على الخادم عند الإنشاء والتعديل.** فرعا التعبير في `manage-users/index.ts:339-341` متطابقان (`body.password || crypto.randomUUID()`)، ولا فحص طول؛ الحد الوحيد 8 أحرف في الواجهة (`UserManagement.tsx:130`). مسار `update` يمرّر `password` إلى `updateUserById` دون فحص أيضاً (`:466-471`). 🔎 يسري حدّ GoTrue الافتراضي وحده لمن يستدعي الدالة مباشرة.
- ✅ **إعادة التعيين تعيد تفعيل حساب معطَّل.** `reset-password` يكتب `status: 'active'` دون شرط (`:589-592`). مدير يعيد كلمة مرور موظف عطّله سابقاً (أو عطّله مدير آخر) يعيده فاعلاً، دون أثر في واجهة التعطيل.
- ✅ **التعطيل لا يحظر الحساب في GoTrue.** `activate-deactivate` يغيّر `user_profiles.status` فقط (`:500-518`)، ولا يوجد `ban_duration` في أي مكان في `src/` أو `supabase/functions/` (المرجعان الوحيدان لـ`banned_until` يقرآنه فقط: `supabase/functions/_shared/activation-code-delivery.ts:122`، `notification-delivery.ts:370`). الحساب المعطَّل يحصل على رموز جديدة من `/auth/v1/token`، والقاعدة تحجبه عن جداول الأعمال فقط.
- ✅ **`manage-users` لا يسأل عن حالة المتصل ولا عن حالة شركته.** يقرأ `role` و`company_id` فقط (`manage-users/index.ts:97-101`)، و`resolveManageUsersScope()` يقرّر بهما (`supabase/functions/_shared/manage-users-routes.ts:91-108`). كل الكتابات بعدها بمفتاح الخدمة، فلا يصل إليها `get_active_company_id()` ولا حارس الملف الشخصي (الحارس يتجاهل الخدمة عمداً، `20260919130000_platform_amr_check.sql:524-656`). 🔎 النتيجة: مدير شركة عُطّل حسابه، أو مدير شركة موقوفة أو غير مشترِكة، ما زال يستطيع بتوكن من GoTrue أن ينشئ مستخدمين ويعيد كلمات مرورهم ويحذفهم ويغيّر أدوارهم في شركته عبر الـAPI. هذا أضعف من القاعدة نفسها، التي ترفض المدير المحجوب في الحارس (`c_blocked`). لا تسرّب بين الشركات هنا، لأن النطاق ما زال شركة المتصل.

💡 فحص حالة المتصل وحالة شركته في `resolveManageUsersScope()` بالقاعدة نفسها التي يطبّقها `get_active_company_id()`، وحظر الحساب في GoTrue عند التعطيل، يغلقان المسارين معاً.

## 5. Google وPasskeys

### 5.1 Google

- ✅ الزر لا يظهر إلا إذا أعلن `GET /auth/v1/settings` أن المزوّد مفعّل؛ أي فشل يُقرأ «مطفأ» (`src/lib/authProviderSettings.ts:47,65`).
- ✅ الطلب `signInWithOAuth` في `src/lib/googleSignIn.ts:241`. التسوية تمر مرة واحدة عبر `oauth-account` (`reconcile`)، ودالتها ليست عامة وتأخذ معرّف المستخدم من الرمز لا من الجسم (`supabase/functions/oauth-account/index.ts:53-58`، PART_04 §8.3).
- ✅ **طاقم المنصّة لا يدخل بـGoogle**، وعلى طبقتين:
  - في المتصفح: `googleSignInRefusal()` (`src/lib/adminGate.ts:301`) تُنهي الجلسة وتُظهر السبب (`src/contexts/AuthContext.tsx:593-625`).
  - في القاعدة: `app_private.session_amr_permits_platform()` ترفض أي `amr` يحمل `oauth` (§8)، فجلسة Google لا تملك أي قدرة منصّة حتى لو تجاوزت المتصفح.
- 🔎 فتح التسجيل في GoTrue عند تفعيل Google يفتح `/signup` و`/otp` و`/magiclink` في GoTrue، وتغلقها Kong (§1.2). ثقة المنتج في Google قائمة على هذه الطبقة في Kong.

الحالة: **IMPLEMENTED**. التفعيل الفعلي على كل مكدّس يقرّره `.env` على المضيف، وهو ❓ غير قابل للتحقق من المستودع.

### 5.2 Passkeys

- ✅ الطقوس الثلاث (تسجيل، دخول، حذف) في `src/lib/passkeyFlows.ts` فوق `src/lib/passkeyClient.ts`، وتظهر فقط حين يعلن GoTrue `passkeys_enabled` (`src/lib/authProviderSettings.ts:26-43`).
- ✅ الإعداد مطفأ افتراضياً (`deploy/docker-compose.yml:406`)، ولا ينشئ حسابات (التعليق `:379-388`).
- ✅ منذ `supabase/migrations/20261027140000_platform_amr_admits_passkey.sql:121` تُعامَل الـpasskey كإثبات مكافئ لكلمة المرور لقدرات المنصّة (`c_permitted = ['password', 'passkey']`).
- 🔎 مسار التحقق `/auth/v1/passkeys/authentication/verify` بلا حد معدل ولا captcha في GoTrue، كما يقرّ تعليق الإعداد (`deploy/docker-compose.yml:401-405`). التخمين هنا غير عملي لأن التحقق توقيع تشفيري، فالخطر أداء لا اختراق.

الحالة: **IMPLEMENTED** (مشروط بالتبديل). ❓ حالته الفعلية على الإنتاج غير قابلة للتحقق من هنا.

## 6. التعامل مع الجلسة (Session Handling)

### 6.1 تخزين الجلسة

- ✅ `supabase-js` بـ`persistSession: true` و`autoRefreshToken: true` و`detectSessionInUrl: true`، ومفتاح التخزين `receipt-app-auth` في `localStorage` (`src/lib/supabase.ts:68-79`). رمز الوصول ورمز التجديد مقروءان لأي JavaScript يعمل في الصفحة، وغياب CSP (§13) يجعل أي XSS كافياً لسرقتهما (PART_01، ISSUE 01-01).
- ✅ `authRedirect` يقرأ `type` و`error` من الرابط **قبل** إنشاء العميل (`src/lib/supabase.ts:21-32`)، لأن `supabase-js` يمسح الـhash عند إنشاء الجلسة. هذا يعالج البند 37 من `FINDINGS.md`.
- ✅ لا يوجد `flowType: 'pkce'` في `src/`، فتدفّق OAuth هو الضمني الافتراضي في `supabase-js` (`package.json:38`، `^2.57.4`). 🔎 الرموز تصل في hash الرابط.
- ✅ رمز الوصول ساعة (`GOTRUE_JWT_EXP`، `deploy/docker-compose.yml:207`). ✅ لا يوجد أي `GOTRUE_SESSIONS_*` في الإعداد، فـ🔎 رموز التجديد لا تنتهي على الخادم ما لم تُبطَل، وقاعدة الـ30 يوماً قاعدة متصفح فقط، كما يقول CLAUDE.md.

### 6.2 قاعدة الجلسة في المتصفح

| الثابت | القيمة | الموضع |
|---|---|---|
| `SESSION_IDLE_TIMEOUT_MS` | 60 دقيقة | `src/lib/sessionPolicy.ts:33` |
| `REMEMBER_ME_MS` | 30 يوماً | `:36` |
| `FRESH_SIGN_IN_MS` | 5 دقائق | `:44` |
| `ACTIVITY_WRITE_THROTTLE_MS` | 30 ثانية | `:47` |
| `MAX_CHECK_INTERVAL_MS` / `MIN_CHECK_INTERVAL_MS` | ساعة / ثانية | `:58-61` |
| مفاتيح التخزين | `lastActivity` و`el-professor.remember-until` | `:64,71` |

- ✅ القرار دالة صافية واحدة `decideSession()` (`sessionPolicy.ts:122-132`)، والمؤقّت والتخزين في `src/lib/sessionWatch.ts:67` (`createSessionWatch`). أحداث النشاط في `sessionWatch.ts:40`.
- ✅ قيمة «تذكّرني» مربوطة بالمستخدم وبـ`session_id` من رمز الوصول (`sessionIdOf`، `sessionWatch.ts:166`؛ `readRememberUntil`، `:216`؛ `recordRememberChoice`، `:233-243`)، وأي قيمة أبعد من `now + 30 يوماً` تُتجاهل (`sessionPolicy.ts:109`).
- ✅ الخروج بسبب القاعدة `local` (§3.2).
- 🔎 القاعدة حماية متصفح فقط: لا تُبطل الجلسة على الخادم إلا عبر `signOut`، ومن يملك رمز التجديد يتجاوزها. CLAUDE.md يقول ذلك صراحة ("Not a credential, and no server change").

الحالة: **IMPLEMENTED**.

## 7. حدود المعدل (Rate Limits)

| الطبقة | ما يُحدّ | القيمة | الموضع |
|---|---|---|---|
| Caddy | يكتب `X-Client-IP` من عنوان الاتصال على كل مضيف API، ويستبدل ما يرسله العميل | — | `deploy/caddy/elprofessor.caddy:30,55,128` |
| GoTrue | `/token` (كلمة المرور **والتجديد معاً**) | 60 / 5 دقائق لكل IP | `deploy/docker-compose.yml:244-245` |
| GoTrue | `/verify` | 30 | `:246` |
| GoTrue | OTP الخاص بـGoTrue | 30 | `:247` |
| GoTrue | رسائل البريد | 60 في الساعة | `:248` |
| GoTrue | خيارات Passkey | 30 | `:412` |
| القاعدة | رموز OTP للمنتج | 60 ث تهدئة، 5/عنوان/ساعة، 20/IP/ساعة، 5 محاولات | §3.4 |
| القاعدة | صفوف `denied` في سجل التدقيق | 30 في الدقيقة لكل فاعل | CLAUDE.md؛ PART_04 §6 |
| القاعدة | تدقيق Edge | 120 في الدقيقة | `platform_audit_record`، PART_04 §6 |
| القاعدة | الإعدادات | 120 في الدقيقة | `app_private.platform_settings_rate_limited` |
| خدمة Excel | لكل مستخدم، في الذاكرة | — | ISSUE 04-19 |

🔎 ما ليس محدوداً:

- **لا حد لكل حساب** ولا قفل حساب في أي مكان. الحد لكل IP، فالتخمين الموزَّع عبر عناوين متعددة لا يُوقف.
- لأن ميزانية `/token` مشتركة بين الدخول والتجديد، فمخمِّن خلف NAT مشترك يستطيع أن يكسر تجديد رموز المستخدمين الحقيقيين خلف العنوان نفسه (CLAUDE.md يذكر ذلك).
- الدوال العامة `company-signup` (§2) و`validate-discount-code` (ISSUE 04-03) و`partner-intake` (ISSUE 04-16) بلا حد في الموجّه.

## 8. قاعدة `amr` لقدرات المنصّة

- ✅ `app_private.session_amr_permits_platform()`: أول تعريف في `supabase/migrations/20260919130000_platform_amr_check.sql:332-382` بـ`c_permitted = ['password']` و`c_refused = ['oauth', 'sso/saml', 'anonymous']` (`:341,346`)، ثم أُعيد تعريفها في `supabase/migrations/20261027140000_platform_amr_admits_passkey.sql:109-160` بإضافة `passkey` (`:121`).
- ✅ تُطبَّق داخل `app_private.platform_staff_role_of(user_id)`، فكل مسار منصّة (`platform_can`، `platform_whoami`، الـRPCs، حارس الملف) يرفض معاً جلسة لم تُنشأ بكلمة مرور أو passkey. القائمة قائمة سماح، والـ`amr` المفقود أو المشوَّه يعطي `false`، لا NULL ولا خطأ (`:379-382`).
- ✅ سجل التدقيق يسجّل دور **الحساب** عبر `platform_staff_role_of_account()` حتى في الجلسة المرفوضة (`20260919130000_platform_amr_check.sql:394-400`).
- 🔎 الثمن المقصود: جلسة بعد رمز OTP تحمل `otp` في الـ`amr`، فلا تملك أي قدرة؛ لذلك يُخرج `SetPasswordPage` حساب المنصّة بعد إعادة تعيين كلمة المرور ويرسله إلى `/login` (`src/pages/SetPasswordPage.tsx:30-70`، `:180+`).
- ✅ **تعارض مع CLAUDE.md:** CLAUDE.md (`git show 2018fe6:CLAUDE.md` السطر 325) يقول إن الـ`amr` «must name `password`»، والكود منذ `20261027140000` يقبل `passkey` أيضاً. الكود هو المرجع.
- اختبار العُدّة: `tests/rls/platform-amr.sql`.

الحالة: **IMPLEMENTED**.

## 9. طبقات التفويض

التفاصيل الكاملة لدوال الاستئجار والسياسات في PART_04 (§2 و§3 و§6)، وللأعمدة في PART_03. هذا القسم يرتّب الطبقات ويحدّد أيها حدّ أمني وأيها عرض فقط.

### 9.1 حماية المسارات في الواجهة (Route Protection) — ليست حدّاً أمنياً

✅ `src/App.tsx` هو خريطة «من يرى ماذا» في المتصفح. السلسلة بالترتيب:

| # | البوابة | الموضع |
|---|---|---|
| 1 | `authLoading` → مؤشّر تحميل | `src/App.tsx:533` |
| 2 | لا مستخدم → المسارات العامة فقط | `:545` |
| 3 | `userBlockReason` → `AccountBlockedPage` | `:589-590` |
| 4 | حساب Google بلا شركة → `CompleteRegistrationPage` | `:598` |
| 5 | شركة `pending` / `rejected` / موقوفة → صفحة كاملة بلا موجّه | `:603-644` |
| 6 | `MustChangePasswordGuard` | `:179-188`، يلفّ في `:677-681` |
| 7 | `SubscriptionGuard` → `/abo-aktivieren` | `:196-212` |
| 8 | `PlanGate` / `ModuleGate` لكل مسار | `:115`، `:708-743` |
| 9 | المسارات الإدارية تُسجَّل فقط إن كان الدور مديراً أو حساب منصّة | `CompanyAdminRoute` `:320-327`، `:749-750`، `isSuperAdmin &&` `:776` |

🔎 كل هذه البوابات تُبنى من بيانات يقرؤها المتصفح ويستطيع المستخدم تعديلها في ذاكرته. هي لتجربة الاستخدام. الحدّ الفعلي في القاعدة (§9.3) وفي دوال Edge (§11). ✅ لا أعرف موضعاً تكون فيه بوابة الواجهة **الحاجز الوحيد**، عدا اثنين:

- تغيير كلمة المرور الإجباري (§4.3)، وهو مقصود.
- قيود الوحدات (ModuleGate): القراءة تبقى مفتوحة بقرار مكتوب (ذاكرة المشروع «Module reads stay open»)، والكتابة مغلقة في القاعدة. انظر PART_04.

### 9.2 الأدوار وصلاحيات المدير (Role Management, Admin Permissions)

- ✅ أدوار النظام أربعة: `admin` و`supervisor` و`editor` و`viewer` (`tests/rls/roles-seed.sql`)، ولكل دور صفوف `role_permissions` لكل صفحة (`can_view` و`can_edit`). منذ `20260923120000` تستطيع الشركة إنشاء أدوار باسمها، لكن ليس باسم دور نظام (`app_private.enforce_company_role_shape`). التفاصيل في PART_04 §3.
- ✅ **السلطة في القاعدة نصّية جزئياً**: `is_company_admin()` تقرأ `user_profiles.role = 'admin'`، والنص يُنسخ من `roles.name` بالـtrigger. لذلك منع تسمية دور شركة `admin` حدّ امتياز لا قاعدة تسمية (CLAUDE.md، و`tests/rls/company-roles.sql` القسم 2f).
- ✅ في المتصفح `isAdmin = profile?.role === 'admin'` (`src/contexts/AuthContext.tsx:780`)، و`can(page, action)` (`:800-805`) يقرأ مصفوفة الأدوار ويعطي حساب المنصّة `true` دائماً (`:801`). التعليق `:782-798` يقرّ بأن القاعدة لا توافق على ذلك منذ `20260917130000`، وأن ذلك لا يضر لأن حساب المنصّة بلا شركة.
- ✅ الكتابات التي يحجبها `USING` تنجح بصفر صفوف وبـ200 من PostgREST؛ لذلك تمر عبر `deleteChecked` / `updateChecked` (`src/lib/writeOutcome.ts`). هذا أمن صحيح في القاعدة وتقرير صحيح في الواجهة.

### 9.3 عضوية الشركة وعزل المستأجرين (Company Membership, Tenant Isolation)

✅ في القاعدة دالتان، واختيار السياسة بينهما هو التصميم كله (PART_04 §2):

- `get_user_company_id()`: عضوية المتصل كيفما كانت حالتها. تحكم «غلاف الحساب» (`companies` و`company_settings` و`user_profiles` و`roles` و`role_permissions` والاشتراك والفواتير)، حتى تقرأ الشركة الموقوفة صفحة الإيقاف.
- `get_active_company_id()`: الشركة التي يحق للمتصل لمس بيانات أعمالها، أو NULL. تشترط حالة الحساب، وموافقة الشركة، و`status = 'active'`، واشتراكاً حيّاً.

✅ شكل السياسة الواحد على كل جدول أعمال: SELECT بـ`company_id = (SELECT get_active_company_id()) OR (SELECT platform_reads_company_data())`، والكتابة بالشرط نفسه في `USING` و`WITH CHECK` مع بوابة الصفحة (`current_role_permits`) أو `is_company_admin()`. تكرار الشرط في `WITH CHECK` هو ما يمنع نقل صف إلى شركة أخرى. `platform_reads_company_data()` و`platform_writes_company_data()` كلاهما `SELECT false` منذ `20260917140000`، فحساب المنصّة لا يصل إلى بيانات شركة إلا داخل سياق مفتوح مسجَّل، أو عبر نماذج القراءة المدقَّقة.

✅ `fahrtenbuch_trips` بلا سياسة UPDATE أصلاً (`supabase/migrations/20260908113000_*.sql:49`)، وكل تعديل يمر عبر RPC.

🔎 تقييمي: عزل المستأجرين في القاعدة **قوي ومُختبر** (§15). نقاط الضعف المعروفة ليست في السياسات بل في المسارات التي تعمل بمفتاح الخدمة وتقرّر الشركة بنفسها:

- `manage-users` (§4.4): يحصر الهدف في شركة المتصل بشكل صحيح (`decideAccountTarget`، `supabase/functions/_shared/manage-users-routes.ts:151`؛ `decideCreateCompany` `:174-184`)، لكنه لا يسأل عن حالة المتصل.
- الدوال التي تعمل بمفتاح الخدمة دون فحص المتصل: `validate-discount-code` (ISSUE 04-03).

❓ لم أجد مساراً يقرأ فيه مستخدم شركة بيانات شركة أخرى، لكن الحكم «غير مؤكد ضد قاعدة البيانات الحية»، لأن المصفوفة تُبنى من لقطة `--schema-only` ومن السلسلة.

### 9.4 هوية المنصّة

✅ حقوق المنصّة في `app_private.platform_staff` (أدوار `owner` و`support` و`billing` و`read_only`)، و`user_profiles.is_super_admin` لا يمنح شيئاً، ويُبقيه trigger متزامناً. القدرات في `app_private.platform_capability_matrix()`، والسؤال `platform_can(capability)`. القراءة عبر الشركات تمر بنماذج قراءة مدقَّقة تكتب صف `read` لكل استدعاء، والكتابة بـRPC واحد لكل فعل مع صف تدقيق. التفاصيل في PART_04 §6.

🔎 بين `2018fe6` و`9ca6e33` أُضيفت RPCs مدقَّقة لرموز الإحالة وتوليد الفواتير (`20261203100000`)، ورافعة إيقاف سحب Uber داخل جلسة دعم (`20261203120010`)، وأُزيل مسار `/set-role` المكرَّر من `platform-staff`. هذه التغييرات تضيّق السطح ولا توسّعه، لكنها خارج الشجرة المدقَّقة ولم أراجعها بالتفصيل.

## 10. التخزين (Storage)

التفاصيل في PART_04 §12 (ISSUE 04-02 و04-15). الخلاصة الأمنية:

- ✅ كل دلو شركة يأخذ الشركة من أول مجلد في اسم الكائن. القراءة `folder = get_user_company_id()`، والكتابة `folder = COALESCE(<عضوية المتصل>, platform_support_company_id())`، أي أن السياق للعرض فقط لا يكتب (`supabase/migrations/20260920100000_*.sql:293-391`).
- ✅ `document-templates` صار خاصاً، و`company-logos` بقي عاماً عمداً لكنه محدود بـ2 ميغابايت وبـpng/jpeg/webp فقط، ولم يعد يقبل SVG (`supabase/migrations/20260928100000_*.sql:2-25,62`). 🔎 الشعارات قابلة للقراءة لمن يعرف المسار، والمسار يحمل معرّف الشركة (ISSUE 04-02).
- 🔎 قراءة الملفات تتبع `get_user_company_id()` لا `get_active_company_id()`، فشركة موقوفة تقرأ ملفاتها (مقصود لغلاف الحساب) — انظر ISSUE 04-15.
- ❓ دلو خاص اسمه اسم شركة عميلة لا تسمّيه أي سياسة، ويبقى بانتظار قرار المالك (CLAUDE.md). لم أتحقق منه على قاعدة حية.

## 11. دوال Edge وتفويضها

### 11.1 الموجّه

- ✅ `supabase/functions/main/index.ts` يتحقق من **توقيع** كل Bearer token بـ`JWT_SECRET` (`:186-194`) ولا يفحص الدور ولا الجمهور. مفتاح anon نفسه رمز موقَّع من المكدّس ويُشحن في الحزمة، فهو يعبر الموجّه إلى أي دالة. لذلك **كل دالة مسؤولة عن تفويضها بنفسها** (PART_01 ISSUE 01-06).
- ✅ `PUBLIC_FUNCTIONS` = `company-signup` و`otp-request` و`otp-verify` (`:81`)، ولها يُقارن المفتاح بـ`ANON_KEY` (`:214-219`).
- ✅ `FUNCTION_ENV` (`:98-165`) يعطي كل دالة قائمة متغيرات بيئة محددة. دالة بلا مدخل تردّ 404 ولا تبدأ (`:231-236`). `JWT_SECRET` لا يُمرَّر لأي عامل، و`SUPABASE_DB_URL` غير موجود. حدود العامل 256 ميغابايت و60 ثانية (`:252-258`).
- ✅ Kong لا يضع `key-auth` على `/functions/v1` (`deploy/kong.yml:226-230`) ولا على `/export/v1` (`:273-300`)، فالتحقق كله في الموجّه وفي الخدمة.

### 11.2 جدول الدوال (في `2018fe6`)

| الدالة | عامة؟ | التفويض داخلها | ملاحظة أمنية |
|---|---|---|---|
| `company-signup` | نعم | لا شيء غير مفتاح anon | بلا حد معدل؛ حذف تسجيل غير مؤكد لعنوان آخر (§2) |
| `otp-request` | نعم | الأغراض العامة بلا جلسة؛ `email_change` و`platform_login` بـ`verifyAuthenticatedCaller` وإثبات كلمة مرور ≤600 ث | الحدود في `otp_issue` |
| `otp-verify` | نعم | الرمز نفسه، 5 محاولات | تصدر جلسة عبر `issueSession` |
| `manage-users` | لا | `getUser` + `resolveManageUsersScope` + `authorizeAccount` + قدرات المنصّة | لا يفحص حالة المتصل (§4.4) |
| `platform-staff` | لا | `getUser` + `platformCan` لكل مسار (`git show 2018fe6:supabase/functions/platform-staff/index.ts` `:151-163`)؛ مسار البريد يطلب صف طاقم فعّالاً وإثبات كلمة مرور | `/set-role` أُزيل بعد `2018fe6` |
| `oauth-account` | لا | `getUser` من GoTrue، المعرّف من الرمز | PART_04 §8.3 |
| `generate-activation-code` | لا | `getUser` (`:70`) + `platformCan('codes.manage')` (`:77`) | رمز من 6 أرقام بـ`crypto.getRandomValues`، تجزئة sha256 بلا ملح، صلاحية دقيقتان (`:94-102`) |
| `notify-expiries` | لا | مقارنة Bearer بمفتاح الخدمة بزمن ثابت (`git show 2018fe6:supabase/functions/notify-expiries/index.ts` `:45,147`) | الاستدعاء بدونه تشغيل تجريبي |
| `extract-receipt` | لا | RPC `receipt_ocr_allow` كمتصل: موضوع حقيقي، `get_active_company_id()`، بوابة `receipts`، وميزانية ساعية (`:22-40`، `:150-160`؛ `supabase/migrations/20261005110000_receipt_ocr_is_gated_and_limited.sql`) | ✅ **CLAUDE.md متقادم هنا**: يقول إنها بلا فحص دور ولا مستأجر؛ الكود يفحص |
| `geocode-address`، `travel-route` | لا | `getUser` + `get_active_company_id()` كمتصل | — |
| `partner-connect`، `partner-pull`، `uber-earnings-pull` | لا | `get_active_company_id()` + `current_role_permits` كمتصل، ثم مفتاح الخدمة لقراءة الرمز المختوم | PART_04 §13 |
| `partner-intake` | لا | جرس الشريك (`partner_doorbell_resolve`) | ISSUE 04-16 |
| `send-document` | لا | `getUser` (`:142`) | PART_04 §13 |
| `update-income-weeks` | لا | يعمل بتوكن المتصل، فتطبّق RLS (`:75-101`) | ISSUE 04-08 |
| `validate-discount-code` | لا | مفتاح الخدمة (`:42`) بلا فحص للمتصل | 🔎 يجيب عن صلاحية أي رمز خصم لأي حامل لمفتاح anon، بلا حد معدل؛ ISSUE 04-03 |

✅ `errorResponse` في `supabase/functions/_shared/http.ts:91-110` يسجّل التفاصيل مع معرّف طلب ويعيد جملة ألمانية عامة. 🔎 قائمة CORS من `APP_URL` و`EXTRA_CORS_ORIGINS`، وتسقط إلى `*` إن كانت فارغة (`http.ts:63-75`)؛ الإعداد على المضيف يضبط `APP_URL` عادة، فالخطر نظري.

### 11.3 خدمة Excel

✅ لا تحمل أي اعتماد قاعدة بيانات. تسأل GoTrue (`GET /auth/v1/user` بتوكن المتصل) وترفض مفتاح anon والخدمة وكل دور غير `authenticated` (`deploy/export-service/export_service/auth.py:57-66,113`؛ `main.py:88,95`). الاختبار `tests/deploy/export-service.test.ts` يفشل إن اكتسبت خدمة compose اعتماداً أو مجلداً أو منفذاً. الحالة: **IMPLEMENTED**.

## 12. الأسرار (Secrets)

- ✅ مسحتُ الملفات المتتبَّعة (1671 ملفاً) بحثاً عن قيم بشكل المفاتيح، وطبعتُ `path:line` فقط. النتيجة:
  - **توجد قيمة مكتوبة بشكل JWT في `.env.production:18`.** الملف متتبَّع عمداً منذ commit `5311a3d`، وكذلك `38585ff` و`cce1f6a`. رسالة الالتزام تقول إنه يحمل نقاط نهاية عامة ومفتاح anon فقط، لا مفتاح الخدمة، والبناء يعتمد عليه (`.github/workflows/deploy.yml:49`، `.github/workflows/pr-checks.yml:10`). لم أفتح الملف التزاماً بالقواعد، فمحتواه 🔎 مستنتج من سجل git. مفتاح anon عام بطبيعته (يُشحن في الحزمة)، لكن تدوير `JWT_SECRET` يتطلب commit.
  - قيم JWT وهمية في ملفات اختبار فقط، لاختبار منظِّف السجلات: `supabase/functions/_shared/oauth-account-core.test.ts:374`، `supabase/functions/_shared/otp-core.test.ts:533`.
  - ملفات `.env.example` متتبَّعة: `.env.example`، `deploy/.env.example`، `e2e/.env.example`.
- ✅ لا يوجد مفتاح خدمة ولا `JWT_SECRET` ولا `OTP_PEPPER` ولا `PARTNER_SEAL_KEY` ولا `ANTHROPIC_API_KEY` مكتوباً في المصدر. كلها تُقرأ بالاسم من البيئة (`Deno.env.get(...)`)، وتصل كل دالة فقط عبر `FUNCTION_ENV`.
- ✅ أسماء الأسرار على المضيف (أسماء فقط، من `deploy/.env.example`): `POSTGRES_PASSWORD`، `JWT_SECRET`، `ANON_KEY`، `SERVICE_ROLE_KEY`، `SMTP_PASS`، `OTP_PEPPER`، `PARTNER_SEAL_KEY`، `GOOGLE_CLIENT_SECRET`، `REALTIME_ENC_KEY`، `REALTIME_SECRET_KEY_BASE`؛ و`ANTHROPIC_API_KEY` يظهر في `FUNCTION_ENV` لا في المثال. في GitHub: مفتاح النشر والمضيف ومفتاح المضيف المثبَّت كـrepository secrets، و`VITE_*` كمتغيرات بيئة.
- ✅ مفتاح نشر CI مربوط في `authorized_keys` بـ`command=` و`restrict` إلى غلاف الإصدار (`deploy/ci-release.sh:10-12`)، فلا shell ولا توجيه منافذ.
- ✅ لا تسرّب في السجلات وجدتُه: `src/lib/supabase.ts:47-52` يطبع فقط ما إذا كان الإعداد موجوداً؛ استدعاءات `console.error` في `AuthContext.tsx:511,740` تطبع كائن الخطأ فقط؛ لا `console.log` يطبع كلمة مرور أو جسم طلب في `src/`. في دوال Edge، `scrubForLog` يمحو كل ستة أرقام متتالية وكل JWT وكل سلسلة hex (`supabase/functions/_shared/otp-core.ts:585-630`)، و`describeError` يُسقط `details`. صف تدقيق إعادة التعيين لا يحمل كلمة المرور (`manage-users/index.ts:580`).
- 🔎 PART_01 ISSUE 01-16: النسخة الاحتياطية الليلية كانت لا تشمل `app_private` (حالة OTP وسجل التدقيق والطاقم). الإصلاح سكربت مضيف لا يمكن التحقق منه من المستودع.

## 13. التحقق من المدخلات وترويسات الأمن وCSP

### 13.1 ترويسات HTTP

| الترويسة | أين | الموضع |
|---|---|---|
| `Strict-Transport-Security` (سنة، مع النطاقات الفرعية) | كل مضيف | `deploy/caddy/elprofessor.caddy:37-41` وما يماثلها في `:62-66` و`:94-98` و`:114-118` و`:135-139` |
| `X-Content-Type-Options: nosniff` | كل مضيف | نفسه |
| `X-Frame-Options: DENY` | كل مضيف | نفسه |
| `Referrer-Policy: strict-origin-when-cross-origin` | كل مضيف | نفسه |
| إزالة `Server` | كل مضيف | نفسه |
| `X-Robots-Tag` ومصادقة أساسية على واجهة staging | staging | `:75-92` (العلامة `__STAGING_WEB_AUTH__`) |
| `Cache-Control` | الواجهة | `deploy/nginx-spa.conf:19-49` |
| **`Content-Security-Policy`** | **لا يوجد في أي مكان** | لا في Caddy، ولا في `deploy/nginx-spa.conf`، ولا وسم `meta` في `index.html` |

✅ لا يوجد `dangerouslySetInnerHTML` ولا إسناد `innerHTML` ولا `eval` ولا `new Function` في `src/` خارج الاختبارات (0 نتيجة)، وReact يهرّب النصوص افتراضياً. 🔎 غياب CSP مع جلسة في `localStorage` (§6.1) يعني أن أي ثغرة XSS، من مكتبة خارجية أو من سلسلة توريد الحزم، تكفي لسرقة رمز التجديد. الخطر ليس مُثبتاً بثغرة قائمة، لكن خط الدفاع الثاني غائب (PART_01 ISSUE 01-01).

### 13.2 التحقق من المدخلات

- ✅ **SQL injection**: لا SQL نصي في الواجهة ولا في دوال Edge؛ كل الوصول عبر PostgREST (مُعامَل) أو RPC. مرشّحات `.or()` المبنية بالقوالب في `src/` تأخذ تواريخ محسوبة، وتعمل تحت RLS على كل حال. الوحيد في دالة بمفتاح الخدمة (`supabase/functions/manage-users/index.ts:218`) يأخذ `companyId` من نطاق المتصل لا من الطلب (التعليق `:210-211`).
- ✅ **الـRPCs**: نمط المستودع أن العقد المكسور يرفع `22023` برسالة ثابتة، وأن النتائج قيم مُرجَعة لا استثناءات، ولا تُرجَع `SQLERRM` (CLAUDE.md، والملفات في PART_04).
- ✅ **دوال OTP**: حد للجسم 4096 بايت، والبريد 254 حرفاً (`supabase/functions/_shared/otp-core.ts:43-44`).
- ✅ **`company-signup`**: يفحص طول كلمة المرور (`:96`) ويأخذ رمز الخصم نصاً يُسترد على الخادم (`:106`، `:182`)، لا معرّفاً من المتصفح.
- 🔎 **`manage-users`**: أضعف نقطة. لا قائمة مسموح بها للدور، ولا حد لطول كلمة المرور عند الإنشاء والتعديل، ولا فحص لقيمة `status` في مسار التفعيل (`:500-518`، القيمة تمر كما أُرسلت). ✅ قيد `user_profiles_status_check` في القاعدة يحصر القيم في خمس (`tests/fixtures/schema.sql:3531`)، فهو الحاجز.
- ✅ **خدمة Excel** تتحقق من شكل الحمولة مقابل عقد مُصدَّر (`deploy/export-service/export_service/contract.json`)، وتكتب كل سلسلة كسلسلة لا كصيغة (CLAUDE.md).

## 14. سجل التدقيق

- ✅ `app_private.platform_audit_log` (`supabase/migrations/20260916110000_*.sql:70`) إضافة فقط: UPDATE وDELETE وTRUNCATE ترفع خطأ (الـtrigger على TRUNCATE في `:114`). الكاتب الوحيد `app_private.audit_write(...)` (`:236`، وآخر إعادة تعريف في `20260919130000_platform_amr_check.sql:658-700`)، والفاعل من `auth.uid()` ودوره يُبحث عنه ولا يُمرَّر.
- ✅ الاحتفاظ (القرار D4): `app_private.platform_audit_purge()` (`supabase/migrations/20260921100000_*.sql:222`)، 12 شهراً لصفوف `read` و36 للبقية (`:230-231`)، بتوقيت برلين (`:232`). الطريق الوحيد عبر الـtrigger علامة معاملة (`:200`) مع عضوية مالك الجدول.
- ✅ ما يُسجَّل:
  - كل فعل منصّة عبر RPC: صف واحد (`ok` / `error` / `denied`، والأخير محدود بـ30 في الدقيقة).
  - كل قراءة عبر الشركات بنموذج قراءة: صف `read`.
  - كل تغيير في `platform_staff`: بالـtrigger.
  - كل صف تكتبه جلسة دعم: `app_private.record_support_write()` مع تنقيح الأجر والمعرّفات (`app_private.support_write_redaction_pattern()`).
  - كل فعل إداري في دوال Edge: `auditedPlatformWrite` يكتب `attempt` قبل التغيير ويرفض بـ500 إن تعذّر (`supabase/functions/_shared/platform-access.ts:240`)، و`auditedPlatformRead` (`:271`).
- 🔎 ما **لا** يُسجَّل في هذا السجل: أفعال مدير الشركة في `manage-users` (إنشاء، إعادة تعيين كلمة مرور، حذف) حين لا يكون المتصل حساب منصّة. `platformWrite` يعيد الفعل دون تدقيق حين لا يكون المتصل حساب منصّة (`supabase/functions/manage-users/index.ts:153-156`). ❓ لم أجد سجلاً موازياً لأفعال مدير الشركة على المستخدمين، فتغيير كلمة مرور موظف بيد مدير الشركة لا يترك أثراً في جدول. 💡 يستحق قراراً من المالك.
- 🔎 لا يُسجَّل تسجيل الدخول ولا محاولاته الفاشلة في جداول المنتج. سجلات GoTrue في الحاوية هي المصدر الوحيد، وهي خارج المستودع.

## 15. عُدّة RLS كاختبار أمني

- ✅ `tests/rls/` يحوي 85 ملفاً في `2018fe6` (87 في `9ca6e33`). المشغّل `scripts/rls-test.mjs` يبني قاعدة مؤقتة من لقطة الإنتاج `--schema-only` (`tests/fixtures/schema.sql`) وكل migration منذ `20260908`، ثم يشغّل الملفات بالترتيب.
- ✅ CI يشغّلها في وظيفة `rls-kit` (`.github/workflows/pr-checks.yml:712-739`) لأي PR يمس `supabase/migrations/` أو `tests/rls/` أو `tests/fixtures/` أو المشغّل (`:725`).
- ✅ الملفات الأمنية الرئيسية:
  - `matrix.sql`: سبعة فاعلين × كل جدول وعرض × SELECT/INSERT/UPDATE/DELETE/نقل، وقسم لكل دالة SECURITY DEFINER، مع حارس `DISCARD PLANS` ضد قناع ذاكرة الخطط.
  - `assertions.sql`: قواعد الشكل، ومنها ألّا تسمّي دالة INVOKER قابلة للوصول مخططاً لا يستطيعه الدور.
  - `tenant-state.sql`: عشر حالات شركة وأربع حالات حساب.
  - `permission-coverage.sql`: بوابات الصفحات.
  - `platform-amr.sql`، `platform-authority.sql`، `platform-contexts.sql`، `platform-rpcs.sql`، `platform-readmodels.sql`، `support-write-audit.sql`، `audit-retention.sql`.
  - `storage.sql`، `otp.sql`، `oauth-signup.sql`، `company-roles.sql`، `subscriptions.sql`.
- 🔎 حدود العُدّة كما يصفها CLAUDE.md وتؤكدها بنيتها:
  - لا تختبر دوال Edge ولا GoTrue ولا Kong. `manage-users` و`company-signup` خارجها كلياً، وهما موضع أهم ثغرات هذا الجزء.
  - تُبنى من لقطة بلا امتيازات، فلا ترى `REVOKE` أقدم من `20260908`.
  - جدول `auth.users` فيها نسخة مبسّطة.
  - لا تمر على `document-templates`.
- الحالة: **IMPLEMENTED**، وهي أقوى أداة أمنية في المستودع.

## 16. التحقق من العيوب الأمنية المعروفة

### 16.1 من `Docs/audit/FINDINGS.md`

| البند | الموضوع (مختصر) | السطر | الحالة في `2018fe6` | الدليل |
|---|---|---|---|---|
| 1 | عضو شركة يعدّل صف `companies` (الخطة، الاشتراك، الموافقة) | `:17` | ✅ **مغلق** | `companies_update` لقدرة `companies.lifecycle` فقط (`supabase/migrations/20260917130000_unified_tenant_policies.sql:589-592`)، وtrigger `refuse_direct_subscription_write` (`20260920120000:150,206`) |
| 3 | مستخدم يسجّل نفسه ويضع `role='admin'` عبر `user_metadata` | `:71` | ✅ **مغلق** | التسجيل مغلق في GoTrue وKong (§1)، ولا trigger ينشئ ملفاً من `user_metadata` |
| 4 | `manage-users` يعامل `company_id` الفارغ كـ«بلا قيود» | `:119` | ✅ **مغلق** | `resolveManageUsersScope` يرفض حساباً بلا شركة إلا بجلسة دعم (`manage-users-routes.ts:91-108`) |
| 5 | قيود الكتابة حسب الدور في React فقط | `:167` | ✅ **مغلق** | بوابات الصفحات في كل سياسة كتابة منذ slice C (`20260923130000`)، `tests/rls/permission-coverage.sql` |
| 6 | عضو يعدّل ملف زميله | `:213` | ✅ **مغلق** (إلا صفّه هو) | `user_profiles_update`: الصف الذاتي أو المدير أو جلسة الدعم (`20260921110000:161-173`) |
| 31 | `discount_code_id` من الجسم بلا تحقق | `:1141` | ✅ **مغلق** | الرمز نصاً، يُسترد في `signup_complete` (`company-signup/index.ts:50-55,106,182`) |
| 32 | `/resend-invite` بلا فحص مستأجر | `:1172` | ✅ **مغلق** | `authorizeAccount` على كل مسار هدف (`manage-users/index.ts:457,504,528,579,607`) |
| 33 | سياسات «Company admins can …» بلا شرط مدير | `:1210` | ✅ **مغلق** | `company_settings_update` للمدير أو الدعم (`20260921110000:184-189`) |
| 34 | «عرض كشركة» لا يصل إلى أي استعلام | `:1236` | ✅ **مغلق** | `effectiveCompanyId` من `platform_whoami().company_context` (3.4b) |
| 35 | الإيقاف والحذف الناعم يُفرضان في مسار الدخول فقط | `:1270` | 🟡 **جزئي** | القاعدة تحجب عبر `get_active_company_id()`، والواجهة تقرأ سبب الحجب في كل تحميل (`AuthContext.tsx:357-359`)؛ لكن لا حظر في GoTrue (§4.4)، و`manage-users` لا يسأل (ISSUE 12-01) |
| 36 | أي مستخدم يعيد كتابة `status` و`must_change_password` | `:1318` | 🟡 **جزئي** | `status` محمي بالحارس، و`must_change_password` لصفّ المستخدم نفسه قابل للمسح عمداً (§4.3) |
| 37 | `AuthCallbackPage` يقرأ `type` من hash مستهلَك | `:1364` | ✅ **مغلق** | `authRedirect` يُقرأ قبل إنشاء العميل (`src/lib/supabase.ts:21-32`) |
| 62 | `company-logos` عام بلا MIME ولا حجم | `:2298` | 🟡 **جزئي** | MIME وحجم أُضيفا وSVG رُفض (`20260928100000`)؛ الدلو ما زال عاماً عمداً |
| 63 | `UserManagement` يطبع كلمة المرور في console | `:2350` | ✅ **مغلق** | لا `console.log` لجسم الإنشاء أو كلمة المرور في `src/` |
| 64 | `code_hash` بلا UNIQUE، و`Math.random()` | `:2383` | 🟡 **جزئي** | التوليد صار `crypto.getRandomValues` (`generate-activation-code/index.ts:94-96`)؛ الفهرس btree لا UNIQUE (`supabase/migrations/20260621024048_*.sql:41`) |
| 65 | migration تعيد فتح UPDATE على `fahrtenbuch_trips` | `:2417` | ✅ **مغلق** | `DROP POLICY fahrtenbuch_trips_update` (`20260908113000:49`)، و`tenant-state.sql` يشترط غياب السياسة |

### 16.2 من CLAUDE.md (قسم «Known defects» وما يتصل بالأمن)

| ما يقوله CLAUDE.md | الكود | الحكم |
|---|---|---|
| `extract-receipt` يصرف `ANTHROPIC_API_KEY` لأي رمز صالح بلا فحص دور ولا مستأجر | بوابة `receipt_ocr_allow` كمتصل مع ميزانية ساعية (`20261005110000`؛ `extract-receipt/index.ts:22-40,150-160`) | ✅ **CLAUDE.md متقادم**: العيب مغلق. ولا شاشة تستدعي الدالة (OCR في المتصفح بـTesseract) |
| الـ`amr` «must name `password`» | يقبل `password` أو `passkey` (`20261027140000:121`) | ✅ **CLAUDE.md متقادم** |
| كل دالة جديدة قابلة للتنفيذ من anon ما لم تُسحب الصلاحية | صحيح كخاصية دائمة | قائم؛ PART_04 ISSUE 04-12 |
| قناع ذاكرة الخطط: التعرّض في الإنتاج صفر | تحقق المستودع يقتصر على الاستعلامين الموثّقين وحارس `DISCARD PLANS` في `matrix.sql` | ❓ «غير مؤكد ضد قاعدة البيانات الحية» |
| `generateLink` ينشئ حساباً لعنوان غير معروف | المستدعي الوحيد `issueSession()` ويتحقق من تطابق المستخدم (`_shared/otp.ts:276-280`) | ✅ محصور |
| جلسة من رابط تنجو من فحص الخمول | `FRESH_SIGN_IN_MS` (`sessionPolicy.ts:44,118`) | ✅ منفّذ |

## 17. مخططات

### 17.1 تدفق تسجيل الدخول بكلمة المرور

```mermaid
sequenceDiagram
    autonumber
    participant B as المتصفح (SPA)
    participant C as Caddy
    participant K as Kong
    participant G as GoTrue
    participant P as PostgREST + RLS
    B->>C: POST /auth/v1/token (بريد + كلمة مرور)
    C->>K: يضيف X-Client-IP من عنوان الاتصال
    K->>G: auth-v1-open
    G-->>G: حد 60 / 5 دقائق لكل IP
    G-->>B: access token (ساعة) + refresh token
    B->>B: recordRememberChoice(session_id)
    B->>P: checkProfileAccess: user_profiles + companies
    alt حساب أو شركة محجوبة (غير pending/rejected)
        B->>G: signOut()
        B-->>B: رسالة الحجب
    else مسموح
        B->>P: loadUserProfileOnce (الدور، الصلاحيات، حالة الشركة)
        B-->>B: سلسلة البوابات في App.tsx
        Note over B: must_change_password → /set-new-password (في الواجهة فقط)
        B->>P: كل استعلام: get_active_company_id() + current_role_permits
    end
```

### 17.2 طبقات التفويض

```mermaid
flowchart TB
    U[طلب من المتصفح] --> CAD[Caddy: TLS، ترويسات، X-Client-IP]
    CAD --> KONG{Kong}
    KONG -->|/auth/v1/signup، /otp، /magiclink| X403[403 auth-v1-closed]
    KONG -->|/auth/v1/*| GT[GoTrue: حدود لكل IP]
    KONG -->|/rest/v1 + key-auth| PR[PostgREST]
    KONG -->|/functions/v1 بلا key-auth| RT[موجّه Edge: توقيع JWT فقط]
    KONG -->|/export/v1| EX[خدمة Excel: GoTrue /user + دور authenticated]
    PR --> RLS[سياسات RLS]
    RLS --> ACT[get_active_company_id: الحساب + الموافقة + الحالة + الاشتراك]
    RLS --> SHELL[get_user_company_id: غلاف الحساب]
    RLS --> PERM[current_role_permits / is_company_admin]
    RLS --> PLAT[platform_can + قاعدة amr + سياق مدقَّق]
    RT --> FN[كل دالة تفوّض نفسها]
    FN -->|بتوكن المتصل| RLS
    FN -->|بمفتاح الخدمة| SVC[تتجاوز RLS: الفحص في الدالة وحدها]
    SVC -.->|manage-users: لا يفحص حالة المتصل| RISK[(ISSUE 12-01)]
    UI[بوابات App.tsx: عرض فقط] -.-> U
```

## 18. جدول المخاطر

| الفئة في الموجز | التقييم | ما يسندها | ISSUE |
|---|---|---|---|
| Missing RLS Policies | منخفض. كل جدول أعمال بشكل السياسة الواحد، والعُدّة تبلّغ `UNCOVERED` عن الجديد. خارج RLS عمداً: `app_private` (لا USAGE لأي دور API) | §9.3، §15 | — (PART_03/04) |
| Client-Side-Only Authorization | متوسط في موضعين: تغيير كلمة المرور الإجباري، وقراءة الوحدات المقفلة (قرار) | §4.3، §9.1 | 12-02 |
| Cross-Company Data Exposure | منخفض. لم أجد مساراً؛ `manage-users` يحصر الهدف في الشركة. «غير مؤكد ضد قاعدة البيانات الحية» | §9.3 | — |
| Sensitive Information in Logs | منخفض. منظّف سجلات OTP، `errorResponse` عام، لا كلمة مرور في console أو صف تدقيق | §12 | — |
| Unprotected Endpoints | متوسط: الموجّه يقبل مفتاح anon لكل دالة، و`company-signup` و`validate-discount-code` بلا حد معدل | §11، §2 | 12-05، 12-06، 12-17 |
| Hardcoded Secrets | منخفض. مفتاح anon (عام بطبيعته) في ملف متتبَّع عمداً؛ لا مفتاح خدمة | §12 | 12-14 |
| Excessive Permissions | متوسط: مدير معطَّل أو شركة موقوفة يدير المستخدمين عبر `manage-users`؛ الإعادة تعيد التفعيل | §4.4 | 12-01، 12-03 |
| Weak tenant isolation | منخفض في القاعدة؛ الضعف في دوال مفتاح الخدمة لا في الحدود بين الشركات | §9.3، §11 | 12-01 |
| Access to another company's data | لم أجد. منصّة: فقط عبر سياق مدقَّق أو نماذج قراءة مدقَّقة | §9.4 | — |
| ضعف المصادقة نفسها | متوسط: لا حد أدنى للطول على الخادم في `manage-users`، لا MFA، لا قفل حساب، حد لكل IP فقط، رموز تجديد بلا انتهاء على الخادم، لا CSP | §1.1، §6، §7، §13 | 12-04، 12-07، 12-10، 12-19 |

## سجل النطاق لهذا الجزء (Scope Ledger)

**الشجرة:** الاستشهادات كلها كما في `staging @ 2018fe6`. تحرّكت شجرة العمل أثناء التدقيق إلى `9ca6e33`، بدمج #446 (`e93cbfe`) و#447 (`fd24da2`) و#445 (`9ca6e33`). لذلك تغيّرت RPCs كتابة المنصّة بعد `2018fe6`: صارت الفواتير ورموز الإحالة RPCs مدقَّقة، وأُزيل `/set-role` من `platform-staff`، وأُضيفت رافعة إيقاف سحب Uber. الملفات المتغيّرة التي استشهدتُ بها قرأتُها بـ`git show 2018fe6:`، وهي `platform-staff/index.ts` و`platform-staff-routes.ts` و`tests/rls/matrix.sql` و`CLAUDE.md`. الـmigrations `20261203100000` و`20261203120010` و`20261203140000` ليست في الشجرة المدقَّقة ولم أراجعها.

**الملفات المفحوصة:** نحو 60 ملفاً. أهمها:

- **دوال Edge والمشترك:** `supabase/functions/main/index.ts`، `manage-users/index.ts`، `_shared/manage-users-routes.ts`، `company-signup/index.ts`، `otp-request/index.ts`، `otp-verify/index.ts`، `_shared/otp.ts`، `_shared/otp-core.ts`، `_shared/http.ts`، `_shared/platform-access.ts`، `platform-staff/index.ts` و`email-change.ts` و`_shared/platform-staff-routes.ts` (في `2018fe6`)، `generate-activation-code`، `extract-receipt`، `validate-discount-code`، `update-income-weeks`، `notify-expiries`، `geocode-address`، `travel-route`، `partner-connect`، `partner-pull`، `partner-intake`، `uber-earnings-pull`، `send-document`.
- **الواجهة:** `src/contexts/AuthContext.tsx`، `src/App.tsx`، `src/lib/supabase.ts`، `sessionPolicy.ts`، `sessionWatch.ts`، `googleSignIn.ts`، `authProviderSettings.ts`، `passkeyFlows.ts`، `adminGate.ts`، `src/pages/SetPasswordPage.tsx`، `AccountPage.tsx`، `ForgotPasswordPage.tsx`، `src/components/UserManagement.tsx`.
- **النشر:** `deploy/docker-compose.yml`، `deploy/kong.yml`، `deploy/caddy/elprofessor.caddy`، `deploy/nginx-spa.conf`، `deploy/ci-release.sh`، `deploy/.env.example` (الأسماء فقط)، `deploy/export-service/export_service/auth.py` و`main.py`، `.github/workflows/pr-checks.yml`.
- **migrations:** `20260908110000`، `20260908113000`، `20260915100000`، `20260915100100`، `20260916110000`، `20260916130010`، `20260917130000`، `20260919130000`، `20260920100000`، `20260920120000`، `20260921100000`، `20260921110000`، `20260928100000`، `20261005110000`، `20261027140000`، `20260621024048`.
- **الاختبارات والوثائق:** `tests/fixtures/schema.sql`، `tests/rls/roles-seed.sql`، قائمة `tests/rls/`، `Docs/audit/FINDINGS.md` (16 بنداً أمنياً)، `CLAUDE.md` (في `2018fe6`).
- **فحص أسرار** بنمط المفاتيح على 1671 ملفاً متتبَّعاً، طُبع منه `path:line` فقط.

**الجداول التي تناولها الجزء: 21.** `user_profiles`، `companies`، `company_settings`، `roles`، `role_permissions`، `company_subscriptions`، `subscription_invoices`، `activation_codes`، `discount_codes`، `fahrtenbuch_trips`، `receipts`، `app_private.platform_staff`، `app_private.platform_audit_log`، `app_private.otp_challenges`، `app_private.otp_send_events`، `app_private.pending_signups`، `app_private.pending_oauth_signups`، `app_private.platform_login_verifications`، `app_private.platform_settings`، `storage.objects`، `auth.users`.

**الوحدات والدوال:**

- 19 دالة Edge (مع الموجّه).
- 17 وحدة واجهة.
- 23 دالة SQL: `get_active_company_id`، `get_user_company_id`، `current_role_permits`، `is_company_admin`، `platform_can`، `platform_staff_role_of`، `platform_staff_role_of_account`، `session_amr_permits_platform`، `enforce_user_profile_privilege_guard`، `audit_write`، `platform_audit_purge`، `record_support_write`، `otp_issue`، `otp_verify`، `signup_create_company`، `signup_complete`، `signup_discard_unverified`، `receipt_ocr_allow`، `platform_reads_company_data`، `platform_writes_company_data`، `platform_support_company_id`، `refuse_direct_subscription_write`، `enforce_company_role_shape`.

**المشكلات:**

```
ISSUE 12-01 | P1 | manage-users لا يفحص حالة المتصل ولا حالة شركته، والتعطيل لا يحظر حساب GoTrue: مدير معطَّل أو شركة موقوفة يدير المستخدمين | supabase/functions/manage-users/index.ts:97-101 | verified
ISSUE 12-02 | P2 | must_change_password يُفرض في الواجهة فقط ويستطيع المستخدم مسحه بنفسه عبر PostgREST؛ لا تقييد للـAPI قبل تغيير كلمة المرور | src/App.tsx:179-188 | verified
ISSUE 12-03 | P2 | إعادة تعيين كلمة المرور بيد المدير تكتب status='active' فتعيد تفعيل حساب معطَّل | supabase/functions/manage-users/index.ts:591 | verified
ISSUE 12-04 | P2 | لا حد أدنى لطول كلمة المرور على الخادم عند الإنشاء والتعديل في manage-users، ولا GOTRUE_PASSWORD_MIN_LENGTH ولا MFA | supabase/functions/manage-users/index.ts:339-341 | verified
ISSUE 12-05 | P2 | company-signup العامة تنشئ حساباً وشركة لكل طلب مجهول بلا حد معدل؛ الحد الوحيد على رمز OTP بعدهما | supabase/functions/company-signup/index.ts:114-133 | verified
ISSUE 12-06 | P2 | company-signup تحذف تسجيلاً جارياً غير مؤكد لأي عنوان يُرسل في الجسم | supabase/functions/company-signup/index.ts:110-111 | verified
ISSUE 12-07 | P2 | لا Content-Security-Policy على أي مضيف بينما الجلسة ورمز التجديد في localStorage (يكمّل 01-01) | deploy/caddy/elprofessor.caddy:37-41 | verified
ISSUE 12-08 | P2 | أفعال مدير الشركة في manage-users (إنشاء، إعادة تعيين، حذف) لا تترك صف تدقيق؛ التدقيق لحساب المنصّة فقط | supabase/functions/manage-users/index.ts:153-156 | verified
ISSUE 12-09 | P3 | لا قائمة مسموح بها للدور في manage-users؛ الاسم غير المعروف يعطي role_id فارغاً ونصاً كما أُرسل | supabase/functions/manage-users/index.ts:212-222 | verified
ISSUE 12-10 | P3 | رموز التجديد بلا انتهاء على الخادم (لا GOTRUE_SESSIONS_*)؛ قاعدة 60 دقيقة و30 يوماً في المتصفح فقط | deploy/docker-compose.yml:207 | inferred
ISSUE 12-11 | P3 | مسار التحقق من passkey في GoTrue بلا حد معدل ولا captcha (موثَّق في الإعداد) | deploy/docker-compose.yml:402 | verified
ISSUE 12-12 | P3 | CORS في دوال Edge يسقط إلى * إن كانت APP_URL فارغة | supabase/functions/_shared/http.ts:63-75 | verified
ISSUE 12-13 | P3 | checkProfileAccess في المتصفح يفشل مفتوحاً عند الخطأ (يعوّضه التحميل التالي والقاعدة) | src/contexts/AuthContext.tsx:466-468 | verified
ISSUE 12-14 | P3 | ملف .env.production متتبَّع عمداً ويحمل قيمة بشكل JWT (مفتاح anon حسب رسالة الالتزام)؛ تدوير JWT_SECRET يتطلب commit | .env.production:18 | inferred
ISSUE 12-15 | P3 | رموز التفعيل 6 أرقام بتجزئة sha256 بلا ملح، وcode_hash بلا UNIQUE | supabase/migrations/20260621024048_*.sql:41 | verified
ISSUE 12-16 | P3 | إشعارات GoTrue بتغيير كلمة المرور معطّلة افتراضياً؛ لا إشعار لصاحب الحساب حين يغيّر مدير كلمة مروره | deploy/docker-compose.yml:350 | inferred
ISSUE 12-17 | P3 | validate-discount-code تعمل بمفتاح الخدمة بلا فحص للمتصل ولا حد معدل، فتجيب عن صلاحية أي رمز لحامل مفتاح anon (يكمّل 04-03) | supabase/functions/validate-discount-code/index.ts:42 | verified
ISSUE 12-18 | P3 | مسار /auth/v1/recover الأصلي في GoTrue مفتوح وغير مستعمل في الواجهة (طريق ثانٍ لإعادة التعيين) | deploy/kong.yml:79-84 | inferred
ISSUE 12-19 | P3 | لا قفل حساب ولا حد لكل حساب، والحد لكل IP فقط ومشترك بين الدخول والتجديد؛ لا سجل لمحاولات الدخول في جداول المنتج | deploy/docker-compose.yml:244-245 | verified
ISSUE 12-20 | P3 | CLAUDE.md متقادم في موضعين أمنيين: قاعدة amr تقبل passkey، وextract-receipt صار مُبوَّباً | supabase/migrations/20261027140000_platform_amr_admits_passkey.sql:121 | verified
ISSUE 12-21 | P3 | تدفق OAuth ضمني (لا flowType: 'pkce')، فالرموز تصل في hash الرابط | src/lib/supabase.ts:69-79 | inferred
```

**ما لم يمكن فحصه:**

- **قاعدة البيانات الحية:** السياسات والصلاحيات والـtriggers الفعلية وقيم `.env` على المضيف، ومنها حالة Google وpasskeys ووجود `APP_URL` و`EXTRA_CORS_ORIGINS`.
- **سجلات** GoTrue وKong وCaddy.
- **ما أُنشئ بعد `2018fe6`:** الـmigrations الثلاث المذكورة أعلاه.
- **ملفات ممنوعة بالقواعد:** محتوى `.env.production` (الرفض كان صريحاً)، و`e2e/.env.local`.
- **ما يتطلب التشغيل:** القيم الافتراضية الدقيقة لـGoTrue v2.190.0، كالحد الأدنى لطول كلمة المرور.
- **سكربتات المضيف المثبَّتة يدوياً:** الحارس، ونسخة `ci-release` المثبَّتة، والنسخ الاحتياطية، و`otp-housekeeping`.
- **صلاحيات Storage الحية،** ودلو `document-templates`.
- **لم أشغّل أي اختبار:** العُدّة واختبارات vitest وdeno ممنوعة بالقواعد.
