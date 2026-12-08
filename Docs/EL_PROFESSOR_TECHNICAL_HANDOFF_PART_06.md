# الجزء 06 — التحقيق التقني العميق في نظام Fahrtenbuch (القسم 6 من البريف)
> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخص التنفيذي

1. ✅ **لا يوجد Fahrtenbuch Generator مستقل.** المسار الوحيد الذي يُدخل رحلات إلى `fahrtenbuch_trips` هو استيراد ملف جدولي (`createImport`). Uber وReidey يكتبان `income` فقط. لا يوجد مستورد لـBolt أو لمنصات أخرى، ولا إدخال يدوي لرحلة.
2. ✅ **حفظ المصدر في قاعدة البيانات قوي.** يُحفظ:
   - الملف الأصلي في التخزين، ببصمة SHA-256 على البايتات نفسها؛
   - الصف الخام في `raw_data_json`؛
   - ترتيب الأعمدة ورقم الصف؛
   - 33 عمودًا مجمّدة بمشغّل، ولا سياسة UPDATE.

   ولا يتغير إلا تعيين السائق، عبر ثلاث RPCs.
3. ✅ **الضعف كله في الملفات المصدَّرة.** خمسة كتّاب أحياء ينتجون ملفات بشكل Fahrtenbuch فيها بيانات غير المصدر، وأربعة منها بلا علامة على الصف:
   - معالج Arbeitsstunden يعيد توقيت رحلات حقيقية وينسبها للـInhaber، باسم الملف الأصلي (06-02)؛
   - التصديرات «المصحَّحة» تبدّل عمود السائق (06-03).
4. 🔎 **هذه الملفات يمكن رفعها ثانية** كاستيراد «أصلي» (06-01)، لثلاثة أسباب:
   - كشف صف العناوين يتخطى لافتة PLANUNG؛
   - السائق جزء من مفتاح الرحلة؛
   - الاستبدال يحذف الأصل أولًا.

   المحاكاة وحدها محمية بجدارين: علامة الملف ورفض قاعدة البيانات.
5. ✅ **كل الكود الموسوم «لا يُوسَّع» في قرار 22.09 ما زال موجودًا.** يضاف إليه مسار إعادة التوقيت في معالج Arbeitsstunden. في المقابل:
   - `reassign_fahrtenbuch_trip` يقبل رحلة ملغاة (06-04)؛
   - `apply` و`replace` لا يكتبان تدقيقًا (06-08)؛
   - جدول التصحيحات الموثقة `historical_time_adjustments` بلا كاتب حي (06-18).
6. ✅ **الوثائق تخالف الكود.** المُصدِّر 1:1 واللقطة «مصدر الحقيقة الوحيد» مستوردان وغير مُستدعيين (06-07). Studienmodus يطابق قبل المعايرة، ولا اختبار له (06-09).
7. **السجل:** 27 قضية (P1 = 5، P2 = 11، P3 = 11، ولا P0). لم تُفحص قاعدة البيانات الحية، ولم يُشغَّل أي اختبار.


## تمهيد: النطاق، وأين تقع الحدود

يغطي هذا الجزء القسم السادس من البريف: Fahrtenbuch كما هو في الكود على `staging @ 2018fe6`. ✅ تحققتُ من كل ملف Fahrtenbuch مستشهد به هنا في الشجرة المدققة. لم يتغير أي منها بين `2018fe6` و`9ca6e33` (انظر سجل النطاق).

المجالات التي تُحال ولا تتكرر هنا:

- **محرك Neue Monatsplanung** (Phase 1/3/4/5 والمخطط الشهري الجديد `/monatsplan`): الجزء 07. يُذكر هنا فقط بقدر ما يكتب في `fahrtenbuch_trips` أو يصدّر Fahrtenbuch.
- **وضع الشهر القديم ومعالج Brutto-Gehälter / Steuerberater-Abgleich**: الجزء 08.
- **حساب ساعات العمل ومحركات Stundennachweis**: الجزء 09.
- **تفاصيل كتّاب Excel الداخلية**، أي خدمة openpyxl وSheetJS وExcelJS وترقيع ZIP: الجزء 10.
- **عدم ذرّية حلقة النقل**: ISSUE 02-01 في الجزء 02.

**الحدود المسجلة في المشروع** تُوثَّق هنا كحقائق وقيود، لا كخطة:

- `fahrtenbuch_trips` جدول إلحاق فقط.
- في 22.09.2026 رُفض طلب نقل رحلات ماضية حقيقية إلى الـInhaber أو إعادة توقيتها لتطابق الرواتب.
- في 08.10.2026 رُفض طلب «Type 2»، وهو توليد رحلات معايَرة على إيراد مستهدف. بُني بدلًا منه `utils/shiftRecommendation/`.
- المحاكي يوسم مخرجاته `SIMULIERT`.
- منذ `20261201130000` ترفض قاعدة البيانات أي استيراد محاكى جديد.

هذا الجزء **لا يقترح بناء Generator ولا يصمم واحدًا**.

---

## 6.1 الوظائف الحالية

### 6.1.1 خريطة الوظائف

| # | الوظيفة (من البريف) | الحالة | نقطة الدخول في الواجهة | الدليل الرئيسي |
|---|---|---|---|---|
| 1 | استيراد Fahrtenbuch موجود | IMPLEMENTED | `/fahrtenbuch` ← زر الاستيراد ← `FahrtenbuchImportModal` | `src/components/FahrtenbuchImportModal.tsx:471-495` (القراءة)، `:682-725` (الكتابة)؛ `src/hooks/useFahrtenbuch.ts:327-535` (`createImport`) |
| 2 | قراءة بيانات الرحلات | IMPLEMENTED | كل شاشة تقرأ `fahrtenbuch_trips` | `src/hooks/useFahrtenbuch.ts:254` (`fetchTrips`، صفحات من 1000)؛ جرد القرّاء في `src/utils/simulatedRides/readers.test.ts:30-80` |
| 3 | عرض الرحلات | IMPLEMENTED (قراءة فقط) | `/fahrtenbuch` → `FahrtenbuchTripsView` | `src/pages/FahrtenbuchPage.tsx:65`؛ `src/components/FahrtenbuchTripsView.tsx` (740 سطرًا، لا `insert/update/rpc` فيه) |
| 4 | تعديل الحقول المدعومة | PARTIALLY IMPLEMENTED | لا تعديل حرّ؛ أعمدة `assigned_driver_*` و`assignment_*` فقط عبر RPC من شاشات التخطيط | مشغّل `protect_fahrtenbuch_immutable_fields` (`supabase/migrations/20261027170000_declined_trip_status.sql:156-202`)؛ لا سياسة UPDATE (`20260923130000_permission_coverage.sql:557-561`) |
| 5 | توزيع الرحلات على السائقين | IMPLEMENTED (نقل لاحق للرحلات الماضية، «غير قابل للتوسيع») | Monatsplanung Phase 5، معاينة Stundennachweis (النقل) | `apply_monthly_planning_run` (`20260612073535_add_monatslimit_exception_to_planning.sql:8-200`)؛ `reassign_fahrtenbuch_trip` (`20260606235319_…:10-110`) |
| 6 | توزيع الرحلات على السيارات | NOT IMPLEMENTED ككتابة | `car_id` يُطابَق عند الاستيراد فقط ثم يُجمَّد | `FahrtenbuchImportModal.tsx:602-612` (`buildCarMatches`)؛ `car_id` محمي في المشغّل |
| 7 | اكتشاف البيانات الناقصة | IMPLEMENTED عند الاستيراد | معاينة الاستيراد، ومؤشر `needs_review` | `src/utils/fahrtenbuchImportParser.ts:95-123` (تسعة `review_reasons`)، `:947-1112` (`buildTripRows`) |
| 8 | إعادة بناء المعلومات الناقصة من مصادر موثقة | PARTIALLY IMPLEMENTED (اشتقاق حتمي من الملف نفسه فقط) | تلقائي عند الاستيراد | `deriveTripTimes` (`fahrtenbuchImportParser.ts:697`)، `time_source` = `fallback_trip_date` |
| 9 | فحص صحة بيانات الرحلات | IMPLEMENTED (قراءة وتقرير) | `/fahrtenanalyse` | `src/utils/tripAnalysis/` (المحرك)، `src/utils/returnCheck/` (Rückkehrpflicht) |
| 10 | اكتشاف التعارضات | IMPLEMENTED (قراءة) | Fahrtenanalyse، وفحوص الإنهاء | `src/utils/tripAnalysis/intervals.ts` و`findings.ts`؛ `FinalizePlanningModal.tsx` (الجزء 07) |
| 11 | تصدير Fahrtenbuch | IMPLEMENTED (خمسة كتّاب أحياء، وواحد مستورد غير مُستدعى) | الأزرار في `FahrtenbuchTripsView` وشاشات التخطيط والمعالجَين | انظر §6.4.4 |
| 12 | إنشاء سجلات تشغيلية من بيانات الرحلات الفعلية | PARTIALLY IMPLEMENTED | Stundennachweis والأرشيف وAbrechnung | الجزآن 08 و09؛ لا «سجل تشغيلي» Fahrtenbuch جديد يُبنى من رحلات موثقة |
| 13 | إنشاء بيانات اصطناعية مميزة بوضوح | IMPLEMENTED (+ Studienmodus EXPERIMENTAL) | `/monatsplan?art=simuliert` | `src/utils/simulatedRides/marker.ts:15-123`؛ `20261201130000_simulated_import_refused.sql:61-100` |

### 6.1.2 تفصيل كل وظيفة

**(1) الاستيراد.** ✅ تحققتُ منه في الكود. المسار الوحيد لإدخال رحلات حقيقية هو ملف جدولي يُرفع في `FahrtenbuchImportModal`.

- **القراءة:**
  - `XLSX.read` يقرأ الملف (`:471`)، ثم **الورقة الأولى فقط** (`:474`).
  - `findSimulationMarker` يفحص علامة المحاكاة (`:477-480`)، ويُحسب بصمة SHA-256 للملف.
  - `detectHeaderRow` (`:272-285`) يكتشف صف العناوين: يبحث في أول 20 صفًا عن صف فيه ثلاث كلمات مفتاحية على الأقل، وإلا يأخذ الصف 0.
  - `sheet_to_json` يقرأ بخيار `raw: true` (`:489-495`).
- **الربط:** خطوة ربط الأعمدة تملأ `ColMap` (`fahrtenbuchImportParser.ts:59-72`). يُتذكَّر الربط في `import_column_mappings` (`useFahrtenbuch.ts:618,660`). بعدها تأتي مطابقة السائقين، ويجب تأكيد كل سائق (`canGoNext`، `:546-551`)، ثم مطابقة السيارات.
- **المعاينة:** تعرض العدّادات (`summariseRows`).
- **الكتابة:** `createImport` يكتب بالترتيب:
  1. الملف الأصلي في bucket `fahrtenbuch-files`؛
  2. صف `fahrtenbuch_imports` بحالة `confirmed`؛
  3. الرحلات على دفعات من 200 (`useFahrtenbuch.ts:327-535`).

**(2) القراءة.** ✅ قراءة `fahrtenbuch_trips` مُجرَدة نصيًا في `readers.test.ts:30-80`: كل ملف يذكر الجدول يجب أن يُصنَّف `marks` أو `counts`. الترقيم بـ`.range()` على دفعات من 1000 مقصود (حد PostgREST).

**(3) العرض.** ✅ `FahrtenbuchTripsView` شاشة قراءة.

- تعرض الاستيرادات، وتفلتر بالشهر والسنة، وتعرض الرحلات.
- تُظهر شارة `SimulatedBadge` على المحاكى.
- تحجب التنزيل أثناء التحميل أو عند فشله (`:435-460`).
- زر حذف الاستيراد يظهر فقط لـ`isAdmin || isSuperAdmin` (`:541`).
- لا تحرير لأي خلية.

