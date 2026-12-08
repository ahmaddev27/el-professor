# القسم الحادي عشر: جميع قواعد العمل (Business Rules)

> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخص التنفيذي

- يحصر هذا الجزء قرابة 150 قاعدة عمل في 19 فئة (§11.2–§11.20)، لكل منها الملف والدالة وطريقة التطبيق والحالة، ويحيل إلى الجزء الذي يحمل التحليل التفصيلي.
- **كل قاعدة تحدد مبلغًا في وثيقة رواتب ثابتة في الكود**: بداية الليل، نسب العلاوات، جداول العطل، الحدود اليومية. ما تضبطه الشركة هو بيانات السائق والأدوار والتحليل والمحاكاة فقط (§11.22.1).
- **القاعدة نفسها لها إجابات مختلفة في المحركات** (19 تعارضًا في §11.21): الليل 20–06 مقابل 23–06، العطلة 125 % مقابل 100 %، أربعة جداول عطل، فجوة الكتلة 60/90/قيمة المستخدم/قيمة الشركة، الحد اليومي 8 س/510/600/480/لا شيء، وتعريفان للمالك.
- **الشاشتان الحاليتان للخطة الشهرية لا تطبقان قيود السائق نفسها**: A يطبّق أيام العمل ونافذة الدوام ويتجاهل ملاحظات الإلزام، وB يفعل العكس (ISSUE 11-12، 11-14).
- **قواعد قانونية غائبة**: لا خصم للاستراحة، ولا راحة 11 ساعة، ولا متوسط §3 ArbZG، ولا Minijob، ولا حد أدنى للأجر، والأجر يقبل 0 (§11.23).
- **قواعد موثقة غير مفروضة**: تشغيل واحد لكل شهر، عدم إسناد الرحلة الملغاة، مالك واحد، حدود Fahrtenbuch في التصدير التاريخي، الملف المصدَّر ليس مصدرًا.
- سجل هذا الجزء 14 قضية جديدة (8 P2، 6 P3)؛ الخطورة العليا P1 في هذه القواعد مسجلة في الأجزاء 05–09 و12.

## 11.1 المنهج والمصطلحات

يجرد هذا الجزء قواعد العمل الموجودة فعلًا في الكود، لا القواعد التي تصفها الوثائق. كل قاعدة أُدرجت هنا قُرئت في المصدر عند الشجرة `2018fe6`، أو نُقلت من جزء سابق بعد التحقق من موضعها. الهدف هو الجدول العابر للوحدات والتعارضات بينها، أما التحليل التفصيلي لكل محرك فموجود في أجزائه، وتُذكر الإحالة في كل صف.

**الشجرة.** شجرة العمل عند وقت الكتابة هي `9ca6e33`، والتدقيق يستشهد بـ `2018fe6`. الملفات الـ 36 التي تغيّرت بينهما (`CHANGED_SINCE_2018fe6.txt`) قُرئت بـ `git show 2018fe6:<path>`، وأيّ ملف آخر متطابق في الشجرتين. لا قاعدة في هذا الجزء تعتمد على ملف تغيّر بعد `2018fe6` إلا ما نُصّ عليه في موضعه (لا شيء من ملفات قواعد الرواتب أو التخطيط في تلك القائمة).

**الرموز.** ✅ مُتحقَّق منه في الكود · 🔎 استنتاج · ❓ غير مُتحقَّق · 💡 توصية. وكل ما يخص قاعدة البيانات «غير مؤكد ضد قاعدة البيانات الحية»؛ أفضل دليل متاح هو `tests/fixtures/schema.sql` (تفريغ `--schema-only` من الإنتاج) ثم الهجرات.

**حالة التنفيذ** بإحدى القيم: IMPLEMENTED، PARTIALLY IMPLEMENTED، NOT IMPLEMENTED، EXPERIMENTAL، LEGACY، DEPRECATED، UNVERIFIED.

**أسماء المحركات** (من الجزء 09 والجزء 07 والجزء 08، وتُستعمل بالاختصار نفسه هنا):

| الرمز | المحرك | الملف الرئيس |
|---|---|---|
| A | التخطيط الشهري القياسي `/company-planner` (`new_month`)، المراحل 1/3/4/5 | `utils/monatsplanungPhase1.ts`، `utils/monatsplanungPhase3.ts`، `utils/monatsplanungPhase4.ts`، `components/MonatsplanungAssignmentPreview.tsx` |
| B | المخطط الشهري الجديد `/monatsplan?art=standard` | `utils/monthlyPlan/` |
| C | توصية الورديات `/monatsplan?art=schichten` | `utils/shiftRecommendation/` |
| WH | الوضع التاريخي Arbeitsstunden + المحرك النظيف | `components/HistoricalWorkingHoursWizard.tsx`، `utils/historicalWorkingHoursCleanEngine.ts` |
| BR | الوضع التاريخي Brutto-Gehälter | `components/HistoricalReconciliationWizard.tsx`، `utils/shiftBlockEngine.ts` |
| SIM | محاكي «Fahrten simulieren» (شهر تقويمي) | `utils/simulatedRides/` |
| E1 | `computeLohnartSeconds` في المحرك النظيف | `historicalWorkingHoursCleanEngine.ts:120-171` |
| E2 | معاينة Stundennachweis بعد التطبيق | `components/MonatsplanungStundennachweisPreview.tsx` |
| E3 | وثيقة التثبيت | `components/FinalizePlanningModal.tsx` |
| E4 | صفحة `/stundennachweis` (توليد ساعات نحو راتب هدف) | `pages/StundennachweisPage.tsx` |
| E5 | حساب Brutto في BR | `HistoricalReconciliationWizard.tsx` + `shiftBlockEngine.ts` |
| E6 / E7 | وثائق المسار B: Stundennachweis / ملخص الرواتب | `utils/monthlyPlanStundennachweis.ts`، `utils/monthlyPlanPayrollSummary.ts` |
| E8 | `buildDriverHourSummary` في WH | `HistoricalWorkingHoursWizard.tsx:5931` |

**أعمدة الجداول** كما يفرضها BRIEF §11: القاعدة، الوصف، الملف والدالة، طريقة تطبيقها (صلبة / قابلة للتجاوز / تحذير / عرض فقط / قيد قاعدة بيانات)، حالة التنفيذ، القيود والمشكلات. ويحمل كل صف رمزًا (`DRV-01` …) يُستعمل في أقسام التصنيف والتعارضات.

## 11.2 السائقون (Drivers)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| DRV-01 حالة السائق | `status` إحدى `active`/`inactive` فقط | `tests/fixtures/schema.sql:2777-2780` (CHECK) | قيد قاعدة بيانات ✅ | IMPLEMENTED | غير مؤكد ضد قاعدة البيانات الحية |
| DRV-02 نسبة الراتب | `salary_ratio numeric(5,4)` بين 0 و1، الافتراضي 0,5 | CHECK في `schema.sql:2743-2781`؛ `DEFAULT_SALARY_RATIO = 0.5` في `src/utils/salaryDue.ts:70`؛ الافتراضي 0,5 في `src/components/DriverModal.tsx:174` | قيد قاعدة بيانات + افتراضي واجهة ✅ | IMPLEMENTED | الافتراضي نفسه مكتوب في ثلاثة أماكن (العمود، الثابت، النموذج) بلا مصدر واحد 🔎 |
| DRV-03 Personalnummer تلقائي | سائق نشط غير مالك بلا رقم يأخذ أعلى رقم رقمي للشركة + 1 بالعرض نفسه (5 إن لم يوجد)، تحت قفل استشاري لكل شركة | `supabase/migrations/20261126100000_driver_defaults.sql:53-107` (`app_private.next_driver_personalnummer`)، المشغّل `:117-137` (`drivers_assign_personalnummer`، BEFORE INSERT) | مشغّل قاعدة بيانات ✅ | IMPLEMENTED | قيد التفرّد `drivers_personalnummer_company_unique` غير منشأ في أي هجرة (ISSUE 03-02)؛ المالك والسائق غير النشط لا يأخذان رقمًا |
| DRV-04 لغة السائق | `preferred_language` افتراضيها `de` | `20261126100000_driver_defaults.sql:44` | افتراضي عمود ✅ | IMPLEMENTED | — |
| DRV-05 حذف السائق | الحذف مرفوض (23503، HINT `driver_has_references`) ما دام أي مرجع موجودًا: مفتاح أجنبي، عمود `*driver_id`، اسم في `*driver_name`، أو المعرّف داخل json غير مستثنى | `20261127130000_driver_delete_guard.sql:239` (`driver_references`)، `:269-302` (`drivers_delete_guard`، `ENABLE ALWAYS`)، `:306` (`driver_delete_check`) | مشغّل قاعدة بيانات ✅ | IMPLEMENTED | المطابقة بالاسم في `*driver_name` قد تمنع حذف سائق بسبب سائق آخر يحمل الاسم نفسه 🔎؛ الحذف للمسؤول فقط (`is_company_admin()`)، والمحرر يحصل على «صفر صفوف» |
| DRV-06 صيغة الراتب الشهري | `(Umsatz + Aktionen) × salary_ratio + Trinkgeld × 100 %`، والمبلغ المستحق لا يكون سالبًا، والسالب يُسجَّل `unrecovered` | `src/utils/salaryDue.ts:195-201` (`calcSalaryFromIncome`)، يستدعيها `src/components/SalariesManagement.tsx:197-207` | حساب في المتصفح ✅ | IMPLEMENTED | Bargeld لا يدخل الصيغة؛ الحالة (`derivePaymentStatus` `:112`) مشتقة ولا تُكتب |
| DRV-07 أساس المستحق | المستحق = `COALESCE(netto_salary, amount_due)` | `salaryDue.ts:92` (`salaryBase`)، ونظيره في RPCs الـ Gehaltsquittung (الجزء 04) | متصفح + قاعدة بيانات ✅ | IMPLEMENTED | — |
| DRV-08 ربط الدخل بالسائق | الدخل يُنسب إلى السائق بمطابقة النص `income.driver_name === drivers.name` | `src/utils/overviewHelpers.ts:233-252` (`calcDriverPerformance`)، `SalariesManagement.tsx:197` | مطابقة نص ✅ | IMPLEMENTED | لا مفتاح أجنبي؛ إعادة تسمية سائق تفصله عن دخله، وصفوف `uber:<uuid>` بلا سائق تُنسب لأي سائق يحمل الاسم نفسه (ISSUE 03-04، 05-20) |
| DRV-09 نوع التوظيف | `employment_type` نص حرّ افتراضيه `employee`؛ القيمة الوحيدة ذات الأثر `company_owner` | `supabase/migrations/20260619005809_add_employment_type_to_drivers.sql:1` | لا قيد ✅ | PARTIALLY IMPLEMENTED | لا CHECK، فلا Minijob ولا Teilzeit (ISSUE 07-18)؛ انظر §11.13 و§11.14 |
| DRV-10 نوع الاستعمال | `driver_usage_type` إحدى `regular`/`coverage_only` | CHECK في `schema.sql:2777-2780` | قيد قاعدة بيانات ✅ | PARTIALLY IMPLEMENTED | المستهلك الوحيد ذو الأثر هو BR: السائق مُدرج افتراضيًا فقط إن كان `regular` (`src/components/HistoricalReconciliationWizard.tsx:708`)؛ A وB وWH لا يقرؤونه (`grep` ✅)، فسائق «التغطية فقط» يُعامل كأي سائق في التخطيط |
| DRV-11 مشاركة السائق في التخطيط | `planning_enabled` افتراضيه `true` | العمود في `schema.sql:2743-2781`؛ يقرؤه SIM (`simulatedRides/fullMonth.ts:585`) | مرشّح في SIM فقط ✅ | PARTIALLY IMPLEMENTED | A وB يتجاهلانه (ISSUE 07-07)، وB يصرّح بذلك (`monthlyPlanDocuments.ts:107`) |
| DRV-12 ربط سائق Reidey بالاسم | يُربط آليًا فقط عند تطابق مؤكد: مفتاح `lower(btrim(name))`، سائق نشط واحد غير مربوط؛ وإلا يُعلَّق بسبب (`name_missing`، `name_ambiguous`، `name_inactive`، `name_taken`) أو يُنشأ سائق جديد | `supabase/migrations/20261127120000_*.sql:113` (`app_private.partner_driver_certain_match`)، `:180` (`partner_driver_link_apply`) | دالة قاعدة بيانات ✅ | IMPLEMENTED | المسار البشري `partner_earners_resolve` (`:721`) يحتفظ بمطابقة أقدم قد تربط سائقًا غير نشط (موثّق في `CLAUDE.md`)، فالقاعدة ليست واحدة بين البابين 🔎 |
| DRV-13 فكّ ربط Reidey | الصف يعود `pending` بسجلّ `unlinked_*`، ولا مسار آلي يعيد ربطه | `20261128120000` (`partner_driver_link_unlink`) | دالة + قيود جدول ✅ (من الجزء 04) | IMPLEMENTED | سياسة `partner_driver_links_update` ما زالت تسمح بكتابة `status` و`driver_id` مباشرة (ISSUE 03-03) |
| DRV-14 حدّ يومي للسائق | المرحلة 3 تقرأ `max_daily_hours`، وإلا 8 ساعات | `src/utils/monatsplanungPhase3.ts:13` (`DEFAULT_MAX_DAILY_HOURS = 8`)، `:1296-1297`؛ التعيين في `src/components/MonatsplanungDriverPool.tsx:55-100` | قابل للتجاوز ✅ | PARTIALLY IMPLEMENTED | **لا عمود `max_daily_hours` ولا `max_daily_work_hours` في `drivers`** (لا في `schema.sql` ولا في أي هجرة، ولا واجهة تكتبه)، فالحد دائمًا 8 ساعات، وشارة `mp.pool.missingMaxDaily` (`MonatsplanungDriverPool.tsx:148`) تظهر لكل سائق ولا يمكن إزالتها (ISSUE 11-01) |
| DRV-15 ملاحظات السائق القديمة | `checkNote` يقرأ `driver.notes` النصّي | `monatsplanungPhase3.ts:555-590` | صلب نظريًا | LEGACY | لا عمود `notes` ولا `planning_notes` في `drivers`، فالفحص لا يعمل أبدًا (ISSUE 11-02)؛ البديل الحي `checkStructuredNote` `:621` يقرأ ملاحظات السائق المهيكلة (`note_planning_behavior = 'exclude_from_plan'`) |
| DRV-16 هدف ساعات شهري | `target_monthly_hours` | العمود في `schema.sql`؛ ممنوع القراءة في B بقرار المالك (01.10.2026) حسب تعليق `MonatsplanungDriverPool.tsx:144-155` | — | DEPRECATED | ما زال يُقرأ في A (ISSUE 07-08) |

