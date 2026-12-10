# الجزء 03 — قاعدة البيانات: الجداول والـViews والعلاقات (القسم الرابع، نصف الجداول)

> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخص التنفيذي

- في القاعدة **106 جداول وview واحد** (`abrechnung_weekly`): 86 في `public` كلها بـRLS، و19 في `app_private` محمية بسحب USAGE عن المخطط، وواحد في `app_meta` (دفتر النشر). المصدر المعتمد: dump الإنتاج `tests/fixtures/schema.sql` (51 جدولاً) زائد السلسلة؛ ما بعد الـdump «غير مؤكد ضد قاعدة البيانات الحية».
- نموذج العزل موحَّد ومتّسق: قالب tenant واحد (`get_active_company_id()`) لجداول الأعمال مع بوابة صفحة أو `is_company_admin()` للكتابة، وقالب «غلاف الحساب» (`get_user_company_id()`)، وفرع المنصّة مغلق (`SELECT false`). الـdump ليس مرجعاً للسياسات؛ السلسلة هي المرجع.
- **أهم عيب (P1، ISSUE 03-01):** قاعدة «تشغيل تخطيط مطبّق واحد لكل شركة/شهر» التي يقدّمها CLAUDE.md كقاعدة مفروضة غير مفروضة في القاعدة (لا قيد فريد ولا قفل)، والـmigration نفسها تسجّل ذلك.
- **لا يمكن بناء قاعدة جديدة من السلسلة وحدها** (03-02): `user_sessions` وقيد `drivers_personalnummer_company_unique` وشكل `user_profiles` خارجها؛ ادعاء CLAUDE.md عن «الجداول الأربعة» قديم (03-09) لكن خلاصته صحيحة.
- مخاطر سلامة بيانات من الدرجة P2: PATCH مباشر على `partner_driver_links` (03-03)، ربط الإيرادات والإيصالات والتسليمات بالسائق باسمه نصاً (03-04)، فترات رواتب متداخلة (03-05)، ولوحة سيارة فريدة عبر كل المستأجرين (03-06).
- ثلاثة أجيال لجداول التخطيط تتعايش، والجيل الأحدث (`vehicle_day_*`, `driver_month_*`) و`conflict_reviews` تجريبية بلا شاشة؛ و13 جدولاً LEGACY/DEPRECATED (نظام المستندات القديم، `cash_transactions`، `user_sessions`، `subscription_plans` …).
- المجموع: 30 مشكلة (P1: 1، P2: 5، P3: 24)، بلا P0. لم تُضِف الدمجات بعد `2018fe6` أي تغيير على الجداول أو سياساتها.

## 1. المنهج ومصادر الأدلة والجرد الكلي

### 1.1 مصادر الأدلة وحدودها

| المصدر | ما يمثّله | حدوده |
|---|---|---|
| `tests/fixtures/schema.sql` (7999 سطراً) | نسخة `pg_dump --schema-only` من قاعدة production، مأخوذة قبل `20260908` (يطبّق RLS kit كل migration من `20260908` فصاعداً فوقها: `scripts/rls-test.mjs:42-47`) | ✅ تحققتُ منه في الكود. لا يحمل الصلاحيات (GRANTs) ولا ملكية الدوال ولا مخطط `storage` ولا `auth` (`scripts/rls-test.mjs:164-167`)، وعمره سابق لـ 54 جدولاً أُضيفت لاحقاً. |
| `supabase/migrations/` (305 ملفاً) | سلسلة الـmigrations بترتيب أسماء الملفات؛ أولها `00000000000000_baseline_schema.sql` وآخرها `20261203120000_platform_operations_read_models.sql` | ✅. كثير من الـpolicies والـtriggers يُنشأ ديناميكياً بـ`EXECUTE format(...)` داخل كتل `DO`؛ قرأتُ هذه الحلقات يدوياً حيث ذُكرت أدناه. |
| `deploy/deploy.sh:905-910` | ينشئ `app_meta.schema_migrations` (سجلّ الـmigrations المطبّقة) خارج السلسلة | ✅ |
| الكود (`src/`, `supabase/functions/`) | من يقرأ/يكتب كل جدول (`.from('…')` أو RPC) | ✅ عُدّت الاستخدامات المباشرة آلياً؛ الاستخدام عبر RPC مستنتج 🔎 من أسماء الدوال (تفصيل الدوال في PART_04). |

**قاعدة البيانات الحية غير متاحة لهذا التدقيق.** كل جدول أنشأته migration بعد تاريخ الـdump: «غير مؤكد ضد قاعدة البيانات الحية». الجداول الواردة في `schema.sql` مؤكدة الوجود في production **بتاريخ الـdump** فقط، وأعمدتها اللاحقة (من migrations ≥ `20260908`) غير مؤكدة ضد قاعدة البيانات الحية كذلك. أداة الجرد: سكربت قراءة فقط (خارج المستودع) يحلّل الـdump ثم الـmigrations ≥ `20260908` بالترتيب ويتتبّع `CREATE/ALTER TABLE` و`CREATE/DROP POLICY` و`CREATE/DROP TRIGGER` و`CREATE INDEX` و`COMMENT ON TABLE`؛ ما يُنشأ ديناميكياً تحققتُ منه بقراءة الحلقة نفسها.

### 1.2 الجرد الكلي

| الفئة | العدد | الدليل |
|---|---|---|
| جداول `public` في الـdump | 51 | `tests/fixtures/schema.sql:2188-3618` ✅ |
| View في الـdump | 1 (`public.abrechnung_weekly`) | `tests/fixtures/schema.sql:2235` ✅ |
| جداول `public` أُنشئت في migrations لاحقة للـdump | 35 | انظر الأقسام 3–11 ✅ (غير مؤكد ضد قاعدة البيانات الحية) |
| جداول `app_private` | 19 | من `20260915100000` إلى `20261201120000` ✅ (غير مؤكد ضد قاعدة البيانات الحية) |
| جدول `app_meta` | 1 (`schema_migrations`) | `deploy/deploy.sh:907` ✅ |
| **المجموع** | **106 جدولاً + view واحد** | |
| Views أخرى | لا يوجد: `abrechnung_weekly` هو الـview الوحيد في السلسلة كلها (آخر تعريف `20261109100000_receipt_business_date.sql:89`) | ✅ |
| Materialized views | لا يوجد | ✅ |
| جداول حُذفت (`DROP TABLE`) | لا جدول دائم؛ فقط جداول مؤقتة لفحوص ذاتية (`_u1_before` …) وإعادة إنشاء `income` في `20251008100001_fix_income_table_created_by.sql:15` | ✅ |

مخطط `app_private` ليس مكشوفاً لـPostgREST، وأُلغيت كل الصلاحيات عليه من `PUBLIC, anon, authenticated, service_role` (`supabase/migrations/20260915100000_otp_schema.sql:50-51`) ✅؛ لذلك لا تحمل جداوله RLS، والوصول الوحيد إليها عبر دوال `SECURITY DEFINER` (PART_04). استثناء موثّق: `20260919120000_platform_settings_seller_trial_invoice.sql:750-772` يمنح `USAGE` لمالك أي دالة definer تستدعي `signup_trial_days()` ويرفض أن يكون المالك دوراً من أدوار الـAPI ✅.

**RLS:** كل جداول `public` الـ86 تفعّل RLS ✅ (51 في الـdump، و`ENABLE ROW LEVEL SECURITY` في migration الإنشاء لكل جدول لاحق؛ جدولا `partner_*_submissions` يفعّلانها ديناميكياً في `20261005140000_partner_submissions.sql:211`). لم أجد `FORCE ROW LEVEL SECURITY` على أي جدول 🔎 (لم يظهر في الجرد).

### 1.3 أشكال الـpolicies (القوالب التي تتكرر)

تفاصيل الدوال المذكورة هنا في PART_04؛ هنا أسماؤها فقط بقدر ما يعتمد عليها الجدول.

| القالب | التعريف | أين عُرّف |
|---|---|---|
| **T — جدول أعمال (tenant)** | SELECT: `company_id = (SELECT get_active_company_id()) OR (SELECT platform_reads_company_data())`؛ كل كتابة: نفس المسند في `USING` و`WITH CHECK` مع `platform_writes_company_data()`، **زائد بوابة الجدول** | `20260917130000_unified_tenant_policies.sql:386-500` ✅ |
| **T+page** | البوابة `current_role_permits('<page>', true)` | نفسه + `20260923130000_permission_coverage.sql:191-215` ✅ |
| **T+admin** | البوابة `is_company_admin()` | نفسه، ثم كل migration لاحقة لجداول الإعدادات ✅ |
| **C — جدول ابن** | المسند نفسه عبر `EXISTS` على الأب (`document_id` أو `reconciliation_id`) | `20260917130000_unified_tenant_policies.sql:508-557`، والبوابة `documents` من `20260923130000_permission_coverage.sql:289-326` ✅ |
| **S — غلاف الحساب (account shell)** | `get_user_company_id()` (العضوية بأي حالة) بدل `get_active_company_id()` | `20260917130000_unified_tenant_policies.sql:575-900` ✅ |
| **P — منصة** | `platform_can('<capability>')` بلا شرط شركة | جداول الأكواد والخطط والفوترة ✅ |
| **RO — قراءة فقط للعميل** | SELECT بقالب T ولا أي policy للكتابة؛ الكاتب دالة definer | `cash_movements`, `salary_cash_receipts`, `notification_deliveries`, … ✅ |

`platform_reads_company_data()` و`platform_writes_company_data()` تُعيدان `SELECT false` منذ `20260917140000_platform_support_sessions.sql:605-625`، وهو آخر تعريف لهما في السلسلة ✅، فالفرع المنصّي في القالب T لا يفتح شيئاً اليوم؛ حساب المنصة يصل إلى بيانات شركة فقط عبر سياق مفتوح يجعل `get_active_company_id()` تجيب بالشركة.

### 1.4 عائلات الـtriggers المشتركة

| العائلة | ما تفعله | على أي جداول | المصدر |
|---|---|---|---|
| `refuse_read_only_context_write` (BEFORE … FOR EACH STATEMENT) | ترفض أي كتابة من حساب منصة في سياق `view`، أو خارج جلسة دعم | مشتقة من الـcatalogue: كل جدول تذكر policies فيه `get_active_company_id` + `roles`, `role_permissions`, `activation_code_attempts`؛ وكل migration لاحقة تضيفها لجدولها | `20260917140000_platform_support_sessions.sql:706-801` ✅ |
| `record_support_write` (AFTER … FOR EACH ROW WHEN flag) | سطر تدقيق لكل صف تكتبه جلسة دعم | مشتقة من مجموعة الـtrigger السابق | `20260920110000_support_write_audit.sql:719-750` ✅ |
| `arm_support_shell_write` + `record_support_shell_write_insert/update/delete` | الشيء نفسه لـ`company_settings` و`user_profiles` بتسليح مختلف | الجدولان فقط | `20260921110000` (حسب CLAUDE.md؛ أُنشئت ديناميكياً) 🔎 |
| `refuse_column_change('<col>')` | يثبّت عموداً عند UPDATE | `roles.company_id`, `role_permissions.role_id` | `20260917140000_platform_support_sessions.sql:838-864` ✅ |
| `pin_billing_company_id` | يمنع نقل صف فوترة إلى شركة أخرى | `company_subscriptions`, `subscription_invoices`, `subscription_coverage` | ✅ (الجرد) |
| `update_*_updated_at` | يحدّث `updated_at` | جداول كثيرة من الـdump | ✅ |

## 2. المجال الأول: المستأجرون والحسابات والصلاحيات (Tenancy & Accounts)

> مفتاح الحالة لكل جدول: **dump** = موجود في `tests/fixtures/schema.sql` (مؤكد في production بتاريخ الـdump)، **chain** = أنشأته migration لاحقة (غير مؤكد ضد قاعدة البيانات الحية). عمود المستأجر في كل جدول أعمال هو `company_id` (uuid، FK إلى `companies(id)`)؛ أذكره فقط حين يختلف.

### 2.1 `public.companies` — المستأجر نفسه

- **الحالة:** dump (`tests/fixtures/schema.sql:2379`) + `CREATE TABLE IF NOT EXISTS` في `supabase/migrations/00000000000000_baseline_schema.sql:52` ✅ — IMPLEMENTED.
- **الغرض:** صف لكل شركة عميلة (مستأجر). كل جدول أعمال يتعلق به بـ`company_id … ON DELETE CASCADE`، فحذف شركة يمسح بياناتها كلها.
- **أعمدة رئيسية (39):** `id` (PK)، `name`، `slug` (UNIQUE)، `status`، `approval_status`، `plan`، `subscription_status`، `subscription_expires_at`، `subscription_started_at`، `subscription_duration_type`، `subscription_car_limit`، `billing_cycle`، `trial_start`/`trial_end` (تاريخية بعد إلغاء التجربة)، `active_discount_code_id`، `referral_id`، `approved_by`/`rejected_by`، `archived_at`/`deleted_at`، `last_activation_code_id`.
- **FKs:** `active_discount_code_id → discount_codes(id) ON DELETE SET NULL`، `approved_by`/`rejected_by → auth.users(id) ON DELETE SET NULL`، `referral_id → referrals(id) ON DELETE SET NULL` (`tests/fixtures/schema.sql:5284-5300`، `:5600`)، و`companies_plan_fkey: plan → plans(slug)` أُضيف داخل كتلة `DO` في `supabase/migrations/20261026120000_plan_catalogue.sql:257-259` ✅.
- **CHECK:** `status IN ('active','suspended','inactive','archived','deleted')` (`20261015170000_remove_free_trial.sql`، أُزيلت `trial`)؛ `approval_status IN ('pending','approved','rejected')` و`subscription_status IN ('inactive','active','expired')` (`20260919150000_subscription_coverage.sql`، أُزيلت `suspended` من كليهما)؛ `billing_cycle IN ('monthly','yearly')`؛ `subscription_car_limit >= 1`؛ `active_discount_usage_mode IN ('once','monthly')` ✅.
- **RLS (قالب P + S):** `companies_select`: `id = get_user_company_id() OR platform_can('companies.read')`؛ INSERT/UPDATE: `platform_can('companies.lifecycle')`؛ DELETE: `platform_can('companies.hard_delete')` (`20260917130000_unified_tenant_policies.sql:580-597`) ✅. لا policy للكتابة لأعضاء الشركة: كل تعديل يمر عبر RPCs (PART_04).
- **Triggers:** `companies_clear_approval_note` (`20260916130020`)، `guard_company_hard_delete` BEFORE DELETE (`20260920110000_support_write_audit.sql`) يرفض الحذف إذا كان للحساب سياق مفتوح، `refuse_direct_subscription_write` (`20260920120000`) يرفض تغيير الأعمدة الخمسة المشتقة (`subscription_status`, `subscription_expires_at`, `subscription_started_at`, `subscription_duration_type`, `plan`) من أدوار الـAPI ✅.
- **الاستخدام:** 12 ملف إنتاج يقرأ مباشرة (منها `src/contexts/AuthContext.tsx`, `src/contexts/PlanContext.tsx`, شاشات اللوحة) + edge functions ✅.

### 2.2 `public.company_settings` — بيانات الشركة القانونية والمصرفية والطباعة