**(4) التعديل.** ✅ لا يوجد «تحرير رحلة» في الواجهة.

- قاعدة البيانات تجمّد 33 عمودًا (المشغّل في `20261027170000:156-202`)، ولا توجد سياسة UPDATE.
- الأعمدة القابلة للتغيير هي `assigned_driver_id/name` و`plausibility_status` و`assignment_*` و`confirmed_*` و`source_row_index` (انظر ISSUE 06-14).
- لا تتغير إلا عبر RPCs من نوع SECURITY DEFINER.

**(5) التوزيع على السائقين.** ✅ ثلاثة مسارات كتابة، وكلها تعيد نسب رحلات **ماضية** مستوردة. هذا بالضبط ما وسمه قرار 22.09 «غير قابل للتوسيع»:

- `apply_monthly_planning_run`: يكتب سائق الخطة على كل رحلة غير ملغاة في التشغيل.
- `replace_monthly_planning_run`: يؤرشف التشغيل السابق.
- `reassign_fahrtenbuch_trip`: نقل رحلة واحدة، وتستدعيه حلقة النقل في `MonatsplanungStundennachweisPreview.tsx:3385`.

التفاصيل الخوارزمية في الجزء 07.

**(6) التوزيع على السيارات.** ✅ لا مسار يغيّر سيارة رحلة. `car_id` و`car_identifier` محميان. المطابقة عند الاستيراد بـ`includes()` وتُؤكَّد تلقائيًا (ISSUE 06-12).

**(7) اكتشاف الناقص.** ✅ لكل صف `needs_review` و`review_reasons`، والأسباب تسعة بترتيب قانوني مثبت بـCHECK (`20261023170000:140-150`):

- `missing_trip_date`؛
- `missing_start` و`unreadable_start`؛
- `missing_end` و`unreadable_end`؛
- `end_before_start`؛
- `missing_driver`؛
- `unknown_status`؛
- `unreadable_order_transmission`.

الصف بلا تاريخ لا يُخزَّن، بل يُحتجز (`heldBackNoDate`)، لأن `trip_date` من نوع NOT NULL.

**(8) إعادة البناء.** 🔎 ما يُسمى «إعادة بناء» في وقت الاستيراد هو **اشتقاق** من الملف نفسه فقط:

- `start_at` و`end_at` من بداية ونهاية مؤرَّخة في Europe/Berlin؛
- `time_source` يبيّن المصدر؛
- لا تخمين: الساعة المفقودة بسبب التوقيت الصيفي تُعدّ غير مقروءة.

لا يوجد مسار يملأ حقلًا ناقصًا من مصدر خارجي موثق، مثل Uber API أو Reidey. «إعادة البناء» التاريخية في المعالجَين (الجزآن 08 و09) لا تكتب في `fahrtenbuch_trips` إطلاقًا؛ تنتج ملفات مصدَّرة.

**(9 و10) الفحص والتعارضات.** ✅ Fahrtenanalyse تقرأ وتُبلغ ولا تكتب في الرحلات.

- `src/lib/tripAnalysisClient.ts:51-200` يقرأ الاستيراد والرحلات، ولا يكتب إلا في `trip_analysis_settings` و`driver_month_budget`.
- `src/utils/tripAnalysis/boundary.test.ts:1-5,144-146` يثبت أن المحرك لا يغيّر أي رحلة ولا يصل إلى دوال النقل.
- تبويب Rückkehrpflicht (`src/utils/returnCheck/`) يقرأ أربعة حقول من `raw_data_json` بقواعد المستورد نفسها (`parse.ts:6-55`). لا يسمّي شيئًا «Verstoß»؛ كل تسمية «zu prüfen» أو «nicht belegt» (CLAUDE.md، ويثبته اختبار العرض).

**(11) التصدير.** انظر §6.4.4.

**(12) السجلات التشغيلية.** 🔎 لا يوجد في الكود «Fahrtenbuch تشغيلي» يُبنى من رحلات موثقة متعددة المصادر. ما يوجد:

- **وثائق مشتقة:** Stundennachweis وGehaltsquittung وAbrechnung (الأجزاء 08 و09).
- **إعادة تصدير** للملف الأصلي مع تبديل عمود السائق.

**(13) البيانات الاصطناعية.** ✅ المحاكي «Fahrten simulieren» يولّد شهرًا تقويميًا من رحلات `SIMULIERT`:

- العلامة ثلاث إشارات: اسم الورقة، وعمود `Kennzeichnung`، وصف إشعار (`marker.ts:15-22,77-78`).
- المستورد يرفض الملف (`FahrtenbuchImportModal.tsx:477-480`).
- منذ `20261201130000` ترفض قاعدة البيانات `is_simulated = true` لأي دور API.
- «Studienmodus» (02.12.2026) يعاير الأجرة إلى Umsatz مستهدف: EXPERIMENTAL وبلا اختبار (§6.4.5).

---

## 6.2 مصادر البيانات

### 6.2.1 ملخص المصادر

| المصدر | يكتب في `fahrtenbuch_trips`؟ | الحالة | الدليل |
|---|---|---|---|
| ملف XLSX (تصدير Uber Fahrtenbuch أساسًا) | نعم: المصدر **الوحيد** للرحلات الحقيقية | IMPLEMENTED | `FahrtenbuchImportModal.tsx:826` (`accept=".xlsx,.xls,.csv"`)، `:471-495` |
| ملف XLS / CSV | نعم، عبر المسار نفسه، لكنه يُخزَّن باسم `.xlsx` ونوع XLSX | PARTIALLY IMPLEMENTED | `useFahrtenbuch.ts:364,377-381` (ISSUE 06-16) |
| سجلات قاعدة البيانات (`fahrtenbuch_trips`) | — | مخزن، لا مصدر خارجي | §6.3 |
| Uber عبر Reidey (السحب الصباحي، زر الأرباح، إعادة بناء التاريخ) | **لا**: يكتب `income` فقط | IMPLEMENTED (خارج Fahrtenbuch) | لا ملف تحت `supabase/functions` يذكر `fahrtenbuch_trips` أو `fahrtenbuch_imports` (✅ `grep` فارغ)؛ الجزء 16 |
| Reidey (السائقون، Belege، الملاحظات) | لا | خارج Fahrtenbuch | الجزء 16 |
| Bolt / FreeNow / منصات أخرى | لا يوجد أي مستورد | NOT IMPLEMENTED | ✅ لا تطابق لـ`bolt` أو `freenow` كمنصة في `src` و`supabase/functions` (التطابق الوحيد متغير `inhaberFreeNow` في `HistoricalWorkingHoursWizard.tsx:3671`) |
| إدخال يدوي لرحلة | لا يوجد | NOT IMPLEMENTED | لا INSERT إلى `fahrtenbuch_trips` خارج `createImport` (✅ `useFahrtenbuch.ts` وحده؛ وفي الهجرات INSERT واحد فقط، داخل فحص ذاتي في `20261201130000:171`) |
| نتائج التخطيط | لا رحلات جديدة؛ تعيد كتابة أعمدة التعيين فقط | IMPLEMENTED (Phase 5) | `20260612073535:8-200`؛ المخطط الجديد لا يكتب رحلات (فحصه الذاتي 9 في `20260930100000:1579-1594`) |
| المحاكي | لا منذ `20261201130000` (قاعدة البيانات ترفض)؛ يُنزّل ملفات فقط | IMPLEMENTED | `20261201130000:61-100` |
| التوصية بالورديات (`shiftRecommendation`) | لا، ولا تنتج رحلات | IMPLEMENTED | `src/utils/shiftRecommendation/boundary.test.ts` (CLAUDE.md) |

### 6.2.2 ملف XLSX / XLS / CSV: المخطط والتحقق

**المخطط المتوقع.** ✅ لا مخطط ثابت. تُربط الأعمدة بالاسم في `ColMap` (`fahrtenbuchImportParser.ts:59-72`) بأحد عشر حقلًا نظاميًا:

- `trip_date`؛
- `start_time` و`end_time`؛
- `driver_name`؛
- `car_identifier`؛
- `price_amount` و`tip_amount`؛
- `payment_method`؛
- `route_start` و`route_end`؛
- `description`.

إضافة إلى ذلك:

- عمود الحالة يُكتشف خارج `ColMap` (`STATUS_COL_CANDIDATES`، `FahrtenbuchImportModal.tsx:116-119`).
- عمود «Uhrzeit der Auftragsuebermittlung» يُكتشف بالاسم (`findOrderTransmissionColumn`، `fahrtenbuchImportParser.ts:742`).
- القائمة المرجعية لأعمدة Uber الثمانية عشر هي `FAHRTENBUCH_ORIGINAL_COLUMNS` (`src/utils/fahrtenbuchExport.ts:67`).

**الحقول الإلزامية.** ✅ في الواجهة `REQUIRED_COLS` = `trip_date` و`start_time` و`end_time` و`driver_name` (`FahrtenbuchImportModal.tsx:63`). لا يمكن التقدم دون ربطها، ولا دون تأكيد كل سائق (`:546-551`).

لكن على مستوى الصف الإلزامي الوحيد فعليًا هو **التاريخ**: صف بلا «Datum der Fahrt» ولا بداية مؤرَّخة يُحتجز (`heldBackNoDate` في `buildTripRows`، `:947-1112`). أما البداية أو النهاية أو السائق الناقصة فتُخزَّن مع `needs_review = true` وسبب.

**الحقول الاختيارية.** ✅

- السيارة والسعر والإكرامية وطريقة الدفع والمسار والوصف.
- عمود الحالة: إذا غاب يظهر إشعار `imp.notice.noStatusColumn` (`:1269`).
- عمود وقت الإرسال.

**قواعد التحقق.** ✅

1. **صف العناوين:** يُكتشف بـ`detectHeaderRow` (`:272-285`)، أي أول صف بين الصفوف 0–20 يحوي ثلاث كلمات على الأقل من `HEADER_KEYWORDS` (`:109-112`).
2. **التواريخ والأوقات:**
   - `parseDate` (`:169`) و`parseTime` (`:241`)؛
   - `classifyTimestampCell` (`:536`) و`wallTimeToInstant` (`:630`) في `Europe/Berlin`؛
   - الساعة غير الموجودة أو المكررة بسبب التوقيت الصيفي = `unparsed` أو `ambiguous`، لا تخمين.
3. **المبالغ:** `parseMoney` (`:320-351`) تقبل الفاصلة الألمانية والنقطة الإنجليزية. **أي نص غير قابل للقراءة يصبح `0` بصمت** (`:349-350`، ISSUE 06-15).
4. **الحالة:** `mapTripStatus` تحوّل الكلمة:
   - «abgeschlossen» → `completed`؛
   - ثماني كلمات إلغاء → `cancelled`؛
   - «abgelehnt» أو «declined» → `declined`؛
   - أي شيء آخر → `unknown`، ويُضاف سبب `unknown_status`.
5. **الدفع:**
   - `cash_amount` = السعر إذا احتوت طريقة الدفع «bar» أو «cash» أو كانت «b»؛
   - وإلا `online_amount` = السعر؛
   - وكلاهما 0 لرحلة «بلا رحلة» (ملغاة أو مرفوضة) (`:1011-1014,1078-1085`).
   - `action_amount` دائمًا 0 عند الاستيراد.
6. **المكررات:**
   - (أ) الملف نفسه مرة واحدة لكل شركة: `fahrtenbuch_imports.file_sha256`، مع فحص مسبق (`useFahrtenbuch.ts:286,348-352`) وقيد UNIQUE (`20260922100000:821-826`).
   - (ب) الرحلة نفسها مرة واحدة لكل شركة: `source_row_key` (فهرس فريد جزئي `20260922100000:817`؛ `applySourceRowKeys` يُسقط تكرار الملف نفسه `:1118-1136`؛ `withoutStoredKeys` يُسقط المخزَّن مسبقًا `:1139-1145`). المفتاح مشروح في §6.3.3.