## 11.3 المركبات (Vehicles)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| VEH-01 حالة المركبة | `cars.status` إحدى `active`/`inactive` | `schema.sql:2341-2352` (`cars_status_check`) | قيد قاعدة بيانات ✅ | IMPLEMENTED | — |
| VEH-02 تفرّد اللوحة | `kennzeichen` فريد | `schema.sql:3673-3677` (`cars_kennzeichen_key UNIQUE (kennzeichen)`) | قيد قاعدة بيانات ✅ | IMPLEMENTED | التفرّد **عبر كل الشركات** لا لكل شركة، فشركة لا تستطيع تسجيل لوحة تحملها شركة أخرى (ISSUE 03-06)، والاستيراد الشريك يعيدها `plate_unavailable` |
| VEH-03 حالة TÜV | منتهٍ إن مضى التاريخ، «bald ablaufend» خلال 60 يومًا | `src/types/car.ts:42-53` (`getTuevStatus`)؛ وفي التنبيهات `TUEV_SOON_DAYS = 60` في `supabase/functions/_shared/notification-core.ts:48` | عرض + بريد ✅ | IMPLEMENTED | الرقم مكرّر في الواجهة والوظيفة، يربطهما اختبار تكافؤ (من `CLAUDE.md`)؛ `getTuevStatus` يحسب بتوقيت المتصفح |
| VEH-04 أدوار السائق على المركبة | `car_driver_assignments.role` إحدى `hauptfahrer_1/2`، `deckungsfahrer_1/2` | `schema.sql:2325-2334` (`valid_driver_role`) | قيد قاعدة بيانات ✅ | PARTIALLY IMPLEMENTED | 🔎 لا محرك تخطيط (A/B/WH/BR) يستعمل هذه الأدوار في الإسناد؛ ❓ لم يُفحص كل مستهلك |
| VEH-05 سقف المركبات وسقف السائقين | كان مشغّلا `enforce_car_limit` و`enforce_driver_limit` يرفضان ما فوق `subscription_car_limit` و`× drivers_per_car_limit` | أُسقطا في `supabase/migrations/20261026110000_bill_real_cars_drop_caps.sql:90-110` | — | DEPRECATED | القاعدة الآن: «لا سقف، الفاتورة تزيد». الإعداد `drivers_per_car_limit` باقٍ، انظر CST-03 |
| VEH-06 مركبة واحدة للسائق في اليوم | الموظف لا يقود مركبتين في يوم | `monatsplanungPhase3.ts:811`، `:967` (`checkOneVehiclePerDay`)؛ الخيار ثابت `true` | صلب في A، والمالك معفى ✅ | PARTIALLY IMPLEMENTED | غير مطبّق في B (الجزء 07 §7.16)؛ لا تحكم في الواجهة (ISSUE 07-15) |
| VEH-07 Fahrzeugwechsel (حاجز تبديل المركبة) | فجوة دنيا بين كتلتين لسائق واحد على مركبتين | A: `DEFAULT_VEHICLE_SWITCH_BUFFER_MINUTES = 30` (`monatsplanungPhase3.ts:15`، المدى 0–240)؛ E3: يقرأ `settings_json.vehicle_switch_buffer_minutes` وإلا 30 (`FinalizePlanningModal.tsx:53`، `:278-286`، الفحص `:506-539`)؛ WH: `MIN_PUFFER_MS` 60 دقيقة (الجزء 08)؛ B: فحص مشتق `vehicle_switch_gap` | صلب ✅ | IMPLEMENTED | ثلاث قيم افتراضية: 30 (A وE3)، 60 (WH)، وقيمة المستخدم في B؛ E3 يقارن بالـ ms المطلقة ويتخطى الفجوة السالبة |
| VEH-08 تداخل المركبة | رحلتان متداخلتان على مركبة واحدة | A: يُبلَّغ في المرحلة 1 ولا يُصلح، ويمنعه E3 (`vehicleOverlap`)؛ WH: «Originaldaten-Warnung» غير مانعة إن كان التداخل في البيانات الخام | صلب في E3، تحذير في WH ✅ | PARTIALLY IMPLEMENTED | قاعدتان مختلفتان للحالة نفسها، انظر §11.21 |

## 11.4 الشركات (Companies)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| COM-01 حالات الشركة | `companies.status` إحدى `active`، `suspended`، `inactive`، `archived`، `deleted` | `supabase/migrations/20261015170000_remove_free_trial.sql:130-132` | قيد قاعدة بيانات ✅ | IMPLEMENTED | لا تجربة مجانية منذ 15.10.2026 |
| COM-02 الشركة النشطة | بيانات العمل متاحة فقط إن كان الحساب غير معطّل، والشركة `approved` و`active`، والاشتراك `active` وغير منتهٍ | `public.get_active_company_id()`، آخر تعريف `20260917140000:217-221`، ثم تعديل الكتالوج في `20261015170000:159-161` (`status = 'active'`) | دالة قاعدة بيانات في كل سياسة عمل ✅ | IMPLEMENTED | وظائف Abrechnung وUber والاستيراد ما زالت تكتب `status IN ('active','trial')` (ميتة، موثّقة في `20261015170000:64-68`)؛ `notification_candidates` كذلك |
| COM-03 الحساب الأساسي يبقى مقروءًا | الشركة المعلّقة تقرأ جداول «الهيكل» (الشركة، الإعدادات، الملفات، الأدوار، الاشتراك) | `get_user_company_id()` في سياسات تلك الجداول (`20260917130000`) | سياسات RLS ✅ (من الجزء 12) | IMPLEMENTED | — |
| COM-04 الاشتراك مشتق | `subscription_status` و`subscription_expires_at` و`plan` تُشتق من `subscription_coverage` | `app_private.recompute_company_subscription` (`20260919150000`)، الجدار `refuse_direct_subscription_write` (`20260920120000`) | دالة + مشغّل ✅ (من الجزء 04) | IMPLEMENTED | `plan` له كاتبان عمدًا؛ مسار إعادة الإحياء `HOLE[revival]` مسجّل |
| COM-05 بوابة الخطة | خريطة `plan_features` تحدد الحد الأدنى للخطة لكل ميزة؛ ميزة غير مذكورة = premium | `src/contexts/PlanContext.tsx`، `src/utils/planState.ts`، والإعداد في `app_private.platform_settings` | بوابة متصفح ✅ | PARTIALLY IMPLEMENTED | البوابة في المتصفح فقط؛ مفاتيح الخطة لا تحرس شيئًا في قاعدة البيانات (ISSUE 05-01)، وقراءات الوحدات مفتوحة بقرار المالك |
| COM-06 تسعير الخطة | `monthly = cars × price per car × (1 − fleet %)`، والسنوي بخصم | `compute_plan_price` (SQL) و`calcPricing` (`src/utils/pricing.ts`) | محركان متكافئان باختبار ✅ (من `CLAUDE.md` والجزء 05) | IMPLEMENTED | — |
| COM-07 الإعفاء من الحذف | حذف الشركة النهائي ممنوع لمن يملك سياق دعم مفتوحًا | `app_private.guard_company_hard_delete` (`20260920110000`) | مشغّل ✅ (من الجزء 04) | IMPLEMENTED | — |
| COM-08 Gehaltsquittung لا تصدر من سياق منصة | RPCs الإيصال النقدي ترفض أي سياق منصة (`platform_session_not_allowed`) | `20260921110010` | دالة ✅ (من الجزء 04) | IMPLEMENTED | قرار دائم للمالك |

