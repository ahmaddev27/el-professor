# الجزء 07 — محرك Neue Monatsplanung (التخطيط الشهري العادي) — القسم 7

> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

**الخلاصة التنفيذية**

- **ثلاثة محركات تخطيط، ولا يكتب في الرحلات إلا واحد.**
  - **A — Monatsplanung الكلاسيكية** (`/company-planner`): الوحيد الظاهر في الإنتاج، والوحيد الذي يكتب أعمدة الإسناد في `fahrtenbuch_trips`، عبر `apply` و`replace` و`reassign`.
  - **B — Monatsplan الجديدة** (`/monatsplan?art=standard`): اقتراح بلا كتابة في الرحلات، وقيد فريد في قاعدة البيانات، وقرابة 400 حالة اختبار (عدٌّ بـ `grep`). مخفي من الشريط الجانبي في الإنتاج فقط.
  - **C — توصية الورديات** (`?art=schichten`): لا ينتج رحلات ولا سائقين. طبقة حفظه `vehicle_day_plans` مبنية ولا تستعملها أي شاشة.
- **أخطر ما وُجد (P1):**
  - عدّاد `blockingValidation` في المسار A يطرح تحذيرات الـ Inhaber مرة ثانية، فقد تُخفى مخالفة نافذة أو حد يومي أو شهري لموظف وتُطبَّق الخطة بلا استثناء مسجّل (07-01).
  - قاعدة "خطة مطبّقة واحدة لكل شهر" بلا قيد ولا قفل في قاعدة البيانات (07-09).
- **الخادم يثق بالمتصفح في المسار A:** `apply` لا يفحص انتماء السائق ولا الاستيراد (07-06)، و`reassign` لا يرفض رحلة ملغاة (07-10)، والنقل متعدد الرحلات غير ذرّي (07-11). البوابات التي تقرّر ما يُكتب بلا اختبار سلوكي (07-17).
- **قواعد غير مطبّقة في أي محرك:** Ruhezeiten وPausen وتمييز Minijob/Teilzeit/Vollzeit (07-18).
- **حدود BOUNDARY:** كل المسارات المذكورة ما زالت موجودة. مساران فقط يكتبان رحلات فعلًا: Apply/Replace في A، وحلقة النقل. البقية تقرأ وتنتج مستندات. لا توصية هنا توسّع أيًّا منها.
- **المجموع:** 19 بندًا (P1 = 2، P2 = 8، P3 = 9). لا شيء مؤكَّد ضد قاعدة البيانات الحية.


> **ملاحظة نطاق:** هذا الجزء يغطّي التخطيط الشهري العادي وحده. الأجزاء الأخرى تغطّي ما يلي، ولا يكرّرها هذا الجزء:
> - وضعا الشهر التاريخي (`historical_reconciliation` و`hist_working_hours`، أي Steuerberater-Abgleich ومحرك Arbeitsstunden): الجزء 08.
> - حساب الساعات والـ Lohnarten والـ Zuschläge داخل الـ Stundennachweis: الجزء 09 (§3، المحركات E2 وE3 وE6 وE7).
> - الـ Fahrtenbuch نفسه: الجزء 06.
>
> كل رقم سطر في هذا الجزء محسوب على الشجرة `2018fe6`. الشجرة العاملة تقدّمت أثناء التدقيق إلى `9ca6e33`، لكن لم يتغيّر أي ملف من ملفات هذا الجزء بين الشجرتين (راجع `CHANGED_SINCE_2018fe6.txt`)، فقُرئت الملفات مباشرة.

## 7.1 خريطة المحركات ونقاط الدخول (Entry Points)

يحتوي المشروع اليوم على **ثلاثة** مسارات تخطيط شهري مستقلة. لا يحمل أي منها في الكود اسم "V1" أو "V2"، والتسمية أدناه وصفية. المقارنة الكاملة في §7.17.

| # | المسار | نقطة الدخول (Route) | الصفحة | المحرك | ما يكتبه | الحالة |
|---|---|---|---|---|---|---|
| A | **Monatsplanung الكلاسيكية** (`new_month`) | `/company-planner` | `src/pages/CompanyPlannerPage.tsx` | `utils/monatsplanungPhase1.ts` → `utils/monatsplanungPhase3.ts` → `utils/monatsplanungRepairPass.ts` → `utils/monatsplanungPhase4.ts` → RPC | `fahrtenbuch_trips.assigned_driver_*` و`assignment_*` على رحلات **منفّذة** فعلًا، و`company_planning_runs`، و`monthly_planning_manual_exceptions` | IMPLEMENTED، نشط، ظاهر في القائمة الجانبية على كل البيئات |
| B | **Monatsplan القياسي** (`?art=standard`) | `/monatsplan` | `src/pages/MonthlyPlanEntryPage.tsx` → `src/pages/MonthlyPlanPage.tsx` | `utils/monthlyPlan/` (blocks, assign, availability, hoursRange, ownerFreeTime, validate) | جداول `monthly_plans` و`monthly_plan_*` (لقطة)، ولا يكتب في `fahrtenbuch_trips` | IMPLEMENTED، لكن الرابط **مخفي على الإنتاج** |
| C | **توصية الورديات** (`?art=schichten`) | `/monatsplan` | `src/pages/ShiftRecommendationPage.tsx` | `utils/shiftRecommendation/` | لا شيء من المحرك نفسه. طبقة الحفظ `vehicle_day_plans` موجودة لكن لا تستدعيها أي شاشة (§7.14) | IMPLEMENTED (التوصية)، والحفظ NOT IMPLEMENTED في الواجهة |

### التسجيل في الواجهة ✅

| العنصر | الموضع | البوابات |
|---|---|---|
| `/company-planner` | `src/App.tsx:729` | `PlanGate feature="dokumente"` ثم `ModuleGate module="company_planner"` |
| `/monatsplan` | `src/App.tsx:737` | `PlanGate feature="dokumente"` ثم `ModuleGate module="monatsplan"` |
| `/stundennachweis` (صفحة منفصلة) | `src/App.tsx:728` | `PlanGate feature="dokumente"` فقط، بلا `ModuleGate` |
| تعريف الوحدتين | `src/lib/companyModules.ts:134-135` | كلتاهما `pageKeys: ['documents']`، `lockable` |
| رابط القائمة لـ `/company-planner` | `src/components/Sidebar.tsx:49` | `nav.planner`، الميزة `dokumente` |
| رابط القائمة لـ `/monatsplan` | `src/components/Sidebar.tsx:52-54` | يظهر فقط إذا أعاد `monthlyPlanInNav(VITE_DEPLOY_ENV, DEV)` القيمة true |
| قاعدة الإخفاء | `src/components/navVisibility.ts:20-28` | تُرجع false عندما تكون البيئة `production`، أو عندما يكون المتغيّر فارغًا في build. قرار المالك 04.10.2026 يخفي **الرابط وحده**، ويبقى الـ route قابلًا للوصول بكتابة العنوان (التعليق `:16-18`) |

🔎 **النتيجة العملية:** عميل على الإنتاج لا يرى من القائمة إلا المسار A. المسار B متاح على الإنتاج لمن يكتب `/monatsplan` يدويًا. هذا مقصود وموثّق ❓ لم يُقَس الاستخدام الفعلي على قاعدة البيانات الحية.

### مدخل `/company-planner` وأوضاعه ✅
`CompanyPlannerPage` (917 سطرًا) يتفرّع على الحالة `planningMode`، المعرّفة في `src/pages/CompanyPlannerPage.tsx:100`، وقيمها:
- `selection`
- `new_month`: موضوع هذا الجزء.
- `historical` و`hist_mode_selection` و`historical_reconciliation` و`hist_working_hours`: موضوع الجزء 08.

## 7.2 مدخلات المستخدم وإعدادات التخطيط (المسار A)

الأرقام مأخوذة من `src/pages/CompanyPlannerPage.tsx:102-116` والنموذج حول `:425-500` ✅:

| المُدخل | الافتراضي | المدى في النموذج | أين يُستهلك |
|---|---|---|---|
| الشهر والسنة | الشهر الحالي | — | تصفية الاستيراد والرحلات |
| الاستيراد (`fahrtenbuch_imports`) | — | يُصفّى حسب الشهر والسنة | `fetchAllTripsForImport` في `:74-94`، يقرأ صفحات من 1000 صف (`BATCH_SIZE`، `:36`) مرتّبة حسب `trip_date` ثم `start_time` ثم `id` |
| `blockSeparatorGap` (فاصل الكتل) | 60 دقيقة | 1–720 | المرحلة 1 |
| `minBlockDuration` | 30 دقيقة | 0–120 | المرحلة 1 (دمج الكتل القصيرة) |
| `maxBlockDuration` | 270 دقيقة (4:30) | 60–720 | المرحلة 1 (تقسيم الكتل) |
| `vehicleSwitchBuffer` | 30 دقيقة | 0–240، بخطوة 5 | المرحلة 3 (قيد صلب)، و`FinalizePlanningModal` |
| `inhaberSharePercent` | 20 % | يُدخَل في شاشة المرحلة 3 | `MonatsplanungAssignmentPreview.tsx:279`، ثم `scoreDriver` |
| `oneVehiclePerDriverDay` | `true` ثابتًا | لا تحكم للمستخدم | `MonatsplanungAssignmentPreview.tsx:278` |
| مجموعة السائقين | §7.3 | — | `MonatsplanungDriverPool` |

⚠️ تعليق الأثر في `:143-150` يُبطل نتيجة المرحلة 1 عند تغيّر الفاصل أو المدد الدنيا والعليا، **لكنه لا يُبطلها عند تغيّر `vehicleSwitchBuffer`**. 🔎 الأثر محدود، لأن المرحلة 1 لا تقرأ هذا المُدخل، فالمرحلة 3 تأخذ القيمة الجديدة عند تشغيلها التالي. لكن نتيجة مرحلة 3 معروضة على الشاشة تبقى محسوبة بالقيمة القديمة إلى أن يعيد المستخدم التشغيل.

**التحويل إلى المرحلة 1** (`handleRun`، `:156-230`) ✅:
1. لكل رحلة تُستدعى `resolveActualRideWindow(trip)` من `utils/planningQualityChecks.ts`، وتقرأ التوقيت المطلق من `raw_data_json` قبل الرجوع إلى `trip_date + HH:MM`.
2. تُبنى كائنات `Phase1Trip` تحمل `actual_start_ms` و`actual_end_ms`.
3. تُجمع أسماء ومعرّفات السائقين الأصليين للرحلات غير الملغاة، وتُستخدم في الاختيار الافتراضي للسائقين.

### ثلاث شاشات تُركَّب بعد المرحلة 1 ✅
- `MonatsplanungDriverPool` (`:542-549`).
- `MonatsplanungAssignmentPreview` (`:555-569`)، وتستقبل الكتل والسائقين المختارين والرحلات و`importId` والشهر والإعدادات و`companyId`.
- `MonatsplanungAppliedRuns` (`:575`)، وتعرض الخطط المطبّقة سابقًا.

## 7.3 اختيار السائقين والمركبات

### السائقون — `src/components/MonatsplanungDriverPool.tsx` (497 سطرًا) ✅
- **المصدر:** جدول `drivers`، مصفّى بـ `.eq('status', ACTIVE_DRIVER_STATUS)` (تعليمات المالك 25.10.2026)، فلا يظهر السائق غير النشط أبدًا.
- **الحقول المستعملة** (واجهة `PlanningDriver`، `:8-34`)، مع منطق الاحتياط بين الأعمدة في `mapDriverRow` (`:~38-100`):

| الحقل في المحرك | الأولوية بين الأعمدة |
|---|---|
| `work_window_start/end` | `planned_shift_*` ثم `work_window_*` |
| `allowed_weekdays` | `allowed_weekdays` ثم `planned_working_days` |
| `max_daily_hours` | `max_daily_hours` ثم `max_daily_work_hours`، ثم 8 ساعات داخل المحرك (`DEFAULT_MAX_DAILY_HOURS`، `monatsplanungPhase3.ts:13`) |
| `planning_target_salary` | `planning_target_salary` ثم `wish_salary` |
| `planning_min_salary` / `planning_max_salary` | العمودان، وإن غابا فالهدف |
| `planning_hourly_rate` | العمود نفسه، ويُستعمل لتقدير الـ Brutto |
| `employment_type` | `company_owner` يعني الـ Inhaber. لا توجد قيم أخرى يفرّق بينها المحرك |
| `target_monthly_hours` / `max_monthly_hours` | التعليق `:20-26` يقول إن **المسار الكلاسيكي وحده** يقرأهما، وإن `MonthlyPlanPage` تعمل بالرواتب منذ 01.10.2026 |