7. **العلامة الاصطناعية:** `findSimulationMarker` يرفض الملف (`FahrtenbuchImportModal.tsx:477-480`). قاعدة البيانات هي الجدار الثاني.

**القيود.** ✅ ما لم يُذكر أنه مستنتج فهو متحقق منه.

- تُقرأ **الورقة الأولى فقط** (`:474`).
- لا يوجد دمج لعدة ملفات في استيراد واحد. كل ملف استيراد مستقل لشهر وسنة يختارهما المستخدم.
- شهر وسنة الاستيراد **يدخلهما المستخدم**، ولا يُشتقان من التواريخ. التحذير الوحيد يظهر عند وجود استيراد آخر للشهر نفسه (`:666-680`).
- مطابقة السائق بالاسم المُطبَّع (`normaliseDriverName` `:746`، `matchDriverName` `:852`)، مع تأكيد بشري إلزامي.
- مطابقة السيارة بـ`includes()` نصي، **وتُعلَّم مؤكدة دائمًا** (`:602-612`، ISSUE 06-12).
- `declined_fee_cents` لا يُمرَّر من الواجهة إلى المحلّل (`:628-635`)، فتبقى رسوم الطلب المرفوض فارغة دائمًا (ISSUE 06-17).
- سجلات `console.log` غير محروسة بـ`DEV` تطبع أسماء الأوراق والعناوين (`:473,484,490,499,503,523`). الأسماء فقط، لا قيم الصفوف (ISSUE 06-20).

**حفظ المصدر الأصلي.** ✅ هذه أقوى نقاط التصميم:

- (أ) **الملف الأصلي** يُرفع إلى `fahrtenbuch-files/<company>/<ts>_<name>` قبل كتابة أي صف، والاستيراد ممنوع بدون بايتات الملف (`useFahrtenbuch.ts:340-343,377-381`). يُحفظ `storage_path`.
- (ب) **كل صف** يُحفظ حرفيًا في `raw_data_json` (`buildTripRows`).
- (ج) **ترتيب الأعمدة الأصلي** واسم الورقة يُحفظان في `source_columns_json` و`source_sheet_name`.
- (د) **رقم الصف الأصلي** في `source_row_index` = `rowIdx + 1`.
- (هـ) **بصمة الملف** في `file_sha256`.

ما ينقص:

- الامتداد ونوع المحتوى يُفرضان `.xlsx` حتى لملف CSV (ISSUE 06-16).
- لا يُحفظ **رقم صف العناوين المكتشف** ولا عدد الصفوف المحتجزة على الاستيراد. 🔎 لا عمود لهما في `fahrtenbuch_imports` (`tests/fixtures/schema.sql:2847-2862`).

**البيانات الناقصة أو غير الصحيحة.** ✅ تُخزَّن وتُعلَّم ولا تُسقط، إلا الصف بلا تاريخ فيُحتجز ويُعدّ. المبلغ غير المقروء هو الاستثناء: يصبح 0 بلا سبب مراجعة (لا يوجد `unreadable_price` بين الأسباب التسعة).

### 6.2.3 Uber وReidey: لماذا ليسا مصدرين للـFahrtenbuch

✅ السحب الصباحي (`income_uber_day_sync`) وزر الأرباح وإعادة بناء التاريخ لا تكتب إلا في `income`، وفي جداول التشغيل والتاريخ تحت `app_private`. Reidey يكتب روابط السائقين والإيصالات والملاحظات.

ما يرسله Uber عبر Reidey **أرقام يومية لكل سائق**: `fare` و`promotion` و`tips` و`cash`، ولا رحلات. لذلك لا يمكن توليد Fahrtenbuch منه، ولا مقارنته رحلةً برحلة. 🔎 مستنتج من شكل الحمولة في `_shared/uber-pull-core.ts` كما وصفه CLAUDE.md. تفاصيل هذا المسار في الجزء 16. ❓ لم أفتح ملفات `supabase/functions/_shared/uber-*` في هذا الجزء.

المقارنة الوحيدة بين الرحلات وUber موجودة **داخل المحاكي**: ورقة «Differenz Umsatz - Fahrpreise» تعرض الفرق ولا تسدّه (CLAUDE.md؛ ✅ `reconcileMonth` في `src/utils/simulatedRides/fullMonth.ts:749`).

---

## 6.3 بنية Fahrtenbuch

المصدر: dump الإنتاج `--schema-only` (`tests/fixtures/schema.sql:2823-2914`) مضافًا إليه الهجرات اللاحقة. «غير مؤكد ضد قاعدة البيانات الحية» يسري على كل عمود أضافته هجرة بعد تاريخ الـdump.

### 6.3.1 `fahrtenbuch_imports`: رأس الاستيراد

| العمود | النوع | قيود ومعنى | المصدر |
|---|---|---|---|
| `id` | uuid PK | — | `schema.sql:2848` |
| `company_id` | uuid NOT NULL | المستأجر | `:2849` |
| `month` / `year` | smallint NOT NULL | 1–12 / 2000–2100، **يدخلهما المستخدم** | `:2850-2851` |
| `file_name` | text NOT NULL | اسم الملف كما رُفع | `:2852` |
| `imported_by` | uuid NOT NULL | FK RESTRICT؛ سياسة INSERT تشترط `= auth.uid()` | `:2853`؛ `20260923130000:195-260` |
| `imported_at` | timestamptz | — | `:2854` |
| `status` | text، الافتراضي `pending` | `pending/confirmed/archived`؛ `createImport` يكتب `confirmed` | `:2855` |
| `row_count` | integer | — | `:2856` |
| `notes` | text | — | `:2857` |
| `source_columns_json` | jsonb | ترتيب العناوين الأصلي | `:2858` |
| `source_sheet_name` | text | اسم الورقة الأصلي | `:2859` |
| `storage_path` | text | مسار الملف الأصلي في `fahrtenbuch-files` | `:2860` |
| `file_sha256` | text | hex من 64 حرفًا، UNIQUE (company_id, file_sha256)؛ مشغّل `keep_file_sha256` يحميه | `20260922100000:170-171,821-848` |
| `is_simulated` | boolean | مشغّل `keep_simulated`؛ رفض `true` من أدوار API منذ `20261201130000` | `20261020110000:90-93,107-154`؛ `20261201130000:61-100` |

### 6.3.2 `fahrtenbuch_trips`: صف الرحلة

| العمود | النوع | قابل للتغيير؟ | المعنى ومن يكتبه |
|---|---|---|---|
| `id` | uuid | لا | **Trip ID** داخلي. لا يحمل الملف مُعرّفًا للرحلة؛ أقرب مُعرّف مصدري هو `source_row_key` |
| `company_id`، `import_id` | uuid NOT NULL | لا | `import_id` FK بـCASCADE: حذف الاستيراد يحذف رحلاته |
| `trip_date` | date NOT NULL | لا | «Datum der Fahrt» كما في الملف، **ولا تساوي بالضرورة يوم بداية الرحلة**: Uber يسبقها بيوم لرحلة تبدأ بُعيد منتصف الليل (`fahrtenbuchImportParser.ts:1-48`) |
| `start_time`، `end_time` | time، nullable | لا | وقت الساعة **دون تاريخ** |
| `start_at`، `end_at` | timestamptz | لا | اللحظة الحقيقية، **الحقل الصحيح لأي منطق جديد** |
| `time_zone` | text | لا | `Europe/Berlin` |
| `time_source` | text CHECK | لا | `source_start_end` / `fallback_trip_date` / `missing` / `unparsed` / `ambiguous`؛ قيد `times_consistent` يربطه بـ`start_at/end_at` (`20260922100000:782-792`) |
| `duration_minutes` | integer ≥0 | لا | من اللحظتين مقطوعة إلى الدقيقة، وإلا من HH:MM مع الالتفاف عبر منتصف الليل (`rideDurationMinutes` `:401-415`) |
| `original_driver_id`، `original_driver_name` | uuid / text NOT NULL | لا | **Driver ID / Fahrername** الأصليان من الملف بعد تأكيد المطابقة |
| `assigned_driver_id`، `assigned_driver_name` | uuid / text NOT NULL | **نعم** (RPC) | السائق «المعيَّن»: يساوي الأصلي عند الاستيراد، وتعيد كتابته Phase 5 أو النقل |
| `car_id`، `car_identifier` | uuid / text | لا | **Vehicle ID / Kennzeichen**؛ `car_id` يُطابَق مرة واحدة عند الاستيراد |
| `route_start`، `route_end` | text | لا | **Pickup Location / Destination** كنص حر |
| `description` | text | لا | نوع المركبة أو الوصف |
| `price_amount` | numeric(10,2) | لا | **Fare** (للملغاة: رسوم الإلغاء إن وُجدت) |
| `tip_amount` | numeric(10,2) | لا | **Tips** |
| `cash_amount`، `online_amount` | numeric(10,2) | لا | مشتقان من **Payment Method** (`:1011-1014,1078-1085`)؛ طريقة الدفع نفسها لا عمود لها، وتبقى في `raw_data_json` فقط |
| `action_amount` | numeric(10,2) | لا | دائمًا 0 عند الاستيراد |
| `raw_data_json` | jsonb NOT NULL | لا | **Original Raw Data**: الصف كما قُرئ بـ`raw: true`. ترتيب المفاتيح لا يُعتمد عليه |
| `source_status` | text | لا | كلمة الحالة الأصلية |
| `trip_status` | text CHECK | لا | `completed/cancelled/unknown/declined`؛ `(trip_status='cancelled') = is_canceled` (`20261027170000:85-91`) |
| `is_canceled` | boolean | لا | **Cancelled Trips** |
| `declined_fee_cents` | integer | لا | رسوم طلب مرفوض. **لا يكتبه أي مسار من الواجهة** (ISSUE 06-17) |
| `needs_review`، `review_reasons` | boolean / text[] CHECK | لا | انظر §6.1 (7) |
| `currency`، `currency_source` | text | لا | `EUR` / `assumed` دائمًا |
| `source_row_index` | integer | **نعم** (غير محمي) | **Source Row Index** = `rowIdx + 1` في الورقة المقروءة بعد صف العناوين |
| `source_row_key`، `source_row_key_basis` | text CHECK | لا | بصمة الرحلة (§6.3.3) |
| `plausibility_status` | text، الافتراضي `pending` | نعم | `pending/ok/uncovered/overlap/canceled/planned_reassignment` |
| `assignment_reason`، `assignment_note`، `confirmed_by`، `confirmed_at` | text / uuid / timestamptz | نعم | يكتبها `reassign_fahrtenbuch_trip` |
| `assignment_source`، `assignment_block_id`، `assignment_planning_run_id`، `assignment_applied_at`، `assignment_applied_by` | text / text / uuid / timestamptz / uuid | نعم | يكتبها `apply_monthly_planning_run` |
| `is_simulated` | boolean | لا | يُلزَم مساويًا لقيمة استيراده (`refuse_double_count`، `20261020110000:165-200`) |
| `created_at`، `updated_at` | timestamptz | — | — |

**الحقول التي لا عمود لها** ✅ (لم أخترع أعمدة):

- **Distance**: «Kilometer» تبقى في `raw_data_json` فقط.
- **Payment Method** كنص.
- **End Date**: تُشتق من `end_at`.
- وقت إرسال الطلب.
- موقع المركبة عند الإرسال.

الحقول الثلاثة الأخيرة تقرؤها Fahrtenanalyse وRückkehrpflicht من `raw_data_json` بالاسم (`returnCheck/parse.ts:6-55`).

### 6.3.3 مفتاح الصف (`source_row_key`)

✅ `sourceRowKeyMaterial` (`fahrtenbuchImportParser.ts:772-791`):

- `'v1' + 'order' + وقت الإرسال + السائق المُطبَّع + اللوحة المُطبَّعة` إن وُجد وقت الإرسال؛
- وإلا `'v1' + 'start' + نص البداية + السائق + اللوحة`؛
- وإلا `null` (رحلة ملغاة بلا وقت إرسال)، فلا يحميها إلا بصمة الملف.