## 11.5 ساعات العمل (Working Hours)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| WRK-01 تعريف ساعة العمل في التخطيط | مدة الكتلة من بداية أول رحلة إلى نهاية آخر رحلة، والانتظار داخل الكتلة يُحسب، والكتلة تُنسب إلى يوم بدايتها | A: `monatsplanungPhase1.ts` (`buildPhase1VehicleBlocks`)؛ B: `spanMinutes` في `utils/monthlyPlan/blocks.ts` | قاعدة حساب ✅ (الجزء 07 §7.16.1) | IMPLEMENTED | A وB متفقان في المبدأ؛ الفرق في حدود الكتلة (WRK-02) |
| WRK-02 حدود الكتلة (الفجوة، الأدنى، الأقصى) | الفجوة التي تقطع الكتلة، وأقصر وأطول كتلة | A: الفجوة 60 (`monatsplanungPhase1.ts:8`)، الأدنى 30 (`:11`)، الأقصى 270 بمدى 60–720 (`:9`، `:12-13`)؛ WH: 60/60/360/دمج 60 (`historicalWorkingHoursCleanEngine.ts:542-548`)؛ BR: الفجوة 90 (`shiftBlockEngine.ts:31`)؛ B: فجوة التبديل من المستخدم، الأدنى 90 والأقصى 360 (`utils/monthlyPlan/blocks.ts:57`، `:65`) | إعداد تشغيل في A وB، ثابت في WH وBR ✅ | IMPLEMENTED | **أربع مجموعات قيم** للشهر نفسه؛ ISSUE 05-06 يسجّل 60 مقابل 90 فقط، والقيم الدنيا والقصوى تختلف أيضًا (30/60/90 و270/360) |
| WRK-03 الحد اليومي | أقصى عمل في اليوم | A: 8 ساعات قابل للتجاوز (`monatsplanungPhase3.ts:13`)؛ E4: 510 دقيقة صلب يمنع الحفظ وPDF (`StundennachweisPage.tsx:83`، `:428`)؛ BR: 600 دقيقة عند ملء الساعات الناقصة (`shiftBlockEngine.ts:34`، `:710`)؛ SIM: 480 (`simulatedRides/driverMonthPlan.ts:73`)؛ B: لا شيء (الجزء 07 §7.16) | مختلف لكل محرك ✅ | PARTIALLY IMPLEMENTED | 480 / 510 / 600 / بلا حد، والمالك معفى في A. لا محرك يطبّق §3 ArbZG بمتوسط الأشهر الستة (ISSUE 11-03) |
| WRK-04 الحد الشهري | أقصى ساعات في الشهر | A: `max_monthly_hours` قابل للتجاوز، فقط إن ضُبط (`monatsplanungPhase3.ts:465`)؛ B: `planning_max_salary / planning_hourly_rate` صلب للموظف (`utils/monthlyPlan/hoursRange.ts:4-10`)؛ SIM: 2880 دقيقة في الأسبوع (`driverMonthPlan.ts:75`) | مختلف لكل محرك ✅ | PARTIALLY IMPLEMENTED | مصدران مختلفان لسقف السائق نفسه: عمود ساعات في A، ونسبة راتب إلى أجر في B |
| WRK-05 طول الوردية (Schicht) | أقصى مدة لوردية واحدة | E4: 270 دقيقة صلب (`StundennachweisPage.tsx:82`)؛ C: 360 (`shiftRecommendation/types.ts:102`)؛ SIM: جزء ≤ 360 (`driverMonthPlan.ts:72`) | صلب ✅ | PARTIALLY IMPLEMENTED | A يحدّ طول **الكتلة** (270 افتراضيًا) لا الوردية؛ E2 وE3 لا يحدّان |
| WRK-06 ضغط الورديات إلى 3 يوميًا | العرض والتصدير يُظهران ثلاث ورديات كحد أقصى في اليوم بدمج أصغر الفجوات، دون تغيير الدقائق المخزنة | E2: `MonatsplanungStundennachweisPreview.tsx:437`، `:799-800`؛ BR: `shiftBlockEngine.ts:942`، `:962-970`؛ E3: `FinalizePlanningModal.tsx:867`؛ E6: علامة `compressed` (`monthlyPlanStundennachweis.ts:544`) | عرض وتصدير فقط ✅ | PARTIALLY IMPLEMENTED | E3 لا يمنع «أكثر من 3 Schichten» بل يعرضه ملاحظة (ISSUE 07-16)؛ الدمج يدخل الفجوة في الساعات المعروضة (ISSUE 09-07) |
| WRK-07 يوم التشغيل | يبدأ اليوم التشغيلي 04:00 | C: `operatingDayStartHour: 4` (`shiftRecommendation/settings.ts:22`)؛ ويُحفظ عمودًا إلزاميًا في `vehicle_day_plans` | ثابت افتراضي ✅ | IMPLEMENTED | A وB وE2 تنسب الكتلة إلى يوم تقويمي من منتصف الليل؛ إيصال Beleg يُنسب إلى اليوم السابق قبل 04:00 (SRC-07). ثلاثة تعريفات لـ «اليوم» (§11.21) |
| WRK-08 الساعات المحسوبة في المستندات | الساعات تُقسَّم إلى أساس/ليل/أحد/عطلة | E1–E8 (الجزء 09 §2) | حساب ✅ | PARTIALLY IMPLEMENTED | لا محرك Stundennachweis يقرأ `start_at` (ISSUE 09-23)؛ المنطقة الزمنية هي منطقة المتصفح (ISSUE 09-30) |
| WRK-09 Ausgleichsstunden | ساعات معادلة تظهر في Stundennachweis فقط كـ Lohnart `1000` بلا علاوة، ولا تنشئ رحلات | BR: `wageCode '1000'` (الجزء 08)؛ E4 | عرض وتصدير ✅ | PARTIALLY IMPLEMENTED | ISSUE 09-18؛ في BR يصل الإجمالي إلى الهدف «بالبناء» (ISSUE 08-27) |

## 11.6 الاستراحات (Breaks)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| BRK-01 خصم الاستراحة من ساعات العمل | §4 ArbZG: 30 دقيقة فوق 6 ساعات، 45 فوق 9 | — | — | NOT IMPLEMENTED | لا محرك Stundennachweis يخصم استراحة (ISSUE 09-29)؛ الانتظار داخل الكتلة يُدفع |
| BRK-02 استراحة 40 دقيقة مخترعة | E4 يسحب بداية الوردية ليصنع فاصلًا 40 دقيقة | `StundennachweisPage.tsx:668-691`، `:1496` (`MIN_BREAK = 40`) | توليد ✅ | EXPERIMENTAL | قيمة لا تطابق §4 (30/45)، وتُنتج أوقاتًا لم تُعمل (ISSUE 09-29، 09-08) |
| BRK-03 استراحة 30 دقيقة في المحاكي | واجب فوق 360 دقيقة يُقسم إلى جزأين حول 30 دقيقة غير مدفوعة في المقر | `simulatedRides/driverMonthPlan.ts:72-76` (`BREAK_MINUTES = 30`) | صلب في SIM ✅ | IMPLEMENTED | المحرك الوحيد الذي يطبّق §4، وهو للمحاكاة فقط ولا يُحجز شيء من مخرجاته |
| BRK-04 وردية ≤ 6 ساعات حتى لا تلزم استراحة | C يحدّ الوردية بـ 360 دقيقة | `shiftRecommendation/types.ts:102` | صلب ✅ | IMPLEMENTED | — |
| BRK-05 تقسيم الوردية الطويلة عند فجوة ≥ 30 | وردية > 420 دقيقة تُقسم عند أكبر فجوة داخلية ≥ 30 | `shiftBlockEngine.ts:838-930` (`detectAndSplitLongShifts`) | — | LEGACY | الدالة بلا مستدعٍ (`grep` ✅؛ ضمن ISSUE 08-30) |
| BRK-06 Ruhezeit بين يومين | §5 ArbZG: 11 ساعة راحة بين واجبين | — | — | NOT IMPLEMENTED | غائب في A وB وC وWH وBR (الجزء 07 §7.16؛ `grep` ✅) |

## 11.7 التداخلات (Overlaps)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| OVL-01 تداخل السائق | سائق لا يأخذ كتلتين متداخلتين | A: `checkOverlap` في `monatsplanungPhase3.ts` (سبب `driver_overlap` الصلب)، ثم `repairFinalOverlaps` (`monatsplanungRepairPass.ts`)، ثم E3؛ B: القاعدة 2 في `assign.ts` و`validatePlan` | صلب ✅ | IMPLEMENTED | الفحص في `planningQualityChecks.ts` يقرأ الوقت عبر `parseFullDatetimeMs` الذي يحذف `Z` (ISSUE 09-24) |
| OVL-02 تداخل المركبة الخام | رحلتان متداخلتان على مركبة في الملف المستورد | A: يُبلَّغ في المرحلة 1 ولا يُصلح، ويمنعه E3 (`vehicleOverlap`)؛ WH: «Originaldaten-Warnung» كهرمانية لا تمنع | صلب في E3، تحذير في WH ✅ (الجزء 07، الجزء 08) | PARTIALLY IMPLEMENTED | البيانات الخام نفسها تمنع التثبيت في A ولا تمنع التصدير في WH (§11.21) |
| OVL-03 التداخل الذي يصنعه التطبيق | تداخل أنشأه المحرك يمنع التصدير | WH: التحقق على مستوى الرحلة بالـ ms المطلقة (`historicalRowLevelEngine.ts`، `historicalWorkingHoursFahrtenbuchExport.ts`) | صلب ✅ (الجزء 08) | PARTIALLY IMPLEMENTED | مدقّق الجاهزية `validateHistoricalWorkingHoursExportReadiness` لا يُستدعى (ISSUE 08-04)؛ أزرار التصحيح تتخطى بوابة الراتب (ISSUE 08-07) |
| OVL-04 حساب الفترات بالـ ms المطلقة | الفترات تُبنى من `date-midnight-ms + secondOfDay`، لا من `HH:MM` | E3: `FinalizePlanningModal.tsx:506-539`؛ B: `blocks.ts:40-47` | قاعدة حساب ✅ | PARTIALLY IMPLEMENTED | E4 وE5 يحسبان بـ `HH:MM` (ISSUE 09-04، 09-20)؛ `resolveFullDatetime` بلا تصحيح عبور منتصف الليل (ISSUE 08-35) |
| OVL-05 الرحلات المكرّرة | E3 يمنع التثبيت عند وجود رحلة مكررة | `FinalizePlanningModal.tsx` (الفحوص المسبقة) | صلب ✅ (الجزء 07 §7.11) | IMPLEMENTED | — |
| OVL-06 تكرار الرحلة عند الاستيراد | الرحلة نفسها مرفوضة لكل شركة | `fahrtenbuch_trips.source_row_key` فريد لكل شركة (`20260922100000`) | قيد قاعدة بيانات ✅ (الجزء 06) | IMPLEMENTED | غير مؤكد ضد قاعدة البيانات الحية |

## 11.8 أهداف الرواتب (Payroll Targets)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| PAY-01 نطاق الراتب في A | `planning_min_salary` و`planning_max_salary`، وكلاهما يرجع إلى `planning_target_salary` إن غاب؛ `scoreDriver` يفضّل من هو تحت حده الأدنى | `MonatsplanungDriverPool.tsx:55-100`، `monatsplanungPhase3.ts:1338` | توجيه للإسناد ✅ | IMPLEMENTED | الهدف ليس قيدًا صلبًا؛ المراقبة الشهرية بالساعات منفصلة (WRK-04) |
| PAY-02 نطاق الساعات في B | `minHours = min_salary / hourly_rate`، `maxHours = max_salary / hourly_rate` | `utils/monthlyPlan/hoursRange.ts:4-10` | الحد الأعلى صلب للموظف ✅ | IMPLEMENTED | `target_monthly_hours` ممنوع القراءة هنا |
| PAY-03 نطاق الراتب في WH | الحد الأدنى والأعلى بالسنت من ملف السائق، وملخص تحقق يقود بوابة التصدير | `HistoricalWorkingHoursWizard.tsx:7049-7052`، `buildDriverHourSummary` (`:5931`) | بوابة تصدير في `autoApply` ✅ | PARTIALLY IMPLEMENTED | E8 لا يدفع الأساس على ثواني الليل (ISSUE 09-03)؛ أزرار التصحيح تتجاوز البوابة (ISSUE 08-07) |
| PAY-04 أهداف الـ Steuerberater في BR | يُعاد بناء الساعات لتطابق Brutto المحاسب | `HistoricalReconciliationWizard.tsx` | توليد نحو هدف ✅ | PARTIALLY IMPLEMENTED | الإجمالي يساوي الهدف بالبناء فلا تتحقق الوثيقة من شيء (ISSUE 08-27)؛ نقل رحلات حقيقية إلى المالك لبلوغ الرقم (ISSUE 08-01) |
| PAY-05 الراتب الهدف في E4 | يولّد E4 ساعات بمولّد شبه عشوائي حتى يبلغ الراتب الهدف | `StundennachweisPage.tsx:723-760` (`generatePlan`) | توليد ✅ | EXPERIMENTAL | الساعات لا تأتي من رحلات، وتُحفظ تحت مفتاح E2 (ISSUE 09-08) |
| PAY-06 ميزانية السائق الشهرية | لقطة ميزانية لكل سائق وشهر في Fahrtenanalyse | `driver_month_budget` (`20260922110000`)، `tripAnalysisClient.ts:108` | جدول + حارس ✅ | IMPLEMENTED | كتابة للمسؤول فقط |
| PAY-07 Gehaltsabweichung | فرق بين الراتب الهدف والمحسوب في معاينة E2، ونقل رحلات لمعادلته | `MonatsplanungStundennachweisPreview.tsx` (حلقة `reassign_fahrtenbuch_trip`) | يدوي بعد التطبيق ✅ | PARTIALLY IMPLEMENTED | النقل غير ذري (ISSUE 07-11) |