- **الاختيار الافتراضي** (`:245-255`): السائقون الذين يطابقون أسماء أو معرّفات السائقين الأصليين في الـ Fahrtenbuch. إن لم يطابق أحد، فالسائقون الذين `planning_enabled = true`.
  - ⚠️ مجموعة المطابقة **تتجاهل `planning_enabled`**. سائق أُطفئ تخطيطه يدخل الاختيار الافتراضي إن كان اسمه في الـ Fahrtenbuch → ISSUE 07-07.
- **اختيارات سريعة:** الكل، لا أحد، أصحاب الـ Fahrtenbuch فقط، النظاميون فقط.
- **الحقول الناقصة:** `driverMissing` (`:~143-157`) يُبرز السائق الذي تنقصه بيانات التخطيط، ولا يمنع اختياره.
- **المطابقة بالاسم:** `matchedDriverIds` يطابق بالمعرّف أو بالاسم بعد التطبيع.
  - 🔎 هذه المطابقة تقرّر **الاختيار الافتراضي** فقط، ولا تقرّر أي إسناد.

### المركبات ✅
لا توجد خطوة لاختيار المركبات. المركبة مأخوذة من الرحلة نفسها: تُجمَّع الرحلات حسب `car_id ?? car_identifier` في `buildPhase1VehicleBlocks`. كل مركبة ظهرت في الاستيراد تدخل التخطيط، والرحلة التي لا مركبة لها تُستبعد بالسبب `missing_vehicle` (`monatsplanungPhase1.ts:221`).

## 7.4 المرحلة 1: بناء كتل المركبات (`buildPhase1VehicleBlocks`)

الملف `src/utils/monatsplanungPhase1.ts` (658 سطرًا)، والدالة تبدأ في `:191`. هي **نقية وفي الذاكرة فقط**، بلا أي قراءة أو كتابة في قاعدة البيانات ✅.

**الثوابت** (`:8-13`):
- `VEHICLE_BLOCK_GAP_MINUTES = 60`
- `DEFAULT_MAX_VEHICLE_BLOCK_DURATION_MINUTES = 270`
- `MIN_VEHICLE_BLOCK_DURATION_MINUTES = 30`
- حدّا الحد الأقصى: 60 و720 دقيقة.

| الخطوة | السلوك ✅ | المرجع |
|---|---|---|
| 1. الترشيح | تُستبعد الرحلة الملغاة (`is_canceled`) وتُعدّ ضمن `storniert`. تُستبعد أيضًا الرحلة بلا وقت (`missing_time`) أو بلا مركبة (`missing_vehicle`) أو بتاريخ غير مقروء (`invalid_datetime`)، وتُسجَّل في `skipped` | `:211-242` |
| 2. التجميع | حسب **المركبة وحدها** (`car_id ?? car_identifier`) وليس حسب المركبة واليوم، حتى تبقى رحلات منتصف الليل مع نظيراتها | `:205-208` |
| 3. تصحيح منتصف الليل (احتياطي) | إذا لم يتوفّر توقيت مطلق وانتهت الرحلة قبل بدايتها، تُضاف 24 ساعة | `:246` |
| 4. الترتيب والتقسيم | الترتيب حسب البداية الفعلية. تُقسم الكتلة في حالتين: فجوة أكبر من الفاصل (`gap_gt_60`)، أو مدة محتملة أكبر من الحد الأقصى (`max_duration_4_5h`) | `:270-372` |
| 5. معرّف الكتلة | `vehicle_id|service_date|blockStart|blockEnd`. و`service_date` هو التاريخ التقويمي الفعلي لبداية الكتلة | `:300-330` تقريبًا |
| 6. دمج الكتل القصيرة | يتكرّر لكل مركبة. يأخذ أقصر كتلة أقصر من الحد الأدنى، ويدمجها مع الجار الأقرب فجوةً بشرط أن تبقى المدة بعد الدمج ≤ الحد الأقصى. ما بقي قصيرًا يُعلَّم `short_warning` | `:375-485` |
| 7. فحوص التغطية | `block_too_long`، `block_gap_too_large`، `block_overlap` (بالـ ms المطلقة، **تُبلّغ ولا تُغيّر شيئًا**)، `duplicate_trip`، `missing_trip` | `:490-600` |

**ملاحظات:**
- ⚠️ **الدمج لا يفحص الفاصل.** الشرط الوحيد عند الدمج هو `c.durAfter > maxBlockMinutes` (`:433`). لذلك قد تحمل كتلة مدموجة فجوة داخلية أكبر من الفاصل الذي أدخله المستخدم، ويُحسب زمن هذه الفجوة ساعات عمل لاحقًا، لأن مدة الكتلة تمتد من أول رحلة إلى آخرها → ISSUE 07-03.
- ⚠️ **أسماء أسباب التقسيم ثابتة.** `SplitReason` تحمل `gap_gt_60` و`max_duration_4_5h` (`:23`) حتى لو أدخل المستخدم فاصلًا أو حدًّا آخر. أثر هذا تجميلي فقط (P3، أُدرج ضمن 07-03).
- ⚠️ **مشكلات التغطية غير مرئية افتراضيًا** (`block_overlap` و`duplicate_trip` و`missing_trip`):
  - `BlockStatusBanner` في `CompanyPlannerPage.tsx:584-603` **يُرجع `null`** عندما يكون `coverage_issues > 0` أو عندما يتجاوز أطول بلوك الحد الأقصى، أي أن الشريط يختفي تمامًا.
  - قائمة المشكلات موجودة فقط في `ResultPanels` (`:605+`، والقائمة في `:662-672`)، وهذه لا تُعرض إلا مع `?debug=1` (`DEBUG_MODE`، `:39`).
  - 🔎 `missing_trip` يُلتقط لاحقًا في المرحلة 4 (`abgeschlossen_not_in_changeset`)، فيمنع التطبيق. أما `block_overlap` على نفس المركبة فلا يمنع شيئًا قبل الـ Final Overlap Pass (§7.6) → ISSUE 07-02.

## 7.5 المرحلة 3: إسناد السائقين للكتل (`assignBlocksPhase3`)

الملف `src/utils/monatsplanungPhase3.ts` (2438 سطرًا). الدالة تبدأ في `:1289`. ترويسة الملف تقول: نقية، بلا أي كتابة في قاعدة البيانات ✅.

### 7.5.1 أسباب الرفض: صلبة وقابلة للتجاوز ✅
`RejectReason` في `:17-25`. التقسيم الصلب/القابل للتجاوز مطابق لما في CLAUDE.md:

| السبب | النوع | الدالة | القاعدة الفعلية |
|---|---|---|---|
| `wrong_weekday` | صلب | `checkWindow` (`:397`) | يوم ISO للكتلة غير موجود في `allowed_weekdays`. **ينطبق على الـ Inhaber أيضًا** |
| `outside_working_time_window` | قابل للتجاوز | `checkWindow` | الكتلة كلها داخل `work_window` (`blockFitsWorkWindow`، `:379-382`، تدعم النافذة الليلية العابرة لمنتصف الليل). `is_full_day_available` يُسقط الفحص |
| `driver_overlap` | صلب | `checkOverlap` (`:483`) | تقاطع بالـ ms المطلقة مع أي كتلة مسندة لنفس السائق |
| `vehicle_switch_buffer_violation` | صلب | `checkVehicleSwitch` (`:508`) | تغيير المركبة مع فجوة أقل من `vehicleSwitchBufferMinutes`، بالـ ms المطلقة |
| `one_vehicle_per_day` | صلب | `checkOneVehiclePerDay` (`:538`) | مركبة ثانية في نفس اليوم. **الـ Inhaber معفى** |
| `note_constraint` | صلب | `checkStructuredNote` (`:621`) ثم `checkNote` (`:555`، legacy) | ملاحظة `exclude_from_plan` مهيكلة، أو نص حرّ قديم يطابق regex في `HARD_NOTE_TOKENS` |
| `daily_max_exceeded` | قابل للتجاوز | `checkDaily` (`:440`) | دقائق يوم `service_date` + مدة الكتلة > `max_daily_hours` (أو 8 احتياطيًا). **الـ Inhaber معفى** |
| `monthly_max_exceeded` | قابل للتجاوز | `checkMonthly` (`:465`) | فقط إن كان `max_monthly_hours` مضبوطًا. **الـ Inhaber معفى** |

🔎 **حساب الساعات في هذا المسار:**
- ساعات اليوم = مجموع `duration_minutes` للكتل، منسوبة إلى `service_date` (يوم البداية)، وتشمل الكتلة كاملة حتى لو عبرت منتصف الليل. لذلك تُحسب الفجوات الداخلية داخل الكتلة وقت عمل.
- ساعات الشهر = المجموع نفسه على الشهر.
- لا توجد في المحرك **فترات راحة (Ruhezeiten)** ولا **استراحات (Pausen)** ولا تمييز **Minijob/Teilzeit/Vollzeit**. القيد الوحيد بين ورديتين هو الـ Vehicle Switch Buffer، وهو ينطبق فقط عند تغيير المركبة.
- الـ Zuschläge لا تدخل في الإسناد إطلاقًا: تقدير الـ Brutto = الساعات × `planning_hourly_rate` (`bruttoEstimator`، `:1337-1341`). أما الـ Zuschläge الفعلية فتُحسب بعد التطبيق في الـ Stundennachweis، وهي موثّقة في الجزء 09.

### 7.5.2 الخوارزمية بالترتيب ✅

```mermaid
flowchart TD
  A[الكتل مرتبة حسب البداية المطلقة<br/>:1325] --> B{لكل كتلة: كل السائقين<br/>كل الفحوص :1356-1366}
  B -- لا مرشّح --> U[unassigned]
  B -- مرشّحون --> S[scoreDriver ثم الأعلى يفوز<br/>:1380-1407]
  U --> R[Repair: Direct ثم Move ثم Swap<br/>attemptRepair :1123، الحلقة :1420-1436]
  R -- فشل --> C[Deckungspass: تخفيف Dienstzeit وTageslimit<br/>:1438-1520]
  C -- فشل --> X[Austausch: المحظور شهريًا يتنازل عن أقصر كتلة للـ Inhaber<br/>:1542-1665]
  X --> P[purgeFinalConflicts<br/>:1178، الاستدعاء :1675]
  S --> P
  P --> V[حساب validation النهائي<br/>:1680-1790]
```

1. **الجشِع (Greedy).** كل كتلة بالترتيب الزمني. لكل سائق تُطبَّق الفحوص الثمانية بالترتيب التالي، وأول فشل يرفضه (`:1356-1366`): window، structured note، legacy note، overlap، one-vehicle-per-day، switch buffer، daily، monthly. بعدها يفوز صاحب أعلى `scoreDriver`. الترتيب مستقر، فعند تساوي الدرجات يفوز من جاء أولًا في المجموعة.
2. **`scoreDriver`** (`:698-798`):
   - **الـ Inhaber:** الهدف = مجموع ساعات كل الكتل × `inhaberSharePercent` ÷ 100 (`:1347`)، والسماحية = max(5 % من المجموع، 10 ساعات) (`:1349`). الدرجة: 600k–1M تحت الهدف، و400k داخل نطاق السماحية، و20k فوقه، و5k إذا كانت الحصة 0 % (أي يُستعمل للتغطية فقط).
   - **الموظف براتب أدنى وأعلى:** تحت الأدنى 600k–1M ناقص عقوبة تجاوز الأعلى (`(projected − maxSal) × 500`). داخل النطاق 10k–5k. فوق الأعلى −1M وأقل.
   - **الموظف بلا نطاق راتب:** احتياط بالساعات على `target_monthly_hours`، وأعلى قيمة 590k.
   - كاسر تعادل صغير هو "تقارب النافذة" (`windowAffinity`).
   - ⚠️ المعامل `planningRunId` يُمرَّر ولا يُستعمل، والدالة `deriveRunSalaryTarget` (`:681-696`) لا يستدعيها أحد → ISSUE 07-04.
3. **سبب الإسناد** المكتوب في `assignment_reason` (`:1387-1396`): يذكر النافذة، و"X h unter Monatsziel" عندما يكون `target_monthly_hours` مضبوطًا، و"Tag X/Yh". ⚠️ أي أن المسار الكلاسيكي ما زال يقرأ `target_monthly_hours` و`max_monthly_hours` (`:780-785`، `:1385-1395`)، بينما يقول تعليق الـ Pool إن المسار الجديد يتجنّبهما عمدًا → ISSUE 07-08.
4. **الإصلاح (Repair)** (`:1420-1436`، والدوال في `:999-1176`): ثلاث استراتيجيات تُجرّب على **نسخة** من الحالة، و`validateClone` يرفض أي محاولة تُدخل مخالفة:
   - **Direct:** فتح خانة لدى سائق.
   - **Move:** نقل الكتل المتعارضة إلى سائق آخر.
   - **Swap:** تبديل ثلاثي.
   - 🔎 يغيّر الإصلاح **السائق** فقط، ولا يغيّر أوقات أي كتلة.