**اسم السائق جزء من المفتاح.** نتيجة ذلك: نسخة من الملف نفسه بُدّل فيها عمود السائق تُعدّ الرحلات ذوات السائق المُبدَّل **رحلات جديدة**. انظر ISSUE 06-01.

### 6.3.4 الأنواع الداخلية (TypeScript)

| النوع | الملف:السطر | الغرض |
|---|---|---|
| `FahrtenbuchImport` | `src/hooks/useFahrtenbuch.ts:43-62` | صف الاستيراد |
| `TripImportFacts` | `useFahrtenbuch.ts:69-88` | حقائق الاستيراد المضافة في `20260922100000` |
| `FahrtenbuchTrip` | `useFahrtenbuch.ts:93-131` | صف الرحلة كما تقرؤه الشاشات (35 حقلًا) |
| `TripInsertRow` | `useFahrtenbuch.ts:133-161` | ما يُكتب عند الاستيراد |
| `ColMap`، `RawRow`، `CellValue` | `fahrtenbuchImportParser.ts:55-72` | ربط الأعمدة والصف الخام |
| `TripStatus`، `TimeSource`، `ReviewReason` | `fahrtenbuchImportParser.ts:81-123` | المجالات المغلقة (`TRIP_STATUSES` في `:82` يستثني `declined`) |
| `SourceRowKeyInput`، `BuildContext`، `BuiltRow`، `ImportSummary` | `fahrtenbuchImportParser.ts:754,897,914,1147` | بناء الصفوف والمعاينة |
| `AnalysisTrip`، `TripStatus` (بلا `declined`)، `TripTimeSource` | `src/utils/tripAnalysis/types.ts:43-90` | محرك Fahrtenanalyse |
| `CheckRide`، `OrderCheck`، `RideAnomaly`، `ReturnCheckResult` | `src/utils/returnCheck/types.ts:68-179` | Rückkehrpflicht |
| `RealTripRow`، `RealTrip` | `src/utils/simulatedRides/realTrips.ts:28-100` | قراءة المحاكي للرحلات الحقيقية (`is_simulated = false`) |
| `AppliedRunSummary`، `ExportMode`، `ExportValidation` | `src/utils/monatsplanungXlsxExport.ts:22-60` | تصدير التشغيل المطبَّق |
| `PlannedFahrtenbuchRow`، `PlannedFahrtenbuchSheet`… | `src/utils/monthlyPlanFahrtenbuchExport.ts:122-271` | مقترح PLANUNG |
| `FinalExportedRow`، `FahrtenbuchExportResult` | `src/utils/historicalWorkingHoursFahrtenbuchExport.ts:51-366` | مُصدِّر 1:1 غير المُستدعى (§6.4.4) |

🔎 `tripAnalysis/adapter.ts:192-199` يقرأ `trip_status` ويقبل ثلاث قيم فقط. الطلب المرفوض (`declined`، الكلمة «abgelehnt») يقع إلى `unknown` في Fahrtenanalyse (ISSUE 06-21).

### 6.3.5 هل تختلف الأعمدة بين الاستيراد والتخزين والتصدير؟

✅ نعم، في ثلاث طبقات:

1. **الاستيراد** يقرأ أي عناوين ويربط أحد عشر حقلًا. كل الأعمدة الأخرى تُحفظ في `raw_data_json`.
2. **التخزين** يحمل ثلاثة أنواع من الأعمدة:
   - أعمدة نظامية مُطبَّعة، وهي نحو 45 عمودًا (✅ عُدّت من الـdump مضافًا إليها الهجرات؛ 🔎 العدد تقريبي)؛
   - الصف الخام؛
   - ترتيب العناوين الأصلي.
3. **التصدير «الأصلي»** (`exportFahrtenbuch` و`exportAppliedRunXlsx('original')`):
   - يعيد **العناوين الأصلية بالترتيب نفسه**، وقيم الخلايا من `raw_data_json`؛
   - مع استبدال عمود السائق وحده بـ`assigned || original` (`fahrtenbuchExport.ts:374-383`).

   لا يُصدَّر أي عمود نظامي آخر: لا `start_at`، ولا `review_reasons`، ولا `source_row_key`.

   **الاستثناءات:**
   - وضع `audit` يضيف ورقة `Planung_Audit` (`monatsplanungXlsxExport.ts:434-438`).
   - `exportFahrtenbuchAudit` يضيف «Zusammenfassung» و«Änderungen» (`fahrtenbuchExport.ts:448-582`).
   - مُصدِّر معالج Arbeitsstunden **يعيد كتابة خلايا الوقت أيضًا** (§6.4.4).

---

## 6.4 التطبيقات الموجودة لتوليد أو إعادة بناء أو تصدير Fahrtenbuch

### 6.4.1 خريطة التدفق

```mermaid
flowchart LR
  subgraph SRC[المصادر]
    X[ملف XLSX/XLS/CSV<br/>تصدير Uber Fahrtenbuch]
    U[Uber عبر Reidey<br/>أرقام يومية فقط]
  end
  X -->|FahrtenbuchImportModal + parser| I[(fahrtenbuch_imports<br/>+ الملف الأصلي في storage)]
  I --> T[(fahrtenbuch_trips<br/>إلحاق فقط)]
  U -->|income_uber_day_sync| INC[(income)]
  T -->|قراءة| A[Fahrtenanalyse / Rückkehrpflicht<br/>قراءة وتقرير]
  T -->|قراءة| P1[Monatsplanung Phase 1/3/4]
  P1 -->|Phase 5: apply / replace RPC| T
  T -->|reassign_fahrtenbuch_trip حلقة| T
  T -->|قراءة| NMP[المخطط الشهري الجديد /monatsplan<br/>لا يكتب رحلات]
  T -->|قراءة| SR[shiftRecommendation<br/>ورديات بلا رحلات]
  T -->|قراءة| BW[معالج Brutto-Gehälter<br/>نقل للـInhaber في الذاكرة]
  T -->|قراءة| HW[معالج Arbeitsstunden<br/>إزاحة ورديات الـInhaber]
  T -->|is_simulated=false| SIM[المحاكي: شهر تقويمي<br/>SIMULIERT]
  INC -->|umsatz للمطابقة والحصة| SIM
  T --> E1[exportFahrtenbuch<br/>original / corrected]
  T --> E2[exportAppliedRunXlsx<br/>original / audit]
  NMP --> E3[PLANUNG proposal]
  BW --> E4[Historischer_Abgleich_Fahrtenbuch]
  HW --> E5[handleExportFahrtenbuch<br/>يعيد التوقيت باسم الملف الأصلي]
  SIM --> E6[تقرير SIMULIERT ورقة واحدة]
  E1 & E2 & E3 & E4 & E5 -.->|يمكن رفعه ثانية: ISSUE 06-01| X
  E6 -.->|مرفوض: findSimulationMarker + DB| X
```

✅ كل سهم كتابة في المخطط متحقق منه:

- **إلى `fahrtenbuch_trips`:**
  - `createImport`؛
  - `apply_monthly_planning_run` و`replace_monthly_planning_run`؛
  - `reassign_fahrtenbuch_trip`.
- **ما يكتبه المعالجان:** لا يكتبان رحلات. يقرآن `fahrtenbuch_trips` فقط:
  - `HistoricalReconciliationWizard.tsx:275,299,669`؛
  - `HistoricalWorkingHoursWizard.tsx:314,7030,7244`.

  ويكتبان في `historical_*` و`historical_wh_saved_plans`:
  - `HistoricalReconciliationWizard.tsx:719-847`؛
  - `HistoricalWorkingHoursWizard.tsx:7079-7337`.
- **الأسهم المنقطة:** 🔎 مستنتجة من منطق المستورد، ولم تُجرَّب.

### 6.4.2 جدول التطبيقات

| # | التطبيق | المسار:الدالة | المدخلات → المخرجات | الخوارزمية والقواعد | يكتب رحلات؟ | الوصول من الواجهة | الحالة |
|---|---|---|---|---|---|---|---|
| 1 | المستورد | `FahrtenbuchImportModal.tsx` + `fahrtenbuchImportParser.ts:947` (`buildTripRows`) + `useFahrtenbuch.ts:327` (`createImport`) | ملف + ربط + مطابقات → استيراد + رحلات | §6.2.2 | **نعم (إدراج)** | `/fahrtenbuch` | IMPLEMENTED |
| 2 | Phase 1 | `monatsplanungPhase1.ts:191` `buildPhase1VehicleBlocks` | رحلات → كتل مركبة (فجوة ≤60 د) | في الذاكرة | لا | `/dokumente` → Monatsplanung | IMPLEMENTED (الجزء 07) |
| 3 | Phase 3 | `monatsplanungPhase3.ts:1289` `assignBlocksPhase3` | كتل + سائقون → تعيين | Greedy + إصلاح؛ قيود صلبة وقابلة للتجاوز | لا (في الذاكرة) | كما سبق | IMPLEMENTED، «لا يُوسَّع» |
| 4 | Phase 4 | `monatsplanungPhase4.ts:104` `buildChangeSet` | تعيين → مجموعة تغييرات | فحص اتساق | لا | كما سبق | IMPLEMENTED |
| 5 | إصلاح التداخل | `monatsplanungRepairPass.ts:318` `repairFinalOverlaps` | تعيين → تعيين | تحريك كتل | لا (في الذاكرة) | معاينة التعيين | IMPLEMENTED، «لا يُوسَّع» |
| 6 | Phase 5 | `MonatsplanungAssignmentPreview.tsx:869` (apply) و`:933` (replace) | مجموعة تغييرات → RPC | `apply_monthly_planning_run` يتخطى الملغاة؛ **لا يكتب `fahrtenbuch_assignment_audit`** | **نعم (`assigned_driver_*`)** | كما سبق | IMPLEMENTED، «لا يُوسَّع» |
| 7 | النقل | `MonatsplanungStundennachweisPreview.tsx:3385` → `reassign_fahrtenbuch_trip` | رحلات مختارة → إعادة نسب | حلقة RPC لكل رحلة، **غير ذرّية**؛ RPC بلا حارس `is_canceled` | **نعم** + صف تدقيق | معاينة Stundennachweis | IMPLEMENTED، «لا يُوسَّع» |
| 8 | المخطط الشهري الجديد | `src/utils/monthlyPlan/` + `/monatsplan?art=standard` | رحلات ماضية → خطة مستقبلية | الجزء 07 | لا (فحصه الذاتي 9) | `/monatsplan` | IMPLEMENTED |
| 9 | التوصية بالورديات | `shiftRecommendation/recommend.ts:181` `recommendShifts`، `target.ts:199` `planForTarget` | أشهر مستوردة → ورديات (مركبة، يوم، من–إلى) | معدل الإيراد للساعة لكل خانة؛ بحث ثنائي عن العتبة للهدف | لا، ولا رحلات (`boundary.test.ts`) | `/monatsplan?art=schichten` | IMPLEMENTED |
| 10 | المحاكي | `simulatedRides/fullMonth.ts:535` `generateFullMonth`، `calendarRun.ts:93` `calendarMonthInput`، `monthWorkbook.ts:737` `buildMonthReport` | سائقون + رحلات حقيقية + Uber umsatz + تعرفة → شهر رحلات SIMULIERT + تقارير | §6.4.5 | لا (DB ترفض منذ `20261201130000`) | `/monatsplan?art=simuliert` | IMPLEMENTED |
| 11 | Studienmodus | `simulatedRides/studyMode.ts:49` `calibrateTariffToTarget`، `:109` `applyCalibratedTariff` | شهر محاكى + Umsatz مستهدف → أجرة مُعايَرة | معامل `target / pass1` على كل أجرة | لا | المحاكي، للمدير ولجلسة الدعم | EXPERIMENTAL، بلا اختبار |
| 12 | Fahrtenanalyse | `tripAnalysis/analyze.ts:371` `analyzeTrips`، `returnCheck/check.ts:184` `runReturnCheck` | رحلات → نتائج وتقارير | فترات مطلقة، كتل، تداخل، ميزانية ساعات | لا (`boundary.test.ts`) | `/fahrtenanalyse` | IMPLEMENTED |
| 13 | معالج Brutto-Gehälter | `HistoricalReconciliationWizard.tsx` (`canMoveToOwner` `:362,975`؛ التصدير `:1216-1222,1300-1305`) | رحلات + Brutto → كتل ونقل للـInhaber **في الذاكرة** → ملف | `shiftBlockEngine.ts` (فجوة 90 د) | لا | `CompanyPlannerPage` (historical_reconciliation) | IMPLEMENTED، «لا يُوسَّع» (الجزء 08) |
| 14 | معالج Arbeitsstunden | `HistoricalWorkingHoursWizard.tsx`: `runInhaberFreeWindowSearch` `:2611`، `handleExportFahrtenbuch` `:4071-4330`، `reExportFahrtenbuchFromSavedPlan` `:6371` | رحلات + أهداف ساعات → إزاحة ورديات الـInhaber → **نسخة من الملف الأصلي معاد توقيتها** | ترقيع خلايا SheetJS | لا (ملف فقط) | `CompanyPlannerPage` (hist_working_hours) | IMPLEMENTED، «لا يُوسَّع» (الجزء 09) |
| 15 | محرك الكتل النظيف | `historicalWorkingHoursCleanEngine.ts`: `:536` و`:934` و`:1303` و`:1597` و`:2026` | رحلات → كتل وتعيين ولقطة | الجزء 09 | لا | مستورد في المعالج 14 | `buildFinalBlockAssignmentSnapshot` **غير مُستدعى** (ISSUE 06-07) |
| 16 | المُصدِّر 1:1 | `historicalWorkingHoursFahrtenbuchExport.ts` (1629 سطرًا) `exportHistoricalWorkingHoursFahrtenbuch` | لقطة → ترقيع ZIP للسائق والوقت، `_bearbeitet` | `selfCheck` `:1420-1430` | لا | **مستورد غير مُستدعى** | LEGACY / dead code |
| 17 | المحرك على مستوى الصف | `historicalRowLevelEngine.ts` `runHistoricalArbeitsstundenRowLevelEngine` | — | — | لا | **مستورد غير مُستدعى** | LEGACY / dead code |
| 18 | `StundennachweisPage.generatePlan` | `StundennachweisPage.tsx:733` (+ `generatePlanFromTotals` `:1155`؛ المستدعون `:3436,3445,3465,3467`) | راتب مستهدف + أجر بالساعة + ملاحظات → صفوف Stundennachweis | PRNG حتمي (`prng`، `:727-731`) يوزع ساعات على الأيام | لا، **ولا يقرأ رحلات** | `/stundennachweis` | IMPLEMENTED، «لا يُوسَّع» (الجزء 09) |

