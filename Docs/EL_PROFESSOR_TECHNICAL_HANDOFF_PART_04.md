# الجزء 04 — قاعدة البيانات (نصف الكود): الدوال وRPC والـTriggers والـViews والتخزين والخادم

> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخص التنفيذي

- لا خادم تطبيق لنا: المتصفح يصل إلى PostgreSQL عبر PostgREST، وكل منطق الخادم هو 409 دالة SQL حيّة عند `2018fe6` (216 في `public`، 193 في `app_private` الذي لا تملك أدوار الـAPI عليه USAGE)، و18 دالة Edge خلف موجّه واحد، وخدمة Excel واحدة بلا أي اعتماد لقاعدة البيانات.
- نمط الحماية متسق ومتحقَّق منه: الدوال المحيدة لـRLS (DEFINER) تسأل بنفسها `get_active_company_id()` وبوابة الدور، وكتابات المنصّة تمر بـ`platform_rpc_authorize` وتترك صف تدقيق، وكتابات جلسات الدعم تُسجَّل صفاً بصف عبر triggers تُنشأ لكل جدول من الكتالوج.
- الموجّه يقبل أي JWT موقَّع، بما فيه مفتاح anon المضمَّن في الحزمة؛ لذلك التفويض الحقيقي داخل كل دالة Edge، وقد وُجد أن كلها تفعله عدا `validate-discount-code` (مفتاح خدمة بلا فحص للمتصل، ISSUE 04-03) و`update-income-weeks` القديمة.
- عند `2018fe6` كتابتان للمنصّة (توليد الفواتير ورموز الإحالة) تتجاوزان الـRPC المدقَّق (ISSUE 04-01)؛ عالجهما #446 بعد الشجرة المدقَّقة.
- السلسلة لا تكفي لإعادة بناء قاعدة البيانات: 38 دالة في الـfixture فقط، أجسام التخطيط والـGehaltsquittung تُرقَّع من الكتالوج، وbucketان أُنشئا خارجها (ISSUE 04-04، 04-14).
- CLAUDE.md متقادم في موضعين متحقَّق منهما (`extract-receipt` صارت مُبوَّبة، و`signup_trial_days` محذوفة).
- لا قضية P0 ولا P1؛ 5 قضايا P2 و14 P3. كل ما قيل عن الصلاحيات «غير مؤكد ضد قاعدة البيانات الحية».

## 0. النطاق والمنهج ومصادر الدليل

### 0.1 الشجرة المفحوصة