5. **Deckungspass** (`:1438-1520`): للكتل التي بقيت مفتوحة. **يُسقط فحص Dienstzeit (النافذة) وفحص Tageslimit**، ويُبقي يوم العمل والملاحظات والتداخل وفاصل التبديل والحد الشهري والمركبة الواحدة يوميًا. يرتّب الـ Inhaber أولًا، والسبب المكتوب `'Deckungspass (entspannte Dienstzeit)'`.
   - ⚠️ التعليق في `:1439` يقول إنه يخفّف "one-vehicle-per-day" أيضًا، والكود في `:1486` لا يفعل ذلك → جزء من ISSUE 07-05.
   - 🔎 ما يُسند هنا لموظف خارج نافذته أو فوق حده اليومي يظهر لاحقًا في العدّاد كمخالفة صلبة تمنع المرحلة 4، **ما لم تُخفِه ISSUE 07-01**.
6. **Austausch** (`:1542-1665`): لكل كتلة مفتوحة، سائق محظور بحدّه الشهري يتنازل عن إحدى أقصر كتله (8 مانحين على الأكثر لكل سائق، و6 محاولات لكل كتلة) للـ Inhaber، فيصير قادرًا على أخذ الكتلة المفتوحة. كل محاولة تمر عبر `trySimulatedPlan` و`validateClone`.
7. **`purgeFinalConflicts`** (`:1178`، حتى 50 تكرارًا): تمرير أمان. أي كتلة ما زالت تسبب تداخلًا للسائق أو خرقًا لفاصل التبديل تُنزع وتعود "غير مسندة" مع سبب ألماني.
8. **الحساب النهائي للـ validation** (`:1680-1790`):
   - مخالفات **الـ Inhaber** في النافذة والحد اليومي والحد الشهري **لا تُعدّ** في `working_time_window_violations` ولا `daily_max_violations` ولا `monthly_max_violations`، بل تذهب إلى `inhaber_time_warnings` (`:1726-1760`).
   - نفس السلوك في `recomputeValidation` (`:2041`، ومعه `windowViolations++` في `:2083` و`:2095` و`:2099` للموظفين فقط).

### 7.5.3 ISSUE 07-01: إخفاء مخالفات الموظفين بمخالفات الـ Inhaber (P1) ✅ قراءةً، 🔎 أثرًا
- **أين:** في `MonatsplanungAssignmentPreview.tsx:1484-1497` يشتق `blockingValidation` عدّادات مخالفات وقت العمل بطرح عدد تحذيرات الـ Inhaber منها:
  `working_time_window_violations − inhaberDienstzeit`، ثم `daily_max_violations − inhaberTageslimit`، ثم `monthly_max_violations − inhaberMonatslimit`.
- **لماذا هذا خطأ:** المحرك **لم يُدخل** مخالفات الـ Inhaber في هذه العدّادات أصلًا (`monatsplanungPhase3.ts:1726-1744` و`:2075-2110`)، فالطرح يحدث مرتين.
- **النتيجة:** كل تحذير Tageslimit للـ Inhaber، وهو شائع لأن الـ Inhaber معفى من الحد اليومي عند الإسناد، "يمسح" مخالفة يومية حقيقية لموظف. المثال: موظف أسنده الـ Deckungspass فوق 8 ساعات، والـ Inhaber عنده يوم واحد فوق 8 ساعات. العدّاد يصبح 0، والحالة `ok`، ويُفتح زر المرحلة 4 ثم زر "Plan anwenden" (`:2395-2424`).
- **لماذا لا يلتقطه شيء آخر:** المرحلة 4 لا تفحص النوافذ ولا الحدود (§7.8)، والـ RPC لا يتحقّق من شيء (§7.9).
- **ما لم يُفعل:** لم يُشغَّل الكود على بيانات.
- 💡 **التوصية:** إثبات السلوك باختبار وحدة على `blockingValidation` قبل أي تعديل.

## 7.6 الـ Final Overlap Pass (`repairFinalOverlaps` / `applyRepairPass`)

الملف `src/utils/monatsplanungRepairPass.ts` (628 سطرًا). يُستدعى بعد المرحلة 3 مباشرة في `MonatsplanungAssignmentPreview.tsx:746` ✅.

- **منذ `90164b7` (23.10.2026) لم يعد يحرّك أي كتلة في الزمن** (ترويسة الملف `:1-45`، وفيها قاعدة المالك "التخطيط يومي وللسيارة. إسناد السائقين بصير آخر الشهر").
  - **قبل:** كان يحلّ تعارض السائق بتحريك كتلة المركبة زمنيًا، حتى 200 تكرار، وبوسيط سبعة أيام.
  - **الآن:** `detectConflicts` (`:225-249`) يكشف تداخلات السائق (`driver` أو `inhaber`) وتداخلات المركبة (`vehicle`). ثم يختار `chooseCandidate` (`:271-280`) الكتلة التي **تفقد سائقها**: كتلة الـ Inhaber أو كتلة وضعتها مرحلة إصلاح (`isShiftable`)، والأقصر عند التساوي.
  - تعارضان بين إسنادين نظاميين لا يُحلّان، ويُبلَّغ عنهما كـ `unrepairable` (`:362-385`).
  - `applyRepairPass` (`:510`) ينقل كل تحرير إلى النتيجة عبر `unassignBlock` من المرحلة 3، فتُعاد العدّادات.
- **الهوية:** التعارض يُحدَّد بـ `driver_id` وليس بالاسم (`b739f1d`). والوقت محلي.
- **فاصل التبديل:** `vehicleSwitchBufferMinutes` يُقبل ويُسجَّل فقط، ولا يقرّر شيئًا (`:314`).
- 🔎 **حالة BOUNDARY:** الملف ما زال موجودًا، لكنه لم يعد "مسار إعادة إسناد يغيّر الوقت". هو الآن يحرّر سائقين فقط، والنتيجة لا تُكتب إلا عبر الـ Apply.
- ⚠️ يطبع `console.log` و`console.warn` بأسماء السائقين في المتصفح (`:337-345`، `:384`). أثر ذلك على الخصوصية محدود، لأنه في console العميل نفسه (P3، ضمن 07-12).

## 7.7 الحل اليدوي والاستثناءات (Manueller Resolver)

| الدالة | الموضع | ما تفعله ✅ |
|---|---|---|
| `evaluateManualCandidate` | `monatsplanungPhase3.ts:1955` | ترجع `blockingChecks` (نصوص ألمانية تُستعمل كمميّز، ولا تُترجم). **دائمًا صلبة:** يوم العمل، الملاحظات (المهيكلة ثم القديمة، بنفس ترتيب الإسناد الآلي، منذ `af420fc`)، التداخل، فاصل التبديل، مركبة واحدة يوميًا. **قابلة للتجاوز بعلامة:** Dienstzeit (`allowDienstzeit`)، Tageslimit (`allowDaily`)، Monatslimit (`allowMonthly`) |
| `applyManualAssignment` | `:2203` | تعيد استدعاء `evaluateManualCandidate`، ثم تُسند مع `manual_exception.confirmed_by_user = true` ومع `assignment_reason = 'Manuelle Ausnahme: …'` |
| `applyDienstzeitException` | `:2350` | تؤكّد استثناء Dienstzeit لكتلة مسندة |
| `applyLeaveOpen` | `:2272` | `intentionally_open = true`: تُستثنى الكتلة من `unassigned_blocks` (`:2128-2135`). رحلاتها تبقى بإسنادها السابق (الذي جاء مع الاستيراد) ولا تدخل الـ Change Set |
| `undoManualResolution` | `:2287` | تتراجع عن أيٍّ من الثلاث أعلاه |
| `unassignBlock` | `:2391` | البدائية المشتركة مع الـ Repair Pass |

الاستثناءات المؤكَّدة تُحسب في `manual_summary` (`:2193-2199`)، وتنتقل إلى المرحلة 4 ثم إلى جدول `monthly_planning_manual_exceptions` عبر الـ RPC. هذا هو **سجل التدقيق** للأسباب القابلة للتجاوز، كما يشترط CLAUDE.md ✅.

## 7.8 المرحلة 4: مجموعة التغييرات (`buildChangeSet`)

الملف `src/utils/monatsplanungPhase4.ts` (307 أسطر). الدالة تبدأ في `:104`، وتعمل في الذاكرة فقط ولا تستدعي أي RPC ✅.

**ما تبنيه:**
- صف تغيير `ChangeRow` لكل رحلة داخل كتلة مسندة، فيه `changed` إن اختلف السائق الجديد عن الأصلي، وفيه `assignment_source`.
- `assignment_source` يُحدَّد في `classifySource` (`:98`) بإحدى ثلاث قيم: `manual_exception` إذا أكّد المستخدم الكتلة، و`repair` إذا كان فيها `repair_applied` أو `repair_moved`، وإلا `auto`.
- تجميع لكل سائق، وقائمة الاستثناءات اليدوية، وملخّص بالعدّادات.

**فحوص الاتساق** (`Phase4ConsistencyIssue`، `:74-87`). تكفي مشكلة واحدة لتصير `valid = false` (`:297`):

| النوع | المعنى |
|---|---|
| `duplicate_trip_in_changeset` | رحلة ظهرت في كتلتين |
| `canceled_trip_in_changeset` | رحلة ملغاة داخل كتلة مسندة |
| `missing_driver_on_change_row` | صف تغيير بلا سائق |
| `non_selected_driver_on_change_row` | سائق خارج المجموعة المختارة |
| `manual_exception_missing_flag` | استثناء يدوي لا يحمل أيًّا من الأعلام الثلاثة |
| `abgeschlossen_not_in_changeset` | رحلة مكتملة ليست في أي كتلة مسندة أو مفتوحة (`:264-275`) |
| `change_count_mismatch` | عدد الصفوف لا يساوي عدد رحلات الكتل المسندة |

⚠️ **ما لا تفحصه المرحلة 4:** النوافذ والحد اليومي والحد الشهري والتداخل. هذه كلها تعتمد على `blockingValidation` في الشاشة. لذلك لا تشكّل المرحلة 4 خط دفاع ثانيًا أمام ISSUE 07-01.

## 7.9 المرحلة 5: التطبيق، والـ RPCs، وبوابة "Plan anwenden"

### 7.9.1 بوابة الزر في المتصفح ✅
الدالة `evaluateApplyGate` (`MonatsplanungAssignmentPreview.tsx:202-248`) تُستدعى في `:2395-2424`. تمنع التطبيق، بهذا الترتيب، إذا تحقّق أيٌّ مما يلي:
1. الحالة ليست `ok` ولا `ok_manual` (الحالة محسوبة في `:1499-1519` من `blockingValidation`).
2. المرحلة 4 غير مبنية، أو مبنية وغير صالحة.
3. توجد كتل أو رحلات مفتوحة.
4. يوجد عدّاد مخالفة أكبر من صفر.
5. يوجد مانع جودة. هذا يأتي من `planQualitaet` (`:~560-668`)، الذي يعيد فحص **تداخل السائق** و**قِصَر تبديل المركبة** من النوافذ المطلقة للرحلات. تحذير مدد الـ Stundennachweis ليس مانعًا.
6. تعذّر تحميل الملاحظات (`notesLoadFailed`)، وهذا السلوك fail-closed، `:306-356`.
7. توجد مخالفة ملاحظة في القسم E.
8. لا يوجد `importId`.
9. طُبِّقت الخطة في هذه الجلسة.

🔎 **الخلاصة:** التداخل وفاصل التبديل لهما فحص ثانٍ مستقل في `planQualitaet`. أما Dienstzeit والحد اليومي والحد الشهري فليس لها إلا `blockingValidation`، وهو العدّاد المعيب في ISSUE 07-01.

### 7.9.2 `apply_monthly_planning_run(p_payload jsonb)` ✅ (النص من `tests/fixtures/schema.sql:40-230`، أي تفريغ الإنتاج قبل 3.3، ثم تعديلان لاحقان)