### 6.4.3 أجوبة صريحة

**هل يوجد Fahrtenbuch Generator مستقل؟**
✅ **لا.** لا توجد في `src/` ولا في `supabase/` دالة أو شاشة أو RPC تنتج Fahrtenbuch، أي قائمة رحلات بعناوين وأوقات وأجور، من غير رحلات مستوردة، ثم تقدّمه سجلًا تشغيليًا.

- مسار الإدراج الوحيد في `fahrtenbuch_trips` هو `createImport` من ملف مرفوع.
- المحاكي هو المكان الوحيد الذي **يولّد رحلات**، وهو موسوم `SIMULIERT` في ثلاثة مواضع، ومرفوض عند الاستيراد في الواجهة وفي قاعدة البيانات.

**هل توجد أجزاء جزئية منه؟**
✅ نعم، بمعنى أن وظائف قائمة **تنتج ملفات بشكل Fahrtenbuch وفيها بيانات غير التي في المصدر**:

- (أ) مُصدِّر معالج Arbeitsstunden يعيد توقيت رحلات حقيقية وينسبها للـInhaber.
- (ب) التصديرات «المصحَّحة» تبدّل عمود السائق.
- (ج) PLANUNG ينتج مقترحًا بشكل Fahrtenbuch لشهر لم يقع.
- (د) المحاكي يولّد رحلات كاملة.

الثلاثة الأولى لا تحمل وسمًا على مستوى الصف (§6.6).

**ما الذي يمكن إعادة استخدامه؟** 🔎 من منظور التحقق والأصالة فقط، لا من منظور التوليد:

- قواعد قراءة الوقت: `classifyTimestampCell`، `wallTimeToInstant`، `deriveTripTimes`، `rideDurationMinutes`.
- بصمتا الملف والصف.
- `findSimulationMarker` و`writeMarkedWorkbook`.
- فحوص `exportFahrtenbuch` الحاجبة، ومقارنة العناوين الصارمة في `prepareExport`.
- `findOrderTransmissionColumn`.
- محرك Fahrtenanalyse وحدوده.

**ما هو legacy؟** ✅

- المُصدِّر 1:1 (`historicalWorkingHoursFahrtenbuchExport.ts`).
- المحرك على مستوى الصف.
- `buildFinalBlockAssignmentSnapshot`.

الثلاثة مستوردة في المعالج ولا تُستدعى. نداء التصدير غائب حتى في خط الأساس `059bbf7` (08.09.2026). إضافة إلى ذلك:

- `validateExportDriverNotes`: لا مستدعي له خارج الاختبارات.
- كود الأسابيع في المحاكي: مقصود للاختبارات فقط (CLAUDE.md).

**الفرق بين الأدوار الأربعة**

| الدور | يقرأ | ينتج | علاقته بالسجل |
|---|---|---|---|
| **Generator** | — | — | **غير موجود** |
| **Planner** (Phase 1–5، المخطط الجديد، shiftRecommendation) | رحلات مستوردة | تعيين سائقين (Phase 5 يكتبه على رحلات ماضية)، أو خطة مستقبلية، أو ورديات | Phase 5 يعدّل أعمدة التعيين في السجل؛ الباقي لا يمسّه |
| **Reconstruction** (معالج Brutto، معالج Arbeitsstunden) | رحلات مستوردة + أرقام Steuerberater | ملفات Fahrtenbuch بسائق أو توقيت معدَّل، وStundennachweise | لا يكتب في السجل؛ الملف الناتج لا يحمل وسم إعادة بناء على الصف |
| **Exporter** (§6.4.4) | رحلات + `raw_data_json` + `source_columns_json` | XLSX | يعيد إنتاج الأصل مع تبديل عمود السائق |

### 6.4.4 الكتّاب (المصدّرات)

| # | الكاتب | المسار | اسم الملف | ما يغيّره عن الأصل | وسم على مستوى الصف | المستدعون |
|---|---|---|---|---|---|---|
| E1 | `exportFahrtenbuch` | `fahrtenbuchExport.ts:310-411` | `importFileName` (اسم الرفع الأصلي) أو `Fahrtenbuch_YYYY-MM.xlsx` (`:408-409`) | عمود السائق ← `assigned ‖ original` لكل صف (`:376-379`)؛ إشعار SIMULIERT إن لزم (`:389-401`) | **لا** | `FahrtenbuchTripsView.tsx:442-458`؛ معالج Brutto |
| E1b | `exportFahrtenbuchAudit` | `fahrtenbuchExport.ts:448-582` | — | ورقتا «Zusammenfassung» و«Änderungen» | نعم (ورقة منفصلة) | — |
| E2 | `exportAppliedRunXlsx` | `monatsplanungXlsxExport.ts:389-445` | `run.file_name` أو `fahrtenbuch_YYYY_MM.xlsx` | `original`: السائق للمكتملة؛ `audit`: + ورقة `Planung_Audit` | **لا** في `original` | `FinalizePlanningModal.tsx:1028`؛ `MonatsplanungStundennachweisPreview.tsx:1876`؛ `MonatsplanungAppliedRuns.tsx:230` |
| E3 | PLANUNG | `monthlyPlanFahrtenbuchExport.ts:816` (`downloadMonthlyPlanFahrtenbuch`)، `:837-862` | يحمل `_PLANUNG_` | صف لافتة `PLANUNG / VORSCHAU — kein Arbeitszeitnachweis` (`:128`) + ورقة ثانية | اللافتة فقط (صف 0) | `/monatsplan` |
| E4 | معالج Brutto | `HistoricalReconciliationWizard.tsx:1216-1222,1300-1305` (عبر E1) | `Historischer_Abgleich_Fahrtenbuch_<Monat>_<Jahr>.xlsx` | السائق من `tripAssignments` في الذاكرة (نقل للـInhaber) | **لا** | المعالج |
| E5 | معالج Arbeitsstunden | `HistoricalWorkingHoursWizard.tsx:4071-4330`؛ `:6371-6561` | **`originalFileName`** أو `fahrtenbuch_neu_YYYY-MM.xlsx` (`:4282,4327`) | لكل رحلة مُزاحة: Fahrername، البداية، النهاية، التاريخ، Auftragseingang، Auftragsübermittlung، geplante Abholzeit (`:4239-4254`)؛ + `noteReassignments` | **لا** | المعالج (الحي والمحفوظ) |
| E6 | المحاكي | `simulatedRides/monthWorkbook.ts:737` (`buildMonthReport`) + `marker.ts:66-69` | يحمل SIMULIERT | رحلات مولّدة بالكامل | **نعم** (عمود `Kennzeichnung` = SIMULIERT في كل صف) | المحاكي |
| E7 | المُصدِّر 1:1 | `historicalWorkingHoursFahrtenbuchExport.ts` | `_bearbeitet` (`:1172-1176`) | السائق، والوقت إن تغيّر | — | **لا أحد** |

✅ الحارس الوحيد في E5 هو أن الأجرة والكيلومترات لم تتغير (`:4262`). لا يحرس التوقيت؛ تغييره هو الغرض.

✅ كل كتّاب Fahrtenbuch يكتبون عبر SheetJS (`XLSX.writeFile` أو `writeMarkedWorkbook`)، لا عبر خدمة openpyxl. ينسجم هذا مع قائمة الاستثناءات في CLAUDE.md. التفاصيل في الجزء 10.

### 6.4.5 المحاكي وStudienmodus بإيجاز

التفاصيل في الجزء 07؛ هنا ما يمسّ Fahrtenbuch.

- **مدخلاته:**
  - `realTripsLoader`: رحلات حقيقية بشرط `is_simulated = false`، وتُحمل كما هي بوسم `IMPORTIERT`؛
  - Uber `umsatz` من `income`؛
  - إعدادات السائقين؛
  - التعرفة المقيسة.
- **مخرجاته:** ملفات فقط. لا يكتب رحلات ولا استيرادًا.
- **Studienmodus.** ✅ يعمل `reconcileMonth` (`fullMonth.ts:749`) و`countRevenue` (`:757`) **قبل** `applyCalibratedTariff` (`:761-762`). هذه تعدّل الأجور في مكانها (`studyMode.ts:109-118`). 🔎 لذلك:
  - المطابقة مع Uber تحمل أرقام ما قبل المعايرة؛
  - الأجور في الملف تحمل أرقام ما بعدها.
- `calibrateTariffToTarget` ترمي خطأ عند غياب أي رحلة مكتملة (`studyMode.ts:49-73`).
- ✅ لا اختبار لـ`studyMode.ts`: لا ملف `studyMode.test.ts` في المجلد، ولا اختبار في `src/` يفعّل الوضع. الملفان اللذان يذكرانه (`calendarRun.test.ts:9,44` و`src/lib/simulationSettingsClient.test.ts:23-79`) يمرّران `enabled: false` فقط.
- **توثيق مقابل كود:**
  - رأس `20261202140000` يقول «STUDY MODE» و«only admins»؛
  - الكود يكتب `STUDIENMODUS` (`marker.ts:22`) ويقبل جلسة دعم (`SimulatedRidesPage.tsx:128`)؛
  - وCLAUDE.md يقول «STUDY MODE».

  التفاصيل في ISSUE 06-09.