- ✅ التدقيق مثبَّت على `staging @ 2018fe6`. **ملاحظة مهمة:** في 12:08 (03.12.2026) قام سحبٌ من خارج التدقيق بتقديم الـcheckout الرئيسي (`~/workspace/el-professor`) إلى `9ca6e33`؛ أي أن ثلاثة commits دمجها المالك في staging صارت في شجرة العمل، وكلها **تغييرات لاحقة غير موجودة عند `2018fe6` ولم تُفحص هنا**: `e93cbfe` (#446: توليد الفواتير ورموز الإحالة كـRPCs منصّة مدقَّقة، وإزالة مسار `set-role` من `platform-staff`، الـmigration `20261203100000_panel_audit_channel.sql`)، و`fd24da2` (#447: العدّ المميّز distinct count في توليد الفواتير، الـmigration `20261203140000_invoices_generate_distinct_count.sql`)، و`9ca6e33` (#445: RPC رافعة إيقاف سحب Uber من اللوحة، الـmigration `20261203120010_platform_uber_pull_pause.sql`). الملفات الـ36 المختلفة مدرجة في قائمة التدقيق `CHANGED_SINCE_2018fe6.txt`. كل استشهاد بأسطر في هذا الجزء هو لحالة `2018fe6`:
  - ملفات الـmigrations الأقدم من `20261203100000` لم تتغيّر بين `2018fe6` و`9ca6e33` (التحقق: `git diff --stat 2018fe6 HEAD` لا يُظهر تعديلاً على أي migration قائم، بل ثلاثة ملفات جديدة فقط)، لذلك أرقام أسطرها صالحة للحالتين.
  - الملفان `supabase/functions/platform-staff/index.ts` و`supabase/functions/_shared/platform-staff-routes.ts` تغيّرا بعد `2018fe6`؛ قرأتُهما عبر `git show 2018fe6:<path>`.
  - ملفات `src/` التي تغيّرت بعد `2018fe6` (`GenerateInvoicesModal.tsx`، `ReferralCodesManagement.tsx`، `CompaniesPage.tsx`، `SuperAdminDashboard.tsx`، `platformBillingClient.ts`، `CompanyOperationsCard.tsx`، `companyWriteSession.ts`) قُرئت عند الحاجة عبر `git grep … 2018fe6`.
- ✅ عدد ملفات الـmigrations عند `2018fe6`: **305** ملفاً؛ منها 160 من `20260908` فصاعداً (السلسلة التي يبني عليها RLS kit فوق الـfixture).
- ✅ عدد ملفات `supabase/functions/` غير الاختبارية عند `2018fe6`: 61 (19 دالة Edge بما فيها الموجّه `main`، و`_shared/` بوحداته).

### 0.2 مصادر الدليل وحدودها

| المصدر | ما يثبته | حدوده |
|---|---|---|
| `supabase/migrations/*.sql` (أحدث تعريف لكل دالة = الملف ذو الطابع الزمني الأعلى) | التعريف الذي يُطبَّق عند الإصدار | ❓ لا تُثبت أن الـmigration طُبّق على الإنتاج؛ ولا تبني قاعدة من الصفر (انظر CLAUDE.md: جداول مثل `companies` و`drivers` بلا `CREATE TABLE`) |
| `tests/fixtures/schema.sql` | لقطة `--schema-only` من الإنتاج (أُخذت قبل `20260908`)؛ 55 `CREATE FUNCTION` | ❓ لا تحمل صلاحيات (GRANT) ولا مالكين؛ قديمة نسبةً للسلسلة اللاحقة |
| تعديلات عبر الكتالوج (`pg_get_functiondef` + استبدال نصّي داخل كتل `DO`) | بعض الدوال (مثل RPCs التخطيط الخمس وGehaltsquittung) عُدّلت هكذا لا بـ`CREATE OR REPLACE` نصّي | 🔎 قراءة الملف لا تعطي النص النهائي للدالة مباشرة؛ يجب جمع النص الأصلي من الـfixture مع الاستبدالات |
| حلقات `DO … FOREACH … EXECUTE format('REVOKE/GRANT …')` | جزء كبير من صلاحيات EXECUTE يُمنح ديناميكياً | تحليلي للصلاحيات يشمل هذه الحلقات (انظر 0.3) |

- ❓ **قاعدة البيانات الحية غير قابلة للوصول من هذا المستخدم.** كل ما يقال هنا عن «موجود في الإنتاج» مبني على الـfixture والسلسلة، وهو «غير مؤكد ضد قاعدة البيانات الحية».
- ✅ قواعد الصلاحيات الافتراضية في Supabase: كل دالة جديدة في `public` تحصل على EXECUTE لـ`PUBLIC` و`anon` و`authenticated` و`service_role`، و`REVOKE … FROM PUBLIC` وحده لا يسحبها من `anon` (موثّق داخل الكود نفسه: `tests/rls/assertions.sql:650-656`، و`supabase/migrations/20260915140000_revoke_anon_from_guarded_functions.sql:60-64`). و`CREATE OR REPLACE` يحفظ الـACL، أما `DROP` ثم `CREATE` فيعيده للافتراضي.

### 0.3 كيف حُسبت الأرقام والصلاحيات

- 🔎 استعنتُ بجرد آلي سابق (سكربت قراءة فقط في مجلد التدقيق المؤقت) يقسّم كل migration إلى عبارات ويتتبع `CREATE [OR REPLACE] FUNCTION` و`DROP FUNCTION` و`GRANT/REVOKE` و`CREATE TRIGGER` و`CREATE VIEW` وإدخالات `storage.buckets`. **وجدتُ فيه ثغرتين وصحّحتهما يدوياً:** (أ) لم يرَ الصلاحيات الممنوحة داخل حلقات `DO` الديناميكية (17 ملفاً، مثل `20260916130000_platform_write_rpcs.sql:1386-1409` و`20261130100000_uber_pull_daily_for_every_company.sql:662-675`)، فأظهر خطأً أن دوالاً مثل `platform_company_create` و`uber_pull_settle` ينفّذها `anon`؛ و(ب) لم يرَ السياسات والـtriggers المنشأة داخل كتل `DO` (مثل سياسات `salary-receipts` في `20260917130000_unified_tenant_policies.sql:1220-1259`). كل ادعاء صلاحية أدناه أُعيد حسابه بعد إدخال الحلقات، والحالات الحرجة تحققتُ منها بالقراءة المباشرة.
- ✅ الأعداد عند `2018fe6` (بعد استبعاد المحذوف بـ`DROP FUNCTION`):

| الفئة | العدد |
|---|---|
| دوال `public` حيّة (SECURITY DEFINER / INVOKER) | 216 (174 / 42) |
| دوال `app_private` حيّة (DEFINER / INVOKER) | 193 (90 / 103) |
| دوال أُسقطت بـ`DROP FUNCTION` ولم تُعد بنفس التوقيع | 19 (15 في `public`، 4 في `app_private`) |
| دوال `public` موجودة في الـfixture فقط (لم يُعِد أي migration من السلسلة كتابتها نصياً) | 38 (منها `apply_monthly_planning_run` و`replace_monthly_planning_run` و`reassign_fahrtenbuch_trip`؛ بعضها عُدّل عبر الكتالوج) |
| دوال في السلسلة القديمة فقط، غائبة عن الـfixture (🔎 غالباً غير موجودة في الإنتاج) | 4: `create_user_profile_manual(uuid,text,text,text)`، `get_all_user_profiles()`، `get_current_user_email()`، `is_support_admin()` |
| Triggers تعرّف بنص صريح (`CREATE TRIGGER`) في السلسلة / في الـfixture | 98 / 25 (+ triggers تُنشأ ديناميكياً لكل جدول، انظر 6.4) |
| Views | 1 (`public.abrechnung_weekly`) |
| Buckets تُنشأ في السلسلة | 5 (+ 2 أُنشئت خارجها) |

- ✅ رموز الصلاحية في الجداول أدناه: `a` = anon، `u` = authenticated، `s` = service_role، `P` = PUBLIC؛ `—` = لا أحد من أدوار الـAPI (المالك فقط). «D» = SECURITY DEFINER، «I» = SECURITY INVOKER.

## 1. خريطة عامة: كيف يصل المتصفح إلى قاعدة البيانات

- ✅ لا يوجد خادم تطبيق خاص بنا؛ المتصفح يتحدث مباشرة مع PostgREST (`supabase.from(...)` و`supabase.rpc(...)`)، ومع GoTrue، ومع Storage، ومع دوال Edge عبر Kong (`/functions/v1/<name>`)، ومع خدمة Excel (`/export/v1/workbook`).
- ✅ ثلاث طبقات للصلاحية تتكرر في كل مسار: (1) سياسات RLS على الجداول (يوثقها PART_03)، (2) دوال SECURITY DEFINER في `public` تفحص المتصل بنفسها (`auth.uid()`، `get_active_company_id()`، `current_role_permits()`، `platform_can()`)، (3) دوال Edge تعمل بمفتاح `service_role` وتطبق الفحص في الكود (`supabase/functions/_shared/platform-access.ts`، `manage-users-routes.ts`).
- ✅ المخطط `app_private` لا يملك أيٌّ من أدوار الـAPI صلاحية USAGE عليه؛ لا يُصل إليه إلا عبر دالة DEFINER في `public` (`supabase/migrations/20260915100000_app_private_schema.sql`، وفحوص ذاتية في كل migration لاحق). 🔎 من الجرد: **لا توجد دالة واحدة في `app_private` ممنوحة EXECUTE لـ`anon` أو `authenticated` أو `service_role`** بعد حساب الحلقات الديناميكية (كل كتل المنح فيها `REVOKE … FROM PUBLIC, anon, authenticated[, service_role]` دون `GRANT`).

```mermaid
flowchart LR
  B[المتصفح React SPA] -->|PostgREST: from/rpc + JWT| PG[(PostgreSQL: public)]
  B -->|/auth/v1| GT[GoTrue]
  B -->|/storage/v1| ST[Storage API]
  B -->|/functions/v1/name| MR[main router: JWT أو anon key]
  B -->|/export/v1/workbook| EX[export-service Python]
  MR --> EF[Edge worker + FUNCTION_ENV]
  EF -->|service_role أو توكن المتصل| PG
  EF -->|SMTP| MAIL[Resend / Mailpit]
  EF -->|HTTPS| RD[Reidey API]
  EX -->|GET /auth/v1/user فقط| GT
  PG -->|SECURITY DEFINER| AP[(app_private: غير مكشوف)]
  ST -->|RLS على storage.objects| PG
  CRON[host cron] -->|service_role| MR
```

## 2. مساعدات الـtenancy والأدوار (Tenancy helpers)

هذه الدوال هي «المحمولات» التي تقرؤها سياسات RLS وبقية الـRPCs. كلها `STABLE` و`search_path` مثبّت.

| الدالة | D/I | EXECUTE | أحدث تعريف | ماذا تفعل | المستدعي المباشر |
|---|---|---|---|---|---|
| `get_active_company_id()` | D | u,s | `20260917140000_platform_support_sessions.sql:439` + تعديل كتالوجي `20261015170000_remove_free_trial.sql:160` | الشركة التي يحق للمتصل لمس بياناتها التشغيلية أو NULL: حساب ليس `inactive/suspended/deactivated`، شركة `approved`، `status` = `active` (بعد إزالة `trial`)، اشتراك `active` غير منتهٍ؛ وإلا الشركة المفتوحة في سياق منصّة | `src/contexts/SuperAdminContext.tsx`، `supabase/functions/geocode-address/index.ts`؛ وكل سياسة أعمال |
| `get_user_company_id()` | D | u,s | `20260917140000:394` | عضوية المتصل أيّاً كانت حالتها، أو شركة السياق لحساب منصّة بلا شركة؛ محمول «قشرة الحساب» وقراءة التخزين | السياسات فقط |
| `is_company_admin()` | D | a,u,s 🔎 | `20260917140000:555` | `user_profiles.role = 'admin'` مع شركة، أو حساب منصّة داخل جلسة دعم | السياسات (`drivers_delete`، حذف الاستيرادات والرحلات…) |
| `current_role_permits(page, need_edit)` | D | a,u,s 🔎 | `20261027120000_company_module_write_gate.sql:336` | بوابة الدور على صفحة؛ يرفض الكتابة إن كانت الوحدة مغلقة للشركة (`app_private.company_module_page_closed`)؛ حساب منصّة في جلسة دعم = نعم | السياسات، `supabase/functions/partner-connect/index.ts`، وRPCs التخطيط وGehaltsquittung |
| `platform_reads_company_data()` / `platform_writes_company_data()` | I | u | `20260917140000:605/619` | ثابت `false` منذ 3.4a (يبقيان لأن نص السياسات يسمّيهما) | السياسات |
| `platform_view_company_id()` / `platform_support_company_id()` | D | u | `20260917140000:353/368` | الشركة المفتوحة (أي وضع) / في وضع الدعم فقط | `_shared/platform-access.ts` (`platformSupportCompanyId`)، سياسات الكتابة في التخزين |
| `is_user_super_admin()` | D | u,s | `20260916110010_platform_staff_role_backfill.sql:82` | «يملك صف `platform_staff` نشطاً» عبر `platform_staff_role_of` (مقيّد بجلسة كلمة مرور) | `platform_whoami`، `otp_issue` |
| `company_role_save(text,text,jsonb,uuid)` / `company_role_delete(uuid)` | **I** | u | `20260923120000_company_named_roles.sql:426/587` | حفظ دور الشركة وصلاحياته في معاملة واحدة؛ INVOKER عمداً لتبقى RLS هي الحدّ | `src/components/RoleModal.tsx`، `src/components/RolesManagement.tsx` |
| `role_page_keys()` / `role_name_is_system_reserved(text)` | I | u,s | `20260923120000:377/199` | قائمة مفاتيح الصفحات (نسخة قاعدة البيانات من `PAGE_DEFINITIONS`) / هل الاسم اسم دور نظامي | الـtrigger `app_private.enforce_company_role_shape` و`company_role_save` |

ملاحظات مُتحقَّق منها:

- ✅ `is_company_admin()` و`current_role_permits()` يرجعان `false` فوراً عند `auth.uid() IS NULL` (`20260917140000:563-566`، `20261027120000:344-347`)؛ لكن الـmigrations لا تسحب EXECUTE من `anon` لأيٍّ منهما: `20260908104500_require_admin_on_admin_named_policies.sql:98-99` و`20260917140000:1319-1320` تسحبان من `PUBLIC` فقط، و`20260910120000_enforce_role_permissions_in_rls.sql:117-118` كذلك. هذا يخالف القاعدة المكتوبة في CLAUDE.md («Revoke from `PUBLIC, anon, authenticated`»)، وأثره محدود لأن الإجابة لـanon دائماً `false`. ❓ غير مؤكد ضد قاعدة البيانات الحية (الـfixture لا يحمل ACL).
- ✅ تُعدَّل عدة دوال عبر الكتالوج بدل إعادة كتابتها نصاً، فالنص النهائي لا يظهر في ملف واحد: `get_active_company_id` (`20261015170000:160`)، و`signup_insert_company` و`get_app_config` و`get_public_config` و`notification_candidates` في الملف نفسه، وRPCs التخطيط الخمس (`20260917130000_unified_tenant_policies.sql:924-944` ثم `20260923130000_permission_coverage.sql:361-405` ثم `20260928110000_planning_run_stores_switch_buffer.sql:131-170`)، وRPCs Gehaltsquittung الثلاث (`20260917130000:994-1017`، `20260919160000_gehaltsquittung_number_salary_year.sql:147`، `20260921110010_gehaltsquittung_refuses_platform_context.sql:112-141`، `20261006100000_receipt_for_retained_cash.sql:169`)، ودوال الشريك (`20261010100000`، `20261013100000`، `20261027150000`). كل منها يحمل فحصاً ذاتياً يتحقق من وجود المقطع المستبدَل مرة واحدة بالضبط. 💡 لقراءة النص الفعلي لهذه الدوال يجب سؤال قاعدة بيانات (staging) بـ`pg_get_functiondef`، لا قراءة ملف.

## 3. التخطيط الشهري والـFahrtenbuch

### 3.1 الـRPCs

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `apply_monthly_planning_run(jsonb)` | D | u,s | `tests/fixtures/schema.sql:40` + ثلاث رقع كتالوجية (انظر §2) | تطبيق خطة الشهر: صف `company_planning_runs`، تحديث أعمدة `assigned_driver_*`/`assignment_*` على الرحلات، استثناءات يدوية، `apply_summary_json` | `src/components/MonatsplanungAssignmentPreview.tsx` |
| `replace_monthly_planning_run(jsonb, uuid)` | D | u,s | fixture:1630 + الرقع | استبدال خطة مطبّقة (أرشفة القديمة) | المكوّن نفسه |
| `reassign_fahrtenbuch_trip(uuid,uuid,text,text,text,text)` | D | u,s | fixture:1350 + الرقع؛ صلاحياته `20260915140000_revoke_anon_from_guarded_functions.sql:78` | إعادة إسناد رحلة واحدة (يُستدعى في حلقة لنقل عدة رحلات) | `src/components/MonatsplanungStundennachweisPreview.tsx` |
| `delete_or_archive_monthly_planning_run(uuid)` | D | u,s | fixture:404 + الرقع | حذف/أرشفة تشغيل | `src/components/MonatsplanungAppliedRuns.tsx`، `src/hooks/useFahrtenbuch.ts` |
| `purge_old_monthly_planning_runs(integer, integer)` | D | u,s | fixture:1262 + الرقع | تنظيف تشغيلات قديمة | ✅ لا مستدعي في `src/` أو `supabase/functions/` |
| `monthly_plan_save(jsonb)` / `monthly_plan_confirm(uuid, boolean)` | D | u | `20260930100000_monthly_plan.sql:998/1180` | حفظ/تأكيد «الخطة الشهرية الجديدة» (`/monatsplan?art=standard`) | `src/utils/monthlyPlanPersistence.ts` |
| `vehicle_day_plan_save(jsonb)` / `vehicle_day_plan_confirm(uuid, boolean)` | D | u | `20261022140000_vehicle_day_plans.sql:861/1091` | حفظ/تأكيد توصية الورديات | `src/utils/vehicleDayPlanPersistence.ts` (لا شاشة تستدعيه بعد، بحسب CLAUDE.md) |
| `driver_month_assignment_save(jsonb)` / `_commit(uuid)` / `_release(uuid,text,text)` | D | u | `20261023120000_driver_month_assignments.sql:995/1248/1414` | إسناد السائقين لورديات الشهر | ✅ **لا مستدعي** في `src/` ولا في دوال Edge عند `2018fe6` (الإشارة الوحيدة اسم الجدول في `src/utils/backup.ts:170`) |
| `vehicle_availability_on(uuid,date,integer)` / `vehicle_day_plan_availability(uuid)` | I | u | `20261023130000_vehicle_availability.sql:524/648` | قراءة توفّر المركبة | ✅ لا مستدعي |
| `get_weekly_abrechnung` / `get_monthly_abrechnung` / `get_driver_weekly_abrechnung` / `get_driver_monthly_abrechnung` | **I** | u,s | fixture:954/844/822/776 | أرقام الـAbrechnung (تخضع لـRLS المتصل لأنها INVOKER) | `src/pages/AbrechnungPage.tsx`، `src/components/SalaryDetailsModal.tsx` (الأوليان)؛ ✅ لا مستدعي للأخريين |
| `get_business_month(date)` | I | P,a,u,s | fixture:670 | الشهر التجاري (1-indexed خلافاً لـ`weekCalculations.ts`) | SQL فقط |

- ✅ كل RPCs التخطيط الخمس القديمة تحلّ الشركة بـ`get_active_company_id()` منذ `20260917130000:924-944`، وتسأل `current_role_permits('documents', true)` منذ `20260923130000_permission_coverage.sql:361-405` (النص المُدرج حرفياً: `RAISE EXCEPTION 'Keine Berechtigung: die Rolle darf die Seite Dokumente nicht bearbeiten.' USING ERRCODE = '42501', HINT = 'not_authorized'`)، و`apply`/`replace` تحفظان `vehicle_switch_buffer_minutes` و`one_vehicle_per_driver_day` في `settings_json` منذ `20260928110000_planning_run_stores_switch_buffer.sql:131-170`.
- ✅ الـRPCs الأحدث (`monthly_plan_*`، `vehicle_day_plan_*`، `driver_month_assignment_*`) تتبع النمط نفسه نصاً: `auth.uid()` ثم `get_active_company_id()` ثم `current_role_permits('documents', true)`، مع `HINT` ثابت (`unauthenticated`، `no_company`، `not_authorized`) — مثال `20260930100000_monthly_plan.sql:1021-1035`.
- 🔎 **نقل الرحلات غير ذري:** لا توجد RPC «نقل متعدد»؛ الشاشة تكرر `reassign_fahrtenbuch_trip` لكل رحلة (موثّق في CLAUDE.md «Transfer application is not atomic»). هذا الجزء لم يُعِد قراءة الحلقة في المكوّن؛ يغطيه PART_07/08.
- ❓ نصوص هذه الدوال الخمس النهائية = نص الـfixture + ثلاث رقع؛ غير مؤكد ضد قاعدة البيانات الحية.

### 3.2 Triggers الـFahrtenbuch

| Trigger / الدالة | الجدول والتوقيت | التعريف | السلوك |
|---|---|---|---|
| `tg_protect_fahrtenbuch_immutable` → `protect_fahrtenbuch_immutable_fields()` (I، بلا `search_path` مثبّت) | `fahrtenbuch_trips` BEFORE UPDATE | trigger: `tests/fixtures/schema.sql:5077`؛ الدالة: `20261027170000_declined_trip_status.sql:156` | يرفض تغيير 33 عموداً (التاريخ، الأوقات، السيارة، المسار، كل المبالغ، `raw_data_json`، السائق الأصلي، `import_id`، `company_id`، `source_status`، `is_canceled`، `start_at`/`end_at`، `trip_status`، `needs_review`، `currency`، `source_row_key`، `declined_fee_cents`)؛ أعمدة `assigned_driver_*`/`assignment_*` وحدها قابلة للتعديل |
| `fahrtenbuch_imports_protect_finalized` → `prevent_finalized_import_delete()` (D) | `fahrtenbuch_imports` BEFORE DELETE | trigger: `20260908113000_close_data_loss_paths.sql:125`؛ الدالة: `20261016140000_company_complete_delete.sql:452` | يمنع حذف استيراد مرتبط بتخطيط منتهٍ؛ يتنحّى إذا كانت الشركة نفسها تُحذف |
| `fahrtenbuch_imports_a_refuse_simulated_import` → `fahrtenbuch_imports_refuse_simulated_import()` (I) | `fahrtenbuch_imports` BEFORE INSERT | `20261201130000_simulated_import_refused.sql:61/95` | يرفض أي استيراد جديد مُعلَّم كمحاكاة (HINT `simulated_import_refused`) |

- ✅ لا يملك `fahrtenbuch_trips` أي سياسة UPDATE (PART_03)، فكل كتابة على الإسناد تمر عبر RPCs أعلاه.
- 🔎 `protect_fahrtenbuch_immutable_fields()` تُظهر في الجرد EXECUTE لـ`PUBLIC` — هذا لا يعني شيئاً عملياً: دالة تُرجع `trigger` لا يمكن استدعاؤها عبر PostgREST ولا مباشرةً بـSQL.

## 4. الرواتب النقدية (Gehaltsquittung) والصندوق والـBelege والسائقون

### 4.1 الـRPCs

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `confirm_salary_cash_payment(uuid,uuid,numeric,date,text)` | D | u,s | `20260914140000_salary_cash_receipts.sql:363` + رقع: الشركة النشطة `20260917130000:994-1017`، سنة الراتب في الرقم `20260919160000_gehaltsquittung_number_salary_year.sql:147`، رفض سياق المنصّة `20260921110010_gehaltsquittung_refuses_platform_context.sql:112-141`، `attests` `20261006100000_receipt_for_retained_cash.sql:169` | في معاملة واحدة: إيصال `GQ-YYYY-NNNN` بلا فجوات، صف `salary_payments` (`source_type = 'gehaltsquittung'`)، حركة نقد صادرة؛ idempotent على `request_id`؛ يقفل الراتب `FOR NO KEY UPDATE` | `src/lib/salaryCashReceipts.ts` |
| `void_salary_cash_receipt(uuid, text)` | D | u,s | `20260914140000:560` + الرقع نفسها + فرع `books_cash` (`20261004110000_issue_receipt_for_existing_cash_payment.sql`) | إلغاء: الإيصال يبقى `voided`؛ يحذف الدفعة ويعيد النقد يوم الإلغاء، إلا لإيصال `books_cash = false` فيُعلَّم فقط | نفسه |
| `attach_salary_cash_receipt_signed_copy(uuid, text)` | D | u,s | `20260914140000:654` + الرقع | ربط نسخة موقّعة (مسار جديد في bucket `salary-receipts`) | نفسه |
| `issue_salary_cash_receipt(uuid, uuid, text)` | D | u,s | `20261004110000:130` (ثم `20261006100000`) | إيصال مرقّم لدفعة نقدية موجودة (`manual` أو `weekly_cash_difference`) **دون أي حركة في الصندوق** (`books_cash = false`)؛ `attests` = `cash_handover` أو `cash_retained` | نفسه |
| `record_cash_movement(uuid,text,numeric,date,text)` | D | u,s | `20261003130000_cash_manual_movements.sql:51` | حركة صندوق يدوية؛ يرفض سياق المنصّة (`platform_session_not_allowed`) ثم يطلب `current_role_permits('cash-balance', true)` (`:64-81`) | `src/lib/cashMovements.ts` |
| `next_document_number(uuid,text,integer)` | I | s | `20260914140000:86` | عدّاد بلا فجوات في `document_counters` | داخل الـRPCs |
| `get_current_cash_balance(text)` | I | u,s | fixture:721 | قديم | ✅ لا مستدعي (🔎 LEGACY) |
| `receipt_number_next(uuid)` | D | u,s | `20261005100000_receipt_number_is_server_generated.sql:96` | رقم Beleg | `src/utils/receiptNumber.ts` |
| `receipt_ocr_allow()` | D | u | `20261005110000_receipt_ocr_is_gated_and_limited.sql:68` (منح `:131-132`) | بوابة قراءة Beleg بالذكاء الاصطناعي: `auth.uid()`، `get_active_company_id()`، `current_role_permits('receipts', true)`، ميزانية ساعية لكل حساب؛ تسجّل كل نداء وترجع قيمة لا استثناء | `supabase/functions/extract-receipt/index.ts:151` |
| `receipt_business_date(date, time)` | I | a,u,s | `20261109100000_receipt_business_date.sql:54` | قاعدة 04:00 للـBeleg (دالة نقية) | العمود المولَّد `receipts.business_date` |
| `driver_delete_check(uuid)` | D | u | `20261127130000_driver_delete_guard.sql:306` | `{ok, deletable, blockers}` قبل حذف سائق | `src/utils/driverDelete.ts` |
| `driver_next_personalnummer()` | D | u,s | `20261126100000_driver_defaults.sql:143` | الرقم الوظيفي التالي لتعبئة النموذج | `src/components/DriverModal.tsx` |

- ✅ رقعة `20260921110010` تُدرج قبل فحص الصلاحية رفضاً بـ`42501` و`HINT = 'platform_session_not_allowed'` لأي متصل داخل سياق منصّة (شرط: شركة نشطة دون عضوية). يتكرر الرفض نفسه نصاً في `issue_salary_cash_receipt` (`20261004110000:160-165`) و`record_cash_movement` (`20261003130000:71-76`).

### 4.2 الـTriggers

| Trigger | الجدول | التعريف | السلوك |
|---|---|---|---|
| `salary_payments_receipt_guard` → `guard_salary_receipt_payment()` (D) | `salary_payments` | `20260914140000:344` / الدالة `:292` | يرفض تعديل/حذف/إدراج مزوّر لدفعة تخص إيصالاً |
| `salary_payments_issued_receipt_guard` → `guard_issued_receipt_payment()` (D) | `salary_payments` | `20261004110000:330` / `:306` | يقفل دفعة يدوية لها إيصال حيّ |
| `update_salary_payment_status()` (I) | `salary_payments` → `salaries` | `20260914140000:227` | يحدّث حالة الراتب بعد كل دفعة |
| `drivers_assign_personalnummer` | `drivers` BEFORE INSERT | `20261126100000_driver_defaults.sql:137` | يرقّم سائقاً نشطاً بلا رقم، تحت قفل استشاري لكل شركة |
| `drivers_delete_guard` → `app_private.drivers_delete_guard()` (D) | `drivers` BEFORE DELETE | `20261127130000:299` / `:269` | يرفض حذف سائق له مراجع (23503، `HINT driver_has_references`) عبر `app_private.driver_references()` (`:239`) التي تقرأ الكتالوج وقت التنفيذ |
| `app_private.record_receipt_edit()` | `receipts` | `20261109100000:312` | يسجل كل تعديل لـBeleg (يتخطى العمود المولَّد) |

## 5. الفوترة والاشتراك (Billing & Subscription)

### 5.1 النمط المشترك لكتابات المنصّة

- ✅ كل RPC كتابة للمنصّة يمر بـ`app_private.platform_rpc_authorize(capability, category, action, company, target_type, target_id)` (`20260916130000_platform_write_rpcs.sql:192`) ثم `app_private.platform_rpc_record`/`platform_rpc_finish` (`:130/:164`)؛ النتيجة `{success, reason, error}` وصف تدقيق واحد (`ok`/`error`/`denied`، و`denied` محدود بـ30 في الدقيقة لكل فاعل). المنح: حلقة `20260916130000:1386-1409` تسحب من `PUBLIC, anon, authenticated, service_role` ثم تمنح `authenticated` فقط.
- ✅ المتصفح يستدعيها عبر `src/lib/platformRpc.ts` الذي يرمي جملة `error` الألمانية.

### 5.2 الـRPCs

| الدالة | D/I | EXECUTE | التعريف | القدرة / ماذا تفعل | المستدعي (عند `2018fe6`) |
|---|---|---|---|---|---|
| `compute_plan_price(text,integer,text,boolean)` | D | u,s | `20261026120000_plan_catalogue.sql:561` | سعر الخطة من دفتر الأسعار/كتالوج الخطط (سنتات صحيحة)؛ التوقيعان الأقدم أُسقطا | SQL (`get_public_config`، الفواتير) |
| `platform_invoice_quotes(integer,integer)` | D | u | `20261026120000:592` | عروض أسعار الفواتير للوحة | `src/lib/platformBillingClient.ts` |
| `platform_plans_list()` / `platform_plans_save(jsonb,integer)` | D | u | `20261026120000:826/875` | كتالوج الخطط `public.plans` | `src/lib/platformPlansClient.ts` |
| `generate_invoice_number(integer)` | D | u,s | `20260924110000_billing_reads_need_a_capability.sql:582` | رقم فاتورة؛ NULL لمن لا يملك `billing.manage` (`:593-594`) | `src/components/GenerateInvoicesModal.tsx:118` |
| `redeem_activation_code(text)` | D | u,s | `20260919150000_subscription_coverage.sql:1074` | يسجّل فترة تغطية ويعيد الحساب؛ يقرأ عضوية المتصل عمداً لا الشركة النشطة (هو طريق الخروج من الحظر) | `src/pages/ActivationPage.tsx` |
| `preview_activation_code(text)` | D | u,s | `20260916130020_close_code_and_note_holes.sql:137` | معاينة رمز تفعيل | `ActivationPage.tsx` |
| `update_company_subscription_manual(uuid,text,timestamptz,timestamptz,text,text)` | D | u,s | `20260919150000:1308` | `billing.manage`؛ يسجّل فترة (`suspended` = فترة لا تمنح وصولاً، ولا يكتب `companies.status`) | `ManualSubscriptionModal.tsx` |
| `platform_company_set_plan(uuid,text,text,integer)` | D | u | `20260919150000:1446` | يكتب `companies.plan` ويحمل الخطة على فترات التغطية الحالية والمستقبلية | `CompanyTariffCard.tsx` |
| `platform_company_set_approval(uuid,text,text)` | D | u | `20260919150000:1542` | موافقة/رفض/تعليق (التعليق يكتب `companies.status`) | `PlatformApprovalsPage.tsx` |
| `platform_company_create` / `_update` / `_set_status` / `_lifecycle` | D | u | `20260916130000:328/383/529/571` (+رقعة `20261015170000`) | `companies.lifecycle`؛ `_set_status` ✅ بلا مستدعي في المتصفح عند `2018fe6` (يبقى للتراجع) | `src/pages/CompaniesPage.tsx` |
| `platform_subscription_assign(uuid,uuid,integer,text)` | D | u | `20260916130000:754` | `billing.manage` | `AssignSubscriptionModal.tsx` |
| `platform_invoice_mark_paid(uuid,bigint,timestamptz,text)` | D | u | `20260921130000_invoice_reapply_keeps_void.sql:431` | المبلغ بالسنتات؛ الوحيد الذي يمرر `p_reinstate => true` | `MarkPaidModal.tsx` |
| `platform_invoice_mark_unpaid(uuid)` / `platform_invoice_cancel(uuid)` | D | u | `20260919170000_subscription_invoice_coverage.sql:640/698` | يحرّك صف التغطية للفاتورة | `SubscriptionBillingPage.tsx` |
| `platform_invoice_delete(uuid)` | D | u | `20261021120000_platform_invoice_delete.sql:38` | حذف فاتورة | `SubscriptionBillingPage.tsx` |
| `platform_discount_code_save` / `_set_active` / `_delete` | D | u | `20260916130000:1178/1280/1314` | `codes.manage` | `DiscountCodesManagement.tsx` |
| `revoke_activation_code` / `delete_activation_code` / `hide_activation_code` | D | u,s | `20260916130000:1128/1052/1095` | `codes.manage` عبر `platform_rpc_authorize` (`:1064/:1107/:1140`) | `ActivationCodesManagement.tsx` |
| `redeem_discount_code(text,uuid,text,text,integer)` | D | s | `20260911120000_redeem_discount_code_rpc.sql:80`؛ المنح صُحّحت في `20260915110000_revoke_anon_from_unguarded_functions.sql:34` | مطابقة دقيقة `upper(code) = upper(trim(p_code))` (`:107-117`) | داخل `signup_complete` (`20260915100200_signup_rpcs.sql:245`) و`oauth_signup_create_company` (`20261016160000_google_registration_without_marker.sql:164`) |

### 5.3 النواة في `app_private`

| الدالة | D/I | التعريف | الدور |
|---|---|---|---|
| `recompute_company_subscription(uuid)` | D | `20260920150000_recompute_keeps_assigned_plan.sql:148` | **الكاتب الوحيد** لـ`subscription_status`/`subscription_expires_at` ومشتق `plan` |
| `subscription_coverage_record(…)` | D | `20260919150000:478` | تسجيل فترة + إبطال اختياري + إعادة حساب |
| `subscription_invoice_apply(uuid, boolean)` | D | `20260921130000:274` | صف تغطية واحد لكل فاتورة، يُحرَّك في مكانه |
| `subscription_invoices_apply_all()` / `recompute_all_company_subscriptions()` | D | `20260919170000:449` / `20260919150000:449` | الاكتساحان الليليان — 🔎 **لا يستدعيهما شيء** في الكود؛ CLAUDE.md يقول إن ربطهما خطوة host لم تُثبَّت |
| `refuse_direct_subscription_write()` | **I** (عمداً) | `20260920120000_subscription_direct_write_wall.sql:150` | trigger على `companies` يرفض (42501) تغيير الأعمدة الخمسة من `anon`/`authenticated`/`service_role` |
| `subscription_column_writes()` | I | `20260920120000:257` | قارئ كتالوج يعدّد كل دالة تكتب الأعمدة الخمسة (للفحص الذاتي وللـkit) |
| `pin_billing_company_id` (public) | — | `20260917130000:818` | trigger يمنع نقل فاتورة/اشتراك إلى شركة أخرى |

### 5.4 ملاحظات مُتحقَّق منها

- ✅ **عند `2018fe6` توجد كتابتان للمنصّة لا تمران بـRPC مدقَّق:** توليد الفواتير يُدرج مباشرة في `subscription_invoices` من المتصفح (`git show 2018fe6:src/components/GenerateInvoicesModal.tsx` الأسطر 118-144)، وإدارة رموز الإحالة تكتب جدول `referrals` مباشرة (`git show 2018fe6:src/components/ReferralCodesManagement.tsx` الأسطر 115-143). هذا يخالف قاعدة CLAUDE.md «Every platform write is one RPC … exactly one audit row». 🔎 #446 (`e93cbfe`، لاحق للتدقيق، غير مفحوص هنا) حوّلهما إلى RPCs مدقَّقة بحسب وصفه.
- ✅ دالة Edge `validate-discount-code` (القسم 13) تبحث بـ`.ilike("code", code.trim())` (`supabase/functions/validate-discount-code/index.ts:54-58`) بينما الاسترداد يطابق حرفياً؛ انظر ISSUE 04-03.

## 6. طاقم المنصّة، السياقات، والتدقيق (Platform staff & audit)

### 6.1 الهوية والقدرات

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `platform_can(text)` | D | u | `20260916110000_platform_staff_and_audit_log.sql:441` | هل يملك المتصل القدرة (عبر مصفوفة القدرات) | `supabase/functions/_shared/platform-access.ts`، كل سياسة/RPC منصّة |
| `platform_staff_role()` | D | u | `20260916110000:429` | الدور النشط أو NULL | SQL |
| `platform_can_manage_account(uuid)` | D | u | `20260916110000:528` | `staff.manage` لحساب طاقم، وإلا `company_users.manage` | `platform-access.ts` |
| `account_is_platform_staff(uuid)` | D | s | `20260916110010_platform_checks_read_staff.sql:638` | هل للحساب صف طاقم (حتى المعطَّل) | `platform-access.ts` (بمفتاح الخدمة) |
| `platform_whoami()` | D | u | `20260917140000:1234` | `{role, capabilities, company_context}` | `src/contexts/SuperAdminContext.tsx`، `supportSessionClient.ts`، `SetPasswordPage.tsx` |
| `platform_context_open(uuid,text,text)` / `_close(uuid)` / `_current()` | D | u | `20260917140000:1022/1156/1203` | فتح/إغلاق سياق `view` أو `support` على شركة (مسجَّل ومحدود زمنياً) | `src/lib/supportSessionClient.ts` (`_current` ✅ بلا مستدعي) |
| `platform_audit_record(text,text,text,uuid,text,text,jsonb,jsonb)` | D | u | `20260916150000_platform_audit_record_allowlist.sql:60` | باب دوال Edge إلى سجل التدقيق: فئتا `read`/`write` فقط، قائمة إجراءات مسموحة (`app_private.platform_edge_audit_actions()`، أحدثها `20261016140000:403`)، 120 صفاً/دقيقة | `platform-access.ts` |
| `platform_staff_add(uuid,text,text)` / `_enable(uuid)` | D | u | `20260923110000_platform_staff_roles.sql:92/153` | `staff.manage`؛ الأدوار الأربعة قابلة للمنح منذ هذا الملف | `platformStaffClient.ts`، `supabase/functions/platform-staff/index.ts` |
| `platform_staff_disable(uuid)` | D | u | `20260916130010_platform_staff_rpcs.sql:121` | مع حماية «آخر مالك» وقفل استشاري | `platformStaffClient.ts` |
| `platform_staff_set_role(uuid,text,text)` | D | u | `20260923140000_platform_staff_set_role.sql:128` | تغيير الدور | `platformStaffClient.ts`؛ وعند `2018fe6` أيضاً مسار `/set-role` في `platform-staff` (`git show 2018fe6:supabase/functions/platform-staff/index.ts` السطر 407) — أُزيل لاحقاً في #446 |
| `platform_company_delete(uuid,text)` / `_delete_preview(uuid)` | D | u | `20261016140000_company_complete_delete.sql:298/262` | الحذف الكامل لشركة (`companies.hard_delete`، مالك فقط) | `platform-staff` (مسار `/delete-company`، سطر 459 عند `2018fe6`)، `src/lib/platformCompanyDeletion.ts` |
| `platform_company_set_module(uuid,text,boolean,text)` | D | u | `20261025120000_company_modules.sql:255` | فتح/إغلاق وحدة لشركة | `CompanyModulesCard.tsx` |
| `platform_self_email_change_check(uuid,text)` / `_record(uuid,text,text,text,uuid)` | D | s | `20260919140000_platform_self_email_change.sql:195/309` | تغيير بريد حساب المنصّة بلا رمز: حساب محظور مرفوض، 5 تغييرات/ساعة، صف `attempt` قبل التغيير | `supabase/functions/platform-staff/email-change.ts` |

### 6.2 نماذج القراءة المدقَّقة (Read models)

كلها D، `authenticated` فقط، `VOLATILE` (تُستدعى بـPOST)، تتحقق من الوسائط (`22023`)، ثم `platform_can`، ثم تكتب صف `read` واحداً عبر `app_private.platform_read_record` (`20260916140000_platform_read_models.sql:258`). الرفض قيمة مرجعة `{"ok": false, "reason": "not_authorized"}`.

| الدالة | التعريف | القدرة | المستدعي |
|---|---|---|---|
| `platform_companies_list(…)` | `20260916140000:633` | `companies.read` | `src/lib/platformDirectoryClient.ts` |
| `platform_vehicles_list` / `platform_drivers_list` / `platform_users_list` | `20260916140000:720/781/841` | `business.read` | `platformDirectoryClient.ts` |
| `platform_audit_list(…)` | `20260916140000:906` | `audit.read` للكل، وإلا صفوف المتصل | `platformAuditClient.ts` |
| `platform_staff_list(text,text,integer,integer)` | `20260920140000_platform_staff_list.sql:195` | `staff.manage` | `platformStaffClient.ts` |
| `platform_invoices_list` / `platform_subscriptions_list` | `20260924110000:454/522` | `billing.manage` | `platformBillingClient.ts` |
| `platform_uber_pull_status_list` / `platform_uber_history_list` / `platform_partner_connection_list` / `platform_company_operations` | `20261203120000_platform_operations_read_models.sql:406/455/496/540` | `business.read` | `src/lib/platformOperationsClient.ts` |

### 6.3 النواة في `app_private`

| الدالة | D/I | التعريف | الدور |
|---|---|---|---|
| `audit_write(…)` | D | `20260919130000_platform_amr_check.sql:698` | الكاتب الوحيد لـ`platform_audit_log`؛ الدور يُقرأ من `platform_staff_role_of_account` |
| `platform_staff_role_of(uuid)` | I | `20260919130000:444` | الدور **مشروطاً بجلسة كلمة مرور** (`jwt_has_subject` + `session_amr_permits_platform`) |
| `platform_staff_role_of_account(uuid)` | I | `20260919130000:394` | «حقيقة الحساب» دون شرط الجلسة |
| `jwt_amr()` | I | `20260920100000_storage_support_sessions.sql:212` | قراءة `amr` من وثيقة الـJWT نفسها التي جاء منها `sub` (مع شكل storage-api) |
| `session_amr_permits_platform()` | I | `20261027140000_platform_amr_admits_passkey.sql:109` | allow-list: `password` (ومنذ هذا الملف مفاتيح المرور) دون `oauth`/`sso/saml`/`anonymous` |
| `platform_capability_matrix()` | I | `20261015150000_capability_matrix_support_lifecycle_audit_read.sql:50` | مصفوفة الدور × القدرة، مكتوبة مرة واحدة |
| `platform_rpc_authorize` / `_record` / `_finish` | D | `20260916130000:192/130/164` | بوابة كتابات المنصّة وحدّ الـ`denied` |
| `platform_audit_purge()` | I | `20260921100000_platform_audit_retention.sql:222` | الاحتفاظ: `read` 12 شهراً، والباقي 36؛ يشغّله cron على الـhost |
| `platform_audit_log_refuse_change()` | **I** (عمداً) | `20260921100000:194` | trigger إلحاق-فقط على السجل (`ENABLE ALWAYS`)؛ الاستثناء الوحيد علامة الـpurge |
| `platform_staff_keep_owner()` | D | `20260916110000:309` | يمنع إزالة/تعطيل/تخفيض آخر مالك نشط |
| `platform_staff_sync_profile()` | D | `20260919130000:478` | يبقي `user_profiles.is_super_admin` متزامناً مع `platform_staff` |

### 6.4 Triggers جلسات الدعم والحراسة

| Trigger / الدالة | أين | التعريف | السلوك |
|---|---|---|---|
| `refuse_read_only_context_write()` (D) | BEFORE على كل جدول مستأجر تقرأ سياساته `get_active_company_id()` (تُنشأ في حلقة) | `20260920110000_support_write_audit.sql:427` (التعريف الأول `20260917140000_platform_support_sessions.sql:676`) | يرفض كتابة سياق `view`، ويضبط العلم المحلي `app_private.support_write_context` لحساب منصّة بلا شركة |
| `record_support_write()` (D) | AFTER … FOR EACH ROW على الجداول نفسها، `WHEN` العلم غير فارغ | `20260920110000:559` | صف تدقيق `support_write.<table>.<op>` لكل صف تكتبه جلسة دعم، مع إخفاء الحقول الحساسة (`support_write_redaction_pattern`) |
| `arm_support_shell_write()` (D) + ثلاثة `record_support_shell_write_*` | `company_settings` و`user_profiles` | `20260921110000_platform_shell_writes_need_support_session.sql:214` | تسجيل كتابات القشرة داخل جلسة دعم فقط |
| `guard_company_hard_delete()` (D) | `companies` BEFORE DELETE | `20260920110000:502` | يرفض الحذف الكامل لحساب يحمل سياقاً مفتوحاً (`company_delete_context_open`) |
| `enforce_user_profile_privilege_guard()` (D) | `user_profiles` | `20260919130000_platform_amr_check.sql:524` | لا كتابة بلا `sub`؛ لا تغيير `user_id`/`company_id`؛ `is_super_admin` = ما يقوله `platform_staff` فقط |
| `app_private.enforce_company_role_shape()` / `enforce_user_profile_role_scope()` | `roles` / `user_profiles` | `20260923120000_company_named_roles.sql:241/319` | منع دور شركة باسم دور نظامي (`admin`) ومنع ربط ملف بدور شركة أخرى |

- 🔎 عدد الجداول التي تحمل الزوج `refuse_read_only_context_write` + `record_support_write` يُشتق وقت التنفيذ من الكتالوج (حلقة `EXECUTE format(...CREATE TRIGGER refuse_read_only_context_write...)` في `20260917140000_platform_support_sessions.sql:798` وحلقة `record_support_write` في `20260920110000_support_write_audit.sql:744`)، لذلك لا يظهر في الجرد النصي كـ`CREATE TRIGGER` منفصلة؛ CLAUDE.md يذكر 36 جدولاً مستأجراً. غير مؤكد ضد قاعدة البيانات الحية.

## 7. الإعدادات ودفتر الأسعار والإعلانات والصفحات القانونية (Settings)

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `platform_settings_get(text)` | D | u | `20260917120000_plan_features_complete.sql:308` | قراءة مفتاح إعداد: `settings.read`، و`billing` لمفتاح `price_book` وحده؛ صف `read` لكل نداء؛ حد 120 صفاً/دقيقة لكل فاعل | `src/lib/platformSettingsClient.ts` |
| `platform_settings_put(text,jsonb,integer)` | D | u | `20260917120000:367` | كتابة بإصدار متوقع: `pricing.manage` لـ`price_book`، و`settings.manage` (مالك فقط) لغيره؛ يرفض `plan_features` ينقصه مفتاح | نفسه |
| `get_public_config()` | D | **a**,u | `20261026120000_plan_catalogue.sql:695` | دفتر الأسعار/الخطط للزائر المجهول (صفحة الهبوط والتسجيل) | `src/contexts/AppConfigContext.tsx` |
| `get_app_config()` | D | u | `20261026120000:711` | + خريطة الميزات، الأعلام، الإعلانات السارية للشركة النشطة | نفسه |
| `platform_announcements_list()` / `platform_announcement_save(uuid,jsonb,integer)` / `platform_announcement_delete(uuid,integer)` | D | u | `20260920130010_platform_announcements.sql:329/384/507` | الإعلانات (`settings.read` دون billing للقراءة، `settings.manage` للكتابة)، مدقَّقة | `src/lib/announcementsClient.ts` |
| `get_legal_pages()` | D | **a**,u | `20260921120000_legal_pages.sql:489` | `legal.impressum` و`legal.privacy` فقط (لا يقرأ `seller`)، STABLE، بلا تدقيق | `src/lib/legalPagesClient.ts` |
| `mail_delivery_settings(text)` | D | s | `20260920130000_platform_settings_mail_flags.sql:563` | اسم المرسل وتجاوزات قوالب البريد لدوال Edge | `supabase/functions/_shared/mail-template.ts` (عبر `loadMailDeliverySettings`) |
| `platform_invoice_seller()` | D | u | `20260920130000:511` | بيانات البائع لـPDF الفاتورة (`companies.read`)، صف `read` | `platformSettingsClient.ts` / `SubscriptionBillingPage` |

النواة في `app_private` (كلها بلا منح لأي دور API):

| الدالة | D/I | التعريف | الدور |
|---|---|---|---|
| `platform_settings_problem(text,jsonb)` | I | `20261015160000_first_month_price.sql:102` | **المدقّق الوحيد** لشكل كل مفتاح؛ يوزّع إلى `_problem_3_10` (`20260919120000:225`)، `_problem_mail` (`20260920130000:145`)، `_problem_flags` (`:266`)، `_problem_legal` (`20260921120000:169`) |
| `platform_settings_rate_limited(uuid)` | I | `20260920130000:478` | ميزانية 120 صفاً/دقيقة مشتركة للقراءة والكتابة |
| `platform_settings_audit_actions()` | I | `20260920130000:457` | قائمة إجراءات الإعدادات التي تعدّها الميزانية |
| `plan_feature_keys()` | I | `20260917120000:110` | مفاتيح الميزات التي يجب أن تسمّيها `plan_features`؛ يقارنها `src/utils/planFeatures.test.ts` |
| `platform_setting_value` / `_readable` / `_write_capability` / `_is_pricing` | I | `20260916150000_platform_settings.sql:166/202/216/188` | قراءة القيمة وتحديد القدرة المطلوبة لكل مفتاح |
| `company_module_keys` / `_locked_keys` / `_pages` / `_page_closed` | I | `20261025120000_company_modules.sql:173/203`، `20261027120000_company_module_write_gate.sql:217/282` | وحدات الشركة (Module) وإغلاق صفحاتها |

- ✅ `app_private.signup_trial_days()` الذي يصفه CLAUDE.md في فقرة «The trial» **محذوف**: `DROP FUNCTION app_private.signup_trial_days();` في `20261015170000_remove_free_trial.sql:194`، و`20261026120000:1400-1402` يفحص ذاتياً ألا تستدعيه أي دالة. التعارض موثّق في رأس قسم Plan gating في CLAUDE.md نفسه («history»)، لكن فقرة «Thirteen keys exist … The trial» ما زالت تصف السلوك القديم. (يُحال إلى PART_03/PART_10.)
- 🔎 مفتاح `invoice` يُحرَّر من `src/pages/PlatformSettingsPage.tsx:618`، ولم أجد قارئاً له خارج شاشة الإعدادات في `supabase/functions` أو منشئ PDF الفاتورة، وهو ما يقوله CLAUDE.md («stored and still read by nothing»).

## 8. رموز الاستخدام الواحد (OTP) والتسجيل وتسجيل الدخول عبر Google

كل الدوال العامة هنا **`service_role` فقط** (لا يملك `anon` ولا `authenticated` الـEXECUTE)، وتُستدعى من دوال Edge وحدها. الحالة الأمنية في جداول `app_private` (`otp_challenges`، `otp_send_events`، `pending_signups`، `pending_oauth_signups`) التي لا يملك أي دور API عليها `USAGE` (✅ لا يوجد في أي ملف هجرة `GRANT USAGE ON SCHEMA app_private` لدور API؛ الحلقة الوحيدة `20260919120000:769` ترفض ذلك صراحة).

### 8.1 OTP

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `otp_issue(uuid,text,text,uuid,text,uuid,text,inet,uuid)` | D | s | `20260916130010_platform_staff_rpcs.sql:205` (أصلها `20260915100100_otp_rpcs.sql`) | يقرر الأهلية، يطبق الحدود (60 ث تهدئة، 5 لكل عنوان و20 لكل IP في الساعة)، يخزّن `HMAC(OTP_PEPPER, challenge:code)` فقط | `supabase/functions/_shared/otp.ts` |
| `otp_verify(uuid,text,text,uuid)` | D | s | `20260915100100:348` | يعدّ المحاولة **قبل** المقارنة (5 محاولات)؛ النتيجة قيمة مرجعة لا استثناء | نفسه |
| `otp_open_challenge(text,text,uuid)` / `otp_mark_send_failed(uuid)` | D | s | `20260915100100:308/277` | فتح تحدٍّ قائم / تعليم فشل الإرسال | نفسه |
| `otp_purge(interval)` | D | s | `20260915100100:534` | تنظيف الرموز القديمة | `deploy/otp-housekeeping.sh` (cron على الـhost، خارج الكود المفحوص) |
| `app_private.platform_login_verified(uuid,uuid)` | D | — | `20260915100100:474` | ✅ بلا منح ولا مستدعي (تسجيل دخول المنصّة بلا خطوة ثانية) — LEGACY/غير مستعمل |

### 8.2 التسجيل بكلمة مرور

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `signup_create_company(…9 args)` | D | s | `20260916110010:654` | الشركة + ملف مالك `pending_invite` + صف `pending_signups` في معاملة واحدة؛ يرفض حساب طاقم منصّة | `supabase/functions/company-signup/index.ts:173` |
| `signup_discard(uuid)` / `signup_discard_unverified(text)` | D | s | `20260916110010:751` / `20260915100200_signup_rpcs.sql:332` | حذف تسجيل لم يُؤكَّد (من `pending_signups` فقط) | `company-signup/index.ts:111/216` |
| `signup_complete(uuid)` | D | s | `20260915100200:202` | تفعيل المالك واسترداد رمز الخصم بعد إدخال الرمز | `supabase/functions/otp-verify/index.ts:138-141` |
| `purge_unverified_signups(interval)` | D | s | `20260915100200:369` | تنظيف يومي | `deploy/otp-housekeeping.sh` |
| `app_private.signup_insert_company(…10 args)` | D | — | `20260919120000_platform_settings_seller_trial_invoice.sql:590`، ثم رقعة كتالوج في `20261015170000_remove_free_trial.sql:379` (إزالة التجربة) | **المكان الوحيد** الذي يكتب الشركة والمالك (slug، الدور، `active` بلا تواريخ تجربة) بـ`INSERT … ON CONFLICT (user_id) DO UPDATE` | الدالتان أعلاه و`oauth_signup_create_company` |

### 8.3 Google (OAuth)

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `oauth_session_reconcile(uuid)` | D | s | `20260916100020_oauth_signup_rpcs.sql:223` | بعد كل دخول Google: إلغاء تسجيل بكلمة مرور لم يُعتمد، قبول دعوة معلقة، و`platform_staff` قبل أي تغيير | `supabase/functions/_shared/oauth-account-core.ts` |
| `oauth_signup_create_company(…8 args)` | D | s | `20261016160000_google_registration_without_marker.sql:63` | تسجيل شركة لحساب Google جديد؛ يرفع SQLSTATE من الفئة `OA` لكل سبب | نفسه |
| `oauth_signup_discard(uuid)` / `purge_abandoned_oauth_signups(interval)` | D | s | `20260916100020:342/380` | حذف حساب Google بلا شركة وليس طاقماً | نفسه / housekeeping |
| `app_private.mark_pending_oauth_signup()` | D | — | `20260916100000_oauth_pending_signups.sql:90` | trigger `AFTER INSERT` على `auth.users`: `INSERT … ON CONFLICT DO NOTHING` واحد | GoTrue (ضمن معاملته) |
| `app_private.oauth_account_is_platform_staff(uuid)` | D | — | `20260916110010:620` | هل للحساب صف طاقم (حتى المعطَّل) — يسأله كل مسار تسجيل | الدوال أعلاه |

### 8.4 مزامنة `auth.users` → `user_profiles`

| الدالة | D/I | التعريف | ملاحظة |
|---|---|---|---|
| `sync_user_profile_email()` | D | `20260915100100:505` | trigger على `auth.users` ينسخ البريد |
| `sync_user_profile_role()` | I | fixture:1860 | ينسخ `roles.name` إلى `user_profiles.role` — النص الذي يقرؤه `is_company_admin()` كسلطة (انظر 6.4) |
| `handle_new_user()` | D | `20260908103000_harden_signup_role_assignment.sql:47` | ✅ **لا يستدعيها أي trigger**؛ على `auth.users` triggerان فقط (`mark_pending_oauth_signup`، `sync_user_profile_email`) — LEGACY. يتوافق مع CLAUDE.md. غير مؤكد ضد قاعدة البيانات الحية. |

- ✅ `oauth-account` ليست عامة: `verifyAuthenticatedCaller` (`supabase/functions/_shared/otp.ts:314-331`) يتحقق من الرمز عند GoTrue (`auth.getUser(token)` يثبت أن الجلسة ما زالت موجودة) ثم يطابق `sub` مع المستخدم، ويمرر `caller.userId` وحده إلى الـRPC (`oauth-account/index.ts:53-58`) لا معرّفاً من جسم الطلب.

## 9. الشريك (Reidey) وسحب أرباح Uber

هذا أكبر نطاق دوال بعد المنصّة: 83 دالة حيّة باسم `partner_*` أو `uber_*` أو `income_*` (✅ عدّ من الجرد بعد استبعاد المحذوفة).

### 9.1 الربط بالشريك واستلام الإرسالات

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `partner_connection_record(…7 args)` | D | s | `20261008110000_partner_token_seal.sql:88` | تخزين بيانات اعتماد الشريك **مختومة** (sealed) لا مجزّأة، لأن السحب يحتاج النص | `supabase/functions/partner-connect/index.ts:199` |
| `partner_sealed_token(uuid,text)` | D | s | `20261008110000:157` | قراءة الرمز المختوم لاستدعاء Reidey | `partner-pull`، `uber-earnings-pull`، `partner-intake`، `_shared/uber-pull-delivery.ts` |
| `partner_credential_company(text,text)` | D | s | `20261005120000_partner_identity.sql:105` | باب الحمولة: `X-Partner-Key` → HMAC → الشركة | `partner-intake/index.ts:509` |
| `partner_doorbell_resolve(text,text)` | D | s | `20261008170000_partner_doorbell.sql:74` | «الجرس»: يحل الأسطول إلى شركة ويطبّق حداً للمعدل حتى لأسطول مجهول | `partner-intake/index.ts:348` |
| `partner_receipt_submission_record(…15)` / `partner_note_submission_record(…12)` | D | s | `20261008140000:121` / `20261007110000:85` | تسجيل Beleg/ملاحظة؛ السائق يُحدَّد داخلها من رابط **مؤكَّد** فقط | `partner-intake/index.ts:156/219` |
| `partner_pull_record(uuid,text,text)` | D | s | `20261008120000:161` | ختم نتيجة السحب | دوال Edge الأربع |
| `partner_roster_apply(uuid,text,jsonb)` / `partner_vehicle_roster_apply(uuid,text,jsonb)` | D | s | `20261008120000:60` / `20261015110000:119` | كتابة قائمة سائقي/مركبات الشريك (اقتراحات) | `_shared/partner-pull-scope.ts` |
| `partner_drivers_import(text)` / `partner_vehicles_import(text)` | D | u,s | `20261128120000:251` / `20261015110000:291` | الاستيراد من القائمة إلى `drivers`/`cars` (يتخطى رابطاً فكّه شخص) | `src/lib/partnerFleetImport.ts` |
| `partner_driver_link_confirm(uuid,uuid)` / `_reject(uuid)` | D | u,s | `20261127120000:273/343` | تأكيد/رفض رابط بشرياً (`link_method = manual`) | `PartnerLinkProposals.tsx` |
| `partner_driver_link_unlink(uuid)` | D | u,s | `20261128120000:188` | فك رابط (يبقى السجل `unlinked_*`)؛ نفس بوابة التأكيد | `src/lib/partnerDriverLinks.ts` |
| `partner_earners_resolve(text,jsonb)` | D | u,s | `20261127120000:721` | الحل البشري لأصحاب أرباح غير مربوطين (وضع `inactive`) | `src/lib/uberBackfillDeps.ts` |
| `partner_submission_claim_driver(uuid)` | D | u | `20261005140000_partner_submissions.sql:257` (منح `:311-312`) | مطالبة إرسالات بسائق | ✅ **بلا مستدعي** في `src` أو `supabase/functions` |
| `partner_driver_resolve(…6)` | D | s | `20261005120000:221` | قديم | ✅ **بلا مستدعي** |

في `app_private`: `partner_driver_certain_match` (`20261127120000:113`، **القاعدة الوحيدة** لمطابقة الاسم)، `partner_driver_link_apply` (`:180`، كل ربط يمر بها ويطبّق الإرسالات المنتظرة)، `partner_place_earners` (`20261130110000:496`، يأخذ `p_caller` ولا يقرأ `auth.uid()`)، `partner_receipt_apply`/`partner_note_apply` (`20261013100000:163/256`)، و`partner_link_guard_unlink_record` (`20261128120000:141`، **I** عمداً ليكون `current_user` دور الـAPI).

### 9.2 السحب الصباحي لأرباح Uber

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `uber_pull_daily_candidates(integer,uuid)` / `uber_pull_claim_daily(uuid,date,date)` | D | s | `20261130100000_uber_pull_daily_for_every_company.sql:245/319` | الشركات المتصلة النشطة / مطالبة (شركة، يوم، صباح) | `_shared/uber-pull-delivery.ts` |
| `uber_pull_place_unlinked(uuid,jsonb)` | D | s | `20261127120000:764` | ربط/إنشاء سائقين **نشطين** بحد خمسة لكل نداء | نفسه |
| `uber_pull_note_skipped` / `_note_unlinked` / `_note_unmatched` | D | s | `20261016150000:40` / `20261130110000:155` / `20261202100000:87` | تسجيل المتخطّى وغير المربوط وغير المطابَق على صف التشغيل | نفسه |
| `income_uber_day_sync(uuid,jsonb,jsonb)` | D | s | `20261202100000_uber_unmatched_income.sql:222` | **الكاتب الوحيد** لصفوف Uber اليومية: يستبدل فقط السائق الذي تغيّرت أرقامه؛ يحجز `week_imported`/`manual_rows` | نفسه |
| `uber_pull_settle(uuid,text,text,integer)` | D | s | `20261016150000:91` | إغلاق التشغيل بنتيجته | نفسه |
| `income_import_uber(jsonb,boolean)` | D | u,s | `20261202100000:653` | زر الاستيراد اليدوي بالأيام | `UberEarningsImportModal.tsx`، `uberBackfillDeps.ts` |
| `uber_import_undo(boolean,text,jsonb)` | D | u,s | `20261016120000:311` | التراجع عن استيراد | `UndoImportCard.tsx` |
| `uber_pull_candidates` / `uber_pull_claim` / `income_import_uber_system` | D | s | `20261015130000:279/342/434` | ✅ بلا مستدعي — LEGACY يبقى للتراجع (كما يقول CLAUDE.md) |

- ✅ السحب الصباحي **ليس دالة Edge مستقلة**: يمر عبر `notify-expiries` بجسم `{"job":"uber_pull"}` (`supabase/functions/notify-expiries/index.ts:97-105`، يستورد `runUberPullJob` و`runUberHistory` في `:63-64`)؛ لذلك تحمل بيئة `notify-expiries` المتغيرين `PARTNER_SEAL_KEY` و`PARTNER_REIDEY_BASE_URL`.
- ✅ رافعة إيقاف السحب من اللوحة (`20261203120010`, #445) **ليست** في `2018fe6`؛ الإيقاف عند `2018fe6` صف `uber_pull_schedules.enabled = false` يكتبه `supabase_admin` يدوياً.

### 9.3 إعادة بناء التاريخ (Uber history)

| الدالة | D/I | EXECUTE | التعريف | الدور |
|---|---|---|---|---|
| `uber_history_state(uuid)` / `uber_history_report(uuid)` | D | s | `20261201140000:218` / `20261201120000:754` | حالة الخطة وتقريرها | 
| `uber_history_measure_save(uuid,jsonb,boolean,date)` / `uber_history_day_stage(…6)` / `uber_history_apply_week(uuid)` | D | s | `20261130120000:579` / `20261201140000:315/435` | القياس، التجهيز اليومي، التطبيق الأسبوعي — كلها من `_shared/uber-history-delivery.ts` |
| `uber_history_company_report()` / `uber_history_company_approve(text)` | D | u | `20261201100000:1244` / `20261201120000:953` | بطاقة «Freigeben» للمسؤول؛ ترفض `platform_session_not_allowed` قبل فحص المسؤول؛ المستدعي `src/lib/uberHistoryApproval.ts` |

وفي `app_private` نحو 27 دالة `uber_history_*`، أهمها `uber_history_week(uuid,date,boolean)` (`20261201100000:168`) التي يستدعيها التقرير والتطبيق معاً (فالمعاينة = ما يُنفَّذ)، و`uber_history_replacement_problem` (`:83`) فحص «إعادة الإدراج = ما حُذف» الذي يرفع `replacement_mismatch`، و`uber_history_hand_restore` (`20261130130000:551`) لاسترجاع صف يدوي مؤرشف.

- 🔎 نطاق Uber history هو أعقد كتلة SQL في المستودع (عدة هجرات متتالية في يومين تعيد تعريف الدوال نفسها). المراجعة الصحيحة له تحتاج قراءة الأحدث فقط من كل دالة؛ أُحيل تحليله الوظيفي إلى الجزء المختص بـUber.

## 10. الإشعارات وبريد الـAbrechnung والخطط الشهرية الجديدة وخطط المركبات

### 10.1 الإشعارات وبريد الـAbrechnung المجدول

| الدالة | D/I | EXECUTE | التعريف | ماذا تفعل | المستدعي |
|---|---|---|---|---|---|
| `notification_candidates(integer,integer,uuid)` | D | s | `20261015170000_remove_free_trial.sql:227` | المرشحون (شركات معتمدة ونشطة) مع نوافذ تُمرَّر من الكود (60 يوماً للـTÜV، 7 للتجربة) | `supabase/functions/_shared/notification-delivery.ts` |
| `notification_delivery_claim(uuid,text,uuid,text)` / `_settle(uuid,boolean,integer)` | D | s | `20260924100000_notification_delivery.sql:400/462` | **يطالب قبل الإرسال** بمفتاح الحدث (`period_key`) ولا يعيد المحاولة | نفسه |
| `abrechnung_schedule_candidates(integer,uuid)` / `abrechnung_delivery_claim(…4)` | D | s | `20261015120000_abrechnung_reminder.sql:147/218` | الجدولة الأسبوعية لبريد الـAbrechnung | `_shared/abrechnung-delivery.ts` |
| `abrechnung_delivery_settle(uuid,boolean,integer)` | D | s | `20261003120000_abrechnung_schedule.sql:501` | إغلاق الإرسال (الإرسالات مجمَّدة بعد الإرسال) | نفسه |
| `abrechnung_week_figures(uuid,date)` / `abrechnung_reminder_facts(uuid,date)` | D | s | `20261109100000_receipt_business_date.sql:145/242` | أرقام الأسبوع على `receipts.business_date` (قاعدة 04:00) | نفسه |
| `abrechnung_schedule_preview(date)` | D | u | `20261015140000_notification_recipients.sql:218` | معاينة الجدولة في الإعدادات | `AbrechnungScheduleCard.tsx` |
| `get_weekly_abrechnung` / `get_monthly_abrechnung(integer,integer)` | **I** | u,s | fixture:954/844 | قراءة عبر الـview `abrechnung_weekly`؛ بما أنها INVOKER فسياسات المتصل هي البوابة | `AbrechnungPage.tsx`، `SalaryDetailsModal.tsx` |
| `get_driver_weekly_abrechnung` / `get_driver_monthly_abrechnung(text,integer,integer)` | I | u,s | fixture:822/776 | نفسها لسائق | ✅ بلا مستدعي |

- ✅ كل وظائف الـcron (TÜV، Abrechnung، سحب Uber، تاريخ Uber) **باب واحد**: `notify-expiries`، تختار الوظيفة من الجسم (`index.ts:97-107`)، و`mode` = `dry_run` لكل ما ليس `send` حرفياً. المصادقة: مقارنة الـbearer بـ`SUPABASE_SERVICE_ROLE_KEY` بزمن ثابت (`secretEquals`، `index.ts:71، 149`) وإلا 403.
- Triggers مساعدة: `app_private.notification_recipients_guard()` (I، `20261015140000:102`)، `app_private.abrechnung_schedules_stamp()` (`20261015120000:105`)، `app_private.abrechnung_handovers_guard()` (I، `20261019110000_abrechnung_handovers.sql:104`).

### 10.2 الخطة الشهرية القياسية الجديدة وخطط اليوم للمركبات

| الدالة | D/I | EXECUTE | التعريف | المستدعي |
|---|---|---|---|---|
| `monthly_plan_save(jsonb)` / `monthly_plan_confirm(uuid,boolean)` | D | u | `20260930100000_monthly_plan.sql:998/1180` | `src/utils/monthlyPlanPersistence.ts` |
| `vehicle_day_plan_save(jsonb)` / `vehicle_day_plan_confirm(uuid,boolean)` | D | u | `20261022140000_vehicle_day_plans.sql:861/1091` | `src/utils/vehicleDayPlanPersistence.ts` (CLAUDE.md: «No screen calls the client yet») |
| `vehicle_day_plan_availability(uuid)` | I | u | `20261023130000_vehicle_availability.sql:648` | ✅ بلا مستدعي |

حراس `app_private`: `monthly_plan_guard` (`20261016140000:480`، يتنحّى بعد حذف الشركة)، `monthly_plan_driver_guard`/`monthly_plan_child_guard` (`20260930100000:663/800`)، `vehicle_day_plan_guard` (`20261022140000:531`)، `vehicle_day_shift_guard` (`:671`، يقرأ الخطة `FOR KEY SHARE`)، `vehicle_day_plan_summary_problem` (`:448`، شكل `summary` المغلق).

### 10.3 Triggers أخرى ملحوظة

| الدالة | التعريف | الدور |
|---|---|---|
| `app_private.driver_note_provenance_guard()` | `20261022150000_driver_note_provenance.sql:348` | مصدر ملاحظة السائق |
| `app_private.enforce_driver_note_car_company()` | `20260928120000_driver_note_records_the_car.sql:185` | السيارة من الشركة نفسها |
| `app_private.trip_analysis_settings_stamp()` / `company_simulation_settings_stamp()` / `uber_pull_schedules_stamp()` | `20260922110000:185` / `20261127200000:95` / `20261015130000:143` | ختم `updated_at`/`updated_by` |
| `app_private.companies_clear_approval_note()` | `20260916130020_close_code_and_note_holes.sql:480` | مسح ملاحظة الموافقة |
| `public.update_*_updated_at()` (عدة) | fixture | ✅ EXECUTE لـPUBLIC وanon (لا ضرر: دوال trigger لا تُستدعى مباشرة) |
| `fahrtenbuch_imports_a_refuse_simulated_import` | `20261201130000:61/95` | انظر 3.2 |

## 11. الـViews

| View | التعريف | الخيارات | من يقرؤها |
|---|---|---|---|
| `public.abrechnung_weekly` | `20261109100000_receipt_business_date.sql:89` (أصلها `20260402065740_implement_business_calendar_logic.sql:109`)؛ fixture:2235 | `security_invoker = true` (مضبوط منذ `20260427075053`، ومفحوص ذاتياً في `20261109100000:430-431`) | الدوال الأربع `get_*_abrechnung` (fixture:793-963)؛ ✅ لا يقرؤها المتصفح مباشرة |

- ✅ هي الـview الوحيدة في `public` بحسب الـfixture والسلسلة. كونها `security_invoker` يعني أن RLS على `income`/`receipts`/`cash_transactions` تطبَّق على المتصل لا على مالك الـview.

## 12. التخزين (Storage buckets وسياساتها)

### 12.1 الـbuckets

| Bucket | الإنشاء والإعدادات | عام؟ | الحالة |
|---|---|---|---|
| `documents` | `20260429115353_add_document_archive_metadata.sql:51` (أُنشئ عاماً) → خاص منذ `20260607124839_harden_security_definer_functions_and_storage.sql:273` | لا | IMPLEMENTED |
| `fahrtenbuch-files` | `20260630083858_add_storage_path_to_fahrtenbuch_imports.sql:5`؛ 50 MiB | لا | IMPLEMENTED |
| `stundennachweise-pdfs` | `20260621014603_create_stundennachweise_pdfs_storage_bucket.sql:2`؛ 10 MiB، PDF | لا | IMPLEMENTED |
| `company-logos` | `20260402070500_create_company_logos_storage.sql:18`؛ عام منذ `20260507193515_make_company_logos_bucket_public.sql:23`؛ 2 MiB وpng/jpeg/webp فقط منذ `20260928100000_storage_bucket_limits.sql:65` | **نعم (عمداً)** | IMPLEMENTED؛ ملفا SVG قائمان (انظر 12.3) |
| `salary-receipts` | `20260914140000_salary_cash_receipts.sql:710`؛ خاص، 10 MiB، pdf/jpeg/png | لا | IMPLEMENTED |
| `document-templates` | **أُنشئ خارج السلسلة**؛ خاص منذ `20260928100000:61`؛ سياسات `owner = auth.uid()` في `20260430082337_harden_document_templates_storage_policies.sql:26/35` | لا | LEGACY (✅ لا يصل إليه أي كود بحسب رأس `20260928100000:9-14`) |
| bucket يحمل اسم شركة عميلة (الاسم محجوب) | **خارج السلسلة**؛ خاص منذ `20260607124839:274` | لا | LEGACY، بلا سياسات |

### 12.2 السياسات

قاعدتان في `20260920100000_storage_support_sessions.sql` (لكل bucket شركة، المفتاح أول مجلد في اسم الكائن):

- **القراءة:** `(storage.foldername(name))[1] = get_user_company_id()::text` — عضوية المتصل بأي حالة، أو شركة السياق المفتوح لحساب منصّة.
- **الكتابة (INSERT/UPDATE/DELETE):** `= COALESCE(<company_id من user_profiles>, platform_support_company_id())` — العضوية، أو شركة جلسة **دعم** فقط (سياق `view` لا يكتب).

| Bucket | SELECT | INSERT | UPDATE | DELETE | بوابة إضافية |
|---|---|---|---|---|---|
| `documents` | `:293` | `:300` | `:309` | `:324` | لا شيء |
| `fahrtenbuch-files` | `:336` | `:343` | — (لا سياسة) | `:352` | لا شيء |
| `company-logos` | `:365` | `:372` | `:385` | `:408` | الدور `admin`/`super_admin` أو `is_company_admin()` |
| `stundennachweise-pdfs` | `:423` | `:430` | `:439` | `:454` | لا شيء |
| `salary-receipts` | `20260917130000:1227-1259` | ✓ | ✓ | — (لا حذف) | `get_active_company_id()` و`current_role_permits('salaries', true)` للكتابة؛ تُركت كما هي ومفحوصة ذاتياً في `20260920100000:582-595` |

- ✅ الكتابة في `documents` و`fahrtenbuch-files` و`stundennachweise-pdfs` لا تحمل بوابة دور ولا بوابة حالة الشركة (`get_active_company_id`)؛ أي عضو بأي دور (حتى `viewer`) في شركة موقوفة يكتب ملفات مجلد شركته. هذا متسق مع ما يقوله CLAUDE.md («Each bucket keeps its own member gate … none on `documents`…») لكنه أوسع من بوابات الجداول المرافقة (`documents` page). 🔎 الأثر محدود بمجلد الشركة نفسها.
- ✅ `jwt_amr()` يقرأ `amr` من وثيقة `request.jwt.claims` حين تضع storage-api `sub` مفرداً دون `amr` (`20260920100000:212`)، وإلا لما وصل حساب منصّة إلى أي ملف في جلسة دعم.

### 12.3 ملاحظات

- ✅ `company-logos` عام ومخدوم من أصل الـAPI؛ رأس `20260928100000:23-50` يوثّق أن ملفي SVG لشركتين مختلفتين ما زالا مخزَّنين (`allowed_mime_types` يمنع الرفع الجديد فقط)، وأن SVG يُنفَّذ نصّه على أصل الـAPI. القرار في يد المالك. ❓ هل بقيا في الإنتاج — غير مؤكد ضد قاعدة البيانات الحية.
- ✅ إنشاء `document-templates` والـbucket الذي يحمل اسم شركة عميلة غير موجود في أي هجرة؛ مثال آخر على أن السلسلة لا تبني قاعدة بيانات من الصفر.

## 13. دوال Edge (18 دالة خلف الموجّه `main`)

### 13.1 الموجّه `supabase/functions/main/index.ts`

- ✅ `PUBLIC_FUNCTIONS = {company-signup, otp-request, otp-verify}` (`:81`): هذه الثلاث تقبل مفتاح anon فقط (`apikey` أو bearer يساوي `SUPABASE_ANON_KEY` حرفياً، `:214-219`).
- ✅ كل دالة أخرى تحتاج JWT يتحقق منه الموجّه بـ`JWT_SECRET` (`:220-225`). 🔎 **مفتاح anon نفسه JWT موقَّع من الحزمة**، فيمرّ هذا الفحص؛ لذلك كل دالة غير عامة تقوم بتفويضها بنفسها (`getUser` أو `get_active_company_id` أو مقارنة مفتاح الخدمة). هذا موثّق في CLAUDE.md وفي رؤوس الدوال، وتعتمد عليه `partner-intake` عمداً.
- ✅ `FUNCTION_ENV` (`:98-165`) يحدد ما يراه كل worker؛ دالة بلا سطر ترجع 404 ولا تُشغَّل (`:231-235`). `JWT_SECRET` و`SUPABASE_DB_URL` لا يصلان إلى أي worker. حدود الـworker 256 MB و60 ثانية (`:254-255`).
- مجموعات البيئة: `BASE_ENV` (`:83`: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `APP_URL`, `EXTRA_CORS_ORIGINS`)، `SERVICE_ENV` (`:84`)، `SMTP_ENV` (`:85`)، `OTP_MAIL_ENV` = `OTP_PEPPER` + SMTP (`:86`)، `PARTNER_ENV` = `OTP_PEPPER`, `PARTNER_SEAL_KEY`, `PARTNER_REIDEY_BASE_URL` (`:95`).

### 13.2 جدول الدوال

| الدالة | عامة؟ | البيئة (`main/index.ts`) | التفويض داخل الدالة | ما تستدعيه | المستدعي |
|---|---|---|---|---|---|
| `company-signup` | **نعم** | BASE+SERVICE+OTP_MAIL (`:99`) | لا جلسة؛ حدود المعدل في `otp_*`/`signup_*` | `auth.admin.createUser`، `signup_create_company` (`:173`)، `signup_discard_unverified` (`:111`)، `signup_discard` (`:216`) | صفحة التسجيل |
| `otp-request` | **نعم** | نفسها (`:100`) | للأغراض العامة 202 موحَّد ≥1.5 ث؛ `email_change`/`platform_login` تتحقق من الـbearer داخلها (`verifyAuthenticatedCaller`، `_shared/otp.ts:314-331`) | `otp_issue` | `src/lib/otpClient.ts` |
| `otp-verify` | **نعم** | نفسها (`:102`) | الرمز نفسه (HMAC بـ`OTP_PEPPER`، 5 محاولات) | `otp_verify`، `signup_complete` (`:138/141`)، `issueSession` | `src/lib/otpClient.ts` |
| `manage-users` | لا | نفسها (`:104`) | `getUser` (`:92`) → ملف المتصل بمفتاح الخدمة (`:97-101`) → `platformCan(route.capability)` (`:110`) → `resolveManageUsersScope` (`_shared/manage-users-routes.ts:91-107`: دور `admin` أو قدرة منصّة؛ حساب منصّة بلا شركة يحتاج جلسة دعم) → `decideAccountTarget` لكل هدف (`:190`) | GoTrue admin، `user_profiles`، `auditedPlatformRead/Write` | Benutzer، لوحة المنصّة |
| `platform-staff` | لا | نفسها (`:106`) | عند `2018fe6`: `getUser` (`:145`) → `resolvePlatformStaffRoute` (`:151`) → `platformCan` (`:161`) → `auditedPlatformWrite` (`:173`)؛ تغيير البريد عبر `matchPlatformEmailChangeRoute` (`:71-72`) بإثبات كلمة مرور ≤600 ث | `platform_staff_add`، `platform_self_email_change_*`، GoTrue admin | صفحة Team، Mein Konto |
| `generate-activation-code` | لا | BASE+SERVICE+SMTP (`:108`) | `getUser` (`:70`) → `platformCan('codes.manage')` (`:77`) → `auditedPlatformWrite` (`:140`) | INSERT بمفتاح الخدمة في `activation_codes`، بريد الرمز | لوحة الرموز |
| `notify-expiries` | لا | BASE+SERVICE+SMTP+`PARTNER_SEAL_KEY`+`PARTNER_REIDEY_BASE_URL` (`:115`) | الـbearer = `SUPABASE_SERVICE_ROLE_KEY` بزمن ثابت (`secretEquals`، `index.ts:71، 149`)، وإلا 403 | وظائف `expiries`/`abrechnung`/`uber_pull`/`uber_history` (`:97-107`)؛ `dry_run` ما لم يكن `mode` = `send` | سطر cron على المضيف (خارج المستودع) |
| `oauth-account` | لا | BASE+SERVICE (`:118`) | `verifyAuthenticatedCaller` (جلسة GoTrue حيّة + مطابقة `sub`)؛ تمرير `caller.userId` فقط (`index.ts:53-58`) | `oauth_session_reconcile`، `oauth_signup_create_company`، `oauth_signup_discard` | `AuthContext` |
| `send-document` | لا | BASE+SERVICE+SMTP (`:125`) | `getUser` (`:142`)؛ الملف بمفتاح الخدمة: شركة موجودة وحالة `active` (`:149-160`)؛ **عنوان المستلم من `drivers` بالمعرّف ونطاق الشركة فقط** (`:165-171`) | `sendMail` | Abrechnung («an Fahrer senden») |
| `partner-intake` | لا (الشريك يقدّم مفتاح anon) | BASE+SERVICE+PARTNER (`:132`) | الجرس/catchup بلا اعتماد، محدود في `partner_doorbell_resolve` (429)؛ باب الحمولة `X-Partner-Key` → HMAC → `partner_credential_company` (`:509`) وإلا 403 | `partner_*_submission_record`، `partner_sealed_token` | Reidey |
| `partner-connect` / `partner-pull` / `uber-earnings-pull` | لا | BASE+SERVICE+PARTNER (`:139/143/147`) | عميل بتوكن المتصل يسأل `get_active_company_id` و`current_role_permits` أولاً، ثم RPCs بمفتاح الخدمة (`partner-connect:127/135`، `partner-pull:108/113`، `uber-earnings-pull:172/179`) | `partner_connection_record`، `partner_roster_apply`، `partner_pull_record`… | صفحة الإعدادات/الفاهرر، زر Uber |
| `travel-route` | لا | BASE (`:154`) | `getUser` (`travel-route/index.ts:129`) + `get_active_company_id` (`:134`) | بوابة OSRM الخاصة بنا | Fahrtenanalyse |
| `geocode-address` | لا | BASE (`:161`) | `getUser` (`geocode-address/index.ts:95`) + `get_active_company_id` (`:99`) | بوابة Nominatim (ridy) | Fahrtenanalyse |
| `validate-discount-code` | لا | BASE+SERVICE (`:162`) | ✅ **لا مصادقة للمتصل داخلها**: عميل بمفتاح الخدمة (`index.ts:40-42`)، `company_id` من الجسم، مطابقة `ilike` (`:54-58`) | `discount_codes` | `PlanSelection.tsx:129` |
| `update-income-weeks` | لا | BASE (`:163`) | توكن المتصل فقط، فـRLS هي البوابة (`index.ts:73-89`)؛ يقبل `company_id` من الجسم كمرشِّح؛ `Access-Control-Allow-Origin: *` (`:6`) | UPDATE لكل صف `income` في حلقة | ✅ بلا مستدعي (LEGACY) |
| `extract-receipt` | لا | BASE+`ANTHROPIC_API_KEY` (`:164`) | `receipt_ocr_allow()` بتوكن المتصل (`index.ts:151`؛ RPC في `20261005110000_receipt_ocr_is_gated_and_limited.sql:68`) → 403/429 | Anthropic SDK | لا مستدعي في `src`؛ الرأس يقول «The Reidey driver flow calls it» (❓ غير مؤكد) |

### 13.3 ملاحظات وتعارضات

- ✅ **CLAUDE.md متقادم عن `extract-receipt`**: يقول إنها «still spends `ANTHROPIC_API_KEY` on any request that carries a valid token, and does no role or tenant check of its own»، بينما الكود عند `2018fe6` يمر بـ`receipt_ocr_allow()` (موضوع، شركة نشطة، بوابة دور `receipts`، ميزانية ساعية، تسجيل كل نداء) قبل قراءة المفتاح، ويحدّ حجم الجسم ويستبدل `*` بـ`corsFor(req)` (رأس `index.ts:1-35`). كذلك تعليق `deploy/docker-compose.yml:548-551` متقادم بالطريقة نفسها. ✅ `ANTHROPIC_API_KEY` لا يُمرَّر في `docker-compose.yml` (لا ذكر له إلا في التعليق `:550`)، فالدالة تجيب `not_configured` (`index.ts:124-128`). «غير مؤكد ضد قاعدة البيانات الحية» وضد ملف `.env` على المضيف.
- ✅ `validate-discount-code` تعمل بمفتاح الخدمة دون أي فحص للمتصل، وأي حامل لمفتاح anon (المضمَّن في الحزمة) يصل إليها عبر الموجّه؛ تطابق بـ`ilike` بينما `redeem_discount_code` يطابق `upper()` حرفياً، ولا حدّ للمعدل. 🔎 تسمح بتعداد الرموز وخصائصها. 💡 مطابقة واحدة متطابقة في الموضعين وحدّ معدل.
- ✅ `update-income-weeks`: كود قديم (CORS `*`، حلقة UPDATE لكل صف = N+1، لا تحقق من الدور سوى RLS). بلا مستدعي. 💡 حذفها من `FUNCTION_ENV` يغلق السطح.
- ✅ فحص Deno (`deno check`) لا يجري في CI لهذه الدوال (كما في الذاكرة المرفقة)؛ لم أشغّله (ممنوع في هذا التدقيق).

## 14. خدمة تصدير Excel (`deploy/export-service`)

| البند | القيمة | الدليل |
|---|---|---|
| المسار العام | `POST /export/v1/workbook`، `GET /export/v1/healthz` (Kong يزيل البادئة) | `deploy/kong.yml:285-298`؛ `export_service/main.py:80-82` |
| العميل في المتصفح | `src/lib/exportService.ts:87` (البذرة الوحيدة للشبكة) | ✅ |
| المصادقة | `Authorization: Bearer` → `GET http://auth:9999/user` مباشرة إلى GoTrue؛ يقبل فقط `id` غير فارغ، `role = authenticated`، غير مجهول، غير محظور (`auth.py`، `identity_from_user`)؛ مفتاحا anon والخدمة يُرفضان داخل GoTrue ثم بفحص الدور | `export_service/auth.py`؛ `main.py:85-96` |
| ذاكرة الهوية | 30 ثانية لكل توكن، تخزّن hash التوكن لا التوكن، حد 1024 مدخلاً | `auth.py` (`CACHE_SECONDS`، `CACHE_MAX_ENTRIES`) |
| حد المعدل | 30 طلباً/60 ث لكل مستخدم، في الذاكرة (يُنسى عند إعادة التشغيل) | `export_service/limits.py` |
| حجم/شكل | `application/json` فقط (415)؛ الجسم ≤ 8 MiB (413)، 20 ورقة، 100000 صف/ورقة، 256 عموداً، 400000 خلية | `contract.json` (`limits`)؛ `main.py:106-120` |
| التزامن والمهلة | 2 بناءات متزامنة (وإلا 503 `busy`)، مهلة 30 ث (504) | `main.py:31-32، 123-136` |
| الكتابة | openpyxl؛ `creator = openpyxl`؛ النص يُكتب نصاً لا صيغة (`data_type = "s"`) | `writer.py:22، 75-80` |
| الأخطاء | `{"error":{"code","request_id",…}}` ورمز ثابت؛ لا traceback ولا محتوى خلية في السجل | `main.py:57-66، 144-147` |
| الحاوية | `read_only`، `cap_drop: ALL`، `no-new-privileges`، 512M، 128 pids، بيئة واحدة `GOTRUE_URL`، لا منفذ على المضيف، لا قاعدة بيانات ولا مفتاح | `deploy/docker-compose.yml:632-654` |

- ✅ التفويض «بالبناء»: الخدمة لا تقرأ شيئاً، تعيد للمستخدم ما أرسله فقط؛ لذلك لا تسأل `get_active_company_id` ولا الدور. 🔎 أي حساب موثَّق (حتى شركة موقوفة) يستطيع تحويل JSON إلى XLSX؛ لا تسرّب بيانات. 💡 لو أُعطيت الخدمة اتصالاً بقاعدة البيانات يسقط هذا الحجاج كاملاً (كما ينص `README.md`).
- 🔎 عند انتهاء مهلة الـ30 ثانية لا يمكن إلغاء الخيط؛ يبقى البناء يشغل خانته حتى ينتهي (`main.py:127-136`). الحد الأقصى خانتان، فالأثر حجب مؤقت (503) لا أكثر.

## 15. مخططات التدفق (Mermaid)

### 15.1 تطبيق الخطة الشهرية (Phase 5)

```mermaid
sequenceDiagram
  participant UI as MonatsplanungAssignmentPreview
  participant PR as PostgREST
  participant F as apply_monthly_planning_run (DEFINER)
  participant T as fahrtenbuch_trips
  UI->>PR: rpc apply_monthly_planning_run(payload)
  PR->>F: role authenticated
  F->>F: get_active_company_id() or raise caller has no company
  F->>F: current_role_permits('documents', true) or 42501 not_authorized
  F->>T: UPDATE assigned_driver_* only
  T-->>F: protect_fahrtenbuch_immutable_fields refuses any other column
  F->>F: INSERT company_planning_runs + manual exceptions + apply_summary_json
  F-->>UI: run id and counts
  Note over UI,F: second apply of the same month goes through replace_monthly_planning_run
```

### 15.2 دفع راتب نقدي مع Gehaltsquittung

```mermaid
sequenceDiagram
  participant M as GehaltsquittungModal
  participant F as confirm_salary_cash_payment (DEFINER)
  participant DB as salaries / salary_payments / cash_movements / salary_cash_receipts
  M->>M: request_id kept in sessionStorage until answered
  M->>F: rpc(request_id, salary_id, amount_cents, ...)
  F->>F: platform context? raise platform_session_not_allowed
  F->>F: get_active_company_id + current_role_permits('salaries', true)
  F->>DB: request_id seen before? return the stored receipt (idempotent)
  F->>DB: lock salary FOR NO KEY UPDATE and read balance
  F->>DB: next GQ-YYYY-NNNN for the salary business_year
  F->>DB: INSERT receipt + salary_payments(gehaltsquittung) + outgoing cash_movements
  F-->>M: stored receipt row (the sheet prints it)
```

### 15.3 كتابة داخل جلسة دعم من المنصّة

```mermaid
sequenceDiagram
  participant P as Platform account (company-less)
  participant PR as PostgREST
  participant R as refuse_read_only_context_write (BEFORE, statement)
  participant Tb as tenant table
  participant A as record_support_write (AFTER, row)
  participant L as app_private.platform_audit_log
  P->>PR: INSERT/UPDATE/DELETE on a business table
  PR->>Tb: RLS: company_id = get_active_company_id() (context company)
  Tb->>R: view context? refuse
  R->>R: set app_private.support_write_context = context:account
  Tb->>A: WHEN flag is set
  A->>A: look the context up again, refuse a forged or ended one
  A->>L: audit_write(support, support_write.table.op, redacted values)
```

### 15.4 السحب الصباحي لأرباح Uber عبر `notify-expiries`

```mermaid
sequenceDiagram
  participant C as host cron
  participant N as notify-expiries
  participant DB as PostgREST (service_role)
  participant R as Reidey API
  C->>N: POST job uber_pull, mode send, bearer = service key
  N->>N: secretEquals(bearer, SUPABASE_SERVICE_ROLE_KEY) else 403
  N->>DB: uber_pull_daily_candidates()
  loop each company and day, yesterday first, budget 35 s
    N->>DB: uber_pull_claim_daily(company, day, morning)
    N->>DB: partner_sealed_token(company)
    N->>R: earnings for the day
    N->>DB: partner_roster_apply (only earners about to be placed)
    N->>DB: uber_pull_place_unlinked (max 5)
    N->>DB: uber_pull_note_unlinked / note_unmatched
    N->>DB: income_uber_day_sync(company, reported, unmatched)
    N->>DB: uber_pull_settle(run, outcome)
  end
  Note over N,DB: job uber_history then runs measure, stage and apply per week
```

### 15.5 التسجيل بكلمة مرور ورمز OTP

```mermaid
sequenceDiagram
  participant B as Browser (anon key)
  participant S as company-signup
  participant G as GoTrue admin
  participant DB as PostgREST (service_role)
  participant V as otp-verify
  B->>S: company, owner, plan, discount code
  S->>G: createUser (unconfirmed)
  S->>DB: signup_create_company (company + pending_invite profile + pending_signups)
  S->>DB: otp_issue(signup_verify) and mail the code
  B->>V: code
  V->>DB: otp_verify (attempt counted before the hash compare)
  V->>DB: signup_complete (owner active, discount redeemed)
  V-->>B: session from issueSession, installed by useOtpSessionHandoff
```

## 16. إحالات إلى أجزاء أخرى

- الجداول وأعمدتها وسياساتها على مستوى الجدول: PART_03. هنا ذُكر الجدول فقط حيث تلمسه دالة.
- منطق إعادة بناء تاريخ Uber خطوة بخطوة (قواعد الاستبدال، النسخ اليدوية، إعادة السؤال): الجزء المختص بـUber والمحاكاة.
- 🔎 تطبيق نقل متعدد الرحلات غير ذرّي (`reassign_fahrtenbuch_trip` في حلقة من المتصفح، كما يوثّق CLAUDE.md): يخص منطق التخطيط في PART_07/08؛ الدالة نفسها (القسم 3.1) ذرّية لكل رحلة على حدة.

## سجل النطاق لهذا الجزء (Scope Ledger)

### الملفات المفحوصة

| الفئة | العدد | ملاحظات |
|---|---|---|
| ملفات migrations عند `2018fe6` | 305 (بحث `grep` آلي في كلها؛ 118 ملفاً مستشهَداً به بسطر) | الثلاثة اللاحقة (`20261203100000`, `20261203120010`, `20261203140000`) غير مفحوصة عمداً |
| `tests/fixtures/schema.sql` | 1 | مرجع «ما في الإنتاج» |
| دوال Edge (`supabase/functions/*/index.ts`) | 19 مجلداً (18 دالة + `main`) | `platform-staff` و`_shared/platform-staff-routes.ts` عبر `git show 2018fe6:` |
| وحدات `supabase/functions/_shared/` مستشهَد بها | 11 | `otp.ts`، `manage-users-routes.ts`، `platform-access.ts`، `notification-delivery.ts`، `abrechnung-delivery.ts`، `uber-pull-delivery.ts`، `uber-history-delivery.ts`، `partner-pull-scope.ts`، … |
| ملفات `src/` (للمستدعين) | 40 مساراً مستشهَداً به | الملفات المتغيرة بعد `2018fe6` قُرئت عبر `git show 2018fe6:` |
| `deploy/` | `docker-compose.yml`، `kong.yml`، `export-service/export_service/{main,auth,limits,writer,contract}.py` و`contract.json` | |

### ما حُدِّد

| العنصر | العدد |
|---|---|
| دوال `public` حيّة عند `2018fe6` (DEFINER / INVOKER) | 216 (174 / 42) |
| دوال `app_private` حيّة (DEFINER / INVOKER) | 193 (90 / 103) |
| دوال مُسقطة | 19 |
| دوال في الـfixture فقط / في السلسلة القديمة فقط | 38 / 4 |
| Triggers صريحة في السلسلة / في الـfixture | 98 / 25 (+ حلقتان ديناميكيتان لكل جدول مستأجر) |
| Views | 1 |
| Buckets | 5 في السلسلة + 2 خارجها |
| سياسات تخزين مستشهَد بها | 26 (جرد آلي) |
| دوال Edge | 18 + الموجّه |
| خدمات خادم خارج Supabase | 1 (`export-service`: مساران) |
| مخططات Mermaid | 6 |

### القضايا (Issues)

```
ISSUE 04-01 | P2 | At 2018fe6 invoice generation and referral-code writes go from the browser straight to subscription_invoices / referrals, with no audited RPC (contradicts CLAUDE.md "every platform write is one RPC"); #446 changed it after the audited tree | src/components/GenerateInvoicesModal.tsx:118 (2018fe6) | verified
ISSUE 04-02 | P2 | company-logos is a public bucket served from the API origin and, per its migration header, still holds two SVG objects that the new MIME allow-list does not reject retroactively | supabase/migrations/20260928100000_storage_bucket_limits.sql:42 | inferred
ISSUE 04-03 | P2 | validate-discount-code runs with the service role, does no caller check, takes company_id from the body, matches with ilike while redeem_discount_code matches exactly, and has no rate limit (code enumeration) | supabase/functions/validate-discount-code/index.ts:40 | verified
ISSUE 04-04 | P2 | The bodies of the planning and Gehaltsquittung RPCs exist only as fixture text plus catalogue splices (pg_get_functiondef + replace); the final text is in no single file and the chain cannot rebuild them | tests/fixtures/schema.sql:40 | verified
ISSUE 04-05 | P2 | The nightly subscription sweeps (subscription_invoices_apply_all, recompute_all_company_subscriptions) have no caller in the repository; they depend on a host cron step not visible here | supabase/migrations/20260919170000_subscription_invoice_coverage.sql:449 | inferred
ISSUE 04-06 | P3 | CLAUDE.md and the compose comment are stale about extract-receipt: the code gates every call through receipt_ocr_allow (subject, active company, receipts role, hourly budget) | supabase/functions/extract-receipt/index.ts:151 | verified
ISSUE 04-07 | P3 | CLAUDE.md still describes app_private.signup_trial_days / the trial length, but the function is dropped | supabase/migrations/20261015170000_remove_free_trial.sql:194 | verified
ISSUE 04-08 | P3 | update-income-weeks is legacy and still routed: CORS *, one UPDATE per income row (N+1), company_id taken from the body, no caller | supabase/functions/update-income-weeks/index.ts:91 | verified
ISSUE 04-09 | P3 | RPCs with no caller in src or supabase/functions still granted to API roles: partner_submission_claim_driver, partner_driver_resolve, get_driver_weekly/monthly_abrechnung, get_current_cash_balance, vehicle_day_plan_availability, platform_context_current, purge_old_monthly_planning_runs | supabase/migrations/20261005140000_partner_submissions.sql:257 | verified
ISSUE 04-10 | P3 | Rollback leftovers uber_pull_candidates, uber_pull_claim and income_import_uber_system stay executable by service_role (intended, but a second writer of Uber income exists) | supabase/migrations/20261015130000_uber_daily_pull.sql:434 | verified
ISSUE 04-11 | P3 | handle_new_user and app_private.platform_login_verified are defined and never invoked | supabase/migrations/20260908103000_harden_signup_role_assignment.sql:47 | verified
ISSUE 04-12 | P3 | is_company_admin and current_role_permits keep anon EXECUTE (REVOKE only FROM public); harmless because both answer false without auth.uid(), but against the project's REVOKE rule | supabase/migrations/20260908104500_require_admin_on_admin_named_policies.sql:98 | verified
ISSUE 04-13 | P3 | protect_fahrtenbuch_immutable_fields (latest definition) has no pinned search_path (SECURITY INVOKER trigger, low risk) | supabase/migrations/20261027170000_declined_trip_status.sql:156 | verified
ISSUE 04-14 | P3 | Buckets document-templates and a bucket named after a customer company were created outside the migration chain; the second has no policy at all | supabase/migrations/20260607124839_harden_security_definer_functions_and_storage.sql:274 | verified
ISSUE 04-15 | P3 | Storage write policies on documents, fahrtenbuch-files and stundennachweise-pdfs have no role gate and no company-state gate: any member, including a viewer of a suspended company, writes its own company's folder | supabase/migrations/20260920100000_storage_support_sessions.sql:300 | verified
ISSUE 04-16 | P3 | partner-intake accepts unauthenticated doorbell/catchup rings (anon key passes the router); only the database rate limit in partner_doorbell_resolve bounds them (by design, stores nothing) | supabase/functions/partner-intake/index.ts:348 | verified
ISSUE 04-17 | P3 | Four functions of the old chain (get_all_user_profiles, is_support_admin, get_current_user_email, create_user_profile_manual 4-arg) are anon-executable in the chain but absent from the production fixture: chain and production diverge | supabase/migrations/20250930190300_shy_feather.sql:76 | inferred
ISSUE 04-18 | P3 | notify-expiries carries four unrelated cron jobs (TÜV/trial mail, Abrechnung mail, Uber pull, Uber history) behind one service-key check and receives PARTNER_SEAL_KEY; the name hides that it writes income | supabase/functions/main/index.ts:115 | verified
ISSUE 04-19 | P3 | Export service: a build past the 30 s deadline keeps its thread and slot until it ends (503 busy meanwhile); the per-user rate limit lives in memory and resets on restart | deploy/export-service/export_service/main.py:123 | inferred
```

العدد: 19 قضية — P0: 0، P1: 0، P2: 5، P3: 14.

### ما لم يُفحص

- ❓ قاعدة البيانات الحية لكلا البيئتين (لا `psql`): كل منح EXECUTE وكل جسم دالة «غير مؤكد ضد قاعدة البيانات الحية»؛ الدليل هو السلسلة + الـfixture.
- ملفات cron على المضيف (`/etc/cron.d/*`)، وإن كانت وظائف `notify-expiries` والـsweeps والـpurge مثبّتة فعلاً.
- `deploy/deploy.sh` و`deploy/ci-release.sh` بالكامل، وإعدادات Kong عدا مسار التصدير والدوال.
- `deno check` للدوال، وتشغيل RLS kit أو vitest أو pytest (ممنوع في هذا التدقيق).
- الأجسام الكاملة لكل الـ409 دالة: كثير منها وُصف من رأس الملف والتوقيع والمنح وأسطر البوابة، لا من قراءة سطراً بسطر؛ خصوصاً `app_private.uber_history_*` (نحو 27 دالة) و`_shared/uber-*-delivery.ts`.
- `deploy/export-service/README.md` واختباراتها، و`storage-api` نفسه.
- التغييرات اللاحقة لـ`2018fe6`: #446 (`20261203100000_panel_audit_channel.sql`: RPCs للإحالات وتوليد الفواتير، حذف مسار `set-role`)، #445 (`20261203120010_platform_uber_pull_pause.sql`: رافعة إيقاف سحب Uber)، #447 (`20261203140000_invoices_generate_distinct_count.sql`). موثّقة هنا كتغييرات لاحقة فقط.
- مستدعون خارج المستودع (تطبيق Reidey للسائق المذكور في رأس `extract-receipt`).