- **الحالة:** dump (`tests/fixtures/schema.sql:2483`) — IMPLEMENTED.
- **الغرض:** صف واحد لكل شركة (`company_settings_company_id_key UNIQUE (company_id)`) يحمل الاسم القانوني، المدير، الرقم الضريبي وVAT، السجل التجاري، **بيانات البنك (`bank_name`, `iban`, `bic`, `account_holder`)**، الشعارات والتوقيع والختم، ألوان العلامة، نصوص الطباعة، `drivers_per_car_limit` و`notification_email`.
- **FKs:** `company_id → companies ON DELETE CASCADE`، `created_by → auth.users` ✅.
- **CHECK:** `chk_drivers_per_car_limit` (1..10) ✅.
- **RLS (قالب S):** SELECT `company_id = get_user_company_id()` فقط (`20260923100000_company_settings_read_needs_context.sql`، أُزيل فرع المنصة)؛ INSERT/UPDATE: (عضو الشركة **و** `is_company_admin()`) أو `company_id = platform_support_company_id()`؛ DELETE: شركة جلسة الدعم **و** `platform_can('companies.hard_delete')` (`20260921110000_platform_shell_writes_need_support_session.sql`) ✅.
- **Triggers:** `update_company_settings_updated_at`، وثلاثي تسجيل كتابات جلسة الدعم المسلّح بـ`arm_support_shell_write` (🔎 من CLAUDE.md و`dyn` في `20260921110000`، لم أقرأ الحلقة سطراً سطراً).
- **الاستخدام:** `src/contexts/CompanySettingsContext.tsx`, `src/pages/SettingsPage.tsx`, `src/components/MonatsplanungStundennachweisPreview.tsx`, بطاقتا الإشعارات، و`supabase/functions/_shared/notification-delivery.ts` ✅.

### 2.3 `public.user_profiles` — ملف الحساب وعضويته

- **الحالة:** dump (`tests/fixtures/schema.sql:3515`) — IMPLEMENTED.
- **الغرض:** صف لكل حساب GoTrue (`user_id UNIQUE → auth.users`) يربطه بشركة ودور.
- **أعمدة رئيسية:** `id` **bigint** (PK)، `user_id` uuid، `company_id` (nullable: حساب منصة بلا شركة)، `role` (نص)، `role_id → roles(id)`، `status`، `email`، `is_super_admin`، `must_change_password`، `invited_at`/`activated_at`.
- ⚠️ **تعارض مسجّل:** أول migration ينشئ `id uuid` (`supabase/migrations/20250930122526_raspy_cliff.sql:21`) بينما الـdump يقول `id bigint` (`tests/fixtures/schema.sql:3516`). أي مقارنة مع `auth.uid()` يجب أن تمر عبر `user_id` لا `id` ✅.
- **CHECK:** `status IN ('active','inactive','pending_invite','suspended','deactivated')` ✅.
- **FKs:** `company_id → companies ON DELETE CASCADE`، `role_id → roles(id)` (بلا ON DELETE) (`tests/fixtures/schema.sql:6060-6068`) ✅.
- **RLS (قالب S):** SELECT ذاته أو عضو الشركة أو `platform_reads_company_data()`؛ INSERT ذاته فقط؛ UPDATE ذاته أو (عضو+admin) أو شركة جلسة الدعم؛ DELETE (عضو+admin) أو شركة جلسة الدعم (`20260917130000:636-660`، `20260921110000`) ✅.
- **Triggers مهمة:** `sync_role_trigger` (ينسخ `roles.name` إلى `role`؛ والنص `role` يُقرأ كسلطة في `is_company_admin()`)، `user_profiles_privilege_guard` (حارس الامتيازات)، `platform_staff_sync` (`20260916110000`)، `user_profiles_role_scope_guard` (`20260923120000_company_roles.sql:356`، يمنع توجيه ملف إلى دور شركة أخرى) ✅.
- **الاستخدام:** `src/contexts/AuthContext.tsx`, `src/pages/AccountPage.tsx`, `src/components/RolesManagement.tsx` وغيرها (8 ملفات) + 5 edge functions ✅.

### 2.4 `public.roles` و `public.role_permissions` — الأدوار وصلاحيات الصفحات

| | `roles` | `role_permissions` |
|---|---|---|
| الحالة | dump `:3282` ✅ | dump `:3268` ✅ |
| الغرض | أربعة أدوار نظام (`company_id IS NULL`: admin, supervisor, editor, viewer) وأدوار تنشئها الشركة (منذ `20260923120000`) | صف لكل (دور، صفحة): `page_key`, `can_view`, `can_edit` |
| مفاتيح | `id` PK؛ فهرسان فريدان جزئيان: `roles_system_name_key (lower(btrim(name))) WHERE company_id IS NULL` و`roles_company_name_key (company_id, lower(btrim(name))) WHERE company_id IS NOT NULL` (`20260923120000_company_roles.sql`) | `UNIQUE (role_id, page_key)` |
| FKs | `company_id → companies CASCADE`، `created_by → auth.users` | `role_id → roles CASCADE` |
| RLS | SELECT: نظام أو شركتي أو seam المنصة؛ كتابة: شركتي **و**(admin أو جلسة دعم)، وUPDATE/DELETE فقط `is_system = false` (`20260923110010_roles_platform_write_needs_session.sql`) | SELECT عبر EXISTS على الدور؛ الكتابة بالشرط نفسه على الدور الأب (`20260923110010`) |
| Triggers | `enforce_company_role_shape` (يمنع اسم دور نظام لدور شركة، و`is_system` لدور شركة)، `pin_roles_company_id`، `update_roles_updated_at_trigger`، + `refuse_read_only_context_write`/`record_support_write` (مُدرَج حرفياً في `20260917140000:752-754`) | `pin_role_permissions_role_id` + العائلتان نفسهما |
| الاستخدام | `src/components/RolesManagement.tsx`, `UserManagement.tsx`, `manage-users` | `RolesManagement.tsx`, `AuthContext.tsx`؛ والكتابة الفعلية عبر `company_role_save` (PART_04) |

🔎 تعليق الجدول (`COMMENT ON TABLE roles`) يذكر أن دور `viewer` زُرع في `20261025130000` بعد أن كان موجوداً في production يدوياً منذ 26.04.2026.

### 2.5 `public.company_modules` — قرارات تعطيل الوحدات

- **الحالة:** chain (`supabase/migrations/20261025120000_company_modules.sql:105`) — IMPLEMENTED، غير مؤكد ضد قاعدة البيانات الحية.
- **الغرض:** «الغياب يعني التشغيل»: صف يسجّل قرار المنصة بطرح وحدة من شركة (`enabled = false`). PK مركّب `(company_id, module_key)`.
- **CHECK:** `module_key ~ '^[a-z][a-z0-9_]{0,59}$'`، `note` ≤ 500 حرف ✅.
- **RLS:** SELECT فقط: شركتي أو `platform_can('companies.read')`؛ لا policy كتابة — الكاتب الوحيد `platform_company_set_module` (تعليق الجدول) ✅.
- **الاستخدام:** `src/contexts/PlanContext.tsx`, `src/components/admin/CompanyModulesCard.tsx` ✅.

### 2.6 جداول الإشعارات

| الجدول | الحالة | الغرض والقيود | RLS | Triggers | الاستخدام |
|---|---|---|---|---|---|
| `notification_settings` | dump `:3192` ✅ | تفعيل نوع إشعار لكل شركة؛ `UNIQUE (company_id, notification_type)` | T+admin، أوامر S/I/U فقط بلا DELETE (`20260917130000:430-434`) ✅ | `trg_notification_settings_updated_at` + العائلتان | `src/pages/NotificationsPage.tsx` |
| `notification_recipients` | chain `20261015140000:78` | عناوين مستلمي نوع إشعار؛ CHECK شكل البريد، CHECK النوع `IN ('tuev_bald_ablaufend','tuev_abgelaufen','manager_summary')` (بعد `20261015170000`)؛ فهرس فريد `(company_id, notification_type, lower(email))` | T+admin (`20261015140000:136-140`) ✅ | `notification_recipients_guard` + العائلتان | `NotificationRecipientsCard.tsx`, `_shared/notification-delivery.ts` |
| `notification_deliveries` | chain `20260924100000:152` | سجل إزالة التكرار للمهمة الليلية: `UNIQUE (company_id, notification_type, target_id, period_key)`؛ CHECK `period_key` بصيغة تاريخ، `recipient_count >= 0`، النوع `IN ('tuev_bald_ablaufend','tuev_abgelaufen')` | RO: SELECT بقالب T، **بلا** INSERT/UPDATE/DELETE policy؛ الكاتبان دالتا definer لـ`service_role` | `refuse_read_only_context_write` + `record_support_write` رغم عدم وجود كاتب عميل (القاعدة مربوطة بالـpolicies) | `_shared/notification-core.ts`, `notification-delivery.ts` عبر RPC 🔎 |

⚠️ تعليق `notification_recipients` (`COMMENT ON TABLE`) يقول «5 kinds: the four expiry notices and manager_summary»، لكن الـCHECK الحالي بعد `20261015170000_remove_free_trial.sql` يقبل ثلاثة فقط (أُزيل نوعا التجربة) — التعليق متقادم ✅.

### 2.7 `public.user_sessions` — جدول قديم

- **الحالة:** dump فقط (`tests/fixtures/schema.sql:3588`)؛ **لا `CREATE TABLE` له في أي migration** (لم يدخله ملف الـbaseline)، ولا يذكره أي ملف في `src/` أو `supabase/functions/` ✅ — **LEGACY / غير مستخدم**.
- **الأعمدة:** `id` bigint، `user_id → auth.users CASCADE`، `session_token` text، `ip_address`, `user_agent`, `last_active_at`, `is_active`.
- **RLS:** أربع policies «Users can … own sessions» على `user_id = auth.uid()` (`tests/fixtures/schema.sql:6765-6807`)؛ أعادت تعريفها `20260422163649_…_rls_company_isolation_part2.sql:722-732` ✅.
- 💡 عمود باسم `session_token` في جدول لا يقرؤه أحد يستحق قرار المالك: إما حذفه بـmigration موثّقة أو إدخاله في الـbaseline؛ لا أعرف إن كان يحمل بيانات في production (غير مؤكد ضد قاعدة البيانات الحية).

## 3. المجال الثاني: بيانات الأسطول الأساسية (السائقون والمركبات)

### 3.1 `public.drivers` — السائقون

- **الحالة:** dump (`tests/fixtures/schema.sql:2743`) + الـbaseline (`supabase/migrations/00000000000000_baseline_schema.sql`) — IMPLEMENTED ✅.
- **الغرض:** سجل السائق: الاسم، `personalnummer`، `salary_ratio` (numeric(5,4) بين 0 و1)، `status`، حقول التخطيط (`planning_*`, `allowed_weekdays`, `work_window_*`, `planned_working_days`, `target_monthly_hours`, `max_monthly_hours`, `planning_min_salary`)، `employment_type`، `driver_usage_type`، ثم أعمدة لاحقة: `email`, `phone` (`20261002100000_driver_contact_details.sql:41-43`) و`preferred_language` (`20261019100000_driver_preferred_language.sql:34`).
- **FKs:** `company_id → companies CASCADE`، `user_id → auth.users ON DELETE SET NULL` (`tests/fixtures/schema.sql:5484`، `:5612`) ✅.
- **CHECK:** `status IN ('active','inactive')`، `driver_usage_type IN ('regular','coverage_only')`، `gender` NULL أو `male/female`، `salary_ratio` بين 0 و1، `preferred_language IN ('ar','en','de','tr','ru')` (`20261102110000_driver_language_tr_ru.sql:21` وما يليه) ✅.
- **قيد التفرد:** `drivers_personalnummer_company_unique UNIQUE (company_id, personalnummer)` موجود في الـdump (`tests/fixtures/schema.sql:3841-3845`) و**لا تنشئه أي migration** (بحث `grep` على السلسلة كلها لم يجد الاسم) ✅ — جزء من فجوة الإقلاع (القسم 13).
- **RLS:** T+page `drivers` لـSELECT/INSERT/UPDATE (`20260917130000_unified_tenant_policies.sql:386-500`)، وDELETE أُعيد تعريفها ثابتةً: `company_id = get_active_company_id() AND is_company_admin()` أو seam المنصة (`supabase/migrations/20261127130000_driver_delete_guard.sql:348-353`) ✅.
- **Triggers:** `drivers_assign_personalnummer` BEFORE INSERT (`20261126100000_driver_defaults.sql:137-139`)؛ `drivers_delete_guard` BEFORE DELETE مع `ENABLE ALWAYS` (`20261127130000_driver_delete_guard.sql:302`) يرفض الحذف بـ23503 متى وُجد مرجع؛ أما `trg_enforce_driver_limit` (من الـdump) فحُذف في `20261026110000_bill_real_cars_drop_caps.sql:160` ✅. إضافة إلى العائلتين المشتركتين.
- **الاستخدام:** 22 ملف إنتاج يقرأ `.from('drivers')` مباشرة + edge functions (Uber/partner) ✅.

### 3.2 `public.cars` — المركبات

- **الحالة:** dump (`tests/fixtures/schema.sql:2341`) — IMPLEMENTED.
- **أعمدة:** `kennzeichen` (اللوحة)، `tuev_gueltig_bis`, `letzte_hu`, `status` (`active/inactive`)، `created_by`, `company_id`.
- **قيود:** `cars_kennzeichen_key UNIQUE (kennzeichen)` **عبر كل الشركات** (`tests/fixtures/schema.sql:3673-3677`) و`cars_id_company_key UNIQUE (id, company_id)` المضاف في `20261023130000_vehicle_availability.sql:318` ليحمل FK مركّباً ✅.
- ⚠️ لأن تفرد اللوحة عام لا لكل مستأجر، فإن محاولة شركة تسجيل لوحة تحملها شركة أخرى تفشل بخطأ تفرد؛ وتعليق `20261026110000_bill_real_cars_drop_caps.sql:126-129` يوثّق أن الرد صار `plate_unavailable`. هذا يكشف لشركةٍ وجود لوحة عند مستأجر آخر (oracle وجود ضيق)، ويمنع تسجيل سيارة انتقلت من عميل لآخر قبل حذفها عند الأول 🔎. لم أجد قراراً موثقاً بذلك ❓.
- **RLS:** T+page `cars` ✅. **Triggers:** `update_cars_updated_at`؛ `trg_enforce_car_limit` حُذف (`20261026110000_bill_real_cars_drop_caps.sql:159`) ✅.
- **الاستخدام:** 8 ملفات إنتاج (`CarsManagement.tsx`, `CarModal.tsx`, `WerkstattCheckModal.tsx`, `FahrtenbuchPage.tsx`, …) ✅.

### 3.3 جداول الأسطول الأخرى