### 6.4.6 الحدود المسجلة: ما الذي ما زال موجودًا

| الكود الموسوم «لا يُوسَّع» (22.09.2026) | موجود؟ | الدليل |
|---|---|---|
| Monatsplanung Phase 3 + apply | ✅ نعم | `monatsplanungPhase3.ts:1289`؛ `MonatsplanungAssignmentPreview.tsx:869,933` |
| `assignRegularDriversToVehicleBlocks` | ✅ نعم | `historicalWorkingHoursCleanEngine.ts:934` |
| `assignSurplusBlocksToInhaberWithoutTimeChange` | ✅ نعم | `:1303` |
| `shiftOverlappingInhaberBlocks` | ✅ نعم | `:1597` |
| `repairFinalOverlaps` | ✅ نعم | `monatsplanungRepairPass.ts:318` |
| حلقة النقل في معاينة Stundennachweis | ✅ نعم | `MonatsplanungStundennachweisPreview.tsx:3385` |
| نقل الـInhaber في معالج Brutto | ✅ نعم | `HistoricalReconciliationWizard.tsx:362,975` |
| `StundennachweisPage.generatePlan` | ✅ نعم | `StundennachweisPage.tsx:733` |
| **إضافة لم تُذكر في القائمة:** `runInhaberFreeWindowSearch` + `handleExportFahrtenbuch` في معالج Arbeitsstunden، **وهو الكاتب الوحيد الذي يعيد توقيت رحلات حقيقية في ملف** | ✅ نعم | `HistoricalWorkingHoursWizard.tsx:2611,4071-4330,6371` |

🔎 قرار 08.10 (رفض توليد رحلات معايَرة على إيراد مستهدف) ما زال محترمًا في `shiftRecommendation` (`boundary.test.ts`). **لكن** Studienmodus (02.12) يعاير أجور رحلات **محاكاة** إلى Umsatz مستهدف. هو استثناء مسجّل للمالك، ويبقى موسومًا SIMULIERT ومرفوضًا عند الاستيراد. لا يخرق الحد ما دامت العلامة والرفض قائمين، لكنه أقرب نقطة في الكود إلى ما رُفض في 08.10 (ISSUE 06-10).

---

## 6.5 جدول القدرات

مفتاح حالة الاختبار:

- «اختبار وحدة» = ملف vitest مذكور؛
- «kit» = ملف تحت `tests/rls/`.

لم أُشغّل أي اختبار (قيد القراءة فقط). وجود الملف ✅ متحقق منه، أما أنه يمر فـ❓.

| الوظيفة | مدعومة حاليًا؟ | الكود القابل لإعادة الاستخدام | ما ينقصها | حالة الاختبار |
|---|---|---|---|---|
| توليد Fahrtenbuch من رحلات موثقة | **لا** كتوليد؛ **نعم** كإعادة إنتاج حرفية للملف المستورد (E1 بلا تعيينات) | `exportFahrtenbuch` (`fahrtenbuchExport.ts:310`)، `raw_data_json` + `source_columns_json` | لا يوجد مسار «من سجلات موثقة متعددة المصادر إلى Fahrtenbuch»؛ المصدر الموثق الوحيد هو الملف نفسه | `fahrtenbuchExport.test.ts` (20)، `fahrtenbuchExportOriginalMode.test.ts` (2) |
| دمج عدة ملفات مصدر | **لا** | `file_sha256` و`source_row_key` يمنعان تكرار الملف والرحلة عبر الاستيرادات | كل ملف استيراد مستقل لشهر يدخله المستخدم؛ لا دمج ولا تسوية بين ملفين متداخلين؛ الورقة الأولى فقط | kit `fahrtenbuch-import.sql` (قسما «same file» و«same ride») |
| التحقق من تعيين السائقين | جزئيًا | قيود Phase 3 الصلبة؛ فحوص `FinalizePlanningModal`؛ `matchDriverName` + التأكيد الإلزامي عند الاستيراد؛ تداخل السائق في Fahrtenanalyse | `validateExportDriverNotes` بلا مستدعٍ (ISSUE 06-11)؛ `reassign_fahrtenbuch_trip` بلا حارس `is_canceled` (ISSUE 06-04) | `monatsplanungPhase3.manualNotes.test.ts`، `…windows.test.ts`؛ `tripAnalysis/intervals.test.ts`؛ لا اختبار لـRPC النقل |
| التحقق من تعيين المركبات | جزئيًا (كشف فقط) | `vehicleOverlapIssue` و`missing_vehicle` (`tripAnalysis/findings.ts:17,25,95`) | مطابقة السيارة عند الاستيراد بـ`includes()` ومؤكدة تلقائيًا (ISSUE 06-12)؛ لا تصحيح لاحق، فـ`car_id` مجمّد | `tripAnalysis/analyze.test.ts`، `intervals.test.ts` |
| تحليل التاريخ والوقت | **نعم** | `parseDate`، `parseTime`، `classifyTimestampCell`، `wallTimeToInstant`، `deriveTripTimes`، ونسخ SQL `app_private.fahrtenbuch_*` | المبلغ غير المقروء يصبح 0 (ISSUE 06-15) | `fahrtenbuchImportParser.test.ts` (69 موضع `it(`، ومنها اختبار يقرأ الهجرة ويقارن نسختي TS وSQL)؛ kit «derivation» |
| رحلات عبر منتصف الليل | **نعم** | `rideDurationMinutes` (`:401-415`)، `start_at/end_at`، فترات مطلقة في Fahrtenanalyse وفحص `Fahrzeugwechsel` | `trip_date` يبقى «Datum der Fahrt» الخاطئ بيوم لرحلات ما بعد منتصف الليل؛ يجب على كل قارئ جديد استخدام `start_at` | 3 مواضع «midnight/Mitternacht» في اختبار المحلّل؛ `dstProbe.test.ts` في المحاكي |
| كشف التكرار | **نعم** (ملف + رحلة) | `findImportByFileHash`، `applySourceRowKeys`، `withoutStoredKeys`، القيدان الفريدان | السائق جزء من المفتاح، فنسخة بسائق مُبدَّل تمر (ISSUE 06-01)؛ الرحلة الملغاة بلا وقت إرسال بلا مفتاح | اختبار المحلّل؛ kit `fahrtenbuch-import.sql` |
| البيانات الناقصة | **نعم** | `review_reasons` التسعة + CHECK؛ `heldBackNoDate` | لا سبب «مبلغ غير مقروء»؛ صف العناوين المكتشف والصفوف المحتجزة لا تُحفظ على الاستيراد | اختبار المحلّل؛ kit «checks» |
| تعارضات البيانات الأصلية | **نعم** (قراءة) | Fahrtenanalyse (تداخل السائق والمركبة، فجوات)، Rückkehrpflicht (`RideAnomaly`)، «Originaldaten-Warnung» في معالج Arbeitsstunden | لا شيء يُكتب؛ التقارير لا تُحفظ إلا كإعدادات | `tripAnalysis/*.test.ts`، `returnCheck` tests، `boundary.test.ts` |
| التصحيحات الموثقة | **لا** كمسار حي | الجدول `historical_time_adjustments` (أصلي، معدَّل، سبب، `approved_by`، حالة) موجود (`schema.sql:3108-3127`)؛ `fahrtenbuch_assignment_audit` للسائق فقط | **لا كاتب حي للجدول** منذ حذف الكود الميت في `c3a8a8b` (ISSUE 06-18)؛ إعادة التوقيت الحية (E5) لا تسجّل سببًا لكل رحلة | لا اختبار |
| ساعات العمل | خارج نطاق هذا الجزء | — | الجزء 09 | الجزء 09 |
| حفظ المصدر | **نعم** (أقوى نقطة) | التخزين + `storage_path`، `raw_data_json`، `source_columns_json`، `source_sheet_name`، `source_row_index`، `file_sha256`، والمشغّل الحامي | `source_row_index` غير محمي (ISSUE 06-14)؛ `.xlsx` مفروض على CSV (ISSUE 06-16) | kit «immutable»، «backfill» |
| ملف XLSX | **نعم** (E1–E6) | SheetJS؛ `writeMarkedWorkbook` | لا وسم إعادة بناء أو تعيين على الصف في E1/E2/E4/E5 (ISSUES 06-02، 06-03) | `fahrtenbuchExport*.test.ts` (35)، `monthlyPlanFahrtenbuchExport.test.ts`، `fahrtenbuchSheet.test.ts`؛ **لا اختبار لـE5** |
| التحقق قبل التصدير | **نعم** لـE1/E2؛ جزئي لـE5 | الحواجز الثلاثة في E1 (`:315,341,361`)؛ `prepareExport` (`monatsplanungXlsxExport.ts:204`)؛ فحص الأجرة والكيلومترات في E5 (`:4262`) | الحاجز في E1 يُرمى دون معالجة في `FahrtenbuchTripsView` (ISSUE 06-24) | `fahrtenbuchExportGuards.test.ts` (13) |
| سجل التدقيق | جزئي | `fahrtenbuch_assignment_audit` (من `reassign_fahrtenbuch_trip` فقط)؛ `assignment_applied_by/at` و`assignment_planning_run_id` على الرحلة؛ تدقيق كتابة جلسة الدعم (`record_support_write`) | `apply` و`replace` لا يكتبان صف تدقيق (ISSUE 06-08)؛ التصديرات لا تُسجَّل؛ الحفظ في `historical_wh_saved_plans` يسجّل `saved_by` بلا سبب لكل تغيير | kit `support-write-audit.sql`؛ لا اختبار لتدقيق RPC النقل |
| بيانات اختبار اصطناعية | **نعم** | المحاكي، `marker.ts`، `importMarker.ts`، أعمدة `is_simulated` ومشغّلاتها، رفض قاعدة البيانات | Studienmodus بلا اختبار (ISSUE 06-09)؛ وثائق أوقات الرحلات لا تحمل الوسم (ISSUE 06-06) | `marker.test.ts`، `importGuard.test.ts`، `readers.test.ts`، `calendarNoDeclined.test.ts`…؛ kit `simulated-rides.sql`، `simulated-import-refused.sql` |

---

## 6.6 سلامة البيانات وإمكانية التتبع

### 6.6.1 أسئلة البريف