## 11.9 الأجر بالساعة (Hourly Wages)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| WAG-01 مصدر الأجر | `drivers.planning_hourly_rate` | يقرؤه A (`monatsplanungPhase3.ts:1338`، `:1817`)، B (`hoursRange.ts`)، E2 (`MonatsplanungStundennachweisPreview.tsx:601`، `:1453`)، E4 (`StundennachweisPage.tsx:3335-3341`)، WH (`HistoricalWorkingHoursWizard.tsx:7049`)، BR (`HistoricalReconciliationWizard.tsx:643`) | قراءة عمود ✅ | IMPLEMENTED | E4 يسمح بأجر مكتوب يدويًا يتقدم على العمود (`:3340`)؛ مصدر واحد في الباقي |
| WAG-02 صحة الأجر | `numeric` قابل لـ NULL بلا CHECK، فيقبل 0 والسالب | تعليق `hoursRange.ts:29-30`؛ الحقل في `DriverModal.tsx:457-460` | لا قيد ✅ | NOT IMPLEMENTED | كل محرك يعالج الأجر الفارغ بطريقته: B نتيجة «غير قابل للاستعمال»، WH صفر سنت (`:7049`)، E2 `null` (ISSUE 11-04) |
| WAG-03 الحد الأدنى القانوني للأجر (Mindestlohn) | فحص أن الأجر لا يقل عن الحد القانوني | — | — | NOT IMPLEMENTED | لا أثر لـ «Mindestlohn» أو أي حد في `src` أو الهجرات (`grep` ✅) (ISSUE 11-04) |
| WAG-04 نسب العلاوات | نسبة كل علاوة من الأجر | E2: ليل 0,40، أحد 0,50، عطلة 1,25 (`MonatsplanungStundennachweisPreview.tsx:198-200`)؛ E4: 0,40 / 0,50 / 1,25 (`StundennachweisPage.tsx:74-76`)؛ E5: ليل 0,25 + 0–4 إضافي 0,25، أحد 0,50، عطلة 1,00 (`HistoricalReconciliationWizard.tsx:90-95`)؛ E8: 25 % 0,25، 40 % 0,40، أحد 0,50، عطلة 1,00 (`HistoricalWorkingHoursWizard.tsx:6076-6081`) | ثوابت ✅ | PARTIALLY IMPLEMENTED | لا نسبة واحدة للعطلة (125 % مقابل 100 %)، ولا تعريف واحد لليل (§11.10، ISSUE 09-01، 09-02)؛ لا شيء منها في إعدادات الشركة |

## 11.10 علاوات الليل (Night Supplements)

القاعدة التي ينصّ عليها `CLAUDE.md`: Lohnart `1500` (25 %) و`1501` (40 %) متنافيتان، `1500 = nightSec − night0to4Sec` و`1501 = night0to4Sec`. تفاصيل كل محرك في الجزء 09 §2–§4.

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| NGT-01 حزم الليل في E1 | 40 % = 00–04، 25 % = 04–06 + 20–24، الأساس 06–20 | `historicalWorkingHoursCleanEngine.ts:150-165` (`computeLohnartSeconds`) | حساب ✅ | IMPLEMENTED | يفتح الليل 20:00، والتعليق `:150-152` يقرّ بأن E2 يفتحه 23:00 وأن الاختيار قرار §3b لم يُتخذ |
| NGT-02 حزم الليل في E2 وE3 | «Nachtarbeit» = 23–24 + 04–06، و«Nacht 0–4» منفصلة | `MonatsplanungStundennachweisPreview.tsx:250-266` (`computeNightBuckets`) | حساب ✅ | PARTIALLY IMPLEMENTED | E2 يدفع 40 % على Nachtarbeit و0 % على 00–04 (`:535`؛ ISSUE 09-02) |
| NGT-03 الليل في E4 | 20–06 بعلاوة 40 % | `StundennachweisPage.tsx:64-76` | حساب ✅ | PARTIALLY IMPLEMENTED | `nightMinsForSeg` يعيد 0 لمقطع يبدأ بعد منتصف الليل (ISSUE 09-04) |
| NGT-04 الليل في E5 | 20–06 بـ 25 %، و00–04 إضافية 25 % فوقها | `HistoricalReconciliationWizard.tsx:88-95` (`HIST_ZUSCHLAG_RATES`) | حساب ✅ | PARTIALLY IMPLEMENTED | 04–06 ليست ليلًا في E5 (ISSUE 09-04) |
| NGT-05 الليل في E6/E7 | E7 يقسم الساعة إلى 06–20، 20–24 + 04–06، 00–04 (بالتقسيم)؛ E6 الأساس = كل الوقت | `monthlyPlanPayrollSummary.ts:45-51` | حساب ✅ | PARTIALLY IMPLEMENTED | E6 وE7 يختلفان للخطة نفسها (ISSUE 09-11) |
| NGT-06 الليل في E8 | 25 % و40 % من E1، بلا أجر أساس على ثواني الليل | `HistoricalWorkingHoursWizard.tsx:6076-6081` | حساب ✅ | PARTIALLY IMPLEMENTED | ISSUE 09-03 |
| NGT-07 ملصقات المستند | ملصقات PDF وFahrerübersicht تكتب «20–06 Uhr, 25%» و«+25%» | `stundennachweisPdfExport.ts:724-726` | نص ثابت ✅ | PARTIALLY IMPLEMENTED | لا تطابق E2 الذي يبني الأرقام تحتها (ISSUE 09-10) |

## 11.11 أيام الأحد (Sundays)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| SUN-01 علاوة الأحد | كل دقيقة يوم الأحد بعلاوة 50 % فوق الأساس، تراكمية مع الليل | E1: `historicalWorkingHoursCleanEngine.ts:137-138`؛ E2: `PREM_SUN = 0.50` (`:199`)؛ E4: `:75`؛ E5: `:93`؛ E8: `:6080` | حساب ✅ | IMPLEMENTED | النسبة متفقة (50 %) في كل المحركات التي تدفع |
| SUN-02 الأحد الواقع في عطلة | هل يُدفع أحد + عطلة معًا أم العطلة فقط | E1 يراكمهما (مثبّت في `lohnart.golden.test.ts:158-172`)؛ E2 يدفع 50 % + 125 %؛ E3 يعدّه أحدًا | مختلف لكل محرك ✅ | PARTIALLY IMPLEMENTED | ISSUE 09-12 |
| SUN-03 السبت | لا علاوة للسبت، لكن E6 يعدّ «Samstag» حتى في العطل، وE2 يحفظ `samstag_min` ولا يطبعه | `StundennachweisPage.tsx:72`؛ `monthlyPlanStundennachweis.ts:548-555` | عرض ✅ | PARTIALLY IMPLEMENTED | ISSUE 09-28، 09-33 |

## 11.12 العطل الرسمية (Holidays)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| HOL-01 جدول العطل | أربعة جداول مستقلة: H1 وطني بلا ولاية ويعدّ Ostersonntag؛ H2 بالولاية؛ H3 محلي بالولاية؛ H4 محلي بلا ولاية | H1 `historicalWorkingHoursCleanEngine.ts:69-106`؛ H2 `src/utils/germanHolidays.ts:88-163`؛ H3 `StundennachweisPage.tsx:141-214`؛ H4 `HistoricalReconciliationWizard.tsx:189-204` | جداول ثابتة ✅ | PARTIALLY IMPLEMENTED | لا يتفق جدولان على أي ولاية (ISSUE 09-22، 05-09)؛ مثال: 31.10 عطلة في H3 لـ Niedersachsen وليس في H2 |
| HOL-02 الولاية (Bundesland) | تُقرأ من `company_settings.state` النصّي | H2: `normaliseBundesland` (`germanHolidays.ts:11-38`)؛ H3: `parseBundesland` (`StundennachweisPage.tsx:111`، القراءة `:3232`) | إعداد شركة نصّي ✅ | PARTIALLY IMPLEMENTED | H1 وH4 يتجاهلانه، فالوضع التاريخي بشقّيه والمسار B لا يعرفان أي عطلة إقليمية؛ الحقل نص حرّ يُطابق ببادئة |
| HOL-03 نسبة علاوة العطلة | 125 % في E2 وE4، و100 % في E5 وE8، و0 دائمًا في E3 | E2 `:200`؛ E4 `:76`؛ E5 `:94`؛ E8 `:6081`؛ E3 `FinalizePlanningModal.tsx:909`، `:920` | ثوابت ✅ | PARTIALLY IMPLEMENTED | ISSUE 09-05 (E3)؛ لا نسبة واحدة (ISSUE 11-06 لتجميع الفرق بين 100 % و125 %) |
| HOL-04 عيد الميلاد و1. Mai | 25.12 و26.12 و01.05 تُعدّ في عمود «Weihnachten» منفصل، لكنها تُدفع بنسبة العطلة العادية | E2 `MonatsplanungStundennachweisPreview.tsx:879-897`؛ E4 `StundennachweisPage.tsx:73`؛ تعليق `monthlyPlanPayrollSummary.ts:62-73` | عرض ✅ | PARTIALLY IMPLEMENTED | لا محرك يدفع نطاق 150 %، ولا يُعدّ 24.12 و31.12 بعد 14:00 (ISSUE 09-17) |
| HOL-05 عطلة تمتد بين سنتين | كتلة تبدأ 31.12 وتنتهي 1.1 | E1 يستعمل عطل سنة البداية فقط (`:529`)؛ E7 يدمج السنتين (`monthlyPlanPayrollSummary.ts:228-238`) | حساب ✅ | PARTIALLY IMPLEMENTED | ISSUE 09-21 |
| HOL-06 Ostersonntag | يُعدّ عطلة وطنية في H1 فقط | `historicalWorkingHoursCleanEngine.ts:99`، `:103` | حساب ✅ | PARTIALLY IMPLEMENTED | علاوة غير مستحقة خارج Brandenburg (ISSUE 05-09؛ `holidays.golden.test.ts` يسجّل الفرق) |

## 11.13 الـ Inhaber (مالك الشركة كسائق)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| INH-01 تعريف المالك | سائق بـ `employment_type = 'company_owner'` | A: `monatsplanungPhase3.ts:441`، `:467`، `:722`؛ B: `utils/monthlyPlan/assign.ts:71-72`؛ WH: `HistoricalWorkingHoursWizard.tsx:2771-2791`، `:7045` | قراءة عمود ✅ | PARTIALLY IMPLEMENTED | BR لا يقرأ العمود بل يختار المستخدم `inhaber_driver_id` ويُحفظ في سجل التسوية (`HistoricalReconciliationWizard.tsx:727-756`)، فتعريفان للمالك؛ وإعداداته تُستبدل عند كل فتح (ISSUE 08-21) |
| INH-02 مالك واحد | لا قيد يمنع أكثر من مالك | لا CHECK ولا فهرس (`20260619005809`) | — | NOT IMPLEMENTED | A يأخذ أول مالك فقط في Austausch (`monatsplanungPhase3.ts:1547` بـ `find`)؛ WH يعيد حالة `multiple`؛ B يعامل كلًّا منهم مالكًا (ISSUE 11-07) |
| INH-03 حصة المالك في A | هدف 20 % من ساعات الخطة، ومعفى من الحد اليومي والشهري ومن «مركبة واحدة» | `monatsplanungPhase3.ts:46`، `:67`، `:78-79`، `:811`، `:967` | إعداد تشغيل (0–100) ✅ | IMPLEMENTED | مخالفاته تذهب إلى `inhaber_time_warnings`، وتُطرح مرتين من عدّاد المنع (ISSUE 07-01)؛ `wrong_weekday` يسري عليه |
| INH-04 المالك في B | احتياط فقط: يأخذ ما لم يأخذه أحد، وهامش فائض 60 دقيقة | `utils/monthlyPlan/assign.ts:205-211` (`OWNER_SURPLUS_MARGIN_MINUTES`)، `:745-761` | صلب ✅ | IMPLEMENTED | فلسفة مختلفة عن A (هدف 20 %)، انظر §11.21 |
| INH-05 المالك في WH | الكتل الفائضة تُسند إليه دون تغيير الوقت، ثم تُزاح كتله المتداخلة | `assignSurplusBlocksToInhaberWithoutTimeChange`، `shiftOverlappingInhaberBlocks` (المحرك النظيف)؛ مستبعد افتراضيًا من «included» (`HistoricalWorkingHoursWizard.tsx:7056`) | توليد ✅ | PARTIALLY IMPLEMENTED | الخوارزمية الحية محلية في المكوّن وغير مختبرة (ISSUE 08-06)؛ إعادة توقيت رحلات حقيقية ونسبتها للمالك في التصدير (ISSUE 08-02)؛ الاسم الحرفي `'Inhaber'` عند غياب المالك (ISSUE 08-15، `:7442`) |
| INH-06 المالك في BR | تُنقل رحلات حقيقية إلى المالك لبلوغ Brutto | `HistoricalReconciliationWizard.tsx:953-1017` | توليد ✅ | PARTIALLY IMPLEMENTED | ISSUE 08-01 (P1) |
| INH-07 لا رقم شخصي للمالك | المالك لا يأخذ Personalnummer تلقائيًا ولا يدخل حساب الرقم التالي | `20261126100000_driver_defaults.sql:117-135` | مشغّل ✅ | IMPLEMENTED | E3 يطبع الوثيقة بلا Personalnummer أصلًا (ISSUE 09-34) |