الحمولة تُبنى في `handleApply` (`MonatsplanungAssignmentPreview.tsx:822-884`) وتحتوي:
- `import_id`، `month`، `year`، `source_file_name`
- `block_separator_minutes`، `min_block_duration_minutes`، `max_block_duration_minutes`
- `one_vehicle_per_driver_day`، `vehicle_switch_buffer_minutes`
- العدّادات
- `change_rows[]`، وفي كل صف: `trip_id`، `driver_id`، `driver_name`، `assignment_source`، `block_id`، `is_canceled`، أعلام الاستثناء الثلاثة، `exception_reason`
- `manual_exceptions[]`

**تسلسل الدالة:**

| الخطوة | السلوك | المرجع |
|---|---|---|
| الهوية والشركة | `auth.uid()`. منذ `20260917130000` تقرأ الدالة الشركة من `get_active_company_id()` (الشركة المحظورة تُرفض) | التفريغ يقرأ `user_profiles` (`schema.sql:~55`)، والتعديل في `20260917130000_unified_tenant_policies.sql:~900-951`، وفحصه الذاتي في `:1426` |
| صلاحية الصفحة | منذ `20260923130000` تُضاف `IF NOT current_role_permits('documents', true) THEN RAISE … 42501, HINT 'not_authorized'`. أُدرج النص بالـ regex في جسم الدالة من الكتالوج، وهو نفس ما يُفعل في `replace` و`delete_or_archive` و`purge_old` و`reassign` | `20260923130000_permission_coverage.sql:360-412`، والفحص الذاتي 4 في `:574-605` |
| `import_id` مطلوب | — | `schema.sql:~80` |
| حارس "مطبّقة مسبقًا" | يبحث عن خطة بنفس الشركة والاستيراد والشهر والسنة و`applied_at IS NOT NULL`. إن وُجدت يُرجع `already_applied: true` ولا يكتب | `schema.sql:~84-100` |
| إنشاء الخطة | `company_planning_runs` بالحالة `'applied'`، و`max_shift_minutes` = الحد الأقصى للكتلة، و`settings_json`. منذ `20260928110000` صار `settings_json` يحفظ `vehicle_switch_buffer_minutes` و`one_vehicle_per_driver_day` أيضًا | `schema.sql:~105-130`، `20260928110000_planning_run_stores_switch_buffer.sql` |
| حلقة الصفوف | الصف الملغى يُتخطّى. غير ذلك يجري `UPDATE fahrtenbuch_trips` على أعمدة الإسناد وحدها، وعلى `plausibility_status = 'planned_reassignment'` و`confirmed_*`، مع `WHERE id AND company_id AND is_canceled = false` | `schema.sql:140-170` |
| الاستثناءات | `INSERT INTO monthly_planning_manual_exceptions` | `schema.sql:~172-190` |
| الملخّص | `apply_summary_json`، وفيه `updated_trips` و`verify_*`. هذه العدّادات تُحسب وتُعاد **ولا يُتحقَّق منها** داخل الدالة | `schema.sql:~195-230` |

⚠️ **ما لا تفحصه الدالة** 🔎 (قراءة للنص، غير مؤكد ضد قاعدة البيانات الحية):
- **أن `driver_id` من نفس الشركة.** القيد الأجنبي `fahrtenbuch_trips_assigned_driver_id_fkey REFERENCES drivers(id) ON DELETE SET NULL` (`schema.sql:5532`) يقبل سائق أي شركة.
- **أن الرحلة تنتمي إلى `import_id`.** جملة `WHERE` في `:164-166` لا تذكر `import_id`.
- **أيًّا من القيود الصلبة أو القابلة للتجاوز.** الخادم يثق بالمتصفح ثقة كاملة.

بالمقارنة، `reassign_fahrtenbuch_trip` **تفحص** انتماء السائق للشركة → ISSUE 07-06.

### 7.9.3 تكرار التطبيق ونقص قيود قاعدة البيانات (ISSUE 07-09، P1) ✅
- لا يوجد على `company_planning_runs` إلا المفتاح الأساسي (`schema.sql:3725`) والفهرس `idx_planning_runs_company` (`:4762`). **لا يوجد قيد فريد** يضمن "خطة مطبّقة واحدة لكل شركة وشهر".
- الحارس بالـ SELECT في 7.9.2 لا يأخذ قفلًا، فتطبيقان متزامنان ينجحان كلاهما.
- الحارس مفتاحه `import_id`، فاستيرادان للشهر نفسه يعطيان خطتين مطبّقتين.
- `replace` لا يمسح `applied_at` عن الخطة القديمة، فالحارس يرى الخطة القديمة أبدًا.
- الملف `supabase/migrations/20260930100000_monthly_plan.sql:34-60` يوثّق العيوب الأربعة بنفسه، ثم يتجنّبها في جداول المسار B بفهرس فريد جزئي (`monthly_plans_one_confirmed_per_month`، `:299`).
- 🔎 يتعارض هذا مع عبارة CLAUDE.md "One applied run per company/month/year": القاعدة مفروضة في الواجهة فقط.
- إحالة: الجزء 03 (03-01).

### 7.9.4 `replace_monthly_planning_run(p_payload, p_old_run_id)` ✅ (`schema.sql:1630+`، والأصل في `20260612073535`)
- **في الواجهة:** `handleReplace` (`MonatsplanungAssignmentPreview.tsx:886-955`) يشترط أن يكتب المستخدم `ERSETZEN` (`:3279`).
- **في الدالة:** تفحص أن الخطة القديمة موجودة، ومن الشركة نفسها، ولها نفس الاستيراد والشهر والسنة (`schema.sql:~1665-1680`). ثم:
  1. `status = 'replaced'` للخطة القديمة.
  2. فصل رحلاتها عنها بجعل `assignment_planning_run_id = NULL`، **دون** إعادة السائق الأصلي.
  3. إنشاء خطة جديدة بنفس حلقة `apply`.
- 🔎 الرحلة التي كانت في الخطة القديمة وليست في الجديدة (مثل كتلة "تُركت مفتوحة") تحتفظ بسائق الخطة القديمة دون أي `planning_run_id`.

### 7.9.5 `reassign_fahrtenbuch_trip(...)` ✅ (`schema.sql:1350-1425`)
- **ما تفحصه:** المصادقة، والشركة، ووجود الرحلة، وأنها من الشركة نفسها، وقائمة مسموحة لـ `plausibility_status` (`pending`، `ok`، `uncovered`، `overlap`، `planned_reassignment`)، وأن **السائق من الشركة**.
- **ما تكتبه:** `UPDATE` على أعمدة الإسناد، ثم `INSERT INTO fahrtenbuch_assignment_audit`.
- ⚠️ **لا تفحص `is_canceled`.** قاعدة CLAUDE.md ("Trips with `is_canceled = true` must never be reassigned") مفروضة في الواجهة فقط: `blockToTripIds` في `MonatsplanungStundennachweisPreview.tsx:3301-3309` تستبعد الملغاة. لكن من يستدعي PostgREST مباشرة بدور يملك `documents` يستطيع إعادة إسناد رحلة ملغاة → ISSUE 07-10.
- **المستدعون في `src/`:** ملف واحد فقط، هو `MonatsplanungStundennachweisPreview.tsx` (نتيجة `grep -rln`).

### 7.9.6 حدود الكتابة في `fahrtenbuch_trips` ✅
- الـ trigger `protect_fahrtenbuch_immutable_fields` يمنع تعديل الوقت والمركبة والمبالغ وما يُكتب عند الاستيراد. القائمة في `20260922100000:905-935`.
- لا توجد سياسة UPDATE على الجدول، فكل الكتابة تمر عبر الـ RPCs أعلاه.
- النتيجة: المسار A **لا يستطيع** تغيير وقت أي رحلة. يستطيع فقط تغيير **من** نُسبت إليه.

## 7.10 حلقة النقل في Stundennachweis-Preview (Gehaltsausgleich) ✅

الملف `src/components/MonatsplanungStundennachweisPreview.tsx` (4068 سطرًا).

**الخطوات:**
1. تحليل انحراف الراتب يقترح **نقل وردية** من سائق إلى آخر (`TransferSuggestion`).
2. `validateTransfer` (`:2947`) تعيد التحقّق: الملاحظات، والتداخل، والسماحية.
3. `requestApply` (`:3312`) ترفض إذا فشل تحميل الملاحظات.
4. `confirmApply` (`:3330`) تعيد التحقّق مرة أخرى (`:3335`)، ثم تنفّذ **حلقة** `supabase.rpc('reassign_fahrtenbuch_trip', …)` رحلةً رحلة (`:3384-3410`)، مع `p_plausibility_status: 'planned_reassignment'` وسبب ألماني ثابت (نص تدقيق).

**العيوب:**
- ⚠️ **غير ذرّية (ISSUE 07-11، P2).** فشل في منتصف الحلقة يتوقّف ويُبقي ما نُقل، وتعرض الرسالة "X von Y". لا يوجد تراجع. هذا عيب معروف ومسجّل في CLAUDE.md. CLAUDE.md يذكر "~line 3204"، والسطر الفعلي على 2018fe6 هو `:3384`، وهذا انجراف في التوثيق. إحالة: 02-01.
- ⚠️ **علامة `is_stale` تُكتب بلا تحقّق (ضمن ISSUE 07-11).** `markStaleAndReload` (`:3368-3383`) تكتب `planning_finalizations.is_stale = true` بالشكل `void supabase.from(...).update(...)`:
  - لا تقرأ الخطأ، ولا تمر عبر `updateChecked`.
  - إن فشلت الكتابة (شبكة، أو صلاحية تُخفي الصف فيمرّ التحديث على 0 صفوف) **تبقى المستندات القديمة قابلة للتنزيل**، دون أي إشارة إلى أن الرحلات تغيّرت.
  - التعليق نفسه يقول إن الإنتاج فيه 10 finalizations كلها `is_stale = false`.
  - ❓ لم يُتحقَّق من عدد الإنتاج الحالي.
- 🔎 **حالة BOUNDARY:** هذا أحد مسارات "إعادة إسناد رحلات ماضية" الموجودة اليوم. يغيّر السائق فقط ولا يغيّر الوقت. راجع §7.16.

**ما يكتبه أيضًا:**
- `applyAusgleich` يُدرج `planning_run_adjustments` (`:3433`، `:3497`). هذا جدول **تعديل ساعات** في الـ Stundennachweis، ولا يمس الرحلات (قاعدة Ausgleichsstunden، الجزء 09).
- الحذف يمر عبر `deleteChecked` (`:3458`).

## 7.11 بوابة التثبيت `FinalizePlanningModal` (Finalisierung) ✅

الملف `src/components/FinalizePlanningModal.tsx` (1357 سطرًا). يُفتح من `MonatsplanungAppliedRuns.tsx:395`.

**ما يقرؤه:**
- كل رحلات الخطة على صفحات من 1000 صف، بالمرشّح `.eq('assignment_planning_run_id', run.id)` (`:~320-340`).
- فاصل التبديل من `settings_json.vehicle_switch_buffer_minutes` المحفوظ مع الخطة. إن غاب (خطط قبل `20260928110000`) يُستعمل `DEFAULT_CAR_SWITCH_GAP_MINUTES = 30` (`:53`، `:277-286`).

**الفحوص**، وكلها تمنع التثبيت ما لم يُذكر غير ذلك. الحالة النهائية `allOk = results.every(r => r.ok)` (`:~975`)، ولا يوجد أي تجاوز (override):

| المعرّف | الفحص | المرجع |
|---|---|---|
| `runPresent` | الخطة موجودة | `:298` |
| `runStatus` | `status === 'applied'` | `:304` |
| `tripCount` | عدد الرحلات غير الملغاة = `apply_summary_json.updated_trips`. إن غاب الرقم يمر الفحص | `:346` |
| `noDuplicateTrips` | — | `:361` |
| `driverAssigned` / `blockIdPresent` / `timesPresent` | كل رحلة غير ملغاة لها سائق وكتلة ووقتا بداية ونهاية | `:369`، `:377`، `:385` |
| `shiftCompression` | **ملاحظة فقط، `ok: true` دائمًا** (`:447-452`). التعليق `:390-420` يشرح السبب: شرط "أكثر من 3 Schichten" لم يكن قابلًا للوصول أبدًا، و92.5 % من أيام السائقين تُضغط على الـ staging. حدّا المدة (4:30 للـ Schicht و8:30 لليوم) يُطبَّقان لاحقًا في `validateRowDurations`، والصفحة هنا تحذّر فقط | `:390-452` |
| `vehicleSwitchGap` | فجوة بالـ ms المطلقة أقل من الفاصل المحفوظ، مع تخطّي الفجوات السالبة | `:520-554` |
| `driverOverlap` | `resolveActualRideWindow`، وتقاطع بالـ ms | `:560-590` |
| `vehicleOverlap` | — | `:633` |
| `stundennachweisCoverage` | كل رحلة مغطّاة بكتل سائقها، مع سماحية دقيقتين | `:~700-770` |
| `stundennachweisPreview` | الـ Stundennachweis قابل للبناء لكل سائق | `:947` |