| السؤال | الجواب | الدليل |
|---|---|---|
| هل تُحفظ البيانات الأصلية دون تعديل؟ | ✅ **نعم في قاعدة البيانات.** الملف الأصلي يُخزَّن قبل أي صف، والبايتات المخزّنة هي نفسها التي حُسبت بصمتها، والصف الخام وترتيب الأعمدة يُحفظان، و33 عمودًا مجمّدة بالمشغّل. **لا في الملفات المصدَّرة:** E1/E2/E4/E5 تعدّل خلايا وتحمل اسم الملف الأصلي (E1/E5) | `FahrtenbuchImportModal.tsx:469-482`؛ `useFahrtenbuch.ts:340-381`؛ `20261027170000:156-202`؛ `fahrtenbuchExport.ts:376-379,408-409`؛ `HistoricalWorkingHoursWizard.tsx:4239-4254,4282` |
| هل تُحفظ القيم الأصلية والمعدّلة منفصلة؟ | ✅ **للسائق فقط:** `original_driver_*` مقابل `assigned_driver_*`. للوقت لا يوجد عمود «معدَّل» في `fahrtenbuch_trips`. إعادة التوقيت تعيش في `historical_wh_saved_plans.shift_map_json` إن حُفظت الخطة، وفي الملف المصدَّر | `schema.sql:2879-2882`؛ `HistoricalWorkingHoursWizard.tsx:7179-7195` |
| هل يُحفظ سبب التعديل؟ | جزئيًا. `reassign_fahrtenbuch_trip` يكتب `reason` في التدقيق و`assignment_reason` على الرحلة. `apply` يكتب `assignment_source` ومعرّف التشغيل لا سببًا لكل رحلة؛ الاستثناءات اليدوية تُحفظ في `monthly_planning_manual_exceptions`. إعادة التوقيت (E5) **بلا سبب لكل رحلة**. الجدول المصمم لذلك (`historical_time_adjustments.reason`) بلا كاتب | `20260606235319:70-95`؛ `20260612073535`؛ ISSUE 06-18 |
| هل يُحفظ من أجرى التعديل؟ | ✅ جزئيًا: `changed_by` (NOT NULL، RESTRICT، `= auth.uid()` في السياسة)، `assignment_applied_by`، `confirmed_by`، `imported_by`، `historical_wh_saved_plans.saved_by`، وتدقيق كتابة جلسة الدعم. **تنزيل** ملف معدَّل لا يُسجَّل لأحد | `schema.sql:2838,2853`؛ `20260923130000:195-260` |
| هل يمكن استرجاع الأصل؟ | ✅ **كبيانات نعم، كوظيفة لا:** `original_driver_*` و`raw_data_json` والملف في التخزين باقية؛ لا RPC أو زر يعيد `assigned_driver_*` إلى الأصل (✅ لا تطابق لأي مسار من هذا النوع في الهجرات ولا في `src`). حذف الاستيراد يحذف رحلاته بـCASCADE، وصفوف التدقيق تبقى مع `trip_id = NULL` | `20260908113000:74-82` |
| هل يوجد Audit Trail؟ | جزئي: `fahrtenbuch_assignment_audit` لنقل الرحلات فقط؛ لا صف لـ`apply` و`replace` (ISSUE 06-08)؛ لا سجل للتصدير | `20260612073535:8-200` |
| هل تحتفظ التصديرات بمصدرها؟ | 🔎 **ضمنيًا لا.** لا ملف مصدَّر يحمل `import_id` أو `file_sha256` أو تاريخ الاستيراد. E1 وE5 يأخذان اسم الملف الأصلي، فيبدو الملف المعدَّل وكأنه الأصل. E1b وE2 (`audit`) يضيفان ورقة تغييرات منفصلة | `fahrtenbuchExport.ts:408,448-582`؛ `monatsplanungXlsxExport.ts:434-442` |
| هل يُميَّز التخطيط عن الرحلات الفعلية؟ | ✅ **في قاعدة البيانات نعم:** `assignment_source`، `assignment_planning_run_id`، `plausibility_status = 'planned_reassignment'`، والمخطط الجديد في جداول منفصلة لا تحمل رحلات. **في التصدير:** E3 يحمل لافتة PLANUNG، **وE2 (`original`) لا يحمل شيئًا** رغم أنه نتيجة تخطيط مطبَّق على رحلات ماضية | `monthlyPlanFahrtenbuchExport.ts:128`؛ `monatsplanungXlsxExport.ts:389-445` |
| هل تُميَّز البيانات التقديرية أو الاصطناعية؟ | ✅ **الاصطناعية نعم:** ثلاث علامات في الملف + `is_simulated` + رفض قاعدة البيانات. **إعادة البناء لا:** لا علامة على صف أعيد توقيته أو نُسب لغير سائقه. Studienmodus موسوم `STUDIENMODUS` | `marker.ts:15-123`؛ `20261201130000:61-100` |
| هل يمكن التحقق من ملف المصدر بشكل مستقل؟ | 🔎 **نعم من حيث المبدأ:** البصمة محسوبة على البايتات نفسها المرفوعة (`FahrtenbuchImportModal.tsx:469-482` → `useFahrtenbuch.ts:377-381`)، فيمكن إعادة حساب SHA-256 للكائن المخزّن ومقارنته بـ`file_sha256`. لا توجد أداة في الكود تفعل ذلك، والاستيرادات الأقدم من `20260922100000` بلا بصمة (العمود nullable) | `20260922100000:170-171,821-826` |
| هل توجد حماية من تحوّل البيانات التجريبية إلى سجلات تشغيلية؟ | ✅ **للمحاكاة نعم، بجدارين:** الواجهة (`findSimulationMarker`) وقاعدة البيانات (`20261201130000`، `ENABLE ALWAYS`). **لمقترح PLANUNG جدار واحد ضعيف:** صف اللافتة، و`detectHeaderRow` يتخطاه (ISSUE 06-01). **للملفات المعاد بناؤها (E4/E5) والمصحَّحة (E1/E2) لا جدار:** لا علامة يمكن فحصها | `FahrtenbuchImportModal.tsx:272-285,477-480`؛ `monthlyPlanFahrtenbuchExport.ts:46-55` |

«غير مؤكد ضد قاعدة البيانات الحية» يسري على:

- كل سياسة أو مشغّل أو قيد مستشهد به من الهجرات؛
- قاعدة FK للتدقيق، فالـdump يقول CASCADE والهجرة `20260908113000` تقول SET NULL. 🔎 الـdump أقدم منها على الأرجح.

### 6.6.2 مسار «إعادة الرفع» (لماذا ISSUE 06-01 هو الأهم مع 06-02)

```mermaid
sequenceDiagram
  participant U as المستخدم
  participant X as ملف مصدَّر (E1/E2/E5)
  participant M as FahrtenbuchImportModal
  participant DB as fahrtenbuch_trips
  U->>X: تنزيل Fahrtenbuch «مصحَّح» باسم الملف الأصلي
  U->>M: رفعه كـFahrtenbuch لشهر ما
  M->>M: findSimulationMarker → لا علامة (ليس محاكاة)
  M->>M: file_sha256 مختلف عن الأصل → ليس «الملف نفسه»
  M->>M: source_row_key يتضمن السائق → الصفوف ذات السائق المُبدَّل «رحلات جديدة»
  alt المستخدم يختار «استبدال» الاستيراد القديم
    M->>DB: حذف الاستيراد الأصلي (CASCADE للرحلات) أولًا
    M->>DB: إدراج الملف المعدَّل كاستيراد «أصلي»
  else دون استبدال
    M->>DB: إدراج الصفوف المُبدَّلة فقط (الباقي مكرر ويُسقط)
  end
```

🔎 هذا التسلسل مستنتج من قراءة:

- `buildPreview` (`:623-660`)؛
- `withoutStoredKeys` (`fahrtenbuchImportParser.ts:1139-1145`)؛
- `doImport` (`:685-723`)؛
- `sourceRowKeyMaterial` (`:772-791`).

لم أشغّله.

ما يحدث للملف الأصلي بعد الاستبدال ✅: `deleteImport` (`useFahrtenbuch.ts:536-590`) يحذف صف `fahrtenbuch_imports` ولا يلمس التخزين. يبقى الملف الأصلي في bucket `fahrtenbuch-files`، لكن لا صف يشير إليه بعد ذلك، لأن `storage_path` ذهب مع الصف. الأصل موجود ماديًا وغير مرتبط بأي سجل (ISSUE 06-13).

في حالة E5 تصبح الرحلات المعاد توقيتها **سجلًا مخزّنًا بأوقات لم تقع**، وهذا بالضبط ما رفضه قرار 22.09. 💡 أي عمل لاحق في هذا المجال يبدأ بإغلاق هذا المسار:

- علامة على مستوى الصف في كل ملف معدَّل يفحصها المستورد؛
- اسم ملف لا يطابق الأصل.

هذا لا يتطلب أي «Generator».

### 6.6.3 نقاط الضعف

1. **الملفات المعدَّلة لا تحمل علامة على الصف** (E1/E2/E4/E5)، وE1/E5 يأخذان اسم الملف الأصلي (ISSUES 06-02، 06-03).
2. **إعادة رفع ملف مصدَّر** ممكنة، وقد تحلّ محل الأصل (ISSUE 06-01).
3. **إعادة التوقيت تجري خارج قاعدة البيانات** بلا سبب لكل رحلة، ولا كاتب حي لجدول التصحيحات الموثقة (ISSUES 06-02، 06-18).
4. **`apply` و`replace` بلا صف تدقيق**، فتُفقد القيمة الوسيطة إذا جاء `apply` بعد نقل (ISSUE 06-08).
5. **`reassign_fahrtenbuch_trip` يقبل رحلة ملغاة**، خلافًا لقاعدة CLAUDE.md «Trips with `is_canceled = true` must never be reassigned» (ISSUE 06-04).
6. **عمليات غير ذرّية:**
   - الاستبدال: حذف ثم إدراج (ISSUE 06-13)؛
   - الاستيراد: تراجع بأفضل جهد (ISSUE 06-22)؛
   - حلقة النقل (ISSUE 06-05).
7. **`source_row_index` غير محمي**، و`car_id` يُجمَّد على مطابقة نصية مؤكدة تلقائيًا (ISSUES 06-14، 06-12).
8. **أعمدة جوهرية لـFahrtenbuch تعيش في `raw_data_json` فقط**، وكل قارئ يعيد تفسيرها (ISSUE 06-27):
   - الكيلومترات؛
   - طريقة الدفع؛
   - وقت إرسال الطلب؛
   - الموقع.
9. **مبلغ غير مقروء يصبح 0** دون سبب مراجعة (ISSUE 06-15).
10. **الوثائق تخالف الكود:**
    - CLAUDE.md عن اللقطة والمُصدِّر 1:1 (ISSUE 06-07)؛
    - CLAUDE.md عن `historical_time_adjustments` (ISSUE 06-18)؛
    - رأس PLANUNG عن صف العناوين (ISSUE 06-19)؛
    - رأس Studienmodus (ISSUE 06-09)؛
    - رأس `20260908113000` «No client code deletes imports» (ISSUE 06-26).
11. **وثائق أوقات الرحلات المبنية على استيراد محاكى قديم لا تحمل الوسم**، بحسب رأس `20261020110000` (ISSUE 06-06).

---

## سجل النطاق لهذا الجزء (Scope Ledger)

### الشجرة وحركة HEAD

- **الشجرة المدققة:** `staging @ 2018fe6`.
- **حركة HEAD:** نُقلت النسخة الرئيسية إلى `9ca6e33` (fast-forward عند 12:08، خارج التدقيق). الفرق 36 ملفًا، مسرودة في `CHANGED_SINCE_2018fe6.txt` في مسودة التدقيق، وتشمل:
  - اللوحة؛
  - إيقاف سحب Uber (`20261203120010`)؛
  - RPCs رموز الإحالة والفواتير.
- **أثر الحركة على هذا الجزء:** ✅ لا يقع أي ملف مستشهد به هنا ضمن هذا الفرق. الأسطر المذكورة صالحة على الشجرتين.

### ما فُحص

**نحو 60 ملفًا** فُتحت أو بُحث فيها بأسطر محددة.

- **ملفات `src/` المقروءة جزئيًا أو كليًا:**
  - `hooks/useFahrtenbuch.ts`
  - `utils/fahrtenbuchImportParser.ts`
  - `components/FahrtenbuchImportModal.tsx`
  - `utils/fahrtenbuchExport.ts`
  - `components/FahrtenbuchTripsView.tsx`
  - `pages/FahrtenbuchPage.tsx`
  - `utils/monatsplanungXlsxExport.ts`
  - `utils/monthlyPlanFahrtenbuchExport.ts`
  - `components/HistoricalReconciliationWizard.tsx`
  - `components/HistoricalWorkingHoursWizard.tsx`: الاستيرادات، القراءة والكتابة، التصدير الحي والمحفوظ، الحالات غير المستخدمة
  - `utils/historicalWorkingHoursFahrtenbuchExport.ts`
  - `pages/StundennachweisPage.tsx` (`generatePlan` ومستدعوه)
  - `utils/simulatedRides/`: `marker.ts`، `fullMonth.ts`، `studyMode.ts`، `calendarRun.ts`، `monthWorkbook.ts`، `realTrips.ts`، `readers.test.ts`
  - `lib/tripAnalysisClient.ts`
  - `utils/tripAnalysis/`: `adapter.ts`، `findings.ts`، `boundary.test.ts`
  - `utils/returnCheck/`: `parse.ts`، `types.ts`
  - `App.tsx` (المسارات)
  - `utils/backup.ts`