## 11.14 Minijob وفئات التوظيف

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| MIN-01 Minijob (حد الدخل الشهري) | حد الدخل لـ geringfügige Beschäftigung وحساب ساعاته | — | — | NOT IMPLEMENTED | لا «Minijob» ولا «geringfügig» في `src` ولا في الهجرات (`grep` ✅) |
| MIN-02 Teilzeit / Vollzeit | فئات توظيف تؤثر على الحدود | — | — | NOT IMPLEMENTED | `employment_type` نص حرّ، والقيمة الوحيدة المقروءة `company_owner` (ISSUE 07-18) |
| MIN-03 حدّ أدنى للساعات في المحاكي | الحد الأدنى للدوام الكامل يُبلَّغ إن تعذّر، ولا تُخترع ساعات | `simulatedRides/driverMonthPlan.ts` (`capacity_below_minimum`) | تقرير ✅ | IMPLEMENTED | خاص بالمحاكي |

## 11.15 التصحيحات التاريخية (Historical Corrections)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| HIS-01 الرحلة لا تُعدَّل | التصحيح لا يكتب على `fahrtenbuch_trips` | المشغّل `protect_fahrtenbuch_immutable_fields` (آخر تعريف `supabase/migrations/20261027170000_declined_trip_status.sql:156`، `:295`)؛ ولا سياسة UPDATE | قيد قاعدة بيانات ✅ | IMPLEMENTED | القاعدة تحمي الصفوف المخزّنة، لا الملف المُصدَّر (HIS-03) |
| HIS-02 حفظ التصحيحات في `historical_time_adjustments` | التصحيحات الزمنية صفوف منفصلة | — | — | NOT IMPLEMENTED | لا كاتب ولا قارئ في `src` لهذا الجدول وثلاثة جداول `historical_*` أخرى؛ ما يقوله `CLAUDE.md` غير صحيح (ISSUE 08-05) |
| HIS-03 إعادة التوقيت وإعادة الإسناد في التصدير | WH يعيد توقيت رحلات حقيقية ويغيّر السائق في Fahrtenbuch المُصدَّر؛ BR ينقلها للمالك؛ بدائل الملاحظات تعيد كتابة Fahrername | `HistoricalWorkingHoursWizard.tsx:3753`، `:4544`؛ `HistoricalReconciliationWizard.tsx:954` | توليد ملف ✅ | PARTIALLY IMPLEMENTED | يناقض قاعدة BOUNDARY.md بعدم إعادة توقيت رحلات الماضي أو إعادة إسنادها (ISSUE 08-01، 08-02، 08-03)؛ الملف يحمل الاسم الأصلي بلا علامة (ISSUE 08-09) |
| HIS-04 مصدر الحقيقة الوحيد | اللقطة `buildFinalBlockAssignmentSnapshot` مصدر كل الوثائق | المحرك النظيف | — | LEGACY | اللقطة ومدقّق الجاهزية لا يُستدعيان (ISSUE 08-04) |
| HIS-05 سجل واحد لكل شهر | `UNIQUE (company_id, month, year)` مشترك بين الوضعين | `schema.sql:3965` | قيد قاعدة بيانات ✅ | PARTIALLY IMPLEMENTED | WH يفشل بصمت بعد Brutto (ISSUE 08-08) |
| HIS-06 اختيار السائقين | BR: النشطون فقط؛ WH: كل من في Fahrtenbuch | `HistoricalReconciliationWizard.tsx:655`؛ `HistoricalWorkingHoursWizard.tsx:7040-7056` | مختلف ✅ | PARTIALLY IMPLEMENTED | ISSUE 08-19 |
| HIS-07 رفض الملف المحاكى | الملف الموسوم SIMULIERT لا يُستورد | `src/utils/simulatedRides/marker.ts:105` (`findSimulationMarker`)؛ ومشغّل `fahrtenbuch_imports_a_refuse_simulated_import` (`20261201130000:61-95`) | صلب ✅ | IMPLEMENTED | الوضعان التاريخيان يستعملان كاشفَين مختلفين (ISSUE 08-36) |

## 11.16 قيود التصدير (Export Restrictions)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| EXP-01 بوابة التثبيت في A | المستندات لا تُنزَّل قبل نجاح كل الفحوص المسبقة، بلا تجاوز | `FinalizePlanningModal.tsx:796` (التعليق)، `:1067` (`allChecksOk`) | بوابة متصفح ✅ | PARTIALLY IMPLEMENTED | «max 3 Schichten» ملاحظة لا مانع (ISSUE 07-16)؛ XLSX الخام للتشغيل المطبَّق يُنزَّل بلا تثبيت بقرار المالك (ISSUE 07-13)؛ العطل في الوثيقة صفر دائمًا (ISSUE 09-05) |
| EXP-02 التثبيت يصبح قديمًا بعد النقل | نقل رحلة بعد التثبيت يضع `planning_finalizations.is_stale` | `MonatsplanungStundennachweisPreview.tsx:3372` | كتابة متصفح ✅ | PARTIALLY IMPLEMENTED | الكتابة `void` بلا انتظار ولا فحص (ISSUE 05-08)، والنقل نفسه غير ذري (ISSUE 07-11) |
| EXP-03 بوابة الحفظ في B | `validatePlan` يعيد اشتقاق كل قاعدة صلبة من الكتل والملاحظات قبل الحفظ | `MonthlyPlanPage.tsx:876`، `:934`، `:1996-2004` | بوابة متصفح ✅ | IMPLEMENTED | فحص مستقل عن المُسنِد، وهو النموذج الأنظف بين المسارات |
| EXP-04 بوابة E4 | تجاوز 270 للوردية أو 510 لليوم يمنع الحفظ وPDF | `StundennachweisPage.tsx:82-83`، `:428`، `:436` | بوابة متصفح ✅ | IMPLEMENTED | الساعات نفسها مولَّدة (ISSUE 09-08)، فالبوابة تحرس أرقامًا لم تأتِ من رحلات |
| EXP-05 بوابة WH | نطاق الراتب والتداخل الذي يصنعه التطبيق يمنعان التصدير في `autoApply` | `HistoricalWorkingHoursWizard.tsx` (الجزء 08) | بوابة متصفح ✅ | PARTIALLY IMPLEMENTED | أزرار التصحيح تتجاوزها (ISSUE 08-07)؛ المدقّق الموثَّق لا يُستدعى (ISSUE 08-04) |
| EXP-06 بوابة BR | فحص `row_count` قبل تصدير Fahrtenbuch | `HistoricalReconciliationWizard.tsx:1274` | بوابة متصفح ✅ | PARTIALLY IMPLEMENTED | «تصدير الكل» يتخطاه (ISSUE 08-23)؛ الكتل «غير القابلة للنقل» عرض فقط (ISSUE 08-25)؛ التشخيص لا يفشل (ISSUE 08-24) |
| EXP-07 الوثائق القانونية بالألمانية | Stundennachweis وFahrtenbuch وQuittungen والصفحتان القانونيتان لا تُترجم؛ وضع `original` يعيد عناوين الملف المستورد كما هي | رأس `src/i18n/index.ts`؛ `FAHRTENBUCH_ORIGINAL_COLUMNS` (`src/utils/fahrtenbuchExport.ts:67`) | ثابت ✅ | IMPLEMENTED | قائمة مغلقة؛ ملصقات الليل في PDF خاطئة (NGT-07) |
| EXP-08 ملفات Excel التشغيلية من openpyxl بلا بديل | الخدمة تكتب الملف، وعند فشلها لا يُكتب ملف | `src/utils/serviceWorkbookDownload.ts`، `deploy/export-service` | خدمة ✅ (الجزء 10) | PARTIALLY IMPLEMENTED | تسع وحدات ما زالت على SheetJS/ExcelJS (ISSUE 05-17)، وتحمل توقيع المكتبة (ISSUE 10-01، 10-02) |
| EXP-09 علامة المحاكاة | ملف المحاكاة يحمل SIMULIERT في ثلاثة مواضع ويرفضه الاستيراد | `simulatedRides/marker.ts:105`؛ `20261201130000:61-95` | صلب ✅ | PARTIALLY IMPLEMENTED | Fahrerübersicht المنسّق بلا علامة (ISSUE 10-11)؛ وثائق من استيراد محاكى قديم بلا علامة (ISSUE 06-06) |
| EXP-10 شهر محاكى بلا رحلة مكتملة | لا يُصدَّر | `simulatedRides/monthVerification.ts:41`، `:136` (`rides_generated`) | فحص ✅ | IMPLEMENTED | — |
| EXP-11 الملف المصدَّر ليس مصدرًا | ملف Fahrtenbuch مصحَّح أو معاد التوقيت لا يجوز أن يُرفع كاستيراد | — | — | NOT IMPLEMENTED | يمكن رفعه ثانية كاستيراد (ISSUE 06-01، P1)؛ اسم الملف يعيد اسم الاستيراد وصيغته من امتداده (ISSUE 10-15) |

## 11.17 سلامة بيانات المصدر (Source Data Integrity)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| SRC-01 الرحلة المستوردة لا تُعدَّل | أعمدة الرحلة والمبالغ والوقائع ثابتة؛ فقط أعمدة الإسناد قابلة للتغيير، ولا سياسة UPDATE | `public.protect_fahrtenbuch_immutable_fields()` (`supabase/migrations/20261027170000_declined_trip_status.sql:156`، المشغّل `:295`) | مشغّل + RLS ✅ | IMPLEMENTED | `source_row_index` غير محمي (ISSUE 06-14)؛ غير مؤكد ضد قاعدة البيانات الحية |
| SRC-02 الملف نفسه مرفوض | `UNIQUE (company_id, file_sha256)` | `20260922100000_fahrtenbuch_import_reliability.sql:825-826` | قيد ✅ | IMPLEMENTED | NULL للاستيرادات الأقدم فلا تتصادم |
| SRC-03 الرحلة نفسها مرفوضة | فهرس فريد على `source_row_key` لكل شركة | `20260922100000:817` | قيد ✅ | IMPLEMENTED | — |
| SRC-04 الصف الناقص يُخزَّن ويُعلَّم | لا يُسقَط صف ولا يُخترع تاريخ؛ `needs_review` و`review_reasons` | `src/utils/fahrtenbuchImportParser.ts` + `app_private.fahrtenbuch_*` | محلل + SQL ✅ | PARTIALLY IMPLEMENTED | `parseMoney` يحوّل النص غير المقروء إلى 0 بلا سبب مراجعة (ISSUE 06-15)؛ `D/M/YYYY` يُقرأ بالشهر أولًا (ISSUE 10-04)؛ سنة برقمين (ISSUE 10-13)؛ الورقة الأولى فقط (ISSUE 06-23)؛ CSV بلا BOM يُقرأ Latin-1 (ISSUE 10-03) |
| SRC-05 حالة الرحلة مرتبطة بالإلغاء | `trip_status` مشتق من `is_canceled` و`source_status` | `app_private.fahrtenbuch_trip_status_of` (`20260922100000:609`) | دالة + CHECK ✅ | PARTIALLY IMPLEMENTED | Fahrtenanalyse تقرأ ثلاث قيم فتقع `declined` في `unknown` (ISSUE 06-21) |
| SRC-06 الرحلة الملغاة لا تُسند ولا تُعدّ | قاعدة `CLAUDE.md` | المتصفح فقط | — | PARTIALLY IMPLEMENTED | `reassign_fahrtenbuch_trip` بلا حارس `is_canceled` (ISSUE 06-04، 07-10) |
| SRC-07 إيصال قبل 04:00 لليوم السابق | `business_date = date − 1` إن كان الوقت قبل 04:00 | `public.receipt_business_date` (`20261109100000:54`، العمود المولَّد `:77`)؛ `RECEIPT_DAY_START` (`src/utils/receiptBusinessDate.ts:21`) | عمود مولَّد + دالة TS ✅ | IMPLEMENTED | حالة `abrechnung_handovers` تُشتق في المتصفح فقد تتغير لأسبوع مسوّى (من `CLAUDE.md`) |
| SRC-08 Belegnummer من الخادم | الرقم يولّده الخادم، ولا يكتبه OCR | `20261005100000_receipt_number_is_server_generated.sql` | دالة ✅ | IMPLEMENTED | `CLAUDE.md` ما زال يصف `BEL-{timestamp}-{random}` من المتصفح (ISSUE 05-03) |
| SRC-09 الاستيراد المحاكى مرفوض | مشغّل يرفض استيرادًا موسومًا بالمحاكاة | `20261201130000:61-95` | مشغّل ✅ | IMPLEMENTED | — |
| SRC-10 مطابقة المركبة | المركبة تُطابق باللوحة عند الاستيراد | `FahrtenbuchImportModal.tsx` | متصفح ✅ | PARTIALLY IMPLEMENTED | مطابقة `includes()` نصية تُعلَّم مؤكدة تلقائيًا، ثم يُجمَّد `car_id` (ISSUE 06-12) |
| SRC-11 ربط الدخل والإيصالات بالسائق | `income` و`receipts` و`abrechnung_handovers` تربط بـ `driver_name` نصًا | `overviewHelpers.ts:233-252`، `SalariesManagement` | نص بلا FK ✅ | PARTIALLY IMPLEMENTED | إعادة تسمية السائق تفصل تاريخه؛ صفوف `uber:<uuid>` تُحسب لسائق يحمل الاسم نفسه (ISSUE 03-04، 05-20) |
| SRC-12 ترقيم Gehaltsquittung | `GQ-YYYY-NNNN` بلا فجوات لكل شركة وسنة الراتب، واحد لكل `request_id` | `20260914140000`، `20260919160000` | RPC + قفل ✅ (من `CLAUDE.md` والجزء 04) | IMPLEMENTED | الإيصالات القديمة تحمل سنة الدفع ولا يُعاد ترقيمها، فالتاريخ يحمل اصطلاحين |
| SRC-13 يوم Uber هو الوحدة | كاتب واحد (`income_uber_day_sync`)، ويُحجز يوم السائق إن وُجد صف أسبوعي أو صف يدوي في أسبوعه | `20261130100000` | RPC ✅ (من `CLAUDE.md`؛ لم يُعَد فحص كل فرع هنا) | IMPLEMENTED | ❓ لم يُفحص سطرًا سطرًا في هذا الجزء |