| الجدول | الحالة | الغرض والمفاتيح | القيود المهمة | RLS | Triggers | الاستخدام |
|---|---|---|---|---|---|---|
| `car_driver_assignments` | dump `:2325` ✅ | سائق ↔ سيارة بدور؛ `UNIQUE (car_id, driver_id)` و`unique_car_role UNIQUE (car_id, role)`؛ FK إلى `cars` و`drivers` CASCADE | `valid_driver_role IN ('hauptfahrer_1','hauptfahrer_2','deckungsfahrer_1','deckungsfahrer_2')` | T+page `cars` (منذ slice C، `20260923130000_permission_coverage.sql:191-215`) | `enforce_max_drivers_per_car` BEFORE INSERT (dump `:5028`) | `CarModal.tsx`, `CarsManagement.tsx` |
| `fixed_costs` | dump `:2918` ✅ | التكاليف الثابتة الشهرية (`description`, `amount numeric(10,2)`, `period_month`) | — | T+page `fixed-costs` | `update_fixed_costs_timestamp` | `FixedCostsManagement.tsx`, `OverviewPage.tsx` |
| `werkstatt_checks` | dump `:3618` ✅ | فحص ورشة أسبوعي لكل سيارة؛ `UNIQUE (car_id, week_number, year)`؛ FK `car_id → cars CASCADE`، `created_by → auth.users` | `status IN ('positive','negative','repaired')`، `week_number` 1..53، `year` 2020..2100، `km_stand >= 0` | T+page `werkstatt` | `werkstatt_checks_updated_at` | `WerkstattPage.tsx`, `WerkstattCheckModal.tsx`, `OverviewPage.tsx`, `simulationInputsClient.ts` |
| `driver_notes` | dump `:2719` ✅ | ملاحظات السائق (مرض، إجازة، حادث، Blitzer …) مع سلوك تخطيط وأصل الإدخال وإثبات؛ FK `driver_id → drivers CASCADE`، `created_by → auth.users CASCADE`، `car_id` | 18 CHECK تقريباً: `note_type` ضمن عشر قيم و`note_planning_behavior` تابع للنوع (`20261022143000_driver_note_type_constraints.sql`، أُضيفا `NOT VALID` ثم يُحاول `VALIDATE` ويُبلَّغ عن الصفوف المخالفة دون فشل: `:185-196`)؛ `entry_source IN ('manual','driver_app','system','legacy')`، شكل `evidence_path` مربوط بـ`company_id/driver-notes/id/<uuid>`، زوج الإحداثيات، ختم المراجعة، `change_log` مصفوفة (`20261022150000`) | T+page `notes` | `enforce_driver_note_car_company`، `driver_notes_provenance_guard`، `trigger_update_driver_notes_updated_at` | 7 ملفات (`NotesPage.tsx`, محركات التخطيط) + طلبات الشريك |
| `vehicle_unavailability` | chain `20261023130000_vehicle_availability.sql:326` (غير مؤكد ضد قاعدة البيانات الحية) | نافذة يدوية لا تسير فيها سيارة (ورشة، حادث، عطل)؛ FK مركّب `(car_id, company_id) → cars(id, company_id) CASCADE` يمنع ربط سيارة شركة أخرى | ترتيب النافذة، `reason IN ('workshop','accident','breakdown','inspection','other')`، `note` ≤ 500؛ الأوقات `timestamp` بلا منطقة زمنية (توقيت محلي) | T+page `cars` (حلقة `:453-480`) | `vehicle_unavailability_guard` | `src/lib/simulationInputsClient.ts` |
| `geocode_cache` | chain `20261023100000_geocode_cache.sql:77` (غير مؤكد ضد قاعدة البيانات الحية) | نقاط عناوين الركاب بدقة المنزل لكل شركة؛ `UNIQUE (company_id, address_key)` | خطوط عرض/طول داخل ألمانيا تقريباً (47..56، 5..16)، أطوال محددة | T+admin (`:102-114`)؛ يذكر تعليق الجدول أنه يحمل عناوين ركاب ولا يكتبه حساب منصة | — | `src/lib/geocodeCache.ts` |

🔎 `driver_notes` و`geocode_cache` يحملان بيانات شخصية (مواقع GPS، عناوين ركاب)؛ لم أجد سياسة احتفاظ (retention) لأيٍّ منهما في السلسلة — 💡 قرار حماية بيانات للمالك.

## 4. المجال الثالث: الإيرادات والمصروفات والتسوية الأسبوعية (Abrechnung)

### 4.1 `public.income` — الإيرادات

- **الحالة:** dump (`tests/fixtures/schema.sql:2188`) — IMPLEMENTED ✅. أُعيد إنشاؤه في السلسلة القديمة (`supabase/migrations/20251008100001_fix_income_table_created_by.sql:15`).
- **الغرض:** صف لكل مبلغ إيراد لسائق (`driver_name` نصاً، **بلا FK إلى `drivers`**)، بتاريخ `date` ونوع `type`، مع `trip_count` وحقول مصدر الاستيراد (`source`, `source_driver_key`, `source_period_start/end`) منذ `20261013120000_income_import_uber.sql`.
- **CHECK:** `type IN ('bargeld','umsatz','trinkgeld','aktionen')`؛ `week` 1..5؛ `trip_count >= 0`؛ `income_source_shape` (الحقول الأربعة معاً أو لا شيء، `20261013120000`)؛ `income_amount_check`: المبلغ ≥ 0 إلا لصفوف `source = 'uber'` من أنواع `umsatz/aktionen/trinkgeld` (`20261016170000`) ✅.
- **فهرس فريد جزئي:** `income_source_period_key (company_id, source, source_driver_key, source_period_start, type) WHERE source IS NOT NULL` (`supabase/migrations/20261013120000_income_import_uber.sql:91`) — هو ما يمنع تكرار يوم/أسبوع Uber المستورد ✅.
- **ملاحظات:** `created_by` من نوع `bigint` (`tests/fixtures/schema.sql:2197`) بلا FK 🔎 (يبدو أنه يشير إلى `user_profiles.id` الـbigint)؛ الربط بالسائق بالاسم يعني أن إعادة تسمية سائق تفصل إيراداته عن سجلّه (CLAUDE.md يوثّق قرار ربط صفوف `uber:<uuid>` بالاسم) 🔎.
- **RLS:** T+page `income` (`20260917130000`) ✅. **Triggers:** `income_updated_at_trigger` + العائلتان.
- **الاستخدام:** 9 ملفات إنتاج (`IncomeManagement.tsx`, `SalariesManagement.tsx`, `UberEarningsImportModal.tsx`, `AbrechnungPage.tsx`, `src/lib/uberBackfillDeps.ts` …)؛ والكاتب الآلي لـUber هو RPC `income_uber_day_sync` (PART_04) 🔎.

### 4.2 `public.receipts` — الإيصالات (Belege)

- **الحالة:** dump (`tests/fixtures/schema.sql:2213`) + الـbaseline — IMPLEMENTED ✅.
- **الغرض:** مصروف موثّق بإيصال: `receipt_number` (يولّده الخادم بصيغة `BEL-…`)، `date`, `receipt_time`, `expense`, `payment_method`, `driver_name` (نص، بلا FK)، بيانات المحطة والوقود (`litres`, `price_per_litre`, `odometer_km`)، `document_path` في التخزين، `submitted_by_name` لإدخالات الشريك.
- **عمود مولَّد:** `business_date` = `receipt_business_date(date, receipt_time)` من نوع `GENERATED ALWAYS … STORED` (`supabase/migrations/20261109100000_receipt_business_date.sql:76`)؛ يُنقل الإيصال المطبوع قبل 04:00 إلى اليوم السابق ✅.
- **CHECK:** `payment_method IN ('bar','uberweisung')`؛ `receipts_document_prefix` (المسار يبدأ بـ`company_id/`، `20261008140000`)؛ `submitted_by_name` غير فارغ؛ `receipts_date_plausible` (2015..2050) مضاف `NOT VALID` (`20261023140000_receipt_date_sanity.sql`) ويوضح تعليقه في `:112-139` أن صفين قديمين يمنعان `VALIDATE` ✅.
- **فهرس فريد جزئي:** `receipts_company_generated_number_key (company_id, receipt_number) WHERE receipt_number ~ '^BEL-[0-9]+-[0-9]+$'` مع استثناء رقمين تاريخيين مكررين بالاسم (`supabase/migrations/20261005100000_receipt_number_is_server_generated.sql:78-84`) ✅.
- **FKs:** `company_id → companies CASCADE`، `user_id → auth.users ON DELETE SET NULL` ✅.
- **RLS:** T+page `receipts` ✅. **Triggers:** `record_receipt_edit` AFTER UPDATE (`20261027160000_receipt_edit_log.sql:204`) + العائلتان.
- **الاستخدام:** قراءة مباشرة في 3 ملفات فقط (`src/hooks/useDatabase.ts`, `AbrechnungPage.tsx`, `BargeldbestandPage.tsx`)؛ الباقي عبر `useDatabase` وRPCs الإيصالات ✅.

### 4.3 الجداول المرافقة

| الجدول | الحالة | الغرض | القيود | RLS | الاستخدام |
|---|---|---|---|---|---|
| `receipt_edits` | chain `20261027160000_receipt_edit_log.sql:75` (غير مؤكد ضد قاعدة البيانات الحية) | سجل إلحاقي فقط لكل حقل إيصال غُيّر يدوياً (`change`، يكتبه الـtrigger) ولكل تأكيد مراجع (`confirm`، الإدخال الوحيد من العميل)؛ FK `receipt_id → receipts CASCADE` | `receipt_edits_shape`، `action IN ('change','confirm')` | SELECT بقالب T؛ INSERT فقط `action='confirm'` و`edited_by = auth.uid()` و`current_role_permits('receipts', true)` (`:113-126`)؛ `REVOKE UPDATE, DELETE, TRUNCATE` من `authenticated, service_role` (`:136-137`) ✅ | `src/pages/BelegePage.tsx` |
| `cash_transactions` | dump `:2359` ✅ | **LEGACY**: سجل نقد قديم (`deposit/payment`، `amount > 0`) | CHECKs النوع والمبلغ | T+page `cash-balance` (slice C) | لا قراءة مباشرة؛ ورد فقط في قائمة النسخ الاحتياطي (`src/utils/backup.ts:113-121`، والتعليق هناك يصفه بـ«legacy») ✅ |
| `abrechnung_schedules` | chain `20261003120000_abrechnung_schedule.sql:93` | موعد إرسال تسوية الأسبوع للسائقين وملخص المدير (يوم 0..6، وقت برلين، مفاتيح، تذكير بين 15 و1440 دقيقة)؛ `UNIQUE (company_id)` | CHECKs اليوم ومهلة التذكير | SELECT بقالب T لكل الأعضاء؛ الكتابة بأوامرها الأربعة T+admin (`:183-215`) | `AbrechnungScheduleCard.tsx` |
| `abrechnung_deliveries` | chain `:149` | سجل إزالة تكرار لمهمة الإرسال: `UNIQUE (company_id, kind, target_id, period_key)`؛ `kind IN ('driver_abrechnung','manager_summary','driver_reminder')` (`20261015120000`) | شكل `period_key`، `recipient_count >= 0` | RO: SELECT بقالب T فقط (`:193-203`)، بلا policy كتابة؛ الكاتب دوال definer للمهمة 🔎 | لا قراءة مباشرة في `src/` |
| `abrechnung_handovers` | chain `20261019110000_abrechnung_handovers.sql:72` | ما سلّمه السائق للشركة عن أسبوع تسوية؛ **سجل فقط** لا يحرّك النقد؛ `UNIQUE (company_id, year, month, week_number, driver_name)`؛ `driver_id → drivers ON DELETE SET NULL` | السنة/الشهر/الأسبوع، اسم غير فارغ، `amount >= 0` | T+page `income` (`:145`) | `AbrechnungPage.tsx` |

⚠️ تعليق `abrechnung_handovers` نفسه يقرّ بأن المفتاح هو `driver_name` وأن إعادة تسمية السائق تيتّم السجل (`COMMENT ON TABLE` في `20261019110000`) ✅. ومع قاعدة الـ04:00 قد يُعاد اشتقاق حالة أسبوع مُسوّى (CLAUDE.md، قسم القواعد) 🔎.

### 4.4 الـView الوحيد: `public.abrechnung_weekly`

- **الحالة:** dump (`tests/fixtures/schema.sql:2235`)؛ آخر تعريف `supabase/migrations/20261109100000_receipt_business_date.sql:89-90` بـ`WITH (security_invoker = true)` ✅ — IMPLEMENTED.
- **ما يحسبه:** لكل (سنة، شهر عمل، أسبوع عمل، سائق): عدد الإيصالات ومجموع `expense` مجمّعاً على `business_date`، ومجموع إيراد النقد من `income`، و`bar_zuruck = bargeld_income − ausgegebene_bargeld` عبر `FULL JOIN` على اسم السائق ✅.
- **الأمان:** لأنه `security_invoker`، تطبّق سياسات `receipts` و`income` على المستدعي؛ لا يتجاوز RLS ✅.
- **الاستخدام:** لا `.from('abrechnung_weekly')` في `src/`؛ الشاشات تستدعي `get_weekly_abrechnung` (`src/pages/AbrechnungPage.tsx:211`, `src/components/SalaryDetailsModal.tsx:373`) 🔎 (علاقة الدالة بالـview في PART_04).

## 5. المجال الرابع: Fahrtenbuch (دفتر الرحلات) والتحليل

### 5.1 `public.fahrtenbuch_imports` — ملف الاستيراد الشهري

- **الحالة:** dump (`tests/fixtures/schema.sql:2847`) — IMPLEMENTED ✅.
- **الغرض:** صف لكل ملف XLSX مستورد لشهر (`month`, `year`)، مع `file_name`, `storage_path`, `source_columns_json`, `source_sheet_name`, `row_count`, `status` (`pending/confirmed/archived`)، و`file_sha256` (منذ `20260922100000`) و`is_simulated` (منذ `20261020110000`).
- **FKs:** `company_id → companies CASCADE`؛ `imported_by → user_profiles(user_id) ON DELETE RESTRICT` (`tests/fixtures/schema.sql:5524`) — أي لا يمكن حذف ملف مستخدم استورد ملفاً ✅.
- **قيود:** `fahrtenbuch_imports_company_file_sha256_key UNIQUE (company_id, file_sha256)` (الملف نفسه يُرفض مرتين لكل شركة) وشكل `file_sha256` سداسي 64 ✅.
- **RLS:** T+page `documents` لـINSERT/UPDATE (`20260923130000_permission_coverage.sql:213,492`)، وINSERT يشترط إضافةً `imported_by = auth.uid()`؛ DELETE يبقى `is_company_admin()` وحده ✅.
- **Triggers:** `fahrtenbuch_imports_protect_finalized` BEFORE DELETE (`20260908113000_close_data_loss_paths.sql:122-125`)، `fahrtenbuch_imports_keep_file_sha256`، `fahrtenbuch_imports_keep_simulated`، و`fahrtenbuch_imports_a_refuse_simulated_import` (`20261201130000_simulated_import_refused.sql`) الذي يرفض أي استيراد محاكى جديد ✅.
- **الاستخدام:** 8 ملفات إنتاج (`src/hooks/useFahrtenbuch.ts`, `src/lib/tripAnalysisClient.ts`, معالجات التخطيط والمعالجات التاريخية) ✅.

### 5.2 `public.fahrtenbuch_trips` — الرحلات (إلحاقي بالتصميم)