🔎 **ملاحظات:**
- CLAUDE.md يذكر فحص "max 3 Schichten per driver per day"، والكود يعرضه **ملاحظة لا تمنع** منذ إصلاح موثّق. هذا انجراف في CLAUDE.md وليس عيبًا في الكود.
- المحرك E3 (أي حساب الساعات والليل في لقطة التثبيت) موثّق في الجزء 09، §3 و§4.

**بعد النجاح:**
1. `INSERT INTO planning_finalizations` مع `is_stale: false` (`:991-999`).
2. تنزيل الـ Fahrtenbuch XLSX بوضع `'original'` (`exportAppliedRunXlsx`).
3. ملفات PDF للـ Stundennachweis لكل سائق (`exportStundennachweisAsPdf`).

**الصلاحية (Stale):** نقل لاحق في الـ Preview (§7.10) يكتب `is_stale = true`. عندها يعرض `MonatsplanungAppliedRuns.tsx:555-610`، `:707-718` شارة "غير محدّث" وزرّ "إعادة التثبيت" (`:591`، `:873`). هذا لا يعمل إلا إذا نجحت الكتابة، وهي غير مضمونة (ISSUE 07-11).

## 7.12 الخطط المطبّقة والتصدير الخام (`MonatsplanungAppliedRuns`) ✅

الملف `src/components/MonatsplanungAppliedRuns.tsx` (905 أسطر).

- **القائمة:** `fetchAppliedRuns` من `utils/monatsplanungXlsxExport.ts:122`. حالة الـ finalization تُقرأ من `planning_finalizations` (`:176-177`).
- **الحذف أو الأرشفة:** RPC `delete_or_archive_monthly_planning_run` (`:260`). تؤرشف بدل أن تحذف عندما تحمل الخطة رحلات، وهي مقيّدة بـ `documents` منذ `20260923130000`.
- **التصدير الخام** (`handleExport`، `:226-238`) بوضعين:
  - **`original`:** النسخة الحرفية من `raw_data_json`، وعمود السائق وحده يتغيّر. يُرفض التصدير إذا ظهرت أعمدة إضافية (`monatsplanungXlsxExport.ts:410`).
  - **`audit`:** يضيف أعمدة.
- **شرط التصدير الخام:** `canExport = validation.ok` (`:663`). **لا يشترط وجود finalization.**
  - 🔎 إذن ملف XLSX بالسائقين المخطَّطين متاح قبل التثبيت، والذي "يمنعه التثبيت" هو المستندات النهائية فقط: ملفات PDF والنسخة النهائية من الـ XLSX. الزر معنون `mp.runs.rawExport`.
  - ❓ لم يُتحقَّق مما إذا كان المالك يعتبر هذا الملف مستندًا. يحتاج قرارًا (§7.20).
- **مكتبة XLSX:** `exportAppliedRunXlsx` يكتب بـ SheetJS (`import * as XLSX from 'xlsx'`، `:13`). هذا يطابق قائمة CLAUDE.md للملفات "التي بقيت على SheetJS عمدًا" (`monatsplanungXlsxExport.ts`)، فهي لا تمر بخدمة openpyxl.

## 7.13 المسار B: `/monatsplan?art=standard` (`MonthlyPlanPage` و`utils/monthlyPlan/`)

### 7.13.1 المدخل ✅
`src/pages/MonthlyPlanEntryPage.tsx` (94 سطرًا) يقرأ `?art=`:
- **بلا قيمة:** بطاقتا الاختيار (`PlanningTypeChooser`).
- **`standard`:** `MonthlyPlanPage`.
- **`schichten`:** `ShiftRecommendationPage`.
- **`simuliert`:** `SimulatedRidesPage` (`:13`، `:48-62`). المحاكي خارج نطاق هذا الجزء، والحدود الخاصة به في BOUNDARY.md.
- مغادرة المسار القياسي تسأل أولًا (`ConfirmDialog`)، لأن الخطة في الذاكرة حتى التأكيد.

### 7.13.2 المحرك: نقي، بلا Supabase (`utils/monthlyPlan/index.ts:1-12`) ✅
التسلسل: `blocks → availability → assign → validate`، و`hoursRange` هو المكان الوحيد الذي يتحوّل فيه الراتب إلى ساعات.

| الوحدة | القاعدة | المرجع |
|---|---|---|
| `blocks.ts` (880 سطرًا) | **معيار تقسيم واحد:** فجوة ≥ `switchMinutes` ⇒ حدّ كتلة، وأقل منها ⇒ الرحلتان في الكتلة نفسها. لا فاصل منفصل، ولا دمج بحد أدنى وأقصى كما في المسار A. الكتلة تخزّن `spanMinutes` (الطول الكلي) و`rideMinutes` (مجموع الرحلات). كل الحساب بالـ ms المطلقة، و`start_at` مفضّل على `trip_date` | ترويسة `:1-48`، `buildBlocks` `:373`، والإعدادان `DEFAULT_MIN_BLOCK_MINUTES = 90` (`:57`) و`DEFAULT_MAX_BLOCK_MINUTES = 360` (`:65`) |
| `hoursRange.ts` (240 سطرًا) | `minHours = planning_min_salary / planning_hourly_rate` و`maxHours = planning_max_salary / planning_hourly_rate`. **`target_monthly_hours` لا يُقرأ أبدًا** (`:9-16`). المعدّل غير الصالح (NULL أو 0 أو سالب) يرجع "مشكلة" مسمّاة ولا يرمي استثناء | `computeHoursRange` `:109` |
| `availability.ts` (335 سطرًا) | ملاحظات `exclude_from_plan` تمنع (قيد صلب)، وملاحظات `must_include_in_plan` **تثبّت** السائق على الكتلة. التعارضات تُسمّى ولا تُحلّ بصمت. يعيد استعمال `noteExclusionIntervals` من `driverNoteValidation.ts`، لأنه النسخة الصحيحة مع التوقيت الصيفي | ترويسة `:1-50`، `buildAvailability` `:162` |
| `assign.ts` (863 سطرًا) | **تسعة قيود صلبة، قائمة مغلقة** (`:4-30`): كتلة لسائق واحد، لا تداخل، سقف ساعات للموظف (الـ Inhaber معفى)، الاستبعاد، التثبيت الإلزامي، لا تغيير للرحلات، لا تقسيم، لا سائق من خارج المجموعة، وإعادة التوليد لا تخفّف شيئًا. يُضاف فحص مشتق هو فاصل التبديل بين مركبتين مختلفتين. **الـ Inhaber احتياط** (`owner_fallback`) وليس حصة 20 %، و`owner_surplus` بهامش 60 دقيقة (`:211`). **لا يوجد Repair Pass** عمدًا (`:46-52`). `searchAssignments` (`:401`) يجرّب بذورًا ويقارن `planQuality`. البذرة تؤثّر في ترتيب الكتل ضمن ±36 ساعة فقط (`:223`) | `assignBlocks` `:661` |
| `validate.ts` (370 سطرًا) | تدقيق مستقل: `block_assigned_twice`، `unknown_block`، `driver_not_in_pool`، `driver_overlap`، `exceeds_hours_cap`، `assigned_inside_exclusion`، `vehicle_switch_gap`، `pin_ignored` | `:37-45`، `validatePlan` `:124` |
| `ownerFreeTime.ts` (137 سطرًا) | نوافذ الـ Inhaber الحرّة للعرض | `:81` |

🔎 **قيود المسار A الغائبة هنا عمدًا:**
- نافذة العمل اليومية (Dienstzeit)
- أيام العمل المسموحة (`allowed_weekdays`)
- الحد اليومي
- مركبة واحدة يوميًا

`grep` في `assign.ts` و`availability.ts` عن `weekday` و`work_window` و`max_daily` لا يجد شيئًا، سوى تعليق في `:218`. التوثيق يقول إن المتطلّب (§7 في وثيقة المتطلبات) يسمّي تسعة قيود فقط. ❓ لم يُتحقَّق من أن وثيقة المتطلبات الأصلية لا تذكر أيام العمل.

### 7.13.3 الصفحة والحفظ ✅
`src/pages/MonthlyPlanPage.tsx` (2229 سطرًا) فيها ثماني خطوات (`STEP_KEYS`، `:184-190`): الاختيار، السائقون، الكتل، التوزيع، إعادة التوليد، المراجعة، الملخّص، المستندات.

**الحفظ:**
- عبر `utils/monthlyPlanPersistence.ts`: `monthly_plan_save` (`:228`) ثم `monthly_plan_confirm` (`:263`).
- كلتا الدالتين `SECURITY DEFINER`، وتعتمدان `get_active_company_id()` و`current_role_permits('documents', true)` (`20260930100000_monthly_plan.sql:998+`، `:1180+`).

**الجداول:**
- `monthly_plans` (`:250`)، `monthly_plan_drivers` (`:309`)، `monthly_plan_blocks` (`:388`)، `monthly_plan_block_trips` (`:445`).
- الفهرس الفريد الجزئي `monthly_plans_one_confirmed_per_month` (`:299`).
- guards في `app_private` (`:499-800`).
- اختبار التزامن: `tests/rls/monthly-plans-two-sessions.sql`.

**القاعدة التي تحكم الشكل كله** (`:10-31`): الخطة **اقتراح، لا سجلّ**. لا يوجد مفتاح أجنبي إلى `fahrtenbuch_trips`، ولا دالة تسمّيه. الفحص الذاتي 9 (`:1579-1594`) يُفشل أي إصدار يخالف ذلك ✅.

**المستندات** (الخطوة 8، `MonthlyPlanDocumentsStep`):
- **الـ Fahrtenbuch المقترح** (`monthlyPlanFahrtenbuchExport.ts`): خلايا حرفية من `raw_data_json`، وعمود Fahrername وحده يختلف.
- **Stundennachweis لكل سائق** (`monthlyPlanStundennachweis.ts`، E6).
- **ملخّص الرواتب للـ Steuerberater** (`monthlyPlanPayrollSummary.ts`، E7).
- كلها تقرأ `StoredMonthlyPlan`، أي الخطة **المؤكَّدة** (`monthlyPlanDocuments.ts`).
- حساب الساعات وZuschläge E6 وE7، وعيب "نظامي سلال" بين E6 وE7: الجزء 09، §3 و§4.

⚠️ **ملاحظة جودة (P3):** تعليقات `utils/monthlyPlan/blocks.ts` (34 سطرًا) وعناوين بعض الاختبارات في `assign.test.ts` تحمل نصًّا مشوّه الترميز (mojibake: `â€”` بدل الشرطة و`آ§` بدل `§`). هذا في التعليقات وأسماء الاختبارات فقط، ولا أثر له وقت التشغيل. آخر تعديل `a19e022` (03.11.2026) → ضمن ISSUE 07-12.

## 7.14 المسار C: توصية الورديات (`?art=schichten`) و`vehicle_day_plans`

### 7.14.1 المحرك (`utils/shiftRecommendation/`) ✅
**المدخلات:**
- رحلات الأشهر المستوردة، **قراءة فقط** عبر `lib/tripAnalysisClient` (`loadImports`، `loadTripRows`، `loadSettings`؛ `ShiftRecommendationPage.tsx:8`، `:109`، `:183`، `:347-349`).
- العطل الرسمية، والمركبات، والإعدادات.

**المحرك:**
- `profile.ts` (273 سطرًا): الإيراد لكل ساعة-مركبة، لكل يوم أسبوع وشريحة زمنية.
- `recommend.ts` (307 أسطر): قيمة الشريحة = (المعدّل المتوقّع − العتبة) × طولها، ولكل يوم-مركبة أفضل مجموعة ورديات (ترويسة `:1-40`).
- **سقفان:**
  - لا مركبات أكثر مما خرج تاريخيًا في الوقت نفسه. الشريحة الممتلئة "جدار" لا يمكن عبوره.
  - لا معدّل بلا عدد أيام كافٍ من الأدلة.
- **الحساب دقيق:** سنتات صحيحة، بلا epsilon.

**`target.ts`** (294 سطرًا، "Type 2"):
- `planForTarget` يبحث ثنائيًا عن أصغر عتبة (بالسنت/ساعة) لا يتجاوز مجموعها الهدف، ويُبقي الخطة التالية صعودًا كبديل (`swapToAlternative`).
- **لا يعدّل أي رقم** ليطابق الهدف.
- `unreachable` يسمّي السبب: `history_ceiling` أو `fleet_size` أو `shift_rules`.