## 11.18 صلاحيات المستخدم (User Permissions)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| PRM-01 عزل المستأجر | كل جدول عمل مقيد بـ `get_active_company_id()` في القراءة والكتابة | `20260917130000` | RLS ✅ | IMPLEMENTED | غير مؤكد ضد قاعدة البيانات الحية |
| PRM-02 بوابة الصفحة على الكتابة | الكتابة تحتاج `current_role_permits('<page>', true)`، والقراءة لا تُقيَّد بالدور أبدًا | آخر تعريف `supabase/migrations/20261027120000_company_module_write_gate.sql:336` (يضيف شرط الوحدة)؛ 23 جدولًا منذ `20260923130000` | RLS ✅ | IMPLEMENTED | رفض UPDATE/DELETE يعيد صفر صفوف بلا خطأ (PRM-07) |
| PRM-03 أفعال المسؤول | حذف الاستيراد والرحلة والسائق، وإعدادات التنبيهات والتحليل والمحاكاة، تحتاج `is_company_admin()` | سياسات الجداول المعنية | RLS ✅ | IMPLEMENTED | `is_company_admin()` صحيح لحساب منصة في جلسة دعم (من `CLAUDE.md`) |
| PRM-04 الأدوار | `PAGE_DEFINITIONS` في المتصفح و`role_page_keys()` في القاعدة متطابقتان باختبار؛ اسم `admin` محجوز | `src/types/role.ts:29`؛ `20260923120000` | اختبار + مشغّل ✅ | IMPLEMENTED | مفتاح صفحة لا يعرفه البناء يُسقط عند أول حفظ للدور |
| PRM-05 بوابة الخطة والوحدة | الخطة تحرس المسار في المتصفح؛ الوحدة تحرس المسار والكتابة | `PlanGate` و`ModuleGate` (`src/App.tsx:115`، `:165`)؛ شرط الوحدة في `current_role_permits` | متصفح + RLS ✅ | PARTIALLY IMPLEMENTED | مفاتيح الخطة لا تحرس شيئًا في القاعدة (ISSUE 05-01)؛ قراءات الوحدات مفتوحة بقرار المالك؛ `/stundennachweis` بلا `ModuleGate` (ISSUE 05-11) |
| PRM-06 RPCs التخطيط | الخمسة تسأل `current_role_permits('documents', true)` بعد فحص الشركة | `20260923130000` | دالة ✅ | PARTIALLY IMPLEMENTED | `apply_monthly_planning_run` لا يتحقق أن `driver_id` من شركة المتصل ولا أن الرحلة من `import_id` (ISSUE 07-06) |
| PRM-07 الرفض بصفر صفوف | كل UPDATE/DELETE على جدول مُبوَّب يمر بـ `deleteChecked`/`updateChecked` | `src/lib/writeOutcome.ts` | متصفح ✅ | PARTIALLY IMPLEMENTED | لا يُطبَّق في كل مكان (ISSUE 05-04، 08-13) |
| PRM-08 إدارة المستخدمين | `manage-users` يعمل على شركة واحدة للمتصل | `supabase/functions/manage-users` | دالة Edge ✅ (الجزء 12) | PARTIALLY IMPLEMENTED | لا يفحص حالة المتصل (ISSUE 12-01)؛ إعادة التعيين تعيد التفعيل (ISSUE 12-03)؛ لا حد لطول كلمة المرور (ISSUE 12-04)؛ لا قائمة أدوار (ISSUE 12-09) |
| PRM-09 قواعد الجلسة وتغيير كلمة المرور | `must_change_password` وقاعدة 60 دقيقة و30 يومًا | `src/lib/sessionPolicy.ts`، `MustChangePasswordGuard` | متصفح فقط ✅ | PARTIALLY IMPLEMENTED | ISSUE 12-02، 12-10 |
| PRM-10 قدرات المنصة | مصفوفة قدرات واحدة، وجلسة بكلمة مرور شرط لكل قدرة | `app_private.platform_capability_matrix()`؛ `20260919130000` | دالة ✅ (الجزء 04، 12) | IMPLEMENTED | — |

## 11.19 إعدادات الشركة (Company Settings)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| CST-01 الولاية | `company_settings.state` نص حرّ يحدد العطل الإقليمية | `germanHolidays.ts:11-38`؛ `StundennachweisPage.tsx:111`، `:3232` | إعداد شركة ✅ | PARTIALLY IMPLEMENTED | يقرؤه E2 وE4 وC فقط (HOL-02) |
| CST-02 الأدوار والصلاحيات | الشركة تنشئ أدوارها وتحدد `can_view`/`can_edit` لكل صفحة | `company_role_save` (`20260923120000`) | إعداد شركة ✅ | IMPLEMENTED | — |
| CST-03 السائقون لكل مركبة | `drivers_per_car_limit` افتراضيه 4، CHECK 1–10، ويُعرض «Nur ein Richtwert für die Planung» | `supabase/migrations/20260607123609_add_drivers_per_car_limit.sql:2-6`؛ `SettingsPage.tsx:781-791`؛ النص في `src/i18n/de.ts:862` @2018fe6 | إعداد بلا قارئ تخطيطي ✅ | LEGACY | لا محرك تخطيط يقرؤه؛ القراء هم اللوحة وشاشتا الفوترة، وتعليق `DriversManagement.tsx:105-120` يقرّ بأنه لا يمنع شيئًا (ISSUE 11-05) |
| CST-04 فجوة الكتلة وهامش التنقل | `trip_analysis_settings.block_gap_minutes` (1–720) و`travel_margin_minutes` (0–240) | `20260922110000_trip_analysis_settings.sql:121-123`؛ يقرؤهما `tripAnalysis/classify.ts:131` وC (`ShiftRecommendationPage.tsx:350`) | إعداد شركة، كتابة المسؤول ✅ | PARTIALLY IMPLEMENTED | A وB وWH وBR لا تقرأ الفجوة المحفوظة بل ثوابتها (ISSUE 11-08) |
| CST-05 مقر الشركة (Betriebssitz) | خط عرض وطول ونصف قطر داخل ألمانيا، ونصف القطر ≤ 50 كم | `20261008200000:56-61` | إعداد شركة + CHECK ✅ | IMPLEMENTED | يقرؤه تبويب Rückkehrpflicht والمحاكي (`simulatedRides/baseSelection.ts`) |
| CST-06 إعدادات المحاكاة | حصة 30–33 % ثابتة أو عشوائية لكل شهر أو يوم؛ وضع الدراسة وهدف Umsatz | `20261127200000:61-81`؛ `20261202140000:36-37` | إعداد شركة، كتابة المسؤول ✅ | PARTIALLY IMPLEMENTED | البذرة المحفوظة لا يقرؤها التوليد (من `CLAUDE.md`)؛ وضع الدراسة يغيّر التعرفة نحو هدف (ISSUE 05-05، 06-09، 06-10) |
| CST-07 التنبيهات | أربعة أنواع في `notification_settings`، كتابة المسؤول | `NotificationsPage.tsx`؛ `notify-expiries` | إعداد شركة ✅ | PARTIALLY IMPLEMENTED | نوعا trial أُزيلا من الشاشة، و`CLAUDE.md` ما زال يعدّ أربعة (ISSUE 05-21) |
| CST-08 وحدات الشريط الجانبي | تفعيل الوحدات لكل شركة | `src/lib/companyModules.ts`؛ `20261027120000` | إعداد شركة ✅ | PARTIALLY IMPLEMENTED | القراءة مفتوحة بقرار المالك |
| CST-09 إعدادات تشغيل التخطيط | الفجوة 60 (1–720)، الكتلة الدنيا 30 (0–120) والقصوى 270 (60–720)، حاجز التبديل 30 (0–240)، حصة المالك 20 % | حالة واجهة في `CompanyPlannerPage.tsx:115-118`؛ تُخزَّن مع التشغيل (`20260928110000`) | إعداد **لكل تشغيل** لا لكل شركة ✅ | PARTIALLY IMPLEMENTED | كل تشغيل يبدأ من الثوابت، فلا تملك الشركة قيمة ثابتة لها؛ «مركبة واحدة» ثابت `true` (ISSUE 07-15) |

## 11.20 قيود التخطيط (Planning Constraints)