- **الحالة:** dump (`tests/fixtures/schema.sql:2871`) — IMPLEMENTED ✅. أكبر جدول أعمال في النظام 🔎.
- **الغرض:** صف لكل رحلة من ملف الاستيراد: `trip_date`, `start_time`, `end_time`, `duration_minutes`، السائق الأصلي (`original_driver_*`) والمُسنَد (`assigned_driver_*`)، السيارة (`car_id`, `car_identifier`)، المسار، المبالغ (`price_amount`, `cash_amount`, …)، `raw_data_json`، و`plausibility_status`؛ ومنذ `20260922100000`: `start_at`/`end_at`/`time_zone`/`time_source`، `trip_status`، `needs_review`/`review_reasons`، `currency`/`currency_source`، `source_row_key`/`source_row_key_basis`؛ ومنذ `20261027170000`: `declined_fee_cents`.
- **FKs:** `import_id → fahrtenbuch_imports CASCADE` (`tests/fixtures/schema.sql:5580`)، `company_id → companies CASCADE`، `original_driver_id`/`assigned_driver_id → drivers SET NULL`، `car_id → cars SET NULL`، `assignment_planning_run_id → company_planning_runs SET NULL`، `confirmed_by → user_profiles(user_id) SET NULL`، `assignment_applied_by → auth.users SET NULL` ✅.
- **CHECK مهمة:** `plausibility_status` ضمن ست قيم؛ `time_source` ضمن خمس؛ `fahrtenbuch_trips_times_consistent`؛ `fahrtenbuch_trips_review_check` (قائمة مغلقة لأسباب المراجعة)؛ عملة ISO؛ شكل `source_row_key`؛ `trip_status IN ('completed','cancelled','unknown','declined')` مربوطاً بـ`is_canceled`؛ `declined_fee_cents` (`20261027170000`) ✅.
- **فهرس فريد جزئي:** `fahrtenbuch_trips_company_source_row_key (company_id, source_row_key) WHERE source_row_key IS NOT NULL` — الرحلة نفسها لا تُستورد مرتين ✅.
- **RLS:** أوامر SELECT/INSERT/DELETE فقط، و**لا policy لـUPDATE إطلاقاً** (`20260917130000_unified_tenant_policies.sql:431`، والـself-check في `:1405-1410` يفشل إن ظهرت)؛ INSERT بـpage `documents` منذ slice C؛ DELETE `is_company_admin()` ✅. كل تعديل إسناد يمر عبر RPCs (`reassign_fahrtenbuch_trip`, `apply_monthly_planning_run`, …؛ PART_04).
- **Triggers:** `tg_protect_fahrtenbuch_immutable` BEFORE UPDATE (`tests/fixtures/schema.sql:5077`) ينفّذ الدالة `protect_fahrtenbuch_immutable_fields()` — آخر تعريف للدالة في `20261027170000_declined_trip_status.sql` ✅. CLAUDE.md يسمّي الـtrigger باسم الدالة؛ الاسم الفعلي للـtrigger هو `tg_protect_fahrtenbuch_immutable` (فرق تسمية فقط). إضافةً إلى `fahrtenbuch_trips_keep_simulated` و`fahrtenbuch_trips_refuse_double_count` (BEFORE INSERT، يمنع اجتماع رحلات حقيقية ومحاكاة في أسبوع سائق واحد؛ `20261020110000_simulated_rides.sql:48-56,165`) ✅.
- **الاستخدام:** 12 ملف إنتاج يقرأ مباشرة، مع حلقات ترقيم `.range()` لتجاوز حد 1000 صف (CLAUDE.md) 🔎.

### 5.3 الجداول المساعدة

| الجدول | الحالة | الغرض والمفاتيح | القيود | RLS | الاستخدام |
|---|---|---|---|---|---|
| `fahrtenbuch_assignment_audit` | dump `:2823` ✅ | سجل كل إعادة إسناد لرحلة (القديم والجديد، السبب، من ومتى)؛ FK `trip_id → fahrtenbuch_trips CASCADE`، `changed_by → user_profiles(user_id) RESTRICT` (`tests/fixtures/schema.sql:5492`) | — | أوامر S/I فقط؛ INSERT يشترط `changed_by = auth.uid()` وpage `documents` (`20260923130000_permission_coverage.sql:215,494`) | لا قراءة مباشرة؛ يكتبه `reassign_fahrtenbuch_trip` 🔎 |
| `import_column_mappings` | chain `20261023210000_import_column_mapping.sql:144` | ربط أعمدة الملف المستورد لكل شكل رؤوس؛ `UNIQUE (company_id, source_shape_key)` | sha256 للمفتاح، حدود الرؤوس، مفاتيح `field_map` مغلقة وإلزامية | T+page `documents` (`:334`) | `src/hooks/useFahrtenbuch.ts` |
| `conflict_reviews` | chain `20261023200000_conflict_review_record.sql:202` | التعارضات المكتشفة (عشرون نوعاً من Fahrtenanalyse وستة من فحص العودة) وسجل مراجعتها؛ فهرس فريد `conflict_reviews_idempotency (company_id, detector, period_year, period_month, finding_key)` | ~18 CHECK (أنواع مغلقة، سبب للرفض، أحجام JSON ≤ 4096) | SELECT بقالب T؛ INSERT/UPDATE بـpage `documents` (`:477-506`)؛ **لا DELETE** و`GRANT SELECT, INSERT, UPDATE` فقط (`:513-514`) | `src/utils/conflictReviewRecord.ts` |
| `trip_analysis_settings` | chain `20260922110000_trip_analysis_settings.sql:117` | إعدادات Fahrtenanalyse لكل شركة (`block_gap_minutes`, `travel_margin_minutes`) ومقر الشركة (`base_latitude/longitude/radius_km`، `20261008200000`)؛ `UNIQUE (company_id)` | حدود الدقائق، المقر داخل ألمانيا، زوج الإحداثيات، نصف قطر ≤ 50 كم | T+admin (`:340-345`) | `src/lib/tripAnalysisClient.ts` |
| `driver_month_budget` | chain `:138` | احتياطي ساعات السائق للشهر ولقطة أرقام أجره عند التأكيد؛ `UNIQUE (company_id, year, month, driver_id)`؛ `driver_id → drivers CASCADE` | اللقطة تتطلب `confirmed_at`، `recompute_log` مصفوفة | T+admin | `src/lib/tripAnalysisClient.ts` |

## 6. المجال الخامس: التخطيط الشهري (ثلاثة أجيال من الجداول)

في القاعدة **ثلاث مجموعات تخطيط متوازية**، لكل منها جداولها ومحرّكها، وحالة ربطها بالواجهة مختلفة 🔎:

| الجيل | الجداول | المحرّك/الشاشة | الحالة |
|---|---|---|---|
| (أ) التخطيط القياسي القديم | `company_planning_runs`, `company_planning_run_blocks`, `monthly_planning_manual_exceptions`, `planning_finalizations`, `planning_run_adjustments` | `CompanyPlannerPage` ومراحل 1–5 | IMPLEMENTED ✅ (المسار الحي) |
| (ب) الخطة الشهرية `/monatsplan?art=standard` | `monthly_plans`, `monthly_plan_drivers`, `monthly_plan_blocks`, `monthly_plan_block_trips` | `src/pages/MonthlyPlanPage.tsx:83` عبر `src/utils/monthlyPlanPersistence.ts:228,263` (RPCs `monthly_plan_save/confirm`) | IMPLEMENTED ✅ |
| (ج) خطة المركبة/اليوم والتعيين نهاية الشهر | `vehicle_day_plans`, `vehicle_day_shifts`, `driver_month_assignments`, `driver_month_assignment_shifts` | `src/utils/vehicleDayPlanPersistence.ts:316,343` — **لا تستورده أي شاشة** (يستورده اختباره فقط)؛ لا عميل إطلاقاً لـ`driver_month_assignment_*` | EXPERIMENTAL ✅ (مخطط جاهز، بلا واجهة) |

### 6.1 الجيل (أ): التخطيط القياسي

| الجدول | الحالة والتعريف | المفاتيح والعلاقات | القيود | RLS | الاستخدام |
|---|---|---|---|---|---|
| `company_planning_runs` | dump `tests/fixtures/schema.sql:2460` | `import_id → fahrtenbuch_imports SET NULL` (`:5340`)، `created_by`/`applied_by → auth.users SET NULL`؛ أعمدة `month`, `year`, `status` (نص حر افتراضه `draft`)، `summary_json`, `settings_json`, `apply_summary_json` | **لا CHECK على `status` ولا قيد فريد على (company, month, year)** — مفتاح أساسي فقط | T+page `documents` (slice C) | 6 ملفات إنتاج |
| `company_planning_run_blocks` | dump `:2432` | `run_id → company_planning_runs CASCADE`؛ `driver_id` بلا FK، `trip_ids text[]` | — | T+page `documents` | لا قراءة مباشرة (تكتبه RPCs) 🔎 |
| `monthly_planning_manual_exceptions` | dump `:3164` | `planning_run_id → company_planning_runs CASCADE` (`:5836`)، `assigned_driver_id → drivers SET NULL`، `import_id SET NULL`، `confirmed_by → auth.users SET NULL` | — | T+page `documents` | 2 ملف (معاينة Stundennachweis وتصدير XLSX) |
| `planning_finalizations` | dump `:3207` | `planning_run_id → company_planning_runs CASCADE`؛ `finalized_by → auth.users` **بلا ON DELETE** (`:5852`)؛ `is_stale`, `stale_reason`, `document_status` | — | T+page `documents` | 3 ملفات |
| `planning_run_adjustments` | dump `:3229` | `planning_run_id CASCADE`؛ `driver_id` من نوع **text** بلا FK | `hours`, `amount`, `hourly_rate` > 0 | T+page `documents` | 1 ملف |

- ✅ **قاعدة «خطة مطبّقة واحدة لكل شركة/شهر» غير مفروضة في القاعدة لهذا الجيل.** رأس `supabase/migrations/20260930100000_monthly_plan.sql:36-55` يقيس ذلك صراحةً: لا قيد فريد ولا فهرس فريد على `company_planning_runs`، ولا قفل في `apply_monthly_planning_run`/`replace_monthly_planning_run`، وحارس «already applied» يعتمد على `import_id` و`applied_at` بطريقة تجعل استيرادين للشهر نفسه ينتجان تشغيلين مطبّقين. الملف يسمّي العيب ولا يصلحه، ولم أجد ترحيلاً لاحقاً يضيف قيداً (بحثتُ في كل ترحيلات ما بعد 2026-10 التي تذكر الجدول). CLAUDE.md يقدّم القاعدة («One applied run per company/month/year») كأنها مفروضة — الكود يخالفه 💡.
- 🔎 `planning_finalizations.finalized_by` بلا `ON DELETE` يعني أن حذف حساب GoTrue أنهى تشغيلاً سيُرفض (NO ACTION)، بخلاف بقية أعمدة «من فعل» التي تستخدم `SET NULL`.

### 6.2 الجيل (ب): `monthly_plans` وأبناؤه (`20260930100000_monthly_plan.sql`)

- `monthly_plans` (`:250`): `status IN ('draft','confirmed','superseded')`، قيود تربط `confirmed_at/by` و`superseded_at/by` بالحالة، و**فهرس فريد جزئي `monthly_plans_one_confirmed_per_month (company_id, year, month) WHERE status = 'confirmed'`** — هذا هو الإنفاذ الذي ينقص الجيل (أ) ✅. `import_id → fahrtenbuch_imports SET NULL` (نسب فقط).
- `monthly_plan_drivers` (`:309`): لقطة قيم السائق عند التخطيط، يملؤها الحارس `app_private.monthly_plan_driver_guard` من `drivers` «وليس العميل»؛ `UNIQUE (plan_id, driver_id)` وقيود نطاق الراتب ✅.
- `monthly_plan_blocks` (`:388`): كتلة مركبة بحدود مطلقة `starts_at/ends_at` وسبب إسناد ضمن قائمة مغلقة (`20261003100000`)؛ `UNIQUE (plan_id, block_key)` ✅.
- `monthly_plan_block_trips` (`:445`): ربط الكتلة بالرحلات، **بلا FK إلى `fahrtenbuch_trips` عمداً** (تعليق الجدول) — `UNIQUE (plan_id, trip_id)` ✅.
- **RLS:** T+page `documents` للأربعة (`:886-903`)؛ والـtriggers `monthly_plan_guard`/`monthly_plan_child_guard` (`:865-880`) تجمّد الخطة المؤكدة ✅.

### 6.3 الجيل (ج): خطة المركبة/اليوم والتعيين

- `vehicle_day_plans` (`20261022140000_vehicle_day_plans.sql:201`): خطة شهرية لكل مركبة ويوم تشغيل، **لا تسمّي سائقاً**؛ `operating_day_start_hour`, `slot_minutes`, `algorithm_version` إلزامية بلا افتراض (CLAUDE.md يشرح السبب)؛ فهرس فريد جزئي للمؤكدة لكل شهر ✅.
- `vehicle_day_shifts` (`:290`): نافذة واحدة على مركبة في يوم؛ `starts_local/ends_local` من نوع `timestamp` **بلا منطقة زمنية** عمداً؛ `UNIQUE (plan_id, operating_date, vehicle, shift_index)` ✅.
- `driver_month_assignments` (`20261023120000_driver_month_assignments.sql:298`): ساعات السائق الملتزم بها للشهر مقابل خطة مؤكدة؛ `status IN ('draft','assigned','released')`، فهرس فريد جزئي لتعيين حيّ واحد لكل سائق/شهر؛ `driver_id → drivers CASCADE`, `plan_id → vehicle_day_plans CASCADE` ✅.
- `driver_month_assignment_shifts` (`:431`): `UNIQUE (shift_id)` — النافذة تُحجز مرة واحدة ✅.
- **RLS:** T+page `documents` (`20261022140000:763-768`؛ `20261023120000:902-907`)؛ حراس BEFORE على كل جدول ✅. RPCs: `vehicle_day_plan_save/confirm` و`driver_month_assignment_save/commit/release` (`20261023120000:995,1248,1414`) — **لا يستدعي أي ملف في `src/` الثلاثة الأخيرة** ✅.

### 6.4 إعدادات المحاكاة وحصة الإيراد

| الجدول | التعريف | الغرض | RLS | الاستخدام | الحالة |
|---|---|---|---|---|---|
| `company_simulation_settings` | `20261127200000_company_simulation_settings.sql:61` | إعداد المحاكي لكل شركة: `share_mode/percent/scope`, `seed`, `return_to_base`, `study_mode`, `study_target_umsatz_cents`؛ `UNIQUE (company_id)` | T+admin (`:133`) + زوج triggers السياق | `src/lib/simulationSettingsClient.ts` (شاشة المحاكاة) | IMPLEMENTED ✅ |
| `company_monthly_revenue_share` | `20261027180000_monthly_revenue_share.sql:58` | نسبة حصة الإيراد الشهرية بنقاط الأساس؛ `UNIQUE (company_id, year, month)` | T+admin (`:127`) | عميله `src/utils/monthlyRevenueShare.ts` **لا يستورده إلا اختباره** | LEGACY ✅ — يتّسق مع إزالة الحصة الثانية من التقرير (CLAUDE.md، `full-month/4.3.0`)، لكن الجدول باقٍ في المخطط، وغائب عن قائمة النسخ الاحتياطي `src/utils/backup.ts` (بخلاف `company_simulation_settings` في `:155`) 🔎 |