- **فُحصت توقيعات ومستدعون فقط:**
  - Phase 1/3/4؛
  - `monatsplanungRepairPass.ts`؛
  - المحرك النظيف؛
  - `MonatsplanungAssignmentPreview.tsx`؛
  - `MonatsplanungStundennachweisPreview.tsx`؛
  - `FinalizePlanningModal.tsx`؛
  - `MonatsplanungAppliedRuns.tsx`؛
  - `shiftRecommendation/recommend.ts` و`target.ts`؛
  - `tripAnalysis/analyze.ts`؛
  - `returnCheck/check.ts`؛
  - `SimulatedRidesPage.tsx`؛
  - `DocumentsPage.tsx` (الشارة فقط).
- **الهجرات (14):**

  | الهجرة | الموضوع |
  |---|---|
  | `20260605082427` | جدول التدقيق |
  | `20260606035519` | الرحلات الملغاة |
  | `20260606235319` | `reassign_fahrtenbuch_trip` |
  | `20260612073535` | `apply_monthly_planning_run` |
  | `20260704161413` | `historical_wh_saved_plans` |
  | `20260908113000` | — |
  | `20260922100000` | — |
  | `20260923130000` | — |
  | `20260930100000` | الفحص الذاتي 9 |
  | `20261020110000` | — |
  | `20261023170000` | — |
  | `20261027170000` | — |
  | `20261201130000` | — |
  | `20261202140000` | الرأس فقط |

- **`tests/fixtures/schema.sql`:** الجداول والقيود والمفاتيح الخارجية.
- **Git:** `git log -S` و`git show c3a8a8b`.
- **ملفات الاختبار والـkit:** أسماؤها وعدد الحالات فقط، دون تشغيل.

**الجداول:** 15 جدولًا وbucket واحد.

| المجموعة | الجداول |
|---|---|
| Fahrtenbuch | `fahrtenbuch_imports`، `fahrtenbuch_trips`، `fahrtenbuch_assignment_audit`، `import_column_mappings` |
| إعادة البناء التاريخية | `historical_time_adjustments`، `historical_wh_saved_plans`، `historical_reconciliations`، `historical_reconciliation_drivers`، `historical_reconciliation_wh_drivers` |
| التخطيط | `company_planning_runs`، `monthly_planning_manual_exceptions` |
| التحليل والوثائق | `trip_analysis_settings`، `driver_month_budget`، `saved_stundennachweise` |
| المحاكاة | `company_simulation_settings` |
| التخزين | bucket `fahrtenbuch-files` |

**الوحدات والدوال:**

- 18 تطبيقًا في §6.4.2؛
- 8 كتّاب XLSX (E1–E7 مع E1b)، منها 1 غير مُستدعى؛
- 3 RPCs تكتب في الرحلات (`apply_monthly_planning_run`، `replace_monthly_planning_run`، `reassign_fahrtenbuch_trip`)؛
- 3 مشغّلات حماية (`protect_fahrtenbuch_immutable_fields`، `keep_file_sha256`، رفض الاستيراد المحاكى) ومشغّلا `is_simulated`؛
- 3 دوال أو وحدات مستوردة غير مُستدعاة في معالج Arbeitsstunden.

### القضايا

```
ISSUE 06-01 | P1 | ملف Fahrtenbuch مصدَّر (مصحَّح/مطبَّق/PLANUNG/معاد التوقيت) يمكن رفعه ثانية كاستيراد، وقد يحلّ محل الأصل: detectHeaderRow يتخطى لافتة PLANUNG، والسائق جزء من source_row_key | src/components/FahrtenbuchImportModal.tsx:272-285 ; src/utils/fahrtenbuchImportParser.ts:772-791 | inferred
ISSUE 06-02 | P1 | تصدير معالج Arbeitsstunden يعيد توقيت رحلات حقيقية (البداية/النهاية/التاريخ/أوقات الطلب) وينسبها للـInhaber، ويكتب باسم ملف الرفع الأصلي بلا علامة إعادة بناء | src/components/HistoricalWorkingHoursWizard.tsx:4239-4254,4282,4327 | verified
ISSUE 06-03 | P1 | التصديرات «المصحَّحة» وتصدير التشغيل المطبَّق تكتب السائق المعيَّن في عمود السائق الأصلي باسم الملف الأصلي بلا علامة على الصف | src/utils/fahrtenbuchExport.ts:376-379,408-409 | verified
ISSUE 06-04 | P1 | reassign_fahrtenbuch_trip بلا حارس is_canceled في أي من هجراته؛ يخالف قاعدة CLAUDE.md | supabase/migrations/20260606235319_*.sql:70-79 | verified (غير مؤكد ضد قاعدة البيانات الحية)
ISSUE 06-05 | P1 | حلقة النقل غير ذرّية (انظر 02-01) | src/components/MonatsplanungStundennachweisPreview.tsx:3385 | verified
ISSUE 06-06 | P2 | الوثائق التي تطبع أوقات رحلات من استيراد محاكى قديم لا تحمل الوسم بعد (بحسب رأس الهجرة) | supabase/migrations/20261020110000_*.sql (الرأس) | inferred
ISSUE 06-07 | P2 | المُصدِّر 1:1 واللقطة والمحرك على مستوى الصف مستوردة وغير مُستدعاة؛ CLAUDE.md وجدول الجزء 02 يصفانها حيّة | src/components/HistoricalWorkingHoursWizard.tsx:30-33,63-70,6868,6878 | verified
ISSUE 06-08 | P2 | apply/replace لا يكتبان fahrtenbuch_assignment_audit؛ قيمة التعيين الوسيطة تُفقد | supabase/migrations/20260612073535_*.sql:8-200 | verified
ISSUE 06-09 | P2 | Studienmodus: المطابقة والإيراد قبل المعايرة، بلا اختبار، والرأس يخالف الكود (STUDY MODE/admins مقابل STUDIENMODUS/جلسة دعم) | src/utils/simulatedRides/fullMonth.ts:749-762 | verified
ISSUE 06-10 | P3 | Studienmodus أقرب نقطة في الكود إلى ما رُفض في 08.10؛ يبقى مقبولًا ما دامت العلامة ورفض الاستيراد قائمين | src/utils/simulatedRides/studyMode.ts:49-118 | inferred
ISSUE 06-11 | P2 | validateExportDriverNotes («Call before exportFahrtenbuch()») بلا مستدعٍ خارج الاختبارات | src/utils/fahrtenbuchExport.ts:14-20 | verified
ISSUE 06-12 | P2 | مطابقة السيارة بـincludes() نصي وتُعلَّم مؤكدة تلقائيًا؛ car_id يُجمَّد بعدها | src/components/FahrtenbuchImportModal.tsx:602-612 | verified
ISSUE 06-13 | P2 | الاستبدال يحذف الاستيراد القديم قبل إدراج الجديد (غير ذرّي)، والملف الأصلي يبقى في التخزين بلا صف يشير إليه | src/components/FahrtenbuchImportModal.tsx:685-704 ; src/hooks/useFahrtenbuch.ts:536-590 | verified
ISSUE 06-14 | P3 | source_row_index غير محمي بالمشغّل | supabase/migrations/20261027170000_declined_trip_status.sql:156-202 | verified
ISSUE 06-15 | P2 | parseMoney يحوّل النص غير المقروء إلى 0 بصمت، ولا سبب مراجعة له | src/utils/fahrtenbuchImportParser.ts:349-350 | verified
ISSUE 06-16 | P3 | ملف CSV/XLS يُخزَّن بامتداد .xlsx ونوع محتوى XLSX | src/hooks/useFahrtenbuch.ts:364-366,377-381 | verified
ISSUE 06-17 | P3 | declinedFeeCents لا يُمرَّر من الواجهة، فـdeclined_fee_cents دائمًا NULL للاستيرادات | src/components/FahrtenbuchImportModal.tsx:628-635 | verified
ISSUE 06-18 | P2 | historical_time_adjustments (أصلي/معدَّل/سبب/approved_by) بلا كاتب حي منذ c3a8a8b؛ CLAUDE.md يقول إن تصحيحات المعالج تُحفظ فيه | tests/fixtures/schema.sql:3108-3127 ; src/utils/backup.ts:138 | verified
ISSUE 06-19 | P2 | رأس PLANUNG يدّعي أن المستورد يقرأ الصف الأول عناوين؛ الاختبار لا يجرّب المستورد الفعلي | src/utils/monthlyPlanFahrtenbuchExport.ts:46-55 ; src/utils/monthlyPlanFahrtenbuchExport.test.ts:432-440 | verified
ISSUE 06-20 | P3 | console.log غير محروس بـDEV في مسار الاستيراد (أسماء أوراق وعناوين) | src/components/FahrtenbuchImportModal.tsx:473,484,490,499,503,523 | verified
ISSUE 06-21 | P3 | Fahrtenanalyse تقرأ trip_status بثلاث قيم فتقع 'declined' إلى unknown؛ TRIP_STATUSES يستثني declined | src/utils/tripAnalysis/adapter.ts:192-199 ; src/utils/fahrtenbuchImportParser.ts:82 | verified
ISSUE 06-22 | P2 | التراجع عند فشل createImport بأفضل جهد؛ يمكن أن يترك ملفًا أو صف استيراد يتيمًا | src/hooks/useFahrtenbuch.ts:465-530 | verified
ISSUE 06-23 | P3 | تُقرأ الورقة الأولى فقط من المصنف | src/components/FahrtenbuchImportModal.tsx:474 | verified
ISSUE 06-24 | P3 | زر التنزيل في عرض الرحلات بلا try/catch، والحاجز يُرمى؛ الرفض لا يظهر للمستخدم على الأرجح | src/components/FahrtenbuchTripsView.tsx:442-458 | inferred
ISSUE 06-25 | P3 | ترتيب التصدير بمقارنة نصية لوقت الإرسال؛ صحيح فقط إن كان النص بترتيب سنة-شهر-يوم | src/utils/fahrtenbuchExport.ts:324-329 | unverified
ISSUE 06-26 | P3 | تعليقات قديمة: «No client code deletes imports» في الهجرة، وتعليق في عرض الرحلات | supabase/migrations/20260908113000_close_data_loss_paths.sql (الرأس) ; src/components/FahrtenbuchTripsView.tsx:469-471 | verified
ISSUE 06-27 | P3 | الكيلومترات وطريقة الدفع ووقت الإرسال والموقع بلا أعمدة مكتوبة؛ تعيش في raw_data_json فقط | tests/fixtures/schema.sql:2871-2914 | verified
```

**العدد:** 27 قضية: P0 = 0، P1 = 5، P2 = 11، P3 = 11. الحالة: verified = 22، inferred = 4، unverified = 1.

### ما لم يُفحص

1. قاعدة البيانات الحية. كل ما يخص المخطط من الـdump والهجرات فقط.
2. تشغيل أي اختبار أو الـkit أو الواجهة. لم يُجرَّب مسار إعادة الرفع (06-01) فعليًا.
3. أجسام Phase 1/3/4 والمحرك النظيف ومحرك الكتل في معالج Brutto. هذه في الجزأين 07 و09.
4. منطق `FinalizePlanningModal` الداخلي (الجزء 07).
5. شيفرة سحب Uber وإعادة بناء التاريخ تحت `supabase/functions/` (الجزء 16).
6. داخلية مولّد المحاكي خارج العلامة وStudienmodus وقارئ الرحلات الحقيقية.
7. `DocumentsPage` خارج شارة `generation_source`.
8. مجلد `e2e/`.
9. داخلية كتّاب Excel (الجزء 10).
10. هل حذف استيراد يحذف كائن التخزين عبر مسار آخر غير `deleteImport`، مثل مشغّل أو وظيفة مضيف.