| القاعدة | الوصف | الملف والدالة | طريقة تطبيقها | حالة التنفيذ | القيود والمشكلات |
|---|---|---|---|---|---|
| PLN-01 صلب مقابل قابل للتجاوز | صلب: `wrong_weekday`، `driver_overlap`، `vehicle_switch_buffer_violation`، `one_vehicle_per_day`، `note_constraint`. قابل للتجاوز: `outside_working_time_window`، `daily_max_exceeded`، `monthly_max_exceeded` | `monatsplanungPhase3.ts:17-25`، `:1977-2004` | محرك A ✅ | PARTIALLY IMPLEMENTED | `blockingValidation` يطرح تحذيرات المالك مرتين فيخفي مخالفات الموظفين (ISSUE 07-01، P1) |
| PLN-02 أيام العمل ونافذة الدوام | `allowed_weekdays` و`work_window_start/end` من ملف السائق | A: `monatsplanungPhase3.ts:398-424`؛ E4 وSIM يقرآنها | صلب/قابل للتجاوز في A ✅ | PARTIALLY IMPLEMENTED | B لا يقرأ أيًّا منهما (`grep` على `utils/monthlyPlan/` و`MonthlyPlanPage.tsx` ✅)، فالسائق نفسه يُسند يوم عطلته في B (ISSUE 11-12) |
| PLN-03 ملاحظات السائق | استبعاد (`exclude_from_plan`) وإلزام (`must_include_in_plan`) | A: يتجاهل غير الاستبعاد (`monatsplanungPhase3.ts:633`)؛ B: يقرأ كل ما ليس `neutral` (`MonthlyPlanPage.tsx:749`، `utils/monthlyPlan/availability.ts:1-18`) | صلب ✅ | PARTIALLY IMPLEMENTED | ملاحظات الإلزام (حادث، فحص شرطة…) لا تصل A أبدًا (ISSUE 11-14)؛ `validateExportDriverNotes` بلا مستدعٍ (ISSUE 06-11) |
| PLN-04 الاستثناء اليدوي | التجاوز يُحفظ علمًا على الرحلة وصفًا في `monthly_planning_manual_exceptions` | `MonatsplanungAssignmentPreview.tsx` (`handleApply`) | كتابة + تدقيق ✅ | IMPLEMENTED | `apply`/`replace` لا يكتبان `fahrtenbuch_assignment_audit` (ISSUE 06-08) |
| PLN-05 تشغيل مطبَّق واحد لكل شهر | قاعدة `CLAUDE.md` | فحص SELECT في المتصفح | — | NOT IMPLEMENTED | لا قيد ولا قفل (ISSUE 07-09، 03-01، P1) |
| PLN-06 الاستبدال | «Bestehende Planung ersetzen» يؤرشف التشغيل القديم | `replace_monthly_planning_run` | RPC ✅ | PARTIALLY IMPLEMENTED | الرحلات خارج الخطة الجديدة تبقى على السائق القديم (ISSUE 07-14) |
| PLN-07 قواعد المُسنِد في B | تسع قواعد معلنة في رأس الملف | `utils/monthlyPlan/assign.ts:8-24`؛ `validate.ts` | صلب ✅ | PARTIALLY IMPLEMENTED | تعليق `assign.ts:218` يذكر «مركبة واحدة في اليوم» و«الحد اليومي» كقواعد تعمل، ولا فحص لأيهما في `assign.ts` (`grep` ✅؛ ISSUE 11-13) |
| PLN-08 حدود C | يوصي بورديات ولا يولّد رحلات ولا عناوين ولا أجورًا؛ الهدف يُبلغ بالبحث عن العتبة | `utils/shiftRecommendation/` (`boundary.test.ts`، `target.ts`) | اختبار حدود ✅ | IMPLEMENTED | حفظ الخطة (`vehicle_day_plans`) بلا شاشة (ISSUE 07-19) |
| PLN-09 حدود المحاكي | الرحلات المستوردة لا تُنقل؛ يوم سائق فيه رحلة مستوردة لا يأخذ وردية محاكاة؛ الطلب التالي خلال 30 دقيقة | `simulatedRides/fullMonth.ts`، `driverMonthPlan.ts` | صلب ✅ (من `CLAUDE.md`) | IMPLEMENTED | — |
| PLN-10 حدود Fahrtenbuch | لا إعادة إسناد ولا إعادة توقيت لرحلات الماضي، ولا توليد رحلات نحو هدف إيراد | BOUNDARY.md؛ قيد SRC-01 | سياسة ✅ | PARTIALLY IMPLEMENTED | الوضعان التاريخيان يخالفانها في الملف المُصدَّر (HIS-03) |

## 11.21 التعارضات بين الوحدات

كل صف قاعدة واحدة يجيب عنها محركان أو أكثر بإجابات مختلفة لنفس البيانات. العمود الأخير يشير إلى القضية التي تحمل الدليل التفصيلي.

| # | القاعدة المتعارضة | الإجابات المختلفة | الأثر | الدليل |
|---|---|---|---|---|
| K-01 | بداية الليل ونسبته | 20–06 بـ 25/40 % في E1 وE4 وE5 وE6/E7 وE8؛ 23–06 في E2 وE3، و40 % على «Nachtarbeit» و0 % على 00–04 في E2 | الدقيقة نفسها تُدفع بنسب مختلفة حسب الشاشة التي تبني الوثيقة | NGT-01..06؛ ISSUE 09-01، 09-02 (P1) |
| K-02 | جدول العطل | أربعة جداول؛ الولاية في H2 وH3 فقط؛ Ostersonntag في H1 فقط | الوضع التاريخي والخطة B لا يعرفان أي عطلة إقليمية؛ E2 وE4 يختلفان في الولايات | HOL-01، HOL-02؛ ISSUE 09-22، 05-09 |
| K-03 | نسبة علاوة العطلة | 125 % (E2، E4)، 100 % (E5، E8)، 0 (E3) | فرق 25 نقطة على كل ساعة عطلة بين مسارين لنفس الشركة | HOL-03؛ ISSUE 11-06، 09-05 |
| K-04 | الأحد الواقع في عطلة | E1 يراكم، E2 يجمع 50 % + 125 %، E3 يعدّه أحدًا | — | SUN-02؛ ISSUE 09-12 |
| K-05 | تقطيع الكتلة | فجوة 60 (A، WH)، 90 (BR)، قيمة المستخدم (B)، وقيمة الشركة المحفوظة (C وFahrtenanalyse)؛ أدنى 30/60/90؛ أقصى 270/360 | الشهر نفسه يُقطَّع إلى كتل مختلفة في كل شاشة، فتختلف الساعات والليل والعلاوات | WRK-02، CST-04؛ ISSUE 05-06، 11-08 |
| K-06 | الحد اليومي | 8 ساعات قابلة للتجاوز (A)، 510 صلب (E4)، 600 (BR)، 480 (SIM)، 360 للوردية (C)، لا شيء (B) | السائق نفسه يُقبل في مسار ويُرفض في آخر | WRK-03؛ ISSUE 11-03، 11-01 |
| K-07 | حاجز تبديل المركبة | 30 (A، E3)، 60 (WH)، قيمة المستخدم (B) | — | VEH-07 |
| K-08 | من هو الـ Inhaber وماذا يفعل | `employment_type` (A، B، WH) مقابل اختيار واجهة (BR)؛ هدف 20 % (A) مقابل احتياط بهامش 60 (B) مقابل الكتل الفائضة (WH) مقابل نقل رحلات حقيقية (BR)؛ لا قيد لمالك واحد | شركتان بمالكين تحصلان على نتائج غير متوقعة؛ المسار يحدد كم يُنسب للمالك | INH-01..06؛ ISSUE 11-07، 08-01، 08-21 |
| K-09 | قيود ملف السائق | A يطبّق أيام العمل ونافذة الدوام وملاحظات الاستبعاد؛ B يطبّق ملاحظات الاستبعاد والإلزام ويتجاهل أيام العمل والنافذة | سائق ممنوع يوم الأحد يُسند الأحد في B؛ حادث مسجل لا يُلزم A | PLN-02، PLN-03؛ ISSUE 11-12، 11-14 |
| K-10 | مركبة واحدة في اليوم | صلب في A (المالك معفى)، غائب في B رغم أن تعليق `assign.ts:218` يذكره | — | VEH-06، PLN-07؛ ISSUE 11-13 |
| K-11 | تداخل المركبة في البيانات الخام | E3 يمنع التثبيت عند أي تداخل على مركبة بين رحلتين مسندتين لسائقين مختلفين، ولو كان التداخل في الملف المستورد (`FinalizePlanningModal.tsx:604-635`)؛ WH يعدّ تداخل البيانات الخام تحذيرًا كهرمانيًا لا يمنع | الملف نفسه يمنع الوثيقة في مسار ويمرّ في آخر | VEH-08، OVL-02؛ ISSUE 11-11 |
| K-12 | بوابة التصدير | E3 بلا تجاوز لكن XLSX الخام حر؛ B يعيد الفحص كاملًا؛ E4 صلب على ساعات مولَّدة؛ WH وBR لهما طرق تجاوز | لا قاعدة واحدة تقول متى تكون الوثيقة جاهزة | EXP-01..06؛ ISSUE 11-10 |
| K-13 | حدّ اليوم | منتصف الليل التقويمي (A، B، E2)؛ 04:00 (C و`vehicle_day_plans`)؛ 04:00 للإيصال (Belege)؛ `trip_date` من Uber يسبق رحلة بعد منتصف الليل بيوم | الرحلة والإيصال والوردية في الليلة نفسها قد تُنسب لأيام مختلفة | WRK-07، SRC-07؛ ISSUE 11-09، 09-23 |
| K-14 | اختيار السائقين في الوضع التاريخي | BR النشطون فقط، WH كل من في Fahrtenbuch | — | HIS-06؛ ISSUE 08-19 |
| K-15 | مصدر هدف الراتب | A: نطاق الراتب ثم الهدف؛ B: الراتب ÷ الأجر؛ WH: سنتات من الملف؛ BR: أرقام المحاسب؛ E4: هدف يولّد ساعات | خمسة تعريفات لـ «ما يجب أن يكسبه السائق» | PAY-01..05 |
| K-16 | الاستراحة | E4 يخترع 40 دقيقة، SIM 30 للواجب فوق 360، C يحدّ الوردية بـ 360، والبقية لا شيء | — | BRK-01..04؛ ISSUE 09-29 |
| K-17 | الأجر الفارغ | B: نطاق «غير قابل للاستعمال»، WH: صفر سنت، E2: `null` | — | WAG-02؛ ISSUE 11-04 |
| K-18 | وثيقتان لتشغيل واحد | E2 وE3 يبنيان Stundennachweis مختلفين للتشغيل نفسه؛ E6 وE7 يختلفان في Grundlohn | — | ISSUE 09-06، 09-11 |
| K-19 | كاشف الملف المحاكى | كاشفان مختلفان للوضعين التاريخيين، وثالث في الاستيراد | — | HIS-07؛ ISSUE 08-36 |

## 11.22 التصنيف: قابل للضبط أم ثابت، مشترك أم مختلف

### 11.22.1 ما تضبطه الشركة وما هو ثابت في الكود

| المستوى | القواعد | ملاحظة |
|---|---|---|
| **مخزَّن لكل شركة** (يضبطه المسؤول) | الأدوار والصلاحيات (CST-02)، الولاية (CST-01)، `drivers_per_car_limit` (CST-03، بلا أثر)، فجوة الكتلة وهامش التنقل (CST-04)، المقر ونصف القطر (CST-05)، حصة المحاكاة ووضع الدراسة (CST-06)، التنبيهات (CST-07)، الوحدات (CST-08)، `driver_month_budget` (PAY-06) | فجوة الكتلة المحفوظة لا تصل محركات التخطيط (ISSUE 11-08) |
| **مخزَّن لكل سائق** (تدخله الشركة) | نطاق الراتب، الأجر بالساعة، `max_monthly_hours`، أيام العمل، نافذة الدوام، `employment_type` (المالك)، `planning_enabled`، `salary_ratio`، ملاحظات السائق | كل محرك يقرأ مجموعة مختلفة منها (K-09، K-15) |
| **لكل تشغيل** (يختاره المشغّل، لا يُحفظ قيمةً للشركة) | إعدادات A (CST-09)، فجوة التبديل في B، العتبة والهدف في C، نموذج المحاكاة | يعود كل تشغيل إلى الثوابت |
| **على مستوى المنصة** (لا تضبطه الشركة) | خريطة ميزات الخطط، دفتر الأسعار، قوالب البريد | من `CLAUDE.md` والجزء 05 |
| **ثابت في الكود** | حزم الليل ونسبها (§11.10)، علاوة الأحد والعطلة (WAG-04)، جداول العطل الأربعة (HOL-01)، الحدود اليومية (WRK-03)، حدود الكتلة في WH وBR وB (WRK-02)، `MAX_SHIFT` و`MAX_DAILY` في E4، حدود SIM (480/360/30/2880)، حدود C (360/720/04:00)، هامش المالك 60 في B، حاجز WH 60، فجوة BR 90 وحاجزها 5–15، TÜV 60 يومًا، حد الإيصال 04:00، قاعدة الرقم الشخصي، ترقيم GQ، نافذة Uber سبعة أيام | كل الأرقام التي تحدد المال ثابتة؛ لا شيء منها في إعدادات الشركة |

النتيجة: **كل قاعدة تحدد مبلغًا في وثيقة رواتب ثابتة في الكود**، والإعدادات القابلة للضبط هي بيانات السائق والتنظيم والمحاكاة. لا تستطيع شركة أن تختار نسبة علاوة أو بداية الليل أو جدول عطل، ولا أن ترى أيّ قيمة يستعملها كل مسار.

### 11.22.2 ما هو مشترك وما يختلف من محرك إلى آخر