## 7. المجال السادس: الوضع التاريخي (Reconciliation) والمستندات المحفوظة

كل جداول هذا المجال من الـdump (أي أُنشئت قبل `20260908`)، ومحكومة بالقالب T وصفحة `documents` منذ slice C (`20260923130000_permission_coverage.sql:289-326` للأبناء عبر EXISTS على الأب) ✅.

| الجدول | تعريف الـdump | الغرض والمفاتيح | الاستخدام | الحالة |
|---|---|---|---|---|
| `historical_reconciliations` | `tests/fixtures/schema.sql:3084` | رأس التسوية التاريخية لشهر؛ **`UNIQUE (company_id, month, year)`** (`:3965`)؛ `reconciliation_mode` يميّز Brutto-Gehälter عن Arbeitsstunden؛ `inhaber_driver_id → drivers SET NULL` | معالجا Brutto وArbeitsstunden | IMPLEMENTED ✅ |
| `historical_reconciliation_drivers` | `:3013` | سائقو تسوية Brutto (سنتات: الأجر بالساعة، الهدف، الناتج)؛ `UNIQUE (reconciliation_id, driver_id)`؛ `driver_id → drivers CASCADE` (`:5676`) | `HistoricalReconciliationWizard.tsx` | IMPLEMENTED ✅ |
| `historical_reconciliation_results` | `:3037` | نتيجة كل سائق (`rows_json`, `totals_json`, `corrections_json`) | لا قراءة مباشرة في `src/` غير قائمة النسخ الاحتياطي (`src/utils/backup.ts:212`) | ❓ UNVERIFIED (قد تكتبه RPC أو مسار قديم) |
| `historical_reconciliation_wh_drivers` | `:3052` | سائقو وضع Arbeitsstunden وأهداف ساعاتهم حسب Lohnart | `HistoricalWorkingHoursWizard.tsx` | IMPLEMENTED ✅ |
| `historical_wh_saved_plans` | `:3134` | لقطة خطة Arbeitsstunden المحفوظة (ملف المصدر، الجاهزية للتصدير) | `HistoricalWorkingHoursWizard.tsx` | IMPLEMENTED ✅ |
| `historical_driver_hour_targets` | `:2968` | أهداف ساعات السائق للشهر؛ **`month` من نوع `text`** بخلاف `integer` في بقية الجداول | `HistoricalHourTargetsManager.tsx` والمعالج | IMPLEMENTED ✅ |
| `historical_payroll_targets` | `:2992` (ترحيل `20260619021314_create_historical_payroll_targets.sql:3`) | أهداف ساعات لكل Lohnart؛ **`company_id` و`driver_id` بلا أي FK** (`:5,8` في الترحيل) | لا استخدام في `src/` إلا النسخ الاحتياطي (`backup.ts:137`) | LEGACY ✅ |
| `historical_block_adjustments` | `:2933` | تعديلات كتل تاريخية مع موافقة | لا استخدام إلا `backup.ts:135` | LEGACY ✅ |
| `historical_time_adjustments` | `:3108` | تصحيحات أوقات رحلات تاريخية كصفوف منفصلة | لا استخدام إلا `backup.ts:138` | LEGACY ✅ — **يخالف CLAUDE.md** الذي يقول إن تصحيحات الوقت في المعالج التاريخي «تُخزَّن» صفوفاً هنا؛ لا يوجد كاتب في `src/` (الكاتب القديم حُذف مع الكود الميت حسب CLAUDE.md نفسه) |
| `saved_stundennachweise` | `:3370` | Stundennachweis محفوظ لكل سائق/شهر بالدقائق حسب نوع الأجر؛ **`UNIQUE (company_id, driver_id, month, year)`**؛ `driver_id → drivers CASCADE` (`:5972`)؛ `saved_by → user_profiles(user_id) SET NULL` | 4 ملفات (`DocumentsPage`, `StundennachweisPage`, …) | IMPLEMENTED ✅ |

### 7.1 نظام «المستندات» القديم

| الجدول | تعريف الـdump | ملاحظات | الاستخدام | الحالة |
|---|---|---|---|---|
| `documents` | `:2687` | مستند/قالب بكتل ومتغيرات؛ **`created_by → auth.users ON DELETE CASCADE`** (`:5452`) | لا `.from('documents')` في `src/`؛ ما يظهر في `supabase/functions/partner-intake/index.ts:137` هو **bucket التخزين** بالاسم نفسه | LEGACY 🔎 |
| `document_blocks` / `document_variables` | `:2616` / `:2665` | أبناء `documents` (CASCADE)؛ `UNIQUE (document_id, key)` للمتغيرات | لا استخدام | LEGACY 🔎 |
| `document_templates` | `:2647` | قالب ملف؛ `company_id` **بلا FK**؛ `created_by → auth.users CASCADE` (`:5428`) | لا استخدام | LEGACY 🔎 |
| `document_categories` | `:2632` | فهرس عام **بلا `company_id`**؛ `UNIQUE (name)` | لا استخدام | LEGACY 🔎 — سياساته من نوع P: قراءة لكل مستخدم مسجّل وكتابة بـ`platform_can('settings.manage')` (`20260917130000_unified_tenant_policies.sql:876-890`) |

- 🔎 سياسات الـdump لهذه الجداول (مثل «Super admins can delete document_categories» التي تقرأ `is_user_super_admin()`، `tests/fixtures/schema.sql:6687-6690`) **أُسقطت** في `20260917130000:871-874`؛ أي أن الـdump ليس مرجعاً للسياسات الحالية، بل السلسلة.
- 💡 `documents.created_by ... ON DELETE CASCADE` مسار فقدان بيانات صامت (حذف حساب يحذف مستنداته وكتلها)؛ أثره اليوم محدود لأن الجداول غير مستخدمة، لكن إحياء النظام دون تغييره خطر.

## 8. المجال السابع: الرواتب والنقد (Gehälter, Gehaltsquittung, Bargeldbestand)

### 8.1 `public.salaries` و`public.salary_payments`

| | `salaries` | `salary_payments` |
|---|---|---|
| التعريف | dump `tests/fixtures/schema.sql:3305` | dump `:3345` |
| الغرض | راتب سائق لفترة (`period_start/end`)، الحساب (`calc_revenue`, `calc_tips`, `amount_due`, `netto_salary`)، الحالتان `status (paid/unpaid)` و`payment_status (unpaid/partially_paid/paid)`، `business_month/year` | دفعة على راتب: `payment_type IN ('cash','bank')`، `amount > 0`، `payment_date`، `source_type` (نص حر **بلا CHECK** — CLAUDE.md يعدّه سبب جعل فحص الإصدار allow-list)، `source_reference` |
| FKs | `driver_id → drivers CASCADE`، `company_id → companies CASCADE`، `tax_review_confirmed_by → auth.users` بلا ON DELETE | `salary_id → salaries CASCADE`، `created_by → auth.users` بلا ON DELETE |
| قيود فريدة | **`unique_driver_period UNIQUE (driver_id, period_start)`** فقط — يسمح بفترات متداخلة (شهر تقويمي بجانب شهر أعمال؛ CLAUDE.md يسجّل 25 حالة على staging) | فهرس فريد جزئي `uq_salary_payments_weekly_source (company_id, salary_id, source_type, source_reference) WHERE source_reference IS NOT NULL` |
| RLS | T+page `salaries` (من الجداول العشرة في `20260910120000` المعاد صياغتها في 3.3) ✅ | T+page `salaries` ✅ |
| Triggers | `salaries_updated_at_trigger` | تحديث حالة الراتب بعد INSERT/UPDATE/DELETE (`tests/fixtures/schema.sql:5168-5182`)؛ `salary_payments_receipt_guard` (`20260914140000`) يرفض تعديل/حذف دفعة لها Gehaltsquittung؛ `salary_payments_issued_receipt_guard` (`20261004110000`) يقفل دفعة لها إيصال صادر حيّ ✅ |
| الاستخدام | 5 ملفات إنتاج | 3 ملفات |

### 8.2 دفتر النقد والإيصالات (`20260914140000_salary_cash_receipts.sql`)

- **`salary_cash_receipts`** (`:139`): Gehaltsquittung واحدة لكل دفعة نقدية مؤكدة، تحفظ الأرقام التي طُبعت. `receipt_number` بشكل `GQ-YYYY-NNNN`؛ `UNIQUE (company_id, request_id)` (الإعادة الآمنة) و`UNIQUE (company_id, receipt_number)`؛ قيود حسابية (`amount <= remaining_before`، `remaining_after = remaining_before - amount`، الجزئي مطابق)؛ `books_cash` (`20261004110000`) و`attests IN ('cash_handover','cash_retained')` (`20261006100000`) مع قيد أن الاحتفاظ لا يحجز شيئاً؛ فهرس فريد جزئي لإيصال حيّ واحد لكل دفعة. FK: **`salary_id → salaries ON DELETE RESTRICT`**، `driver_id → drivers CASCADE`. **RLS: RO** — SELECT فقط للأعضاء، والكتّاب ثلاث RPCs + `issue_salary_cash_receipt` (PART_04) ✅.
- **`cash_movements`** (`:108`): دفتر نقد إلحاقي؛ `direction IN ('in','out')`، `amount > 0`، `UNIQUE (source_type, source_id)` يجعل إعادة الحدث بلا أثر. `source_type` وُسّع في `20261003130000_cash_manual_movements.sql` إلى `manual_in`/`manual_out` ✅. **RLS: RO**.
  - ✅ **فرق مع CLAUDE.md:** CLAUDE.md يقول إن RPCs الـGehaltsquittung الثلاث «هي الكتّاب الوحيدون» لهذا الجدول؛ الكود يضيف كاتباً رابعاً هو `public.record_cash_movement` (SECURITY DEFINER، `20261003130000_cash_manual_movements.sql:60-79,135`) بحارس `get_active_company_id()` و`current_role_permits('cash-balance', true)` ورفض جلسات المنصة، ويقرؤه `src/utils/cashLedger.ts:12`. الحارس سليم؛ الفرق توثيقي.
- **`document_counters`** (`:69`): عدّاد أرقام بلا فجوات لكل (شركة، نوع، سنة)، مفتاح أساسي مركّب؛ `REVOKE ALL FROM anon, authenticated` و**لا سياسة** — لا يصل إليه إلا `next_document_number()` ✅. لا استخدام في `src/` (متوقع).
- **`cash_transactions`** وُصف في القسم 4.3 (LEGACY).

### 8.3 ملاحظة عابرة: `company_id` قابل للـNULL في 11 جدول أعمال

✅ في الـdump، عمود `company_id` بلا `NOT NULL` في: `drivers` (`tests/fixtures/schema.sql:2751`)، `cars` (`:2347`)، `income` (`:2200`)، `receipts` (`:2226`)، `salaries` (`:3323`)، `salary_payments` (`:3355`)، `fixed_costs` (`:2925`)، و`werkstatt_checks`، `driver_notes`، `car_driver_assignments`، `cash_transactions`. لم أجد في السلسلة أي `ALTER COLUMN company_id SET NOT NULL` لأي جدول (`grep` على `supabase/migrations/`). 🔎 الأثر محدود: سياسات T تفشل مغلقة على NULL (`NULL = x` ليس true)، وفحص INSERT يشترط شركة العميل، فلا يكتب عميل صفاً بلا شركة؛ لكن صفاً يتيماً قد يأتي من كاتب SECURITY DEFINER أو service role فيختفي عن كل شاشة دون خطأ. ❓ هل في الإنتاج صفوف كهذه — غير مؤكد ضد قاعدة البيانات الحية. 💡 فحص للقراءة فقط (`SELECT count(*) … WHERE company_id IS NULL` لكل جدول) قبل أي قرار بإضافة القيد.

## 9. المجال الثامن: الفوترة والاشتراك والأكواد

### 9.1 الاشتراك والفواتير

| الجدول | التعريف | الغرض والمفاتيح | القيود | RLS | الاستخدام | الحالة |
|---|---|---|---|---|---|---|
| `company_subscriptions` | dump `tests/fixtures/schema.sql:2536` | اشتراك الشركة: `status (active/paused/canceled/overdue)`، `billing_day 1..28`، `monthly_price`؛ **`plan_id → subscription_plans` بلا ON DELETE** (`:5372`) | — | SELECT بالقالب T وحده منذ D14 (`20260924110000_billing_reads_need_a_capability.sql:248`)؛ الكتابة P بـ`billing.manage` (`20260917130000_unified_tenant_policies.sql:749-762`) + `pin_billing_company_id` | لا قراءة مباشرة (قراءة النماذج المدققة) | IMPLEMENTED ✅ |
| `subscription_invoices` | dump `:3448` | فاتورة شهرية؛ **`UNIQUE (company_id, invoice_month, invoice_year)`** (`:4141`) و`invoice_number` فريد **على مستوى النظام** (`:4149`)؛ `subscription_id → company_subscriptions CASCADE`؛ `paid_by`/`collected_by → auth.users` بلا ON DELETE | `status (open/paid/overdue/canceled)`، `invoice_year >= 2020` | كما سبق (`20260924110000:260`) | `GenerateInvoicesModal.tsx` | IMPLEMENTED ✅ |
| `subscription_payment_audit` | dump `:3477` | سجل تغيّر حالة دفع الفاتورة؛ `invoice_id → subscription_invoices CASCADE`؛ `changed_by → auth.users` بلا ON DELETE | — | SELECT T (`20260924110000:272`)؛ INSERT P؛ **لا UPDATE** | لا قراءة مباشرة | IMPLEMENTED ✅ |
| `subscription_coverage` | chain `20260919150000_subscription_coverage.sql:238` | **مصدر الحقيقة للوصول**: فترات مدفوعة/ممنوحة (`source IN (invoice, activation_code, manual, trial, migration)`، `grants_access`، `status active/void`، `price_cents`)؛ منه تُشتق أعمدة `companies` الثلاثة | فترة صحيحة، المفتوح يجب أن يمنح، `void_reason` ⇔ void؛ فهرسان فريدان جزئيان (المصدر، وصف `migration` واحد لكل شركة) | SELECT T وحده (`20260924110000:283`)؛ لا كتابة لعميل (كاتبه `app_private.subscription_coverage_record`) + `pin_billing_company_id` | `CompanyBillingPage.tsx` | IMPLEMENTED ✅ |
| `subscription_admin_actions` | dump `:3430` | سجل الإجراءات اليدوية على الاشتراك؛ يكتبه `update_company_subscription_manual` (`20260919150000:1410`) | — | P (`platform_can`، `20260916110010_platform_checks_read_staff.sql:1060-1100`) | لا قارئ في `src/` | IMPLEMENTED (سجل كتابة فقط) 🔎 |

### 9.2 كتالوجا الخطط: `subscription_plans` القديم و`plans` الجديد