**القيود المطبّقة:**
- يبدأ يوم التشغيل في 04:00.
- الوردية 6 ساعات على الأكثر (`MAX_SHIFT_MINUTES_LIMIT`، والمبرّر الاستراحة في §4 ArbZG).
- الرحلة صفرية الطول أو الأطول من 12 ساعة لا تُحتسب في التعلّم.

**الحدود:**
- `boundary.test.ts` يقرأ مصدر الوحدة كلها (كل ملف `.ts` ليس اختبارًا)، ويفشل في ثلاث حالات: استيراد من خارج قائمة مسموحة (`../money`، `../localDayWindow`، `../tripAnalysis/types`، `../tripAnalysis/intervals`)، أو ساعة نظام أو رقم عشوائي، أو اسم جدول.
- **لا ينتج رحلات، ولا عناوين، ولا أجرة، ولا بقشيشًا، ولا سائقًا** (`recommend.test.ts` يثبّت مفاتيح الوردية).
- التصدير جدول Excel عبر `exportTableToExcel` (خدمة openpyxl)، مع أرقام موسومة كتقدير (`shiftRecommendationScreens.ts:399-430`).

### 7.14.2 الحفظ `vehicle_day_plans` — موجود في قاعدة البيانات، وغير موصول بالواجهة ✅
- **الهجرة:** `20261022140000_vehicle_day_plans.sql`.
- **الجداول:** `vehicle_day_plans` (`:201`) و`vehicle_day_shifts` (`:290`).
- **السياسات:** المستأجر عبر `get_active_company_id()`، والكتابة عبر `current_role_permits('documents', true)` (`:143-146`، `:760-763`).
- **الـ RPCs:** `vehicle_day_plan_save` (`:861`، الصلاحية `:904-913`) و`vehicle_day_plan_confirm` (`:1091`، الصلاحية `:1113-1119`).
- **العميل:** `src/utils/vehicleDayPlanPersistence.ts` (570 سطرًا)، و**لا تستورده أي شاشة**. `grep` لا يجد مستوردًا خارج الملف واختباره، سوى ذكر في تعليق `conflictReviewRecord.ts:10`. يطابق هذا قول CLAUDE.md "No screen calls the client yet" → الحالة: **NOT IMPLEMENTED في الواجهة**.
- **اختبارات الـ RLS kit:** `tests/rls/vehicle-day-plans.sql` (قائمة الأعمدة و14 mutation control) و`tests/rls/vehicle-day-two-sessions.sql` (التزامن عبر dblink).
- **القواعد الهيكلية** (من CLAUDE.md، وكلها مؤكدة بوجود الملفات واختباراتها؛ تفاصيل الفحوص الذاتية لم تُقرأ سطرًا سطرًا):
  - ساعة بدء يوم التشغيل وطول الشريحة وإصدار الخوارزمية أعمدة `NOT NULL` بلا قيمة افتراضية.
  - لا عمود يسمّي سائقًا أو رحلة.
  - `timestamp` بلا منطقة زمنية.
  - فحص التداخل عند التأكيد يُنجز بمرور واحد.
  - قفل `FOR KEY SHARE`.

## 7.15 دورة حياة خطة المسار A من الطرف إلى الطرف ✅ (تجميع لما سبق)

```mermaid
sequenceDiagram
  autonumber
  actor U as المستخدم (دور يملك documents)
  participant CP as CompanyPlannerPage
  participant AP as AssignmentPreview (P1→P3→Repair→P4)
  participant DB as Supabase (RPC + RLS)
  participant AR as MonatsplanungAppliedRuns
  participant FM as FinalizePlanningModal
  participant SP as StundennachweisPreview
  U->>CP: شهر + استيراد + إعدادات
  CP->>DB: SELECT fahrtenbuch_trips (صفحات 1000)
  CP->>AP: كتل المرحلة 1 + المجموعة
  AP->>AP: assignBlocksPhase3 → applyRepairPass → buildChangeSet (في الذاكرة)
  AP->>AP: evaluateApplyGate (blockingValidation + planQualitaet)
  U->>AP: "Plan anwenden"
  AP->>DB: rpc apply_monthly_planning_run(payload)
  DB-->>AP: planning_run_id / already_applied
  alt already_applied
    U->>AP: يكتب ERSETZEN
    AP->>DB: rpc replace_monthly_planning_run
  end
  U->>AR: فتح الخطة المطبّقة
  AR->>FM: Finalisieren
  FM->>DB: SELECT رحلات الخطة (assignment_planning_run_id)
  FM->>FM: 13 فحصًا، allOk
  FM->>DB: INSERT planning_finalizations (is_stale=false)
  FM-->>U: XLSX 'original' + PDF Stundennachweis
  U->>SP: نقل رحلات (Gehaltsausgleich)
  loop لكل رحلة (غير ذرّي)
    SP->>DB: rpc reassign_fahrtenbuch_trip
  end
  SP->>DB: void UPDATE planning_finalizations SET is_stale=true
  AR-->>U: شارة "غير محدّث" + إعادة التثبيت
```

## 7.16 قواعد العمل المطلوبة في BRIEF §7: ماذا يطبّق كل مسار؟

| القاعدة | المسار A (`/company-planner`، new_month) | المسار B (`/monatsplan?art=standard`) | المسار C (`?art=schichten`) |
|---|---|---|---|
| تداخل السائق | صلب (`checkOverlap`)، ويُعاد فحصه في `planQualitaet` وفي Finalize ✅ | صلب (القاعدة 2)، ويُعاد في `validatePlan` ✅ | لا ينطبق (لا سائق) |
| تداخل المركبة | يُبلَّغ في المرحلة 1 ولا يُصلَح، ثم الـ Repair Pass يحرّر السائق، ثم Finalize `vehicleOverlap` يمنع ✅ | الكتل تُبنى من رحلات المركبة نفسها؛ لا فحص مستقل للتداخل الخام ❓ | سقف عدد المركبات لكل شريحة ✅ |
| Fahrzeugwechsel / Vehicle Switching Buffer | صلب، بالـ ms المطلقة، الافتراضي 30 (0–240) ✅. يُحفظ في `settings_json` منذ `20260928110000` | فحص مشتق `vehicle_switch_gap` بين مركبتين مختلفتين ✅ | — |
| مركبة واحدة يوميًا | صلب للموظف، ثابت `true` بلا تحكم (`AssignmentPreview.tsx:278`) ✅ | **غير مطبّق** 🔎 | — |
| Ruhezeiten (فترة الراحة بين ورديتين، §5 ArbZG) | **NOT IMPLEMENTED** (لا أثر في `grep`) ✅ | **NOT IMPLEMENTED** ✅ | **NOT IMPLEMENTED**؛ يوجد فقط "break" بين الورديات في التوصية (`recommend.ts`) |
| Pausen (§4 ArbZG) | **NOT IMPLEMENTED** ✅ | **NOT IMPLEMENTED** ✅ | الوردية ≤ 6 ساعات بالذات حتى لا تحتاج استراحة ✅ |
| Tageslimit | قابل للتجاوز، `max_daily_hours` ثم 8 ساعات، **الـ Inhaber معفى**؛ يُسقطه الـ Deckungspass ✅ | **غير مطبّق** 🔎 | 6 ساعات للوردية، وعدد ورديات يومي محدود |
| Monatslimit | قابل للتجاوز، فقط إن ضُبط `max_monthly_hours` ✅ | سقف الساعات المشتق من `planning_max_salary / planning_hourly_rate` (صلب للموظف) ✅ | — |
| Dienstzeit (نافذة العمل) | قابل للتجاوز (`work_window`، يدعم الليلية) ✅ | **غير مطبّق** 🔎 | يوم التشغيل يبدأ 04:00 |
| أيام العمل المسموحة | صلب، ويشمل الـ Inhaber ✅ | **غير مطبّق** 🔎 | — |
| Inhaber | حصة هدف 20 % (`inhaberSharePercent`)، معفى من اليومي والشهري والمركبة الواحدة؛ مخالفاته تذهب إلى `inhaber_time_warnings` ✅ | احتياط فقط (`owner_fallback`)، و`owner_surplus` بهامش 60 دقيقة ✅ | — |
| Minijob / Teilzeit / Vollzeit | **NOT IMPLEMENTED**: `drivers.employment_type` نص حرّ بلا CHECK، الافتراضي `'employee'` (`20260619005809`)، والقيمة الوحيدة المميَّزة `'company_owner'` ✅ | نفسه؛ `is_owner` يُشتق من `company_owner` (`20260930100000:709`) ✅ | — |
| Arbeitsstunden | مدة الكتلة من أول رحلة لآخرها، منسوبة ليوم البداية، والفجوات الداخلية تُحسب ✅ | `spanMinutes` للسقف، و`rideMinutes` للعرض ✅ | ساعات-مركبة، لا ساعات سائق |
| Zuschläge | لا تدخل في الإسناد؛ تُحسب بعد التطبيق (E2 وE3، الجزء 09) ✅ | لا تدخل؛ E6 وE7 في الجزء 09 ✅ | — |

🔎 **قراءة الجدول:** القواعد القانونية الوحيدة في ArbZG التي يمسّها أيّ محرك تخطيط هي الحد اليومي (A، قابل للتجاوز) وطول الوردية (C). Ruhezeiten وPausen وفئات التوظيف غير موجودة في أيّ مسار. (المحاكي `simulatedRides/` يطبّق §3 و§4 في ثوابته، لكنه خارج نطاق هذا الجزء.)

### 7.16.1 أجوبة مباشرة لأسئلة BRIEF §7
- **كيف تُحسب الساعات؟**
  - **A:** مجموع `duration_minutes` للكتل المسندة. الكتلة تمتد من بداية أول رحلة إلى نهاية آخر رحلة، فالانتظار داخلها يُحسب. اليوم هو `service_date`، أي يوم بداية الكتلة، والشهر مجموع الأيام.
  - **B:** `spanMinutes` على النحو نفسه. الهدف من الراتب: الحد الأدنى للساعات = `planning_min_salary / planning_hourly_rate`، وكذلك الحد الأعلى. `target_monthly_hours` غير مقروء.
  - ساعات المستندات النهائية (الليل والأحد والعطل) موثّقة في الجزء 09.
- **كيف يُختار السائق؟**
  - **A:** جشِع بالترتيب الزمني. كل سائق يمر بثمانية فحوص، ثم `scoreDriver` الذي يفضّل من هو تحت راتبه الأدنى. الـ Inhaber له هدف 20 %. بعدها إصلاح Direct ثم Move ثم Swap، ثم Deckungspass، ثم Austausch.
  - **B:** التثبيتات الإلزامية أولًا، ثم أفضل درجة بين من اجتاز القيود الصلبة. الـ Inhaber لا يأخذ إلا ما لم يأخذه أحد، و`searchAssignments` يقارن بذورًا.
- **ماذا يحدث لرحلات لا يمكن إسنادها؟**
  - **A:** تبقى الكتلة `unassigned`، وتمنع زر التطبيق (§7.9.1، البند 3). المستخدم أمامه خياران: يُسند يدويًا باستثناء مؤكَّد (يُسجَّل في `monthly_planning_manual_exceptions`)، أو يختار "offen lassen". في الحالة الثانية تبقى الرحلات على **سائقها المستورد** ولا تدخل الـ Change Set.
  - **B:** تبقى `UnassignedBlock` مع سببها، ويقرّر شخص. لا إصلاح.

## 7.17 حالة المسارات المذكورة في BOUNDARY.md (لإعادة إسناد رحلات الماضي) ✅

القاعدة المسجّلة (22.09.2026): هذه المسارات **لا تُوسَّع**. التحقّق التالي بـ `grep` على الشجرة الحالية، والملفات غير متغيّرة منذ `2018fe6`:

| المسار | موجود؟ | يكتب في `fahrtenbuch_trips`؟ | الدليل |
|---|---|---|---|
| Monatsplanung المرحلة 3 + Apply | **نعم** | **نعم**: أعمدة الإسناد فقط، عبر `apply_monthly_planning_run` / `replace_monthly_planning_run` | `monatsplanungPhase3.ts` (`assignBlocksPhase3`)؛ `schema.sql:40`، `:1630` |
| `repairFinalOverlaps` | **نعم، بمعنى مختلف**: منذ `90164b7` يحرّر سائقين ولا يحرّك كتلًا في الزمن | لا مباشرة؛ نتيجته تمر عبر Apply | `monatsplanungRepairPass.ts:1-45` |
| حلقة النقل في Stundennachweis-Preview | **نعم** | **نعم**، عبر `reassign_fahrtenbuch_trip`، رحلة برحلة | `MonatsplanungStundennachweisPreview.tsx:3384-3410` |
| `assignRegularDriversToVehicleBlocks` / `assignSurplusBlocksToInhaberWithoutTimeChange` / `shiftOverlappingInhaberBlocks` (المحرك النظيف) | **نعم** | **لا**: الـ Wizard يقرأ الرحلات فقط (`HistoricalWorkingHoursWizard.tsx:314`، `:7030`، `:7244`، كلها `select`)، ونتيجته مستندات | `historicalWorkingHoursCleanEngine.ts:934`، `:1303`، `:1597`. التفاصيل في الجزء 08 |
| نقل الـ Inhaber في Brutto-Gehälter Wizard | **نعم** (`canMoveToOwner`) | **لا**: الوصولات الثلاثة إلى `fahrtenbuch_trips` كلها `select` (`HistoricalReconciliationWizard.tsx:275`، `:299`، `:669`) | `:362`، `:975`. التفاصيل في الجزء 08 |
| `StundennachweisPage.generatePlan` / `generatePlanFromTotals` | **نعم** | **لا**: الملف لا يذكر `fahrtenbuch_trips` إطلاقًا، ويولّد الأوقات (E4 في الجزء 09) | `StundennachweisPage.tsx:733`، `:1155`، والاستدعاء `:3436`، `:3445` |

✅ **كتّاب أعمدة الإسناد في قاعدة البيانات** (`grep` على الهجرات): لا أحد غير `apply` و`replace` و`reassign` (الهجرات `20260605082427` و`20260606235319` و`20260612034932` و`20260612060122` و`20260612073535`). `delete_or_archive` و`purge_old` لا يعدّلان رحلة (`schema.sql:404-470`، `:1262-1320`).

✅ **المساران B وC لا يكتبان رحلة:** الفحص الذاتي 9 في `20260930100000`، و`boundary.test.ts`.

💡 لا توصية بتوسيع أيٍّ من المسارات أعلاه. ما يلي في §7.20 إصلاحات **تضييق** فقط (فحوص إضافية داخل الدوال الموجودة).

## 7.18 مقارنة إصدارات المحرك

| | A: Monatsplanung الكلاسيكية | B: Monatsplan الجديدة | C: توصية الورديات |
|---|---|---|---|
| الملفات | `monatsplanungPhase1/3/4.ts`، `monatsplanungRepairPass.ts`، `MonatsplanungAssignmentPreview.tsx`، `FinalizePlanningModal.tsx`، `MonatsplanungStundennachweisPreview.tsx` | `utils/monthlyPlan/*`، `MonthlyPlanPage.tsx`، `monthlyPlanPersistence.ts`، `monthlyPlan{Documents,DocumentBuilders,FahrtenbuchExport,Stundennachweis,PayrollSummary}.ts` | `utils/shiftRecommendation/*`، `ShiftRecommendationPage.tsx`، `vehicleDayPlanPersistence.ts` |
| نشط؟ | نعم | نعم | نعم (الشاشة)؛ الحفظ غير موصول |
| الوصول من الواجهة | `/company-planner`، ظاهر في الإنتاج | `/monatsplan`، **مخفي من الشريط الجانبي في الإنتاج فقط** (`navVisibility.ts:4-18`، `monthlyPlanInNav`)، والمسار مسجّل وقابل للفتح بالعنوان | `/monatsplan?art=schichten` (نفس الإخفاء) |
| Deprecated؟ | لا تعليم رسمي؛ ترويسات B تسمّيه "the existing engine" | لا | لا |
| ماذا يكتب | أعمدة الإسناد في `fahrtenbuch_trips` + `company_planning_runs` + `monthly_planning_manual_exceptions` + `planning_finalizations` | `monthly_plans` وأبناؤها فقط؛ المستندات مقترحة وموسومة PLANUNG | لا شيء (تصدير Excel فقط) |
| معيار الكتلة | فاصل 60 + دمج قصير (30) + تقسيم طويل (270) | `gap >= switchMinutes` فقط | شرائح زمنية لا كتل |
| الإصلاح | Direct/Move/Swap + Deckungspass + Austausch + Final Overlap Pass | لا إصلاح (عمدًا) | — |
| الراتب → ساعات | `target_monthly_hours` / `max_monthly_hours` + `planning_*_salary` في `scoreDriver` | `hoursRange` وحده؛ `target_monthly_hours` ممنوع | — |
| قفل التطبيق في قاعدة البيانات | **لا** (07-09) | فهرس فريد جزئي + guards | `vehicle_day_plans` بخواص مماثلة، وغير مستعمل |

**التبعيات المشتركة** ✅:
- `driverNoteValidation.ts` (`noteExclusionIntervals`). يستعمله A وB، وهو المصدر الوحيد لنوافذ الملاحظات المصحّح للتوقيت الصيفي (`noteWindowSingleSource.test.ts`).
- `planningQualityChecks.ts` (`resolveActualRideWindow`): A، وFinalize.
- الأنواع `StructuredNote` من `monatsplanungPhase3.ts`: يستوردها B (`availability.ts`).
- `computeLohnartSeconds` من المحرك النظيف: E6 وE7 في B (الجزء 09).
- `MonatsplanungDriverPool`: A.

**خطر الكسر المتبادل** 🔎:
- تغيير في `driverNoteValidation.ts` أو في نوع `StructuredNote` يمسّ A وB معًا.
- تغيير في `computeLohnartSeconds` يمسّ المحرك النظيف وB.
- ما عدا ذلك منفصل: B لا يستورد من Phase1 ولا Phase3 ولا Phase4 أي منطق، و`hoursRange.ts:9-16` يمنع قراءة `target_monthly_hours`.

**أيّها يستعمله العملاء؟**
- في الإنتاج، الشريط الجانبي يعرض A فقط، وB وC بالعنوان المباشر.
- ❓ عدد الخطط في `company_planning_runs` مقابل `monthly_plans` على الإنتاج **غير مقيس**، و«غير مؤكد ضد قاعدة البيانات الحية». الاستعلام المقترح (قراءة فقط، يشغّله المالك): `SELECT count(*) FROM company_planning_runs WHERE applied_at IS NOT NULL;` و`SELECT status, count(*) FROM monthly_plans GROUP BY 1;`.

## 7.19 الاختبارات لكل منطقة ✅ (عدّ `it`/`test` بـ `grep`، دون تشغيل)

| المنطقة | ملفات الاختبار (عدد الحالات) | ما ليس مغطّى |
|---|---|---|
| المرحلة 1 | `monatsplanungPhase1.overlap.test.ts` (14) | الدمج الذي يتجاوز الفاصل (07-03) |
| المرحلة 3 | `monatsplanungPhase3.windows.test.ts` (29)، `monatsplanungPhase3.manualNotes.test.ts` (12) | `scoreDriver`، Deckungspass، Austausch، العدّادات النهائية |
| Final Overlap Pass | `monatsplanungRepairPass.test.ts` (38) | — |
| الشاشة / بوابة التطبيق | `MonatsplanungAssignmentPreview.test.ts` (11؛ `evaluateApplyGate`، `buildStundennachweisRunRef`)، `.manualNotes.test.ts` (3) | **`blockingValidation`** (07-01): لا مرجع له في أي اختبار |
| المرحلة 4 | **لا يوجد** (`buildChangeSet` لا يظهر في أي ملف اختبار) | كل فحوص الاتساق |
| RPCs | RLS kit: `tests/rls/permission-coverage.sql` (القسم 3، رفض الأدوار)، `tenant-state.sql` (القسم 4، رفض حالة الشركة)، `matrix.sql` (خلايا RPC) | منطق الكتابة نفسه: انتماء السائق، `import_id`، التكرار المتزامن، `is_canceled` في reassign |
| FinalizePlanningModal | **لا يوجد اختبار سلوكي**؛ يُستبدل بـ `null` عبر `vi.mock` في `MonatsplanungAssignmentPreview.test.ts:47`، ويُذكر في تعليقات `localDayWindow.test.ts` | الفحوص الثلاثة عشر |
| حلقة النقل | **لا يوجد** (`vi.mock` في `:46`) | عدم الذرية، `is_stale` |
| ملاحظات السائقين | `driverNotesScoping.test.ts` (2)، `noteWindowSingleSource.test.ts`، `noteWindowDst.test.ts` | — |
| المسار B | `monthlyPlan/blocks` (50)، `assign` (42)، `hoursRange` (26)، `availability` (17)، `validate` (12)، `ownerFreeTime` (9)، `monthlyPlanPersistence` (18)، `monthlyPlanScreens` (33)، `monthlyPlanDocuments` (24)، `monthlyPlanDocumentBuilders` (22)، `monthlyPlanFahrtenbuchExport` (58)، `monthlyPlanStundennachweis` (40)، `monthlyPlanPayrollSummary` (25)، `monthlyPlanMessages` (3)، `planningHoursRemoved` (5)، `shiftDayLimits` (9)، `MonthlyPlanEntryPage.back` (2)، `.rtlArrow.render` (4)؛ RLS: `monthly-plan.sql`، `monthly-plans-two-sessions.sql`، `planning-settings.sql` | الصفحة `MonthlyPlanPage.tsx` نفسها (2229 سطرًا) بلا اختبار تصيير |
| المسار C | `shiftRecommendation/recommend` (22)، `target` (18)، `profile` (13)، `boundary` (3)؛ `shiftRecommendationScreens` (28)، `Scenario` (18)، `Reference` (7)؛ `ShiftRecommendationPage.render` (3)؛ `vehicleDayPlanPersistence` (46)؛ RLS: `vehicle-day-plans.sql`، `vehicle-day-two-sessions.sql` | — |

🔎 **النمط:** المساران B وC مختبران بكثافة (قرابة 560 حالة: نحو 400 لـ B ونحو 160 لـ C). أما بوابات المسار A التي **تقرّر ما يُكتب** فبلا اختبار سلوكي: `blockingValidation`، والمرحلة 4، وFinalize، وحلقة النقل. هذا المسار هو الوحيد الظاهر في الإنتاج → ISSUE 07-17.

## 7.20 أنماط الفشل، والقرارات المفتوحة، والتوصيات

### 7.20.1 أنماط الفشل (ماذا ينكسر، وكيف يظهر)

| # | السيناريو | ما يحدث | الحالة |
|---|---|---|---|
| F1 | الـ Inhaber عنده يوم فوق 8 ساعات، وموظف أسنده الـ Deckungspass فوق حدّه اليومي | العدّاد يصبح 0، فيُفتح الزر وتُطبَّق الخطة **بلا** صف استثناء في `monthly_planning_manual_exceptions`. الـ Stundennachweis لاحقًا يُظهر ساعات فوق الحد بلا سجلّ موافقة | 🔎 (07-01) |
| F2 | تبويبان، أو مستخدمان، يضغطان "Plan anwenden" معًا؛ أو استيرادان للشهر نفسه | خطتان مطبّقتان؛ الرحلات تحمل آخر كاتب | 🔎 (07-09) |
| F3 | أرشفة خطة أو استبدالها، ثم تطبيق جديد على الاستيراد نفسه | الحارس لا يصفّي بالحالة (`schema.sql:84-92`، `applied_at IS NOT NULL` فقط)، فيعيد `already_applied` دائمًا ويبقى طريق `replace` وحده | 🔎 |
| F4 | `replace` بخطة جديدة تترك كتلة مفتوحة | رحلاتها تبقى على سائق الخطة القديمة بلا `assignment_planning_run_id`. Finalize يقرأ بالـ run id فلا يراها، فلا تدخل في `tripCount` ولا في مستندات الخطة الجديدة | 🔎 (07-14) |
| F5 | فشل شبكة في منتصف نقل متعدد الرحلات | نقل جزئي بلا تراجع؛ الرسالة "X von Y" | ✅ (07-11، مسجّل في CLAUDE.md) |
| F6 | فشل كتابة `is_stale` بعد النقل | لا خطأ يظهر (`void`)، والتثبيت السابق يبقى "محدّثًا" ومستنداته قابلة للتنزيل وهي لا تطابق الرحلات | 🔎 (07-11) |
| F7 | تعذّر تحميل الملاحظات | البوابة تُغلق (`notes_unavailable`)، fail-closed | ✅ سلوك صحيح |
| F8 | خطة طُبِّقت قبل `20260928110000` بفاصل غير 30 | Finalize يحكم بـ 30 (`:53`، `:277-286`) لأن الإعداد غير محفوظ، فقد يقبل أو يرفض بخلاف ما خُطّط به | 🔎 |
| F9 | تداخل كتلتين على المركبة نفسها من المرحلة 1 | لا يظهر في الشريط (يُرجع `null`)، ويُرى فقط مع `?debug=1`. Finalize `vehicleOverlap` يمنعه في النهاية | ✅ (07-02) |
| F10 | استدعاء PostgREST مباشر بدور يملك `documents` | يستطيع أن يسند رحلة لسائق شركة أخرى عبر `apply` (07-06)، وأن يعيد إسناد رحلة ملغاة عبر `reassign` (07-10). الحالتان مقيّدتان بالشركة النشطة والصفحة | 🔎 «غير مؤكد ضد قاعدة البيانات الحية» |
| F11 | سائق بـ `planning_enabled = false` واسمه في الـ Fahrtenbuch | يدخل الاختيار الافتراضي ويُسند إليه | ✅ (07-07) |
| F12 | المسار B: سائق بمعدّل ساعة NULL أو 0 أو سالب | "مشكلة" مسمّاة (`no_usable_range`)، والسائق لا يُسند إليه شيء بالسقف | ✅ سلوك مقصود |
| F13 | المسار B: تأكيد خطتين للشهر نفسه | الفهرس الفريد الجزئي يرفض الثانية | ✅ |
| F14 | تصدير XLSX الخام من خطة لم تُثبَّت | ملف بالسائقين المخطَّطين متاح قبل فحوص Finalize | ✅ (07-13، قرار) |