| مشترك (تنفيذ واحد أو تكافؤ مختبَر) | الدليل |
|---|---|
| `computeLohnartSeconds` وجدول H1 | WH وE6 وE7 تستورد الدالة نفسها (ISSUE 08-20: تغييرها ينتقل إلى الخطة الشهرية) |
| نوافذ ملاحظات السائق `noteExclusionIntervals` | `src/utils/driverNoteValidation.ts`، يستوردها A وB وE2 وBR وSIM (`grep` ✅) |
| جدول H2 بالولاية | E2 (`isPublicHoliday`) وC (`shiftRecommendationScreens.ts:129`) |
| `get_active_company_id()` و`current_role_permits()` | كل سياسات العمل (PRM-01، PRM-02) |
| تسعير الخطة | SQL وTS باختبار تكافؤ (COM-06) |
| حد الإيصال 04:00 | SQL وTS، واختبار يقارن الثابت بالهجرة (SRC-07) |
| `TUEV_SOON_DAYS` | الواجهة والوظيفة باختبار تكافؤ (VEH-03) |
| محلل الاستيراد | المتصفح وSQL، والاختبار يقرأ الهجرة (SRC-04) |

| مختلف من محرك إلى آخر | الصفوف |
|---|---|
| بداية الليل ونسبه | K-01 |
| جداول العطل ونسبتها، والأحد في العطلة | K-02، K-03، K-04 |
| تقطيع الكتلة | K-05 |
| الحد اليومي، حاجز التبديل، مركبة واحدة | K-06، K-07، K-10 |
| المالك | K-08 |
| قيود ملف السائق | K-09 |
| الاستراحة | K-16 |
| بوابات التصدير | K-12 |
| حد اليوم | K-13 |
| مصدر هدف الراتب، والأجر الفارغ | K-15، K-17 |
| ضغط الورديات والتقريب | WRK-06؛ ISSUE 09-32 |

## 11.23 قواعد ناقصة أو غير مطبّقة بالتساوي

| القاعدة | النقص | الدليل |
|---|---|---|
| ArbZG §3 و§4 و§5 | لا محرك تخطيط أو رواتب يطبّق متوسط الأشهر الستة، ولا يخصم الاستراحة، ولا يطبّق 11 ساعة راحة؛ المحاكي وحده يطبّق §3 و§4 | WRK-03، BRK-01، BRK-06؛ ISSUE 07-18، 09-29 |
| Minijob وفئات التوظيف | غير موجودة | MIN-01، MIN-02 |
| الحد الأدنى للأجر | غير موجود، والأجر يقبل 0 والسالب | WAG-02، WAG-03؛ ISSUE 11-04 |
| الحد اليومي للسائق | العمود `max_daily_hours` غير موجود، فالحد ثابت 8 ساعات | DRV-14؛ ISSUE 11-01 |
| مالك واحد | لا قيد | INH-02؛ ISSUE 11-07 |
| تشغيل مطبّق واحد لكل شهر | غير مفروض في القاعدة | PLN-05؛ ISSUE 07-09 (P1) |
| الرحلة الملغاة لا تُسند | في المتصفح فقط | SRC-06؛ ISSUE 06-04 |
| حدود Fahrtenbuch | يخالفها التصدير التاريخي | HIS-03، PLN-10؛ ISSUE 08-01، 08-02، 08-03 |
| الملف المُصدَّر ليس مصدرًا | لا حاجز | EXP-11؛ ISSUE 06-01 |
| التصحيحات التاريخية في جدول منفصل | الجدول بلا كاتب | HIS-02؛ ISSUE 08-05 |
| بوابة الخطة | في المتصفح فقط | COM-05، PRM-05؛ ISSUE 05-01 |
| Weihnachten 150 % و24.12/31.12 | غير مدفوعة ولا معدودة | HOL-04؛ ISSUE 09-17 |
| `drivers_per_car_limit` | إعداد يعد بأثر في التخطيط ولا أثر له | CST-03؛ ISSUE 11-05 |

## سجل النطاق لهذا الجزء (Scope Ledger)

**الشجرة:** كل استشهاد بـ `path:line` على `2018fe6`. ملفات هذا الجزء التي تغيّرت بين `2018fe6` و`9ca6e33` (`src/i18n/de.ts`، `CLAUDE.md`) قُرئت بـ `git show 2018fe6:<path>`، وبقية الملفات متطابقة في الشجرتين.

**الملفات المفحوصة (مقتطفات بعد grep، لا قراءة كاملة للملفات الكبيرة):**
- محركات التخطيط: `src/utils/monatsplanungPhase1.ts`، `src/utils/monatsplanungPhase3.ts`، `src/utils/monthlyPlan/{assign,availability,blocks,hoursRange,validate}.ts`، `src/utils/shiftRecommendation/{settings,types}.ts`، `src/utils/shiftRecommendationScreens.ts`، `src/utils/simulatedRides/{driverMonthPlan,marker,monthVerification}.ts`، `src/pages/CompanyPlannerPage.tsx`، `src/pages/MonthlyPlanPage.tsx`، `src/pages/ShiftRecommendationPage.tsx`، `src/components/MonatsplanungDriverPool.tsx`.
- محركات الساعات والرواتب: `src/utils/historicalWorkingHoursCleanEngine.ts`، `src/utils/shiftBlockEngine.ts`، `src/utils/germanHolidays.ts`، `src/utils/monthlyPlanStundennachweis.ts`، `src/utils/monthlyPlanPayrollSummary.ts`، `src/utils/salaryDue.ts`، `src/components/MonatsplanungStundennachweisPreview.tsx`، `src/components/FinalizePlanningModal.tsx`، `src/pages/StundennachweisPage.tsx`، `src/components/HistoricalReconciliationWizard.tsx`، `src/components/HistoricalWorkingHoursWizard.tsx`، `src/utils/stundennachweisPdfExport.ts`.
- السائقون والمركبات والإعدادات: `src/components/DriverModal.tsx`، `src/components/DriversManagement.tsx`، `src/pages/SettingsPage.tsx`، `src/types/car.ts`، `src/types/role.ts`، `src/utils/overviewHelpers.ts`، `src/utils/receiptBusinessDate.ts`، `src/utils/fahrtenbuchExport.ts`، `src/i18n/de.ts` (@2018fe6)، `src/App.tsx`، `supabase/functions/_shared/notification-core.ts`.
- الهجرات: `20260607123609`، `20260619005809`، `20260917130000`، `20260917140000`، `20260922100000`، `20260922110000`، `20260923120000`، `20260923130000`، `20260928110000`، `20261005100000`، `20261008200000`، `20261015170000`، `20261026110000`، `20261027120000`، `20261027170000`، `20261109100000`، `20261126100000`، `20261127120000`، `20261127130000`، `20261127200000`، `20261128120000`، `20261201130000`، `20261202140000`؛ و`tests/fixtures/schema.sql` (مقاطع).
- الأجزاء المرجعية: سجلات القضايا في PART_03 وPART_05 وPART_06 وPART_07 وPART_08 وPART_09 وPART_10 وPART_12.

**الجداول:** `drivers`، `cars`، `car_driver_assignments`، `companies`، `company_settings`، `trip_analysis_settings`، `driver_month_budget`، `company_simulation_settings`، `notification_settings`، `fahrtenbuch_imports`، `fahrtenbuch_trips`، `receipts`، `income`، `roles`، `role_permissions`، `company_planning_runs`، `planning_finalizations`، `monthly_planning_manual_exceptions`، `historical_reconciliations` وجداول `historical_*`، `salary_cash_receipts`، `vehicle_day_plans`، `partner_driver_links`.

**الوحدات والمحركات:** A، B، C، WH، BR، SIM، وE1–E8 كما في §11.1.

**القضايا:**
ISSUE 11-01 | P2 | `drivers` بلا عمود `max_daily_hours`: حدّ المرحلة 3 اليومي ثابت 8 ساعات وشارة النقص في مجمع السائقين لا تُحل | src/utils/monatsplanungPhase3.ts:1296 | verified
ISSUE 11-02 | P3 | `checkNote` القديم يقرأ `driver.notes` غير الموجود، فالمسار ميت | src/utils/monatsplanungPhase3.ts:555 | verified
ISSUE 11-03 | P2 | الحد اليومي مختلف في كل محرك (8 س قابلة للتجاوز، 510، 600، 480، 360 للوردية، لا شيء)، ولا محرك يطبّق متوسط §3 ArbZG | src/utils/monatsplanungPhase3.ts:13 | verified
ISSUE 11-04 | P2 | `planning_hourly_rate` بلا CHECK (يقبل NULL و0 والسالب)، وكل محرك يعالج الفارغ بطريقته، ولا قاعدة حد أدنى للأجر | src/components/DriverModal.tsx:457 | verified
ISSUE 11-05 | P3 | `drivers_per_car_limit` يُعرض «Richtwert für die Planung» ولا يقرؤه أي محرك تخطيط | supabase/migrations/20260607123609_add_drivers_per_car_limit.sql:2 | verified
ISSUE 11-06 | P2 | علاوة العطلة 125 % في E2 وE4 و100 % في E5 وE8 (و0 في E3) | src/components/HistoricalReconciliationWizard.tsx:94 | verified
ISSUE 11-07 | P2 | المالك معرَّف بطريقتين (`employment_type` أو اختيار واجهة في BR) ولا قيد لمالك واحد؛ A يأخذ الأول، WH يبلغ `multiple`، B يعامل الكل مالكين | src/utils/monatsplanungPhase3.ts:1547 | verified
ISSUE 11-08 | P2 | فجوة الكتلة المحفوظة للشركة يقرؤها C وFahrtenanalyse فقط؛ A وB وWH وBR تقطّع الشهر بثوابتها، فتختلف الكتل بين الشاشات | supabase/migrations/20260922110000_trip_analysis_settings.sql:121 | verified
ISSUE 11-09 | P3 | أربعة تعريفات لحدّ اليوم (منتصف الليل، 04:00 تشغيلي، 04:00 للإيصال، `trip_date` من Uber) | src/utils/shiftRecommendation/settings.ts:22 | inferred
ISSUE 11-10 | P2 | لا قاعدة موحدة لجاهزية الوثيقة: كل مسار له بوابته، وثلاثة على الأقل لها طريق تجاوز | src/components/FinalizePlanningModal.tsx:1067 | verified
ISSUE 11-11 | P3 | تداخل المركبة في الملف المستورد يمنع التثبيت في A حين تُسند الرحلتان لسائقين مختلفين، ويبقى تحذيرًا غير مانع في WH | src/components/FinalizePlanningModal.tsx:604 | inferred
ISSUE 11-12 | P2 | B لا يقرأ `allowed_weekdays` ولا نافذة الدوام التي يطبّقها A وE4 وSIM | src/utils/monthlyPlan/assign.ts:8 | verified
ISSUE 11-13 | P3 | تعليق `assign.ts` يذكر «مركبة واحدة في اليوم» و«الحد اليومي» كقواعد عاملة، ولا فحص لهما في المُسنِد | src/utils/monthlyPlan/assign.ts:218 | verified
ISSUE 11-14 | P3 | A يتجاهل ملاحظات `must_include_in_plan`، فالإلزام لا يعمل إلا في B | src/utils/monatsplanungPhase3.ts:633 | verified

**عدد القضايا:** 14 (P1: 0، P2: 8، P3: 6). القضايا P1 ذات الصلة بقواعد العمل مسجلة في أجزائها وأشير إليها هنا: 09-01 إلى 09-10، 08-01، 08-02، 08-03، 08-09، 07-01، 07-09، 06-01، 06-04، 05-07، 05-09، 05-14، 12-01.

**ما لم يُفحص:**
- قاعدة البيانات الحية: كل قيد ومشغّل وسياسة هنا مقروء من الهجرات ومن `tests/fixtures/schema.sql`، وهو غير مؤكد ضد قاعدة البيانات الحية.
- لم يُشغَّل أي اختبار، ولم يُبنَ شيء.
- قواعد Uber اليومية وإعادة بناء التاريخ (SRC-13) أُخذت من `CLAUDE.md` ولم تُفحص سطرًا سطرًا.
- قواعد الفوترة والاشتراك والتسعير أُخذت من الجزأين 04 و05 ولم يُعَد فحصها.
- لم يُفحص كل مستهلك لأدوار `car_driver_assignments` (VEH-04).
- لم يُطابَق أي رقم علاوة أو حد مع نصوص §3b EStG أو ArbZG أو MiLoG؛ الجدول يصف ما يفعله الكود فقط.
- الإصدارات بعد `2018fe6` (لوحة المنصة، إيقاف سحب Uber) لا تمس قواعد هذا الجزء.