- ✅ **في القاعدة جدولا خطط متوازيان.** `plans` (`20261026120000_plan_catalogue.sql:139`): مفتاحه `slug`، `rank`، `price_per_car_cents`، والميزات؛ وهو مصدر نصف `price_book` وخريطة `plan_features`؛ و`companies.plan → plans(slug)` (`companies_plan_fkey`، `:255-261`). RLS: SELECT `USING (true)` لكل مسجّل، و`REVOKE ALL` ثم `GRANT SELECT` فقط (`:188-193`)؛ الكتابة عبر `platform_plans_save` (`src/lib/platformPlansClient.ts:113-119`).
- `subscription_plans` (dump `:3495`): صف واحد (حسب رأس `20261026120000:24-30`) «لا يسعّر شيئاً»، و`features_json` لا يقرؤه أي كود؛ أُبقي **فقط لأنه هدف FK** من `company_subscriptions.plan_id` (`:76-80`). يقرؤه `src/pages/SubscriptionBillingPage.tsx`. الحالة: LEGACY ✅.
- `app_private.plan_catalogue_meta` (`20261026120000:204-215`): صف وحيد (`id boolean PK CHECK (id)`) يحمل `version` للتزامن المتفائل عند حفظ الكتالوج؛ `REVOKE ALL` من أدوار الـAPI ✅.
- 💡 وجود كتالوجين يربط بهما FK مختلفان (`companies.plan → plans.slug` و`company_subscriptions.plan_id → subscription_plans.id`) مصدر التباس دائم؛ توحيدهما قرار مالك لا إصلاح.

### 9.3 الأكواد والإحالات

| الجدول | التعريف | الغرض | ملاحظات | RLS | الاستخدام |
|---|---|---|---|---|---|
| `activation_codes` | dump `:2290` | كود تفعيل اشتراك؛ **يُخزَّن مجزّأً** (`code_hash`، فهرس `idx_activation_codes_code_hash` `:4293`) مع آخر أربعة أرقام | `created_by → auth.users ON DELETE RESTRICT` (`:5228`)؛ `company_id`/`used_company_id → companies SET NULL` | P (`codes.manage`) | `ActivationCodesManagement.tsx`, `CompanyBillingPage.tsx`, دالة `generate-activation-code` |
| `activation_code_attempts` | dump `:2275` | محاولات الاسترداد (للحدّ والتدقيق) | `company_id`/`user_id SET NULL` | شبه S: قراءة الشركة لمحاولاتها + P؛ يحمل triggers السياق (`20260917140000:758`) | لا قراءة مباشرة |
| `discount_codes` | dump `:2579` | كود خصم عام؛ `code` **بنص صريح** و`UNIQUE (code)` (`:3765`) | `assigned_company_id SET NULL` | P | `DiscountCodesManagement.tsx`, `validate-discount-code` |
| `discount_code_redemptions` | dump `:2559` | استرداد الخصم وأرقامه | `discount_code_id`/`company_id CASCADE` | SELECT S للشركة (`20260917130000:897`) + P | كما سبق |
| `referrals` | dump `:3252` | كود إحالة (`ref_code` فريد) | — | P | `ReferralCodesManagement.tsx`, `company-signup` |

## 10. المجال التاسع: الشريك (Reidey) وسحب أرباح Uber

كل جداول هذا المجال من السلسلة (أكتوبر–ديسمبر 2026)، وكل جداول `public` فيه تحمل زوج triggers السياق (`refuse_read_only_context_write` + `record_support_write`) لأن سياساتها تسمّي `get_active_company_id()` ✅.

### 10.1 جداول `public`

| الجدول | التعريف | الغرض والمفاتيح | RLS (الكتابة) | الاستخدام | الحالة |
|---|---|---|---|---|---|
| `partner_connections` | `20261005130000_partner_connection.sql:53` | ربط الشركة بأسطولها لدى الشريك؛ فهرسان فريدان جزئيان: اتصال حيّ واحد لكل (شركة، شريك) ولكل (شريك، شركة خارجية) | SELECT T؛ UPDATE T+admin (`:98-110`)؛ **لا INSERT** (تنشئه دالة الحافة بعد التحقق من الـtoken) | 5 ملفات (`PartnerConnectCard`, `BelegePage`, `NotesPage`, …) | IMPLEMENTED ✅ |
| `partner_driver_links` | `20261005120000_partner_identity.sql:135` | أيّ سائق لدينا هو سائق الشريك؛ `UNIQUE (company_id, partner, external_driver_id)` وفريد جزئي `(company_id, partner, driver_id) WHERE driver_id IS NOT NULL`؛ أعمدة `link_method`, `linked_by/at`, `unlinked_by/at`, `decision_reason` | SELECT T؛ **UPDATE T+page `drivers` بلا تقييد أعمدة** (`:190-195`)؛ لا INSERT ولا DELETE | `src/lib/partnerDriverLinks.ts`، `PartnerLinkProposals.tsx`، ودالتا حافة | IMPLEMENTED ✅ |
| `partner_vehicle_links` | `20261015110000_partner_fleet_import.sql:66` | أيّ سيارة لدينا هي مركبة الشريك؛ مفاتيح فريدة مماثلة | SELECT T فقط (`:94-97`)؛ الكتابة SECURITY DEFINER | لا قراءة مباشرة في `src/` | IMPLEMENTED (خادمي) 🔎 |
| `partner_receipt_submissions` | `20261005140000_partner_submissions.sql:87` | Beleg أرسله السائق عبر تطبيق الشريك قبل تطبيقه؛ `UNIQUE (company_id, partner, external_submission_id)` (عدم التكرار) | تفعيل RLS ديناميكي (`:205-231`): SELECT T؛ UPDATE T+page `receipts`؛ **لا INSERT ولا DELETE** | `BelegePage.tsx` | IMPLEMENTED ✅ |
| `partner_note_submissions` | `:150` | ملاحظة سائق مرسلة عبر الشريك | كما سبق بصفحة `notes` | `NotesPage.tsx` | IMPLEMENTED ✅ |
| `uber_pull_schedules` | `20261015130000_uber_daily_pull.sql:126` | **إيقاف منصّي** للسحب اليومي لشركة (`enabled = false`)؛ `UNIQUE (company_id)` | SELECT T فقط؛ سياسات الكتابة أُسقطت وصلاحياتها سُحبت (`20261130100000_uber_pull_daily_for_every_company.sql:87-91`) | `UberPullScheduleCard.tsx` (قراءة) | IMPLEMENTED ✅ |
| `uber_pull_runs` | `:175` | تشغيل سحب مُطالَب به لكل (شركة، يوم، تمرير، صباح)؛ **`UNIQUE NULLS NOT DISTINCT (company_id, day_key, pass, occurrence_day)`** (`20261130100000`)؛ `held_back`, `unlinked`, `unmatched` بأشكال JSON مغلقة بقيود CHECK | SELECT T (`:212-231`)، و`REVOKE ALL` ثم `GRANT SELECT` (`:661-663`)؛ الكاتب هو المهمة | `UberPullScheduleCard.tsx` | IMPLEMENTED ✅ |

- ✅ **ثغرة معروفة وغير مغلقة:** `partner_driver_links_update` يسمح لمن يملك تحرير صفحة `drivers` بـPATCH مباشر لـ`status` و`driver_id` على أي صف في شركته (`20261005120000_partner_identity.sql:190-195`)، ولم أجد أي `GRANT/REVOKE` يقيّد الأعمدة لهذا الجدول في السلسلة. الحارس `partner_link_guard_unlink_record` (`20261128120000`) يحمي سجل فكّ الربط فقط. CLAUDE.md يسجّلها «Still open». الأثر: ربط سائق شريك بسائق خاطئ يحوّل إيصالات ومبالغ لاحقة إليه دون المرور بـ`partner_driver_link_apply` 🔎. P2.

### 10.2 جداول `app_private` (لا RLS؛ الحماية بسحب USAGE على المخطط)

| الجدول | التعريف | الغرض | ملاحظات أمنية |
|---|---|---|---|
| `partner_credentials` | `20261005120000_partner_identity.sql:70` | بيانات اعتماد الشريك لكل شركة: `key_hash` (sha256 سداسي، فهرس فريد)، و`sealed_token` (`20261008110000_partner_token_seal.sql:60-71`، نص مختوم بشكل مقيّد) | لا يُخزَّن token صريح؛ فريد جزئي «اعتماد حيّ واحد لكل (شريك، شركة)» ✅ |
| `partner_doorbell_events` | `20261008170000_partner_doorbell.sql:48` | سجل «جرس» الشريك (شريك، شركة خارجية، وقت) — مدخل لحدّ المعدل 🔎 | بلا `company_id`؛ بلا سياسة احتفاظ ظاهرة ❓ |
| `uber_history_plans` | `20261130120000_uber_history_by_day.sql:33` | خطة إعادة بناء تاريخ Uber لكل شركة (PK = `company_id`)؛ القياس، المرحلة، الموافقة (`approved_by`, `approval_id`)، التطبيق | — |
| `uber_history_days` | `:73` | يوم مُرحَّل لكل شركة (PK `(company_id, day)`)؛ `rows jsonb` (صفوف الدخل المرحّلة، تحمل أسماء سائقين 🔎)، `complete`, `reask_count` (`20261201140000`) | FK إلى `uber_history_plans CASCADE` |
| `uber_history_hand_archive` | `20261130130000_uber_history_hand_copies.sql:60` | أرشيف كامل (`to_jsonb`) لكل صف دخل يدوي أُزيل كنسخة من Uber؛ فريد جزئي `(income_id) WHERE restored_at IS NULL` | خارج حارس حذف السائق لأنه في `app_private` (CLAUDE.md) |
| `uber_history_approvals` | `20261201120000_uber_history_reask.sql:96` | كل «نعم» مسجّلة (من، متى، البصمة، عدد الأسابيع، الإغلاق)؛ فريد جزئي موافقة مفتوحة واحدة لكل شركة | — |
| `uber_history_weeks` | `:129` | لكل أسبوع: hash الشريحة الموافق عليها وحالة الفحص/التطبيق؛ PK `(company_id, monday)` (`:146`) | — |

## 11. المجال العاشر: المنصّة والتدقيق وحالة الأمن (`app_private` و`app_meta`)

✅ لا RLS على أي جدول هنا؛ الجدار هو `REVOKE ALL ON SCHEMA app_private FROM PUBLIC, anon, authenticated, service_role` (`20260915100000_otp_schema.sql:50-51`) ثم `REVOKE` لكل جدول، والوصول الوحيد عبر دوال SECURITY DEFINER (تُفصّل في الجزء 04).

### 11.1 طاقم المنصة والسياقات والتدقيق

| الجدول | التعريف | الغرض والمفاتيح | القيود والـtriggers | الحالة |
|---|---|---|---|---|
| `platform_staff` | `20260916110000_platform_staff_and_audit_log.sql:119` | صف لكل حساب منصّة: PK `user_id → auth.users CASCADE`، `role (owner/support/billing/read_only)`، `disabled_at`، `created_by`، `note ≤ 500` | `platform_staff_keep_owner` (آخر مالك نشط لا يُزال)، `platform_staff_sync_profile` (يزامن `user_profiles.is_super_admin`)، `platform_staff_audit` (`:404-422`) | IMPLEMENTED ✅ |
| `platform_audit_log` | `:70` | سجل التدقيق؛ PK هوية؛ `category` و`outcome` و`action` بـCHECK مغلق (`:81-87`)؛ **بلا FK عمداً** ليعيش الصف بعد الحساب والشركة (`:72-73`)؛ ثلاثة فهارس زمنية (`:93-98`) | `platform_audit_log_append_only` و`_no_truncate` (`:109-116`)، `ENABLE ALWAYS` (`20260921100000_platform_audit_retention.sql:217-218`)؛ استثناء الحذف الوحيد عبر `platform_audit_purge` وعلامة المعاملة | IMPLEMENTED ✅ |
| `platform_company_contexts` | `20260917140000_platform_support_sessions.sql:174` | جلسة «عرض/دعم» لموظف منصّة داخل شركة: `mode (view/support)`، `reason ≤ 500`، `session_id`، `opened_at/closed_at`؛ `company_id → companies CASCADE`، `staff_user_id → auth.users CASCADE` | فريد جزئي: **سياق مفتوح واحد لكل موظف** (`:199-201`) | IMPLEMENTED ✅ |
| `platform_settings` | `20260916150000_platform_settings_price_book.sql:118` | مفتاح → `jsonb` + `version` (تزامن متفائل)؛ PK `key` بنمط نقطي مقيّد | التحقق من القيمة في دالة `platform_settings_problem` لا في CHECK 🔎 | IMPLEMENTED ✅ |
| `platform_announcements` | `20260920130010_platform_announcements.sql:78` | إعلانات داخل التطبيق: `tone (info/warning)`، عنوان/نص بالألمانية والإنجليزية بأطوال مقيّدة، نافذة `timestamptz` وجمهور | CHECKs على الأطوال والنبرة | IMPLEMENTED ✅ |
| `plan_catalogue_meta` | `20261026120000_plan_catalogue.sql:204` | انظر §9.2 | — | IMPLEMENTED ✅ |

### 11.2 حالة المصادقة والتسجيل (OTP، التسجيل المعلّق، OAuth)

| الجدول | التعريف | الغرض | الاحتفاظ |
|---|---|---|---|
| `otp_challenges` | `20260915100000_otp_schema.sql:55` | تحدي رمز لمرة واحدة: `purpose` بقائمة مغلقة، `user_id → auth.users CASCADE`، بريد بأحرف صغيرة بـCHECK، **hash الرمز فقط** (CLAUDE.md: HMAC-SHA256 بـ`OTP_PEPPER`) | حذف ما هو أقدم من حدّ عبر `otp_purge` (`20260915100100_otp_rpcs.sql:554`)، تشغيل ساعي من cron المضيف (`deploy/otp-housekeeping.sh:4`) |
| `otp_send_events` | `:96` | حدث إرسال لكل بريد/IP (أساس حدود 5 لكل عنوان و20 لكل IP في الساعة)؛ يحمل `recipient_email` و`client_ip` 🔎 | `:557` في الدالة نفسها |
| `pending_signups` | `:128` | تسجيل بريد/كلمة مرور لم يُؤكَّد بعد (`user_id` PK، `company_id CASCADE`، `discount_code`) | `purge_unverified_signups` يومياً (`deploy/otp-housekeeping.sh:5`) |
| `platform_login_verifications` | `:141` | تحقق دخول المنصة بخطوة ثانية (PK `session_id`) | `:560`؛ **لا يكتبها ولا يقرؤها مسار حيّ** — CLAUDE.md: «nothing calls it» لأن دخول المنصة كلمة مرور فقط. الحالة: DEPRECATED/غير مستخدم 🔎 |
| `pending_oauth_signups` | `20260916100000_oauth_pending_signups.sql:77` | حساب Google جديد بلا شركة بعد (يكتبه trigger `mark_pending_oauth_signup` على `auth.users`) | `purge_abandoned_oauth_signups` يومياً (`deploy/otp-housekeeping.sh:6`) |
| `receipt_ocr_events` | `20261005110000_receipt_ocr_is_gated_and_limited.sql:44` | حدث لكل استدعاء OCR (`outcome` مغلق) للحدّ من المعدل؛ `REVOKE ALL` (`:62`) | ❓ **لم أجد أي `DELETE` له في السلسلة ولا في `deploy/`**؛ والحذف الكامل للشركة يُبقيه عمداً (`20261016140000_company_complete_delete.sql:56,96`). جدول ينمو بلا حدّ 🔎 |
| `partner_doorbell_events` | §10.2 | — | يحذف ما هو أقدم من ثابت `c_keep` (`20261008170000_partner_doorbell.sql:102`) ✅ |