### 7.20.2 قرارات مفتوحة للمالك (لم تُحسم في الكود)
1. **هل ملف XLSX الخام قبل التثبيت مستند يحتاج بوابة؟** (07-13).
2. **أي محرك هو المستقبل؟** A ظاهر في الإنتاج. B مخفي منذ 04.10.2026 "حتى يُتّفق عليه" (`navVisibility.ts:4-7`)، وهو مختبر أكثر بكثير، ولا يكتب في الرحلات.
3. **Ruhezeiten وPausen وفئات التوظيف** (07-18): هل يجب أن تدخل التخطيط؟ وإن دخلت، ففي أيّ محرك؟
4. **`vehicle_day_plans`:** هل يُوصَل بشاشة، أم يبقى بنية بلا مستعمل؟ (07-19).
5. **النقل الذرّي:** جعل النقل متعدد الرحلات ذرّيًا يعني كودًا جديدًا على مسار مسجّل "لا يُوسَّع" (BOUNDARY.md). هذا قرار للمالك، وليس إصلاحًا تلقائيًا.

### 7.20.3 توصيات 💡 (كلها **تضييق** داخل ما هو موجود، ولا شيء يوسّع إعادة الإسناد)
- **07-01:** اختبار وحدة على `blockingValidation` يثبت الإخفاء أولًا، ثم إزالة الطرح المكرَّر. لا يُعدَّل المحرك.
- **07-09:** قبل أي قيد، قراءة على الإنتاج يشغّلها المالك: عدد الخطط `applied` لكل `(company_id, month, year)`. بعدها، إن خلت البيانات من تكرار، فهرس فريد جزئي على النمط الذي استعمله `20260930100000:299`، مع قفل استشاري في `apply`.
- **07-06 / 07-10:** فحص انتماء `driver_id` للشركة، وإضافة `import_id` إلى `WHERE` في `apply` و`replace`، ورفض `is_canceled` في `reassign`. كلها رفض إضافي لا يوسّع شيئًا.
- **07-11:** على الأقل، كتابة `is_stale` عبر `updateChecked` (`src/lib/writeOutcome.ts`) مع إظهار الفشل.
- **07-17:** اختبارات سلوكية لـ `buildChangeSet` ولفحوص Finalize قبل لمس أيّ منهما (ترتيب CLAUDE.md: "state the rule you believe you are preserving before editing").

## سجل النطاق لهذا الجزء (Scope Ledger)

**نقطة المرجع:** الشجرة الحالية هي `9ca6e33`، والاستشهادات بحسب `2018fe6`. ملفات هذا الجزء كلها خارج `CHANGED_SINCE_2018fe6.txt`، فلم تتغيّر بين النقطتين، وقُرئت مباشرة. الاستثناء `CLAUDE.md`: ورد عنه سطران فقط (رقم السطر ~3204 و"max 3 Schichten")، وكلاهما في فقرات لم يمسّها التغيير.

**الملفات المفحوصة (≈ 80):**
- ≈ 46 ملف مصدر وهجرة وتثبيت (fixture)، بالقراءة أو بالـ `grep` الموجَّه:
  - صفحات المسار A ومكوّناته: `CompanyPlannerPage`، `MonatsplanungDriverPool`، `MonatsplanungAssignmentPreview`، `FinalizePlanningModal`، `MonatsplanungAppliedRuns`، `MonatsplanungStundennachweisPreview`، `navVisibility`، `App.tsx`.
  - محرّكات المسار A: `monatsplanungPhase1/3/4`، `monatsplanungRepairPass`، `monatsplanungXlsxExport`، `planningQualityChecks`، `driverNoteValidation`.
  - المسار B: `MonthlyPlanEntryPage`، `MonthlyPlanPage`، `utils/monthlyPlan/*` (7 ملفات)، `monthlyPlanPersistence`، و`monthlyPlan{FahrtenbuchExport,Documents,DocumentBuilders,Stundennachweis,PayrollSummary}` (الترويسات فقط).
  - المسار C: `ShiftRecommendationPage`، `shiftRecommendation/{recommend,boundary.test}`، `vehicleDayPlanPersistence` (المستوردون فقط).
  - ملفات خارج النطاق، بالـ `grep` وحده لحالة BOUNDARY: `HistoricalWorkingHoursWizard`، `HistoricalReconciliationWizard`، `historicalWorkingHoursCleanEngine`، `StundennachweisPage`.
  - البيانات والهجرات: `tests/fixtures/schema.sql`، `tests/rls/permission-coverage.sql`، والهجرات `20260917130000`، `20260922100000`، `20260923130000`، `20260928110000`، `20260930100000`، `20261022140000`، `20260619005809`، والخمس التي تكتب أعمدة الإسناد (عبر `grep`).
- 34 ملف اختبار، عُدّت حالاتها.

**الجداول:**
- `fahrtenbuch_trips`، `fahrtenbuch_imports`، `fahrtenbuch_assignment_audit`
- `company_planning_runs`، `monthly_planning_manual_exceptions`، `planning_finalizations`، `planning_run_adjustments`
- `drivers`
- `monthly_plans`، `monthly_plan_drivers`، `monthly_plan_blocks`، `monthly_plan_block_trips`
- `vehicle_day_plans`، `vehicle_day_shifts`
- `trip_analysis_settings` (قراءة)

**الدوال (RPC):**
- `apply_monthly_planning_run`، `replace_monthly_planning_run`، `reassign_fahrtenbuch_trip`
- `delete_or_archive_monthly_planning_run`، `purge_old_monthly_planning_runs`
- `monthly_plan_save`، `monthly_plan_confirm`
- `vehicle_day_plan_save`، `vehicle_day_plan_confirm`

**الوحدات:** المحركات الثلاثة A وB وC، والتبعيات المشتركة (§7.18).

**ISSUE lines:**
```
ISSUE 07-01 | P1 | blockingValidation subtracts the owner's warnings a second time, masking employee Dienstzeit/Tageslimit/Monatslimit violations; neither Phase 4 nor the RPC re-checks them | src/components/MonatsplanungAssignmentPreview.tsx:1484 | verified
ISSUE 07-02 | P2 | Phase-1 coverage problems (block_overlap, duplicate_trip, missing_trip) hidden: the banner returns null, the list renders only with ?debug=1 | src/pages/CompanyPlannerPage.tsx:584 | verified
ISSUE 07-03 | P2 | short-block merge ignores the separator gap, so a merged block's internal wait counts as work; split reasons carry fixed names (gap_gt_60, max_duration_4_5h) | src/utils/monatsplanungPhase1.ts:433 | verified
ISSUE 07-04 | P3 | planningRunId passed but unused; deriveRunSalaryTarget has no caller | src/utils/monatsplanungPhase3.ts:681 | verified
ISSUE 07-05 | P3 | coverage-pass comment says it relaxes one-vehicle-per-day; the code keeps that check | src/utils/monatsplanungPhase3.ts:1439 | verified
ISSUE 07-06 | P2 | apply_monthly_planning_run checks neither that driver_id belongs to the caller's company nor that the trip belongs to import_id | tests/fixtures/schema.sql:164 | inferred
ISSUE 07-07 | P3 | default driver selection by Fahrtenbuch name ignores planning_enabled | src/components/MonatsplanungDriverPool.tsx:245 | verified
ISSUE 07-08 | P3 | classic engine still reads target_monthly_hours/max_monthly_hours for scoring and the stored assignment_reason | src/utils/monatsplanungPhase3.ts:780 | verified
ISSUE 07-09 | P1 | "one applied run per company/month" has no constraint or lock: SELECT guard keyed on import_id, no status filter, no lock | tests/fixtures/schema.sql:84 | verified
ISSUE 07-10 | P2 | reassign_fahrtenbuch_trip does not refuse a canceled trip; the rule is browser-only | tests/fixtures/schema.sql:1350 | verified
ISSUE 07-11 | P2 | multi-trip transfer loops one RPC per trip without rollback; the is_stale write is fire-and-forget (void) | src/components/MonatsplanungStundennachweisPreview.tsx:3384 | verified
ISSUE 07-12 | P3 | hygiene: console logs carry driver names in the repair pass; mojibake in monthlyPlan comments and test titles | src/utils/monatsplanungRepairPass.ts:337 | verified
ISSUE 07-13 | P3 | raw XLSX of an applied run downloadable without finalization (owner decision) | src/components/MonatsplanungAppliedRuns.tsx:663 | verified
ISSUE 07-14 | P2 | replace detaches the old run's trips without restoring the imported driver; trips outside the new plan keep the old driver with no run id and escape finalization | tests/fixtures/schema.sql:1630 | inferred
ISSUE 07-15 | P3 | settings drift: oneVehiclePerDriverDay hard-coded true; stale comment claims apply does not persist the buffer; Phase-1 invalidation effect omits vehicleSwitchBuffer | src/components/MonatsplanungAssignmentPreview.tsx:278 | verified
ISSUE 07-16 | P3 | CLAUDE.md drift: transfer loop cited at ~line 3204 (actual 3384); "max 3 Schichten" listed as a blocking check but is a note (ok: true) | src/components/FinalizePlanningModal.tsx:447 | verified
ISSUE 07-17 | P2 | the path-A gates that decide what is written (blockingValidation, buildChangeSet, the Finalize checks, the transfer loop) have no behavioural test | src/utils/monatsplanungPhase4.ts:104 | verified
ISSUE 07-18 | P2 | Ruhezeiten, Pausen and Minijob/Teilzeit/Vollzeit are modelled by no planning engine; employment_type is free text with no CHECK | supabase/migrations/20260619005809_add_employment_type_to_drivers.sql:1 | verified
ISSUE 07-19 | P3 | vehicle_day_plans persistence (migration, 570-line client, kit files) is wired to no screen | src/utils/vehicleDayPlanPersistence.ts:1 | verified
```

**العدّ:** 19 بندًا: P0 = 0، P1 = 2، P2 = 8، P3 = 9.

**ما لم يمكن فحصه:**
- **التشغيل:** لم يُشغَّل أي كود أو اختبار أو RLS kit، لأن القواعد تمنع ذلك. عدد الحالات أعلاه عدٌّ بـ `grep`، وليس نتيجة تشغيل.
- **قاعدة البيانات الحية:**
  - أجسام الدوال كما هي على الإنتاج. التثبيت (fixture) أقدم من 3.3، وما بعده أُدرج بالـ regex من الكتالوج، فالنص النهائي لم يُقرأ نصًّا.
  - أعداد الخطط في A وB.
  - وجود تكرارات `applied`.
- **قراءة ناقصة:**
  - `MonthlyPlanPage.tsx` (2229 سطرًا) قُرئ بالعيّنات.
  - الفحوص الذاتية لـ `20261022140000` لم تُقرأ سطرًا سطرًا.
  - تفاصيل `scoreDriver` الرقمية قُرئت جزئيًا.
  - شروط `replace` على حالة الخطة القديمة غير محسومة.
- **وثيقة المتطلبات الأصلية** للمسار B (أرقام § التي تستشهد بها الترويسات) ليست في المستودع، ولم تُفحص.