### 11.3 `app_meta.schema_migrations`

- ✅ دفتر الترحيلات الذي يكتبه `deploy/deploy.sh` (مخطط لا يعرضه PostgREST)؛ **لا `CREATE TABLE` له في `supabase/migrations/`** بل في السكربت نفسه (`deploy/deploy.sh:905-910`، مذكور في §13). لا يظهر في dump `--schema=public` بطبيعة الحال. الحالة: IMPLEMENTED (خارج السلسلة).

## 12. مخططات الكيانات والعلاقات (Mermaid ERD)

المخططات تعرض المفاتيح الأجنبية **الفعلية** (من الـdump والسلسلة، بالأسطر المذكورة في الأقسام 2–11)، وأُضيفت الروابط **بلا FK** بخط متقطع (`..`) لأنها هي مصدر الأخطاء الأكثر احتمالاً. حُذفت أعمدة `created_by/updated_by → auth.users` إلا حيث تؤثر في الحذف. ✅ ما لم يُذكر غير ذلك.

### 12.1 المستأجرون والحسابات والمنصّة

```mermaid
erDiagram
  plans ||--o{ companies : "plan -> slug"
  companies ||--o{ user_profiles : "company_id CASCADE"
  roles |o--o{ user_profiles : "role_id"
  companies |o--o{ roles : "company_id (NULL = system role)"
  roles ||--o{ role_permissions : "role_id CASCADE"
  companies ||--o| company_settings : "UNIQUE company_id"
  companies ||--o{ company_modules : "company_id CASCADE"
  companies ||--o{ notification_settings : "company_id"
  companies ||--o{ notification_deliveries : "company_id"
  auth_users ||--o| platform_staff : "user_id CASCADE"
  auth_users ||--o{ platform_company_contexts : "staff_user_id CASCADE"
  companies ||--o{ platform_company_contexts : "company_id CASCADE"
  companies |o..o{ platform_audit_log : "company_id, no FK by design"
  auth_users ||--o{ otp_challenges : "user_id CASCADE"
  auth_users ||--o| pending_signups : "user_id CASCADE"
  companies ||--o| pending_signups : "company_id CASCADE"
  auth_users ||--o| pending_oauth_signups : "user_id CASCADE"
```

### 12.2 الأسطول وFahrtenbuch والتخطيط

```mermaid
erDiagram
  companies ||--o{ drivers : "company_id CASCADE (nullable)"
  companies ||--o{ cars : "company_id CASCADE (nullable)"
  cars ||--o{ car_driver_assignments : "CASCADE"
  drivers ||--o{ car_driver_assignments : "CASCADE"
  companies ||--o{ fahrtenbuch_imports : "company_id"
  fahrtenbuch_imports ||--o{ fahrtenbuch_trips : "import_id CASCADE"
  drivers |o--o{ fahrtenbuch_trips : "assigned/original_driver_id SET NULL"
  cars |o--o{ fahrtenbuch_trips : "car_id SET NULL"
  fahrtenbuch_trips ||--o{ fahrtenbuch_assignment_audit : "trip_id CASCADE"
  user_profiles ||--o{ fahrtenbuch_assignment_audit : "changed_by RESTRICT"
  fahrtenbuch_imports |o--o{ company_planning_runs : "import_id SET NULL"
  company_planning_runs |o--o{ fahrtenbuch_trips : "assignment_planning_run_id SET NULL"
  company_planning_runs ||--o{ company_planning_run_blocks : "CASCADE"
  company_planning_runs ||--o{ monthly_planning_manual_exceptions : "CASCADE"
  company_planning_runs ||--o{ planning_finalizations : "CASCADE"
  fahrtenbuch_imports |o--o{ monthly_plans : "import_id SET NULL"
  monthly_plans ||--o{ monthly_plan_blocks : "CASCADE"
  monthly_plan_blocks ||--o{ monthly_plan_block_trips : "CASCADE"
  monthly_plans ||--o{ monthly_plan_drivers : "CASCADE"
  vehicle_day_plans ||--o{ vehicle_day_shifts : "CASCADE"
  vehicle_day_plans ||--o{ driver_month_assignments : "CASCADE"
  drivers ||--o{ driver_month_assignments : "CASCADE"
  driver_month_assignments ||--o{ driver_month_assignment_shifts : "CASCADE"
  vehicle_day_shifts ||--o{ driver_month_assignment_shifts : "CASCADE"
```

### 12.3 الإيرادات والرواتب والنقد

```mermaid
erDiagram
  companies ||--o{ income : "company_id CASCADE (nullable)"
  companies ||--o{ receipts : "company_id CASCADE (nullable)"
  drivers |o..o{ income : "driver_name text, no FK"
  drivers |o..o{ receipts : "driver_name text, no FK"
  drivers |o..o{ abrechnung_handovers : "driver_name text, no FK"
  drivers ||--o{ salaries : "driver_id CASCADE"
  salaries ||--o{ salary_payments : "salary_id CASCADE"
  salaries ||--o{ salary_cash_receipts : "salary_id RESTRICT"
  drivers ||--o{ salary_cash_receipts : "driver_id CASCADE"
  salary_payments |o..o| salary_cash_receipts : "salary_payment_id, no FK"
  cash_movements |o..o| salary_cash_receipts : "cash_movement_id, no FK"
  companies ||--o{ cash_movements : "company_id CASCADE"
```

- ✅ أعمدة الربط `salary_payment_id` و`cash_movement_id` و`void_cash_movement_id` في `salary_cash_receipts` من نوع `uuid` **بلا FK** (`supabase/migrations/20260914140000_salary_cash_receipts.sql:170-172`). 🔎 السبب المرجّح أن الإلغاء (`void_salary_cash_receipt`) يحذف الدفعة ويُبقي الإيصال، فلا يحتمل FK. سلامة الربط إذن مسؤولية الدوال الثلاث والـtrigger الحارس وحدها.
- ❓ مسارا الحذف المتتالي متعارضان: `drivers → salaries` و`drivers → salary_cash_receipts` كلاهما `CASCADE`، بينما `salary_cash_receipts.salary_id → salaries` بـ`RESTRICT` (`20260914140000_salary_cash_receipts.sql:147-148`). نتيجة حذف سائق له إيصال على مستوى الـFK وحده تتوقف على ترتيب تنفيذ triggers الـFK، ولم أتحقق منها. عملياً يرفض حارس حذف السائق (§3) الحذف قبل ذلك. 💡 يستحق اختباراً صريحاً في عُدّة RLS بدل الاعتماد على الترتيب.

### 12.4 الفوترة والاشتراك

```mermaid
erDiagram
  plans ||--o{ companies : "plan -> slug"
  subscription_plans |o--o{ company_subscriptions : "plan_id, no ON DELETE"
  companies ||--o{ company_subscriptions : "company_id"
  company_subscriptions ||--o{ subscription_invoices : "subscription_id CASCADE"
  companies ||--o{ subscription_invoices : "UNIQUE company+month+year"
  subscription_invoices ||--o{ subscription_payment_audit : "invoice_id CASCADE"
  companies ||--o{ subscription_coverage : "company_id"
  companies |o--o{ activation_codes : "company_id / used_company_id SET NULL"
  discount_codes ||--o{ discount_code_redemptions : "CASCADE"
  companies ||--o{ discount_code_redemptions : "CASCADE"
```

### 12.5 الشريك وUber

```mermaid
erDiagram
  companies ||--o{ partner_connections : "one live per partner"
  companies ||--o{ partner_credentials : "app_private, one live per partner"
  companies ||--o{ partner_driver_links : "CASCADE"
  drivers |o--o{ partner_driver_links : "driver_id SET NULL"
  cars ||--o{ partner_vehicle_links : "car_id CASCADE"
  drivers |o--o{ partner_receipt_submissions : "SET NULL"
  receipts |o--o{ partner_receipt_submissions : "receipt_id SET NULL"
  drivers |o--o{ partner_note_submissions : "SET NULL"
  companies ||--o{ uber_pull_runs : "UNIQUE company+day+pass+morning"
  companies ||--o| uber_pull_schedules : "UNIQUE company_id"
  companies ||--o| uber_history_plans : "PK company_id"
  uber_history_plans ||--o{ uber_history_days : "CASCADE"
  uber_history_plans ||--o{ uber_history_weeks : "CASCADE"
  uber_history_approvals |o--o{ uber_history_weeks : "approval_id CASCADE"
  companies ||--o{ uber_history_hand_archive : "CASCADE"
  income |o..o| uber_history_hand_archive : "income_id, no FK (row deleted)"
```

## 13. فجوة الإقلاع (Bootstrap Gap): ما لا تنشئه السلسلة

### 13.1 ادعاء CLAUDE.md قديم جزئياً

- ✅ CLAUDE.md (قسم *Known defects*) يقول إن `companies` و`drivers` و`receipts` و`saved_stundennachweise` «have no `CREATE TABLE` anywhere in the chain». هذا **لم يعد صحيحاً حرفياً**: الملف `supabase/migrations/00000000000000_baseline_schema.sql` (أُضيف في `6366fe2`، 10.09.2026) ينشئ الأربعة بـ`CREATE TABLE IF NOT EXISTS` (`:52`, `:101`, `:147`, `:167`)، ويشرح رأسه أنها بُنيت من `information_schema` الحي (`:1-30`). الكود يغلب: الجداول الأربعة **لها** تعريف في السلسلة الآن.
- ✅ لكن **الخلاصة** في CLAUDE.md («A fresh Supabase project will not come up from migrations alone») ما زالت صحيحة لأسباب أخرى (§13.2).

### 13.2 ما يبقى خارج السلسلة فعلاً

| العنصر | الدليل | الأثر |
|---|---|---|
| `public.user_sessions` | في الـdump (`tests/fixtures/schema.sql:3588`) ولا `CREATE TABLE` له في أي migration (§2.7) | جدول LEGACY؛ قاعدة تُبنى من السلسلة لن تحمله، و`CREATE POLICY … ON user_sessions` بلا حارس في `20260422163649_20260422000003_rls_company_isolation_part2.sql:727-733` سيفشل عليها ✅ |
| `drivers_personalnummer_company_unique` | في الـdump (`:3841-3845`)، ولا تنشئه أي migration (§3) | قاعدة من السلسلة **تفقد قيد تفرد رقم الموظف**؛ ويعتمد عليه منطق الترقيم التلقائي (CLAUDE.md: «unique per company … created by no migration») |
| الشكل الحقيقي لـ`user_profiles` | السلسلة تنشئ `id uuid` (`20250930122526_raspy_cliff.sql`) والـdump يقول `id bigint` (§2.3)؛ والـbaseline لا يذكر `user_profiles` أبداً (0 تطابقات) | الانجراف الذي سجّله `Docs/migration/04-CHAIN-REPLAY-RESULT.md:33-41` لم يُغلق |
| `app_meta.schema_migrations` | يُنشأ في `deploy/deploy.sh:905-910` لا في السلسلة | مقصود (دفتر النشر)؛ لكنه يعني أن أداة غير `deploy.sh` لا تعرف ما طُبّق |
| ترايغرات `auth.users` | CLAUDE.md: `on_auth_user_created` تنشئه السلسلة وغائب عن الإنتاج لأن الإنتاج استُعيد من dump `--schema=public` | العكس هنا: السلسلة تنشئ ما ليس في الإنتاج (خارج نطاق هذا الجزء؛ يُفصَّل في الجزء 04) |

### 13.3 آخر قياس لإعادة التشغيل الكاملة

- ✅ `Docs/migration/04-CHAIN-REPLAY-RESULT.md:3-12`: على قاعدة فارغة في 10.09.2026، طُبّق **113 من 150** وفشل 37، والخلاصة (`:79-99`): «The chain cannot rebuild production». الخطة كانت توسيع الـbaseline ليشمل `user_profiles` ثم إعادة التشغيل حتى النظافة ثم `scripts/schema-diff.mjs`.
- ✅ الخطوة الثانية لم تُنفَّذ (الـbaseline بلا `user_profiles`). ولم أجد قياساً أحدث لإعادة تشغيل كاملة؛ آخر تعديل للمستند في `1a82117` (10.09.2026).
- ✅ عُدّة RLS **لا تختبر الإقلاع من الصفر**: تبدأ من الـdump (`scripts/rls-test.mjs:42`) ثم تطبّق الـmigrations من `20260908` فقط (`:47`). أي أن «مخطط السجل» الفعلي هو: dump الإنتاج + السلسلة من `20260908`، لا السلسلة وحدها.
- 💡 قاعدة بيانات جديدة (بيئة ثالثة، تعافٍ من كارثة بلا نسخة) لا تُبنى اليوم إلا من `tests/fixtures/schema.sql` + الملفات اللاحقة، تماماً كما تفعل العُدّة. يستحق هذا أن يُكتب إجراءً صريحاً، أو أن يُستكمل الـbaseline ويُعاد القياس.

## 14. تصنيف الجداول حسب مصدر الدليل والاستخدام

### 14.1 أين يوجد تعريف الجدول

| الفئة | العدد | التفصيل |
|---|---|---|
| له `CREATE TABLE` في `supabase/migrations/` | **104** (85 في `public` + 19 في `app_private`) | مقارنة أسماء جداول الـdump بأسماء `CREATE TABLE` في السلسلة: من 51 جدولاً في الـdump، 50 لها تعريف في السلسلة (منها 4 في الـbaseline فقط) ✅ |
| في الـdump (`tests/fixtures/schema.sql`) — أي كانت في الإنتاج يوم أُخذ الـdump | **51 جدولاً + view واحد** | مؤكدة ضد الإنتاج **بتاريخ الـdump فقط**؛ لم أجد في الملف تاريخاً صريحاً للالتقاط ❓ |
| في السلسلة فقط (بعد الـdump) | **35 في `public` + 19 في `app_private`** | «غير مؤكد ضد قاعدة البيانات الحية»؛ الدليل الأقوى أن `deploy.sh` يطبّق كل ملف ويسجّله في `app_meta.schema_migrations`، وأن عُدّة RLS في CI تبنيها فوق الـdump |
| في الـdump فقط، بلا تعريف في السلسلة | **1**: `public.user_sessions` | §2.7، §13.2 |
| خارج السلسلة والـdump | **1**: `app_meta.schema_migrations` | `deploy/deploy.sh:905-910` |

### 14.2 من يستخدم الجدول

الطريقة: بحث عن اسم الجدول في `src/` و`supabase/functions/` (استدعاءات `.from('<table>')` وأي ذكر نصي)، ثم قراءة السياق عند الالتباس. ✅ للأرقام، 🔎 للتصنيف حيث يكون الوصول عبر RPC.

| الفئة | العدد | الجداول |
|---|---|---|
| يقرؤها/يكتبها الكود مباشرة (`src/` أو دوال الحافة) | **58** من 86 في `public` | أغلب جداول الأعمال والإعدادات والشريك |
| لا ذكر مباشر، لكنها مستخدمة عبر RPC/دوال definer | **15** 🔎 | `abrechnung_deliveries`، `activation_code_attempts`، `company_planning_run_blocks`، `company_subscriptions`، `document_counters`، `fahrtenbuch_assignment_audit`، `monthly_plans`، `monthly_plan_blocks`، `monthly_plan_block_trips`، `monthly_plan_drivers`، `notification_deliveries`، `partner_vehicle_links`، `plans`، `subscription_admin_actions`، `subscription_payment_audit` |
| `app_private` (كلها عبر دوال فقط بالتصميم) | **19** | §10.2، §11 |

### 14.3 قديمة / غير مستخدمة (LEGACY أو DEPRECATED)

| الجدول | الدليل | التصنيف |
|---|---|---|
| `user_sessions` | لا ذكر في `src/` ولا الدوال؛ خارج السلسلة | LEGACY ✅ |
| `cash_transactions` | حلّ محله `cash_movements` (§4، §8.2) | LEGACY ✅ |
| `documents`, `document_blocks`, `document_variables`, `document_templates`, `document_categories` | لا `.from()` لأيٍّ منها (§7.1) | LEGACY 🔎 |
| `historical_time_adjustments`, `historical_block_adjustments` | لا استخدام إلا قائمة النسخ الاحتياطي (`src/utils/backup.ts:135-138`) | LEGACY ✅ |
| `historical_payroll_targets` | لا استخدام (§7) | LEGACY ✅ |
| `company_monthly_revenue_share` | عميله لا يستورده إلا اختباره؛ غائب عن النسخ الاحتياطي | LEGACY ✅ |
| `subscription_plans` | لا يسعّر شيئاً؛ باقٍ هدفاً لـFK (`20261026120000_plan_catalogue.sql:24-30,76-80`) | LEGACY ✅ |
| `app_private.platform_login_verifications` | لا مسار حي يكتبه (§11.2) | DEPRECATED 🔎 |

### 14.4 تجريبية (EXPERIMENTAL): مبنية في القاعدة بلا شاشة

| الجدول | الدليل |
|---|---|
| `vehicle_day_plans`, `vehicle_day_shifts` | `src/utils/vehicleDayPlanPersistence.ts:316,343` لا يستورده إلا اختباره (§6.3)؛ CLAUDE.md: «No screen calls the client yet» ✅ |
| `driver_month_assignments`, `driver_month_assignment_shifts` | RPCs في `20261023120000_driver_month_assignments.sql:995,1248,1414` بلا مستدعٍ في `src/` ✅ |
| `conflict_reviews` | `src/utils/conflictReviewRecord.ts` لا يستورده إلا اختباره ✅ |

### 14.5 غير قابلة للتحقق في هذا التدقيق

- ❓ **كل** حالة الإنتاج الحالية: لا وصول إلى قاعدة البيانات الحية (القاعدة الملزمة: لا psql ولا شبكة). خاصة: هل `user_sessions` يحمل صفوفاً، وهل توجد صفوف `company_id IS NULL` في الجداول الأحد عشر (§8.3)، وهل طُبّقت كل migrations ما بعد الـdump فعلاً (يجيب عنها `app_meta.schema_migrations` على المضيف).
- ❓ `historical_reconciliation_results`: لا قارئ مباشر في `src/` غير النسخ الاحتياطي؛ لم أتتبّع إن كان المعالج يكتبه عبر مسار غير مباشر (§7) — UNVERIFIED.
- ❓ ترتيب تنفيذ الـFK المتتالي على `salary_cash_receipts` (§12.3).

## سجل النطاق لهذا الجزء (Scope Ledger)

### الملفات المفحوصة

- **العدد:** نحو 95 ملفاً قُرئت منها مقاطع محددة، إضافة إلى مسح كامل بـ`grep` لملفات `supabase/migrations/` الـ305 ولشجرتي `src/` و`supabase/functions/`.
- **الرئيسية:** `tests/fixtures/schema.sql` (الـdump)؛ `supabase/migrations/00000000000000_baseline_schema.sql`، `20250930122526_raspy_cliff.sql`، `20260422163649_20260422000003_rls_company_isolation_part2.sql`، `20260914140000_salary_cash_receipts.sql`، `20260915100000_otp_schema.sql`، `20260915100100_otp_rpcs.sql`، `20260916100000_oauth_pending_signups.sql`، `20260916110000_platform_staff_and_audit_log.sql`، `20260916110010_platform_checks_read_staff.sql`، `20260916150000_platform_settings_price_book.sql`، `20260917130000_unified_tenant_policies.sql`، `20260917140000_platform_support_sessions.sql`، `20260919150000_subscription_coverage.sql`، `20260920130010_platform_announcements.sql`، `20260921100000_platform_audit_retention.sql`، `20260923130000_permission_coverage.sql`، `20260924110000_billing_reads_need_a_capability.sql`، `20260930100000_monthly_plan.sql`، `20261003130000_cash_manual_movements.sql`، `20261005110000_receipt_ocr_is_gated_and_limited.sql`، `20261005120000_partner_identity.sql`، `20261005130000_partner_connection.sql`، `20261005140000_partner_submissions.sql`، `20261008110000_partner_token_seal.sql`، `20261008170000_partner_doorbell.sql`، `20261015110000_partner_fleet_import.sql`، `20261015130000_uber_daily_pull.sql`، `20261015170000_remove_free_trial.sql`، `20261019110000_abrechnung_handovers.sql`، `20261023*` (geocode، vehicle availability، receipt date، conflict reviews، import mapping، driver month assignments)، `20261026120000_plan_catalogue.sql`، `20261027180000_monthly_revenue_share.sql`، `20261109100000_receipt_business_date.sql`، `20261130100000_uber_pull_daily_for_every_company.sql`، `20261130120000_uber_history_by_day.sql`، `20261130130000_uber_history_hand_copies.sql`، `20261201120000_uber_history_reask.sql`؛ `deploy/deploy.sh`، `deploy/otp-housekeeping.sh`، `scripts/rls-test.mjs`، `Docs/migration/04-CHAIN-REPLAY-RESULT.md`، `CLAUDE.md`؛ وفي `src/`: `utils/backup.ts`، `utils/vehicleDayPlanPersistence.ts`، `utils/conflictReviewRecord.ts`، `utils/monthlyRevenueShare.ts`، `utils/monthlyPlanPersistence.ts`، `pages/MonthlyPlanPage.tsx`، `lib/platformPlansClient.ts`، `lib/partnerDriverLinks.ts`، وملفات الشاشات المذكورة في الجداول.

### الجداول المحددة

- **106 جداول + view واحد** (`public.abrechnung_weekly`): 86 في `public` (51 في الـdump + 35 لاحقة)، 19 في `app_private`، 1 في `app_meta`.
- RLS مفعّل على الـ86 كلها؛ لا `FORCE ROW LEVEL SECURITY` على أيٍّ منها.
- التصنيف: 58 مستخدمة مباشرة، 15 عبر RPC، 13 بلا أي ذكر (منها LEGACY وتجريبية)، 19 في `app_private` عبر الدوال؛ 13 LEGACY/DEPRECATED، 5 EXPERIMENTAL.

### الوحدات والدوال

- 6 عائلات triggers مشتركة (§1.4) و7 قوالب policies (§1.3). نحو 40 دالة/trigger مذكورة **بالاسم فقط** بقدر ما يعتمد عليها جدول؛ تفاصيلها في الجزء 04.

### المشكلات

```
ISSUE 03-01 | P1 | قاعدة «تشغيل مطبّق واحد لكل شركة/شهر» غير مفروضة في القاعدة (لا قيد ولا قفل) خلافاً لـCLAUDE.md | supabase/migrations/20260930100000_monthly_plan.sql:36-55 | verified
ISSUE 03-02 | P2 | قاعدة جديدة لا تُبنى من السلسلة: user_sessions وdrivers_personalnummer_company_unique وشكل user_profiles خارجها، و37/150 فشلت في آخر قياس، والعُدّة تبدأ من الـdump | Docs/migration/04-CHAIN-REPLAY-RESULT.md:11-12 | verified
ISSUE 03-03 | P2 | partner_driver_links_update يسمح بـPATCH مباشر لـstatus وdriver_id بلا تقييد أعمدة (ربط سائق شريك بسائق خاطئ دون partner_driver_link_apply) | supabase/migrations/20261005120000_partner_identity.sql:190-195 | verified
ISSUE 03-04 | P2 | income وreceipts وabrechnung_handovers تربط السائق بـdriver_name نصاً بلا FK؛ إعادة التسمية تيتّم السجلات | supabase/migrations/20261019110000_abrechnung_handovers.sql:72 | verified
ISSUE 03-05 | P2 | unique_driver_period على (driver_id, period_start) فقط يسمح بفترات رواتب متداخلة | tests/fixtures/schema.sql:4189 | verified
ISSUE 03-06 | P2 | cars_kennzeichen_key فريد عبر كل الشركات: يكشف وجود لوحة لدى مستأجر آخر ويمنع تسجيلها | tests/fixtures/schema.sql:3677 | inferred
ISSUE 03-07 | P3 | company_id قابل للـNULL في 11 جدول أعمال بلا SET NOT NULL في السلسلة | tests/fixtures/schema.sql:2751 | verified
ISSUE 03-08 | P3 | انجراف user_profiles.id: uuid في السلسلة وbigint في الـdump | supabase/migrations/20250930122526_raspy_cliff.sql:21 | verified
ISSUE 03-09 | P3 | ادعاء CLAUDE.md أن الجداول الأربعة بلا CREATE TABLE قديم منذ ملف الـbaseline | supabase/migrations/00000000000000_baseline_schema.sql:52 | verified
ISSUE 03-10 | P3 | user_sessions جدول LEGACY بعمود session_token ولا قارئ له | tests/fixtures/schema.sql:3588 | verified
ISSUE 03-11 | P3 | تعليق notification_recipients يذكر 5 أنواع والـCHECK يقبل ثلاثة | supabase/migrations/20261015170000_remove_free_trial.sql:209 | verified
ISSUE 03-12 | P3 | cash_transactions جدول LEGACY ما زال يحمل policies وبوابة صفحة | tests/fixtures/schema.sql:2359 | verified
ISSUE 03-13 | P3 | قيود NOT VALID على receipts وdriver_notes تترك الصفوف القديمة غير مفحوصة | supabase/migrations/20261023140000_receipt_date_sanity.sql:109-118 | verified
ISSUE 03-14 | P3 | لا سياسة احتفاظ لـgeocode_cache وdriver_notes (عناوين ومواقع GPS) | supabase/migrations/20261023100000_geocode_cache.sql:77 | inferred
ISSUE 03-15 | P3 | app_private.receipt_ocr_events ينمو بلا أي حذف | supabase/migrations/20261005110000_receipt_ocr_is_gated_and_limited.sql:44 | inferred
ISSUE 03-16 | P3 | planning_finalizations.finalized_by بلا ON DELETE يمنع حذف حساب أنهى تشغيلاً | tests/fixtures/schema.sql:5852 | verified
ISSUE 03-17 | P3 | driver_id نصي بلا FK في planning_run_adjustments وcompany_planning_run_blocks | tests/fixtures/schema.sql:3229 | verified
ISSUE 03-18 | P3 | vehicle_day_* وdriver_month_* مبنية بلا أي شاشة (EXPERIMENTAL) | src/utils/vehicleDayPlanPersistence.ts:316 | verified
ISSUE 03-19 | P3 | conflict_reviews: الجدول والعميل موجودان والعميل غير موصول بشاشة | supabase/migrations/20261023200000_conflict_review_record.sql:202 | verified
ISSUE 03-20 | P3 | company_monthly_revenue_share يتيم وغائب عن النسخ الاحتياطي | supabase/migrations/20261027180000_monthly_revenue_share.sql:58 | verified
ISSUE 03-21 | P3 | historical_time_adjustments غير مستخدم خلافاً لـCLAUDE.md | tests/fixtures/schema.sql:3108 | verified
ISSUE 03-22 | P3 | historical_payroll_targets بلا أي FK على company_id وdriver_id | supabase/migrations/20260619021314_create_historical_payroll_targets.sql:3-16 | verified
ISSUE 03-23 | P3 | نظام documents القديم يحمل created_by ON DELETE CASCADE (فقدان صامت إن أُحيي) | tests/fixtures/schema.sql:5452 | verified
ISSUE 03-24 | P3 | record_cash_movement كاتب رابع لـcash_movements خلافاً لـ«three RPCs» في CLAUDE.md | supabase/migrations/20261003130000_cash_manual_movements.sql:60-79 | verified
ISSUE 03-25 | P3 | salary_payments.source_type نص حر بلا CHECK | tests/fixtures/schema.sql:3345 | verified
ISSUE 03-26 | P3 | historical_driver_hour_targets.month من نوع text بخلاف بقية الجداول | tests/fixtures/schema.sql:2968 | verified
ISSUE 03-27 | P3 | CLAUDE.md يسمّي trigger الـFahrtenbuch باسم الدالة لا باسمه tg_protect_fahrtenbuch_immutable | tests/fixtures/schema.sql:5077 | verified
ISSUE 03-28 | P3 | كتالوجا خطط متوازيان (plans وsubscription_plans) بمفتاحين أجنبيين مختلفين | supabase/migrations/20261026120000_plan_catalogue.sql:24-30 | verified
ISSUE 03-29 | P3 | app_private.platform_login_verifications بلا مسار حي يكتبه | supabase/migrations/20260915100000_otp_schema.sql:141 | inferred
ISSUE 03-30 | P3 | روابط salary_cash_receipts إلى الدفعة وحركة النقد بلا FK، وترتيب الحذف المتتالي مع RESTRICT غير مختبر | supabase/migrations/20260914140000_salary_cash_receipts.sql:147-148 | unverified
```

**العدد:** 30 مشكلة — P0: 0، P1: 1، P2: 5، P3: 24.

### ما لم يُفحص

- قاعدة البيانات الحية (production وstaging): ممنوعة بقواعد التدقيق؛ كل ما بعد الـdump «غير مؤكد ضد قاعدة البيانات الحية».
- مخطط `storage` وسياسات الـbuckets، ومخطط `auth` وtriggers `auth.users`، والدوال والـRPCs بتفاصيلها: في الجزء 04.
- محتوى الصفوف (seeds وبيانات staging): لم يُقرأ عمداً حمايةً للبيانات الشخصية.
- ملفات `tests/rls/*.sql` لم تُقرأ كاملة؛ اعتمدتُ على الـmigrations نفسها مصدراً للسياسات، لا على توقعات العُدّة.
- لم أتحقق سطراً بسطر من كل CHECK في الجداول الـ35 اللاحقة؛ ذُكرت القيود ذات الأثر فقط.
- الـcommit المرجعي للتدقيق `2018fe6`؛ دُمج بعده `e93cbfe` (#446، أكواد الإحالة وفواتير الشهر عبر RPCs مدققة) و`fd24da2` و`9ca6e33` (#445، رافعة إيقاف سحب Uber). أضافت ثلاث migrations (`20261203100000_panel_audit_channel.sql`، `20261203120010_platform_uber_pull_pause.sql`، `20261203140000_invoices_generate_distinct_count.sql`) ليس في أيٍّ منها `CREATE TABLE` ولا `ALTER TABLE` ولا `CREATE/DROP POLICY` ولا `CREATE TRIGGER` ولا منح على جدول (`git diff 2018fe6..HEAD -- supabase/migrations`) ✅؛ فجرد الجداول وسياساتها في هذا الجزء صالح لرأس `staging` الحالي أيضاً، وما تغيّر دوال تُفصَّل في الجزء 04.
