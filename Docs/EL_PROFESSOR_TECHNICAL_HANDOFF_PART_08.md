# الجزء الثامن — Alter Monat / Steuerberater-Abgleich (وضعا «Mit Brutto-Gehältern» و«Mit Arbeitsstunden»)
> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخّص التنفيذي

1. «Alter Monat» يضمّ وضعين لا يشتركان في أيّ حساب: Brutto (`HistoricalReconciliationWizard` + `shiftBlockEngine.ts`) وArbeitsstunden (`HistoricalWorkingHoursWizard` + المحرّك النظيف). كلاهما يعمل من البداية إلى ملف مُصدَّر، ولا أحدهما يكتب `fahrtenbuch_trips` ✅.
2. **كلاهما يغيّر رحلاتٍ حقيقية ماضية في المستند المُصدَّر**: Brutto ينسبها إلى الـInhaber لبلوغ رقم Brutto (ISSUE 08-01)، وArbeitsstunden يعيد توقيتها وينسبها إلى المالك (08-02) ويغيّر سائق رحلاتٍ لم تُزح بسبب الملاحظات (08-03). وهذا هو ما رفضه القائم على الصيانة في 22.09.2026 (BOUNDARY).
3. الملف الناتج يحمل اسم الملف الأصلي ولا علامة داخلية تميّزه عن الـFahrtenbuch الفعلي (08-09).
4. المعمارية الموثّقة لوضع Arbeitsstunden ليست التي تعمل: `buildFinalBlockAssignmentSnapshot` والوحدات الثلاث الشقيقة لا تُستدعى، وما يعمل هو آلاف الأسطر داخل ملف المكوّن، بلا اختبار (08-04، 08-06). ودوالّ BOUNDARY الثلاث في المحرّك النظيف: واحدة مستدعاة واثنتان ميتتان.
5. مصدر الحقيقة الفعلي هو `shiftMap` + `noteReassignments` + السائق الأصلي، ويُحفظ في `historical_wh_saved_plans` بحذفٍ ثم إدراج غير ذرّي (08-12). أما `historical_time_adjustments` فلا يكتبه شيء (08-05).
6. يتصادم الوضعان على مفتاح فريد واحد للشهر، فيفشل حفظ أحدهما بصمت (08-08). وبوابة نطاق الرواتب تُتجاوز من وضع Debug المتاح لكل مستخدم (08-07).
7. المجموع 36 قضية: أربع P1 (08-01، 08-02، 08-03، 08-09)، وصفر P0. لم يُفحص شيء ضد قاعدة البيانات الحية.


## 1. النطاق ومنهج القراءة

يغطي هذا الجزء وضعَي «Alter Monat / Steuerberater-Abgleich» فقط: وضع **Mit Brutto-Gehältern** ووضع **Mit Arbeitsstunden**. لا يتناول خطّ التخطيط الشهري القياسي (الجزء السابع)، ولا يعيد تحليل الأقساط الليلية والأحد والعطل وجداول العطل الأربعة؛ فذلك كلّه في `Docs/EL_PROFESSOR_TECHNICAL_HANDOFF_PART_09.md`، ويُشار إليه هنا بمعرّفات محرّكاته (E1 المحرّك النظيف، E5 وضع Brutto، E8 ملخّص الساعات في معالج Arbeitsstunden، E9 معاينة Stundennachweis الميتة) وبأرقام قضاياه (ISSUE 09-NN).

- **الشجرة:** كل استشهاد `path:line` هو كما في `2018fe6`. ✅ تحققتُ منه في الكود: أثناء التدقيق تقدّمت النسخة العاملة إلى `9ca6e33` (دمج #446 و#447 و#445). لا يقع أيّ ملف من ملفات هذا الجزء في قائمة الملفات الـ36 المتغيّرة (`CHANGED_SINCE_2018fe6.txt`)، فأرقام الأسطر متطابقة في الشجرتين، وقُرئت الملفات مباشرة.
- **المنهج:** قراءة فقط. `grep -n` ثم مقتطفات بـ`sed -n`، ولم يُقرأ المعالج الكبير كاملًا. لم يُشغَّل أيّ اختبار ولا بناء ولا قاعدة بيانات؛ كل حكم على وجود جدول أو سياسة في الإنتاج «غير مؤكد ضد قاعدة البيانات الحية» ما لم يُذكر غير ذلك، والمرجع هو `tests/fixtures/schema.sql` (لقطة `--schema-only` من الإنتاج) وسلسلة الترحيلات.
- **الخصوصية:** لا يرد في هذا الجزء اسم سائق ولا شركة ولا معرّف UUID ولا مبلغ يخصّ شركة بعينها.

## 2. نقطة الدخول المشتركة: `CompanyPlannerPage`

✅ تحققتُ منه في الكود:

- المسار `company-planner` في `src/App.tsx:729`، مغلّف بـ`PlanGate feature="dokumente"` و`ModuleGate module="company_planner"`، ورابطه في الشريط الجانبي `src/components/Sidebar.tsx:49`. ترحيل `supabase/migrations/20261027120000_company_module_write_gate.sql:241` يربط الوحدة `company_planner` بمفتاح الصفحة `documents`.
- `src/pages/CompanyPlannerPage.tsx:22-23` يستورد المعالجين، و`:100` يحمل الحالة `planningMode` بالقيم `selection | new_month | historical | hist_mode_selection | historical_reconciliation | hist_working_hours`.
- بطاقتا الاختيار الأوليان في `:266-291` (Neue Planung / Alter Monat → `hist_mode_selection`)، ثم شاشة اختيار الوضع في `:299-365`: البطاقة الأولى Brutto بشارة «Verfügbar» (`:314-337`) والثانية Arbeitsstunden بشارة «Neu» (`:339-361`). المعالج الأول يُرسم في `:294-296` والثاني في `:368-370`.
- **حالة ميتة:** `reconciliationMode` (`:101`) يُكتب في `:329` (`'brutto_salary'`) و`:349` (`'working_hours'`) ولا يُقرأ في أيّ موضع؛ والقيمة `'historical'` لـ`planningMode` لا تُضبط أبدًا وتظهر فقط في العنوان الفرعي `:241`. 🔎 بقايا من المعالج القديم الذي حُذف في `c3a8a8b` (انظر §5).
- **لا يُمرَّر أيّ وضع إلى قاعدة البيانات عبر هذه الصفحة.** الوضع يحدّده المعالج المرسوم وحده.

## 3. الوضع الأول: «Mit Brutto-Gehältern» — `HistoricalReconciliationWizard`

**الحالة الإجمالية: IMPLEMENTED (يعمل من البداية إلى التصدير) مع نقاط PARTIALLY IMPLEMENTED في الحفظ والبوابات.** الملفان: `src/components/HistoricalReconciliationWizard.tsx` (2348 سطرًا) و`src/utils/shiftBlockEngine.ts` (1036 سطرًا).

### 3.1 الغرض بجملة واحدة

✅ تحققتُ منه في الكود: يأخذ المعالج رحلات استيراد Fahrtenbuch قائم لشهر ماضٍ، ويحسب لكل سائق إجماليًّا (Brutto) من الرحلات بسعر ساعة، ثم **يجعل الإجمالي النهائي مساويًا لرقم مستشار الضرائب (Steuerberater) بالسنت**: الفائض يُنقل إلى الـInhaber بنقل أيام عمل كاملة، والعجز يُسدّ بـ«Ausgleichsstunden» (Lohnart `1000`). الناتج ملفات PDF لـStundennachweis وملف Fahrtenbuch XLSX معدّل الاسم فقط. لا شيء من النتيجة يُحفظ في قاعدة البيانات (§3.5).

### 3.2 الواجهة والخطوات

✅ تحققتُ منه في الكود: رأس الملف `:1-17` يصف خمس خطوات، والواجهة تطابقه:

| الخطوة | المحتوى | المرجع |
|---|---|---|
| 0 — Monat & Import | سنة (من y-6 إلى y+1، `:530-533`)، شهر (الافتراضي الشهر السابق، `:537-538`)، واستيراد من `fahrtenbuch_imports` لذلك الشهر، الأحدث يُختار تلقائيًا (`:612-631`) | `:1492-1570` |
| 1 — السائقون والأهداف | جدول السائقين: «einbeziehen»، سعر الساعة، Ziel-Brutto، ثم قسم الـInhaber (تفعيل، اختيار السائق، هدفه، «PDF erzeugen») مع حفظ تلقائي | `:1575-1880` |
| 2 — Berechnung starten | ملخّص ثم زرّ الحساب | `:1887-1960` |
| 3 — Ergebnis prüfen | جدول النتائج، تنبيهات «unmovable»، قائمة السائقين المحجوبين عن التصدير | `:1964-2188` |
| 4 — Dokumente erstellen | Fahrtenbuch XLSX، كل ملفات PDF، «alles»، وزر PDF لكل سائق، وعرض تشخيص الـFahrtenbuch | `:2192` وما بعده |

### 3.3 المدخلات

✅ تحققتُ منه في الكود:

- **Driver Selection.** القائمة من `selectableDrivers` (`:636-660`)، وهي تستبعد السائقين غير النشطين. التعليق في `:647-654` يذكر صراحة أن معالج Arbeitsstunden يُبقي السائقين السابقين وأن التوحيد قرار مفتوح لدى المالك. 🔎 لشهر ماضٍ قد يكون السائق قد غادر منذئذ، فلا يظهر هنا رغم أن له رحلات ورقمًا لدى مستشار الضرائب.
- **المطابقة مع الـFahrtenbuch** (`:664-688`): استعلام **غير مقسّم إلى صفحات** على `fahrtenbuch_trips` (`original_driver_id, original_driver_name`). فوق 1000 رحلة يقطعه PostgREST بصمت، فيُعدّ سائقٌ رحلاتُه بعد الصف الألف «غير مطابق». أثره: الإدراج الافتراضي فقط (`buildDefaultConfigs` `:690-710` يُدرج السائق إذا طابق **و**كان `driver_usage_type === 'regular'`)، لا الحساب نفسه، لأن `fetchAllTrips` (`:270-292`) مقسّم إلى صفحات صحيحًا.
- **Hourly Rates.** الافتراضي `drivers.planning_hourly_rate × 100` سنتًا؛ القيمة المحفوظة في `historical_reconciliation_drivers` تتقدّم عليه (`:763-816`)، ولا يُكتب ملف السائق أبدًا.
- **Target Values.** `target_gross_cents` يدخله المستخدم يدويًا؛ لا استيراد من ملف لدى مستشار الضرائب.
- **Inhaber Selection.** قائمة الـInhaber (`:1771-1786`) تضمّ سائقي المالك وكذلك السائقين المنتظمين غير المُدرَجين. للـInhaber سعر ساعة صفري بالتعريف (`:904-917`)، فلا يتلقّى أجرًا عن الساعات المنقولة إليه.
- `step1Valid` (`:1388-1389`): كل سائق مُدرَج يحتاج سعرًا > 0 وهدفًا > 0.

### 3.4 خطّ المحرّك (Calculation Engine)

✅ تحققتُ منه في الكود، `handleCompute` في `:884-1131`:

1. تفريغ الحفظ التلقائي المعلّق، ثم `fetchAllTrips` (مقسّم، `is_canceled = false`، ترتيب `trip_date, start_time, id`).
2. جدول عطل خاص بالملف: `easterSunday` `:176` و`getHolidaysForYear` `:189`، بلا ولاية (Bundesland). هذا أحد الجداول الأربعة في PART_09 (ISSUE 09-22).
3. **إسناد الرحلات إلى السائقين** (`:920-946`): بـ`original_driver_id` أولًا ثم بالاسم المطبّع، وما لا يُطابَق يذهب إلى الـInhaber إن وُجد. لاحظ: الإسناد يقرأ **السائق الأصلي** من الملف، لا `assigned_driver_*`.
4. **بناء الصفوف لكل سائق** `buildDriverPdfRows` (`:418-500`): لكل يوم تقويمي تُجمَع رحلاته بـ`groupRidesIntoBlocks` ثم `mergeBlocksIfNeeded` في `shiftBlockEngine`، ثم تؤخذ أول ثلاث Schichten (`merged.slice(0,3)`) ويُجمَع Grundlohn والليل و0–4 والأحد والعطلة. حسابات الأقساط وقواعدها (E5) مفصّلة في PART_09، ولا تُكرَّر هنا (ISSUE 09-04، 09-14، 09-19، 09-23).
5. **«Inhaber-Ausgleichs-Reparatur» — نقل الفائض إلى الـInhaber** (`:953-1017`): لكل سائق مُدرَج إجماليُّه فوق الهدف، تُبنى «كتل يومية» (`buildDayBlocks` `:317-341`، كتلة واحدة لكل يوم خدمة: من أول بداية إلى آخر نهاية)، تُرتَّب تنازليًّا بعدد الرحلات، وتُنقل كتلةً كتلةً إلى الـInhaber ما لم تتداخل مع ما يشغله الـInhaber (`canMoveToOwner` `:362-370`، `intervalsOverlap` `:355-360` بتسامح دقيقة واحدة)، ويُعاد حساب الإجمالي بعد كل نقل حتى يصير ≤ الهدف. ما لا يمكن نقله يُسجَّل في التشخيص (`unmovableReasons`). 🔎 لأن الكتلة يوم كامل، قد ينزل الإجمالي كثيرًا تحت الهدف، ثم تُضاف Ausgleichsstunden لإعادته: ساعات حقيقية تُنزع من السائق ثم ساعات «تصحيح» تُضاف إليه.
6. **Ausgleich** في `buildResult` (`:1021-1101`): إذا لم يكن فوق الهدف (`gross > target + 1` سنت)، فالفرق `target − gross` يُضاف بالسنت الدقيق (`:1038-1042`)، والدقائق للعرض فقط ومقرّبة (`:1040`). القيد التصحيحي واحد: `wageCode '1000'`، `wageLabel 'Grundlohn (Ist)'` (`:1068-1079`).
7. لقطة `tripAssignments` (معرّف الرحلة ← الاسم النهائي) في `:1107-1114`، ثم الانتقال إلى الخطوة 3.

💡 هذه الخطوة 5 هي «owner transfer» الذي يسمّيه `BOUNDARY.md` ضمن الشيفرة القائمة التي «لا تُوسَّع». لا توصي هذه الوثيقة بأيّ توسيع لها؛ انظر §9.

### 3.5 الجداول المكتوبة والمقروءة (Database Persistence)

✅ تحققتُ منه في الكود (بحث `from('…')` في `src/`):

| الجدول | ماذا يفعل المعالج | المرجع |
|---|---|---|
| `fahrtenbuch_imports` | قراءة | `:612-631` |
| `fahrtenbuch_trips` | قراءة فقط، لا كتابة ولا RPC | `:270-315`، `:664-688` |
| `drivers` | قراءة | `:636-660` |
| `historical_reconciliations` | upsert على `company_id,month,year` (`ignoreDuplicates: false`) مع `import_id`، `use_inhaber`، `inhaber_driver_id`، `inhaber_generate_pdf`، ثم update عند تغيير إعدادات الـInhaber | `:714-761`، `:844-853` |
| `historical_reconciliation_drivers` | upsert على `reconciliation_id,driver_id` (الاسم، الرقم الشخصي، السعر، الهدف، الإدراج، `is_owner_driver`) | `:763-842` |
| `historical_reconciliation_results` | **لا يُكتب ولا يُقرأ** في أيّ ملف تحت `src/` (يذكره فقط `src/utils/backup.ts:212` و`src/utils/driverStatus.ts:9`) | — |
| `saved_stundennachweise` | **لا يُكتب** من هذا المعالج | — |

- **النتائج لا تُحفظ.** الأعمدة `gross_from_rides_cents`، `ausgleich_stunden_milli`، `final_gross_cents`، `export_blocked`، `export_block_reason` في `historical_reconciliation_drivers` (`tests/fixtures/schema.sql:3013-3031`) لا يكتبها أيّ كود. 🔎 أُضيفت في `20260627090619_add_reconciliation_step2_persistence_fields.sql` ولم يُستكمل استعمالها. الحالة: **PARTIALLY IMPLEMENTED** (المدخلات محفوظة، النتائج والوثائق المُصدَّرة غير محفوظة ولا أثر لها في التطبيق).
- **إعدادات الـInhaber المحفوظة تُستبدل عند كل دخول.** `initOrLoadReconciliation` يكتب حالة الذاكرة (`use_inhaber`، `inhaber_driver_id`، `inhaber_generate_pdf`) عبر upsert **قبل** أن يقرأ، ثم «يستعيد» (`:753-757`) ما كتبه للتوّ. ✅ تحققتُ منه في الكود: الحفظ التلقائي لهذه الحقول (`:844-853`) لا يبقى بعد إعادة فتح المعالج. كذلك أخطاء `saveInhaberConfig` تُتجاهل.
- **صفّ واحد لكل شركة وشهر للوضعين معًا.** `UNIQUE (company_id, month, year)` في `tests/fixtures/schema.sql:3965`، والعمود `reconciliation_mode` (CHECK `brutto_salary | working_hours`) لا يضبطه معالج Brutto أبدًا (يبقى على قيمته الافتراضية أو على ما كتبه المعالج الآخر). تفصيل التعارض مع معالج Arbeitsstunden في §4.5.
- **RLS:** الجداول الستة `historical_*` وأبناؤها الثلاثة محكومة منذ `20260923130000_permission_coverage.sql` (`:202-207`، `:291-293`) بمفتاح الصفحة `documents` على الكتابة، والقراءة بالمستأجر وحده. 🔎 دور بلا `can_edit` على `documents` يرى المعالج لكن upsert الإعدادات يُرفض؛ أخطاء `saveDriverConfigs` تظهر في شارة الحفظ، أما `saveInhaberConfig` فيبتلعها.

### 3.6 التصدير

✅ تحققتُ منه في الكود:

- **Excel (Fahrtenbuch)** — `handleExportFahrtenbuch` `:1142-1233`: يقرأ كل الرحلات بما فيها الملغاة (`fetchAllTripsForExport` `:294-315`، بترتيب `source_row_index`)، يقارن العدد بـ`fahrtenbuch_imports.row_count` ويرفض عند الاختلاف (`:1162-1167`)، ثم يضع `assigned_driver_name` = الاسم النهائي **في نسخة في الذاكرة** للرحلات غير الملغاة الواردة في `tripAssignments` (`:1170-1177`)، ويستدعي `exportFahrtenbuch` من `src/utils/fahrtenbuchExport.ts` بأعمدة المصدر الأصلية واسم الورقة الأصلي (`:1215-1223`). المُصدِّر يستبدل عمود السائق بـ`assigned_driver_name || original_driver_name` (`fahrtenbuchExport.ts:63-64`، `:375-378`) ويكتب عبر SheetJS (`:399`). 🔎 رحلة ليست في `tripAssignments` تُصدَّر باسم `assigned_driver_name` المخزّن في القاعدة إن وُجد (مثلًا من تطبيق Monatsplanung سابق)، لا باسم السائق الأصلي.
- **الملف الناتج نسخة من الملف الأصلي لم يتغيّر فيها إلا اسم السائق.** لا علامة داخل الورقة على أنه «Historischer Abgleich»؛ العلامة الوحيدة اسم الملف `Historischer_Abgleich_Fahrtenbuch_<Monat>_<Jahr>.xlsx`. ✅ تحققتُ منه في الكود. 🔎 هذا الملف هو التعبير الملموس عن نقل رحلات حقيقية من سائق إلى الـInhaber.
- **PDF (Stundennachweis)** — `handleExportAllPdfs` `:1238-1272` و`handleExport` `:1351-1377`: `exportStundennachweisAsPdf` مع `isHistorical: true` و`historicalCorrections` و`historicalGrossReconciliation`، و`simulated` من `importsAreSimulated` (`:1256`). المُصيِّر `src/utils/stundennachweisPdfExport.ts` يطبع «Historischer Abgleich» تحت العنوان (`:346-348`)، و«Finale Summe:» في صفّ المجموع (`:452`)، وحاشية «Finale Summe = Plan-Ist aus rekonstruierten Fahrten + historische Korrektur.» (`:473-477`). اسم الملف `Historischer_Stundennachweis_<Name>_<Monat>_<Jahr>.pdf` (`:1135-1138`). أرقام الصفوف وأقساطها: PART_09 (E5، ISSUE 09-19).
- **«alles exportieren»** — `handleExportAllItems` `:1274-1349`: يصدّر الـFahrtenbuch **دون** فحص `row_count` الموجود في المسار المنفرد، ثم ملفات PDF. ✅ تحققتُ منه في الكود.

### 3.7 بوابات التحقق وجاهزية التصدير

✅ تحققتُ منه في الكود:

- `isExportable` (`:1381-1385`): الـInhaber يُصدَّر إذا `inhaberGeneratePdf` وGrundlohn > 0؛ السائق إذا لم يكن فوق الهدف، وله سعر، وهدف > 0، و`finalGross === target` **بالضبط**. 🔎 حالة حدّية: إجمالي يساوي الهدف + 1 سنت ليس «فوق الهدف» (`> target + 1`) ولا يُضاف له Ausgleich، فيُحجب عن التصدير دون أن يحمل علامة overTarget تشرح السبب.
- زرّ «التالي» في الخطوة 3 يتعطّل فقط إذا لم يكن أيّ سائق قابلًا للتصدير (`:2180-2181`).
- «unmovable» يظهر بوصفه مانعًا (`unmovableIsBlocking` `:1398`، التنبيهات `:2000-2035`) لكنه **عرض فقط**: زرّ الـFahrtenbuch يتطلب `tripAssignments` وحده (`:2217`). السائق المتأثر يُحجب PDF الخاص به لأنه يبقى فوق الهدف، أما ملف الـFahrtenbuch فيُصدَّر كاملًا.
- تشخيص الـFahrtenbuch (`:1180-1209`): `reihenfolgeOk` (`:1194-1199`) يقارن قائمة بخريطة مبنية منها فهو صحيح دائمًا، و`ok: true` ثابت (`:1209`). العرض في `:2260-2290` لذلك لا يستطيع أن يُظهر فشلًا.
- **لا فحص تداخل** للرحلات الأصلية أو الناتجة في هذا الوضع، ولا مفهوم «Originaldaten-Warnung». الفحص الوحيد للتداخل هو `canMoveToOwner` قبل النقل. لا يُفحص ما إذا كان الـInhaber يقود مركبة أخرى في الوقت نفسه إلا عبر رحلاته الموجودة في الاستيراد نفسه.

### 3.8 الاختبارات

✅ تحققتُ منه في الكود: لا ملف اختبار لـ`HistoricalReconciliationWizard` ولا لحسابه. `src/utils/shiftBlockEngine.scope.test.ts` (144 سطرًا) يختبر أن المحرّك لا يأخذ خريطة غياب، وأن `validateCoverage` و`enforceBlockCoverageInvariant` يحكمان بالـSchichten وحدها، وأن المعالج لا يقرأ ملاحظات السائق (`:135`). لا اختبار ذهبي (golden master) لـ`normalizeTripServiceDate` أو `groupRidesIntoBlocks` أو `mergeBlocksIfNeeded` أو `buildDriverPdfRows` أو النقل إلى الـInhaber. ISSUE 09-31 في PART_09 يغطي غياب الاختبارات لـE5.

### 3.9 تدفّق البيانات

```mermaid
flowchart TD
  A[fahrtenbuch_imports] -->|اختيار الاستيراد| B[fetchAllTrips: fahrtenbuch_trips غير الملغاة]
  D[drivers عبر selectableDrivers] --> C[buildDefaultConfigs]
  HR[(historical_reconciliation_drivers)] -->|السعر والهدف المحفوظان| C
  C -->|upsert تلقائي| HR
  R[(historical_reconciliations)] <-->|upsert ثم قراءة إعدادات Inhaber| W[Wizard Step 1]
  B --> E[إسناد بـ original_driver_id ثم بالاسم]
  E --> F[buildDriverPdfRows: groupRidesIntoBlocks + mergeBlocksIfNeeded + أقساط E5]
  F --> G{الإجمالي > الهدف؟}
  G -->|نعم| H[نقل كتل يومية كاملة إلى الـInhaber]
  H --> F
  G -->|لا| I[Ausgleich = الهدف - الإجمالي، Lohnart 1000]
  I --> J[DriverResult في الذاكرة فقط]
  J --> K[PDF: exportStundennachweisAsPdf isHistorical]
  J --> L[tripAssignments]
  L --> M[XLSX: exportFahrtenbuch مع أعمدة المصدر، الاسم فقط يتغيّر]
```

### 3.10 أنماط الفشل

- **الهدف يُبلغ دائمًا بالبناء.** ✅ لكل سائق قابل للتصدير `finalGross === target` بالتعريف؛ الرقم النهائي لا يتحقق من شيء، بل هو مدخل المستخدم معادًا إليه. 🔎 خطأ إدخال في الهدف يُنتج وثيقة «متطابقة» بالخطأ ذاته.
- **نقل رحلات حقيقية إلى شخص آخر في الوثائق.** ✅ رحلات سائق تُنسب في الـXLSX وفي PDF الـInhaber إلى الـInhaber، بقرار خوارزمي غرضه مطابقة رقم مالي. هذا هو النمط الذي رفضه القائم على الصيانة في 22.09.2026 (`BOUNDARY.md`)، ولا يزال قائمًا هنا.
- **انقطاع صامت عند 1000 صف** في استعلام المطابقة (`:664-688`) — أثره على الإدراج الافتراضي.
- **إعدادات Inhaber لا تبقى** بعد إعادة الفتح (`:714-761`).
- **عدم اتساق البوابة** بين مساري تصدير الـFahrtenbuch (`:1162-1167` مقابل `:1274-1349`).
- **تشخيص لا يفشل أبدًا** (`:1194-1209`).
- **الـInhaber بلا أجر**: الساعات المنقولة إليه بسعر صفري؛ الحاشية تقول «Plan-Ist aus rekonstruierten Fahrten» فتُقرّ بأنها «معاد بناؤها».
- **Ausgleich بالدقائق المقرّبة** في الجدول التصحيحي مقابل السنت الدقيق في المبلغ (`:1038-1042`، `:1068-1079`): الساعات × السعر لا تساوي المبلغ حرفيًّا.

### 3.11 حالة الوظائف في هذا الوضع

| الوظيفة | الحالة | الدليل |
|---|---|---|
| Driver Selection | IMPLEMENTED (مع استثناء السائقين غير النشطين — قرار مفتوح) | `:636-710` |
| Target Values | IMPLEMENTED (إدخال يدوي، يُحفظ) | `:819-842` |
| Hourly Rates | IMPLEMENTED (افتراضي من الملف، يُحفظ في جدول المعالج) | `:690-710`، `:819-842` |
| Inhaber Selection | PARTIALLY IMPLEMENTED (لا يبقى بعد إعادة الفتح) | `:714-761` |
| Calculation Engine | IMPLEMENTED، غير مختبَر | `:884-1131` |
| Database Persistence | PARTIALLY IMPLEMENTED (المدخلات فقط) | §3.5 |
| Validation | PARTIALLY IMPLEMENTED (تشخيص ثابت النجاح، مانع عرضي) | §3.7 |
| Ergebnis prüfen | IMPLEMENTED | `:1964-2188` |
| Excel Export | IMPLEMENTED (SheetJS، بلا علامة داخلية) | `:1142-1233` |
| PDF Export | IMPLEMENTED | `:1238-1377` |
| `computeGrossFromTrips` | DEPRECATED/ميتة: معرَّفة في `:372-394` ولا تُستدعى | grep |
| 11 دالة مُصدَّرة في `shiftBlockEngine.ts` (`detectOverlaps` `:375`، `detectTransferWarnings` `:406`، `checkRidesOutsidePreferredWindow` `:463`، `validateCoverage` `:493`، `buildCoverageSummary` `:597`، `insertPflichtnotiz` `:608`، `extendShiftsForSalary` `:668`، `enforceBlockCoverageInvariant` `:779`، `detectAndSplitLongShifts` `:850`، `compressSchichtenByDate` `:950`، `summarizeTransferWarnings` `:1011`) | LEGACY: لا مستدعٍ في كود الإنتاج؛ ثلاث منها تُذكر في الاختبارات فقط | grep؛ PART_09 ISSUE 09-25 |

## 4. الوضع الثاني: «Mit Arbeitsstunden» — `HistoricalWorkingHoursWizard`

### 4.1 الغرض بجملة واحدة
يأخذ Fahrtenbuch شهرٍ مضى، وأهدافَ ساعات كل سائق بحسب Lohnart كما يحسبها الـSteuerberater، ثم يوزّع كتلَ المركبات على السائقين ضمن تلك الأهداف، ويحمّل الفائضَ على المالك (Inhaber)، وإن لم يتّسع وقتُ المالك **يُزاح زمنُ الكتلة الفائضة** إلى نافذة فارغة، ثم يُخرج نسخةً معدّلة من ملف الـFahrtenbuch الأصلي (✅ المسار موثّق أدناه). هذا هو أوسع مسار في المستودع يغيّر — في المستند المُصدَّر — **سائقَ رحلات حقيقية ماضية وأوقاتَها** (انظر §9).

### 4.2 الواجهة والخطوات (Wizard Steps)
رأس الملف يَعِد بأربع خطوات (`HistoricalWorkingHoursWizard.tsx:1-11`)، لكن الواجهة الفعلية ثماني حالات `step` من 0 إلى 7 ✅؛ الرأس قديم.

| step | العنوان (de.ts) | الموضع | من يراه |
|---|---|---|---|
| 0 | `Monat & Fahrtenbuch` (`src/i18n/de.ts:3662`) | `:7662` | الجميع |
| 1 | `Lohnabrechnung-Zielwerte` (`de.ts:3664`) + مدير الأهداف `HistoricalHourTargetsManager` (`:7641`) + زر «Debug» (`:7901`) | `:7792` | الجميع |
| 2 | `Abgleich berechnen` (`de.ts:3666`)؛ زر التشغيل الآلي `handleAutoRun()` (`:7921`) وزر الحساب اليدوي `handleCompute()` (`:8162`) | `:8088` | الجميع |
| 3 | كتل المركبات (`VehicleBlocksView` `:668`) | `:8182`، `:8193` | مسار Debug/يدوي |
| 4 | توزيع السائقين النظاميين (`RegularDriverAssignmentView` `:975`) | `:8244`، `:8255` | Debug/يدوي |
| 5 | المالك بلا تعارض (`InhaberNonConflictView` `:1791`) | `:8320` | Debug/يدوي |
| 6 | المالك — أطول تعارض (`InhaberLongestConflictView` `:2115`) | `:8382` | Debug/يدوي |
| 7 | `Ergebnis der automatischen Berechnung` (`de.ts:3158`) عند `autoRunPhase === 'done' && !debugMode` | `:8441` | المسار الآلي |
| 7 | `InhaberFreeWindowSearchView` كاملاً (`:2914`) عند `debugMode` أو قبل انتهاء التشغيل | `:8618` | Debug |

✅ وضع Debug ليس علمًا في العنوان ولا صلاحية: هو `useState(false)` (`:6944`) يقلبه زرٌّ مرئي لكل مستخدم في الخطوة 1 (`:7901`)، وزرٌّ ثانٍ في نتيجة التشغيل الآلي (`:8607`). يترتّب على ذلك فرقٌ في بوابة التصدير (§4.7).

### 4.3 المدخلات
- **الاستيراد:** قائمة `fahrtenbuch_imports` للشركة (`:6970`)؛ المستخدم يختار الشهر والملف.
- **السائقون:** كل سائقي الشركة بلا ترشيح على الحالة (`:6990-7002`)، عمدًا، لأن سائقًا غادر قد يكون في بيانات شهر ماضٍ (تعليق في الموضع).
- **ملاحظات السائقين** ذات `exclude_from_plan` (`:7006-7020`): طلبٌ واحد بلا تقسيم صفحات ولا ترشيح زمني ✅ — يخضع لسقف 1000 صفّ الصامت (ISSUE 08-17).
- **إعدادات السائقين (driverConfigs):** تُبنى من رحلات الاستيراد المقسّمة صفحاتٍ، وفقط من الرحلات التي تحمل `original_driver_id` (`:7024-7067`)؛ المالك هو صاحب `employment_type = 'company_owner'`، والأجر بالساعة من `planning_hourly_rate`، وحدّا الراتب الأدنى والأعلى من السائق. 🔎 سائقٌ لا تحمل رحلاتُه معرّفًا لا يظهر في الإعدادات أصلًا.
- **الأهداف:** تُملأ مسبقًا من `historical_driver_hour_targets` باسم الشهر الألماني (`MONTHS_DE` `:93`، `:7071-7120`) — عمود `month` في هذا الجدول نصٌّ ألماني لا رقم (`schema.sql:2968-2986`)، على خلاف بقية جداول `historical_*`.
- **الملف الأصلي:** يُنزَّل من حاوية التخزين `fahrtenbuch-files` عند التصدير (`:4092`) لأنه «المصدر الوحيد للقيم الخام» (تعليق `:4087-4088`).

### 4.4 خطّ المحرّك (Calculation Engine) — كما يجري فعلًا
المسار الآلي `handleAutoRun` (`:7358-7483`) ✅:

1. **حفظ الإعدادات** `saveDriverConfigs()` أولًا (`:7322-7342`) — صامت عند الفشل (§4.5).
2. **قراءة الـFahrtenbuch:** `fetchAllTrips` (`:309-326`) مقسّمة صفحاتٍ ومرتّبة `trip_date, start_time, id`، بلا ترشيح `is_canceled` (يُستبعد الملغى داخل المحرّك).
3. **كتل المركبات:** `buildVehicleBlocksForHistoricalWorkingHours(trips)` بخياراتها الافتراضية (`historicalWorkingHoursCleanEngine.ts:536-742`؛ الخوارزمية في §6).
4. **السائقون النظاميون:** من الإعدادات المُدرجة غير المالكة (`:7408-7424`). ✅ `targetTotalSec` = `targetBaseH × 3600`، أي أنّ سقف **مجموع** ساعات السائق هو هدف Lohnart 1000 وحده، بينما ثواني 1000 في المحرّك هي النهارية 06:00–20:00 فقط (`historicalWorkingHoursCleanEngine.ts:60`، `:170`). ❓ هل 1000 في كشف الـSteuerberater «كل الساعات» أم «النهارية»؟ إن كانت النهارية فإن السقف يحجب ساعات الليل عن السائق؛ تعريف السلال في PART_09 (E1) ولا أكرّره (ISSUE 08-16).
5. **استبعاد الملاحظات:** خريطة فترات لكل سائق من ملاحظاته (`buildDriverPlanningExclusions` `:190`).
6. **التوزيع النظامي:** `assignRegularDriversToVehicleBlocks(p1, regularDrivers, assignmentStrategy, excls)` (`historicalWorkingHoursCleanEngine.ts:934`) — مرشّحوه الكتل ذات الحالة `valid` فقط؛ القاعدة في §6.
7. **المالك بلا تعارض** `runInhaberNonConflictStep` (`:367`): كل كتلة فائضة لا تتقاطع زمنيًا مع كتلة فائضة على مركبة أخرى تُعدّ للمالك «بلا تغيير وقت».
8. **أطول تعارض** `runInhaberLongestConflictStep` (`:483`): من الكتل المتعارضة يختار مجموعةً متوافقة للمالك.
9. **البحث عن نوافذ فارغة** `runInhaberFreeWindowSearch` (`:2611`): نوافذ المالك الفارغة يومًا بيوم في الشهر (`:2627-2639`، أيام تقويمية محلية، فلا خلل توقيت صيفي هنا).
10. **الاختيار الآلي** `autoSelectionResult` (`:3106`): لكل كتلة مفتوحة نافذةٌ تُوضع الكتلة في وسطها بفاصل ≥ 60 دقيقة قبلها وبعدها (`MIN_PUFFER_MS` `:3107`)، داخل الشهر، وبلا تقاطع مع انشغال المالك ولا المركبة ولا رحلات قائمة ولا ملاحظة استبعاد؛ يُفضَّل الأقرب إلى الوقت الأصلي.
11. **تطبيق الخطة** `handleApplyPlan` (`:3753`): `offsetMs = chosen.proposedStart − block.blockStartMs`، وتُزاح كل رحلة في الكتلة بالمقدار نفسه **ومعها** `Auftragseingang` و`Auftragsuebermittlung` و`Geplante Abholzeit` المقروءة من `raw_data_json` (`:3796-3821`)، والسائق الجديد `resolvedOwnerName ?? inhaberName` (`:3829`، `:3848`). الناتج `shiftMap` في الذاكرة.
12. **فحوص ما بعد التطبيق** (`:3880-4050`): تداخل رحلات المالك، تداخل كل مركبة، تعارض المُزاح مع رحلات لم تتحرّك (`:3896-3933`)، ورحلات سائقٍ مستبعدٍ بملاحظة (`:3939-3991`).
13. **بدائل الملاحظات** `driverNoteAlternatives` (`:3592`) و`handleApplyNoteAlternatives` (`:4544`): رحلةٌ **لم تُزح** لكن سائقها الأصلي مستبعدٌ بملاحظة في وقتها تُنسب في المستند إلى أفضل سائقٍ بديل (`noteReassignments`).
14. **التصدير** (§4.6) بعد بوابة §4.7.

✅ **المحرّك النظيف لا يستدعي هنا إلا دالتين:** `buildVehicleBlocksForHistoricalWorkingHours` و`assignRegularDriversToVehicleBlocks` (و`computeLohnartSeconds` عبر E8 `:5974`). خطوات المالك والإزاحة والتصدير **محليّة في ملف المعالج**، لا في المحرّك.

🔎 **التوزيع النظامي لا يصل إلى المستند.** `handleExportFahrtenbuch` لا يرقّع خانة `Fahrername` إلا لرحلات `shiftMap` أو `noteReassignments` (`:4239-4258`)، وكل رحلة أخرى تُنسخ خليّتها الأصلية كما هي. ولا تقرأ دالة التوزيع `originalDriverName` (الحقل مذكور في المحرّك في `:27`، `:570`، `:1953`، `:2100`، `:2657` فقط). النتيجة أن الخطوة 6 تختار سائقًا لكتلةٍ بحسب ميزانية أهدافه لا بحسب من قادها، فتحدّد «الفائض» على إسنادٍ افتراضي، بينما يُبقي المستند السائق الأصلي. وكذلك كتل الخطوتين 7 و8 (المالك «بلا تغيير وقت») لا تدخل `shiftMap` (تُملأ من `autoSelection` وحده `:3756`)، فلا يُكتب اسم المالك عليها في المستند ولا في E8 (`:5988`). ❓ أثرُ ذلك يتوقّف على من قاد تلك الكتل أصلًا؛ بوابة نطاق الرواتب في المسار الآلي تحسب على ما يُصدَّر فعلًا، فتمسك بعض الحالات (ISSUE 08-10).

### 4.5 الجداول المكتوبة والمقروءة (Database Persistence)
| الجدول | العملية | الموضع | ملاحظة |
|---|---|---|---|
| `fahrtenbuch_trips` | قراءة فقط (مقسّمة) | `:309-326`، `:7240-7254` | ✅ لا `update` ولا `.rpc(` في الملف كله |
| `fahrtenbuch_imports` | قراءة | `:6970` | |
| `drivers`، `driver_notes` | قراءة | `:6990-7020` | الملاحظات بلا تقسيم صفحات |
| `historical_reconciliations` | select ثم insert بـ`reconciliation_mode = 'working_hours'` | `:7305-7320` | ✅ المفتاح الفريد `(company_id, month, year)` بلا الوضع (`schema.sql:3965`)؛ إن وُجد صفّ Brutto للشهر نفسه فشل الإدراج، وابتلعه `catch { /* silent save */ }` (`:7338`) — ISSUE 08-08 |
| `historical_reconciliation_wh_drivers` | upsert بلا قراءة للخطأ | `:7336-7337` | أعمدة `actual_*` و`total_amount_cents` و`export_blocked` (`schema.sql:3052-3078`) لا يكتبها شيء، ولا يُقرأ الجدول في أي مكان (ISSUE 08-11) |
| `historical_wh_saved_plans` | `deleteChecked` ثم insert | `:7146-7218` (`:7162`، `:7180`) | ✅ غير ذرّي: حذفٌ ناجح ثم إدراجٌ فاشل يترك الشهر بلا خطة محفوظة (ISSUE 08-12)؛ `validation_summary_json` يُكتب `{}` دائمًا؛ `export_ready` من نتيجة البوابة الآلية (`:7191`) |
| `historical_driver_hour_targets` | select ثم update/insert لكل سائق، تحديث تلقائي بالمعرّف، ربط سائق | `HistoricalHourTargetsManager.tsx:128-163`، `:385-395`، `:425`، `:806-836` | ✅ نمط «اقرأ ثم اكتب» داخل حلقة (N+1 وسباق)؛ `update` بلا `updateChecked` على جدولٍ بوابتُه صفحة `documents` بحسب CLAUDE.md (غير مؤكد ضد قاعدة البيانات الحية)، فرفضُ الدور يُقرأ نجاحًا؛ و`handleSaveAsTargets` يتجاهل `{saved, errors}` ويعرض «تمّ» دائمًا (`:7344-7356`) — ISSUE 08-13 |
| `saved_stundennachweise` | — | — | ✅ لا يكتبه هذا الوضع؛ كاتباه `StundennachweisPage` و`MonatsplanungStundennachweisPreview` (§3.5) |
| `historical_time_adjustments`، `historical_block_adjustments`، `historical_payroll_targets`، `historical_reconciliation_results` | — | — | ✅ لا مرجع في `src/` إلا النسخ الاحتياطي (`src/utils/backup.ts:135-138`، `:212`) وقائمة الحذف المتسلسل (`driverStatus.ts:9`)؛ جداول موروثة من المحلّل المحذوف (§5) |

تُخزَّن الخطة المحفوظة بوصفها `shift_map_json` و`note_reassignments_json` و`driver_configs_json` و`boundary_rows_json` و`driver_hour_summary_json` (`:7132`، `:7180-7200`)؛ هذه هي «الحقيقة» الوحيدة المحفوظة لنتيجة الوضع.

### 4.6 التصدير
- **Fahrtenbuch XLSX (المسار الحيّ):** `handleExportFahrtenbuch` (`:4071-4329`). ينزّل الملف الأصلي من التخزين ويقرأه بـSheetJS (`raw: true`)، يكتشف صفّ العناوين بكلمات مفتاحية (`:4148-4160`)، ثم ينسخ كل خلية كما هي و**يرقّع** لرحلات `shiftMap`: `Fahrername`، بداية الرحلة ونهايتها، التاريخ، `Auftragseingang`، `Auftragsuebermittlung`، `Geplante Abholzeit` (`:4241-4254`)؛ ولرحلات `noteReassignments`: `Fahrername` وحده (`:4256-4261`). تُعاد ترتيب الصفوف بحسب الوقت الجديد. يرفض التصدير إن تغيّر سعرٌ أو كيلومتر (`:4273-4277`). يُكتب بـ`writeMarkedWorkbook` (`:4282`) مع علامة المحاكاة إن وُجدت (`hasSimulatedRides`)، وإن غاب ملف التخزين فمسار احتياطي `json_to_sheet` (`:4286-4327`).
- **إعادة تنزيل خطة محفوظة:** `reExportFahrtenbuchFromSavedPlan` (`:6371-6562`) **نسخة ثانية** من منطق الترقيع نفسه (ISSUE 08-14)، يُعرض زرّها فقط إن كان `export_ready` محفوظًا (`:7764`)، ولا يعيد أي فحص. ✅ إن غاب المالك من `driver_configs_json` يُكتب النصّ الحرفي `'Inhaber'` في خانة `Fahrername` لمستند قانوني (`:7259`) — ISSUE 08-15.
- **ملف بلا علامة داخلية:** المستند المُصدَّر يحمل اسم الملف الأصلي (`originalFileName ?? fahrtenbuch_neu_…` `:4282`) ولا شيء فيه يقول إنه نسخة معدّلة ولا أي الرحلات أُزيحت، بخلاف علامة `SIMULIERT` للمحاكي. ✅ (ISSUE 08-09).
- **PDF:** ✅ لا تصدير PDF في هذا الوضع (لا `jsPDF` ولا `exportStundennachweisAsPdf` في الملف). وحدة المعاينة `historicalWorkingHoursStundennachweisPreview.ts` (`buildStundennachweisPreview`) مستوردة غير مستدعاة (PART_09: E9).

### 4.7 بوابات التحقق وجاهزية التصدير — و«Originaldaten-Warnung»
- **البوابة الصلبة** `effectiveAllOk` (`:3718-3732`): لا طوابع غير صالحة، ولا تداخل للمالك، ولا تداخل مركبة، ولا تعارض مع رحلات قائمة، ولا كتل مختارة فشلت، وتطابق عدد الرحلات والملّي ثانية وأوقات الطلب، ولا رحلة بسائق مستبعد بقيت بلا بديل. `canExport` = ذلك + الرحلات محمّلة + مالكٌ واحد محلول (`:3735-3738`)؛ السبب النصي `exportBlockReason` (`:3739-3750`).
- **بوابة نطاق الرواتب (E8):** تعمل **فقط** داخل أثر `autoApply` (`:4355-4378`): `buildDriverHourSummary` → `buildFinalSalaryRangeSummary` → `validateFinalSalaryRanges`. ✅ زرّا التصدير في واجهة Debug (`:4567-4573`، `:5581-5585`) مشروطان بـ`canExport` وحده، فيمكن تنزيل مستندٍ يخرج فيه سائقٌ عن نطاق راتبه من وضع Debug (ISSUE 08-07). تحليل E8 نفسه في PART_09 (ISSUE 09-03، 09-26).
- **تاريخ عيبٍ صامت:** أربعة من فحوص البوابة كانت لا تجد شيئًا لأن `newStartMs` لم يكن يُملأ في `changedRides`؛ أُصلح ووُثّق في الموضع (`:3830-3837`) وفي `src/utils/intervalOverlap.test.ts:1-22`، لكن الاختبار ينسخ دالة التقاطع ولا يختبر الموضع الحيّ.
- **Originaldaten-Warnung مقابل التداخل الحاجب:** ✅ المحرّك يكشف تداخل رحلات المركبة نفسها في البيانات الأصلية (`historicalWorkingHoursCleanEngine.ts:582-612`) ويعلّم كتلتها `original_vehicle_overlap` بوصفه **تحذيرًا صلبًا** يجعل حالتها `invalid` (`:470-472`، `:505-507`)، فلا تُرشَّح لسائقٍ نظامي وتذهب إلى الفائض. وفي المعالج، رحلات الاستيراد الواقعة في فترات استبعاد (`existingImportedViolations` `:3549`) تُعرض جدولًا (`:5071-5099`) ولا تدخل `effectiveAllOk` — أي تحذير غير حاجب. أما التداخلات التي يصنعها المعالج (الإزاحة) فحاجبة. هذا يطابق قاعدة CLAUDE.md في الاتجاه العام، لكن رسالة `ORIGINAL_DRIVER_OVERLAP` المصنّفة `warning` (`historicalWorkingHoursCleanEngine.ts:2657-2661`) تعيش في `validateFinalFahrtenbuchRowsForOverlaps` غير المستدعاة (§7).
- **صفوف حدود المركبات:** ملخّص أول رحلة وآخرها لكل مركبة يُبنى في موضعين: `buildVehicleMonthBoundarySummary` (`:6611-6680`، عند بدء الحساب `:7402`، `:7511`) و`onFinalAssignmentReady` (`:4473-4488`، ويحلّ محلّه بعد التوزيع `:8560`)، ويُرسم (`:8177`، `:8499`) ويُحفظ في `boundary_rows_json` (`:7193`). كلاهما يقرأ البداية والنهاية **بموضع** أول قيمتين تشبهان التاريخ في `raw_data_json` (`:4438-4449`؛ `:6615-6660`). ✅ العمود من نوع `jsonb` (`tests/fixtures/schema.sql:2893`)، وPostgreSQL يرتّب مفاتيح كائن `jsonb` بحسب الطول ثم البايتات، لا بترتيب أعمدة الملف؛ وأطوال المفاتيح الستة الزمنية في عناوين الملف (`fahrtenbuchExport.ts:67`) هي: `Datum der Fahrt` 15، `Geplante Abholzeit` 18، `Uhrzeit des Fahrtendes` 22، `Uhrzeit des Fahrtbeginns` 24، `Datum/Uhrzeit Auftragseingang` 29، `Uhrzeit der Auftragsuebermittlung` 33. فإن طابقت القيم النمط فـ«البداية» المقروءة هي `Geplante Abholzeit` أو `Uhrzeit des Fahrtendes`، و«النهاية» هي التالية — أي أنّ الملخّص يعرض أوقاتًا خاطئة ويحفظها. ❓ صيغة القيم المخزّنة غير مؤكدة ضد قاعدة البيانات الحية. ويأخذ `onFinalAssignmentReady` السائق من `assigned_driver_name` قبل الأصلي (`:4462`) بخلاف المستند، ويخزّن رحلة الملاحظة بنهاية تساوي بدايتها (`:4434`). ملخّص عرض لا بوابة ولا مستند (ISSUE 08-18).

### 4.8 الاختبارات
- **Golden masters للمحرّك النظيف:** `lohnart.golden.test.ts:17`، `holidays.golden.test.ts:20` (حساب Lohnart والعطل؛ التحليل في PART_09)، و`lohnartDst.test.ts:25`، `rideTimestamps.test.ts:24`.
- `inhaberShiftWindowDst.test.ts` (330 سطرًا) يحرس `shiftOverlappingInhaberBlocks` و`shiftInhaberBlocks` في المحرّك الصفّي — **وكلاهما غير مستدعى** — بقراءة النصّ (`:280-312`)؛ أما مسار الإزاحة الحيّ (`runInhaberFreeWindowSearch`، `autoSelectionResult`، `handleApplyPlan`) فلا اختبار له، لأنه محليّ داخل مكوّن (ISSUE 08-06).
- `assignRegularDriversToVehicleBlocks` و`buildVehicleBlocksForHistoricalWorkingHours` بلا اختبار وحدة؛ يذكرهما `tripAnalysis/boundary.test.ts:142-161` فقط لمنع استيرادهما في مجلد التحليل.
- اختبارات المسح النصي (`driverReads.test.ts:132`، `moduleReadScope.test.ts:169`، `driverNotesScoping.test.ts:59`) تحرس قراءات المعالج لا منطقه.

### 4.9 تدفّق البيانات
```mermaid
flowchart TD
  IMP[(fahrtenbuch_imports)] --> S0[Step 0: Monat & Import]
  FT[(fahrtenbuch_trips, paged)] --> CFG[driverConfigs from trips :7024-7067]
  DRV[(drivers)] --> CFG
  TGT[(historical_driver_hour_targets)] --> CFG
  NOTES[(driver_notes, unpaged)] --> EXC[exclusions :190]
  CFG --> S1[Step 1: Zielwerte]
  S1 -->|silent| WHD[(historical_reconciliations + _wh_drivers)]
  S1 --> RUN[handleAutoRun :7358]
  FT --> RUN
  RUN --> P1[buildVehicleBlocks :536]
  P1 --> P2[assignRegularDrivers :934]
  EXC --> P2
  P2 -->|surplus| NC[Inhaber non-conflict :367]
  NC --> LC[Inhaber longest conflict :483]
  LC --> FWS[free-window search :2611]
  FWS --> SEL[autoSelection :3106]
  SEL --> AP[handleApplyPlan :3753 shiftMap re-times + Inhaber]
  AP --> CHK[checks :3880-4050]
  CHK --> ALT[note alternatives :4544 noteReassignments]
  ALT --> GATE{canExport :3735 + E8 salary gate only in auto :4355}
  GATE --> XLSX[handleExportFahrtenbuch :4071 patched copy of original file]
  BKT[(storage fahrtenbuch-files)] --> XLSX
  AP --> SAVE[(historical_wh_saved_plans delete+insert :7146)]
  SAVE --> REX[reExport :6371 second copy, no re-check]
  BKT --> REX
```

### 4.10 أنماط الفشل
1. وجود تسوية Brutto للشهر نفسه يُفشل إنشاء صفّ `historical_reconciliations` لهذا الوضع بصمت، فلا تُحفظ أهداف المعالج (ISSUE 08-08).
2. حذف الخطة المحفوظة ثم فشل الإدراج يُفقد الشهر خطته (ISSUE 08-12).
3. أكثر من 1000 ملاحظة سائق للشركة: تُقطع القائمة بصمت، فتسقط استبعاداتٌ قد تكون وجبت (ISSUE 08-17).
4. تنزيل من وضع Debug يتخطّى بوابة نطاق الرواتب (ISSUE 08-07).
5. إعادة تنزيل خطة محفوظة بلا مالك في إعداداتها تكتب `'Inhaber'` حرفيًا (ISSUE 08-15).
6. اختلاف بين ما يعرضه المعالج في الخطوتين 7–8 (المالك يأخذ الكتلة) وما يكتبه المستند (السائق الأصلي باقٍ) — 🔎 (ISSUE 08-10).
7. تغيّر اسم عمود في ملف المصدر يُخرج مطابقة العناوين بالكلمات المفتاحية (`:4120-4135`) عن الصواب؛ ترقيعٌ لا يجد العمود لا يُرقّع شيئًا بصمت 🔎.

### 4.11 حالة الوظائف في هذا الوضع
| الوظيفة | الحالة | الدليل |
|---|---|---|
| اختيار الشهر والاستيراد، الأهداف، التشغيل الآلي | IMPLEMENTED | `:7662`، `:7792`، `:7358-7483` |
| كتل المركبات (المحرّك النظيف) | IMPLEMENTED | `historicalWorkingHoursCleanEngine.ts:536-742` |
| التوزيع النظامي | IMPLEMENTED (أثره على المستند غير مباشر 🔎) | `:934` |
| خطوات المالك والإزاحة (محليّة في المعالج) | IMPLEMENTED، بلا اختبار | `:367`، `:483`، `:2611`، `:3106`، `:3753` |
| بوابة التصدير الصلبة | IMPLEMENTED | `:3718-3750` |
| بوابة نطاق الرواتب | PARTIALLY IMPLEMENTED (المسار الآلي وحده) | `:4355-4378` |
| تصدير Fahrtenbuch المعدّل | IMPLEMENTED | `:4071-4329` |
| حفظ الخطة وإعادة تنزيلها | IMPLEMENTED (غير ذرّي؛ نسخة مكرّرة) | `:7146-7218`، `:6371-6562` |
| حفظ إعدادات السائقين في `historical_reconciliation_wh_drivers` | PARTIALLY IMPLEMENTED (صامت، ويفشل مع وجود Brutto، ولا قارئ) | `:7305-7342` |
| PDF Stundennachweis | NOT IMPLEMENTED في هذا الوضع | لا استدعاء |
| `assignSurplusBlocksToInhaberWithoutTimeChange`، `shiftOverlappingInhaberBlocks`، `buildFinalBlockAssignmentSnapshot`، `validateHistoricalWorkingHoursExportReadiness` | LEGACY (مستوردة `:31-34`، غير مستدعاة) | §7 |
| `historicalRowLevelEngine.ts`، `historicalWorkingHoursFahrtenbuchExport.ts`، `historicalWorkingHoursStundennachweisPreview.ts` | LEGACY (المستورِد الوحيد هو المعالج، ولا يستدعي منها شيئًا `:62-76`) | §7 |
| حالات React `inhaberResult`، `shiftResult`، `snapshotResult`، `exportValidation`، `stundennachweisPreview`، `rowLevelEngineResult` | LEGACY (لا تُضبط إلا إلى `null` `:7367-7380`، `:7496-7506`) | |

## 5. الأسماء القديمة (§8.1): ما بقي، وما حُذف، وما لم يوجد قط

الحذف الكبير هو الالتزام `c3a8a8b` (09.09.2026): 35 ملفًا و19509 سطرًا محذوفًا ✅. «قبل الحذف» أدناه يعني `c3a8a8b^`.

| الاسم | موجود في 2018fe6؟ | الموضع / آخر موضع | المسؤولية | مستعمل؟ | ما حلّ محلّه / العلاقة |
|---|---|---|---|---|---|
| `HistoricalWorkingHoursWizard.tsx` | ✅ نعم | `src/components/`، 8777 سطرًا (11728 في الأساس `059bbf7`) | معالج وضع Arbeitsstunden كاملًا، ومعه خوارزميات المالك والإزاحة والتصدير | نعم، `CompanyPlannerPage` (§2) | — ؛ هو اليوم «المحرّك الفعلي» أكثر من المحرّك النظيف (§7) |
| `ManualTimeCorrectionPanel.tsx` | ❌ محذوف | كان `src/components/` (1477 سطرًا) | لوحة التصحيح اليدوي للأوقات + دوال الكتل المصدَّرة | لا | `historicalWorkingHoursCleanEngine.ts`؛ `Docs/TECHNICAL_REFERENCE.md:136`، `:809`، `:829-831` ما زال ينسب إليه محرّك الكتل (CLAUDE.md:576 ينبّه إلى ذلك) |
| `HistoricalWorkingHoursBlockEngine` | ❌ لم يوجد قط | لا في `src/` قبل الحذف ولا بعده ✅ | — | — | اسمٌ وصفي في الموجز؛ المقابل الفعلي `historicalWorkingHoursCleanEngine.ts` |
| `FahrtenbuchImportModal.tsx` | ✅ نعم | `src/components/`، 1458 سطرًا | استيراد ملف الـFahrtenbuch: يحلّل عبر `fahrtenbuchImportParser.ts`، يحفظ الرحلات عبر `useFahrtenbuch` (`:7`)، ويحتفظ بالبايتات الخام لرفعها إلى التخزين (`:339`)، ويرفض ملف المحاكاة (`findSimulationMarker` `:11`) | نعم: `FahrtenbuchPage`، `FahrtenbuchTripsView` | لا يستدعيه أيّ المعالجَين؛ لكنهما يقرآن ما ينتجه: صفوف `fahrtenbuch_trips` والملف في `fahrtenbuch-files` الذي يرقّعه وضع Arbeitsstunden |
| `stundennachweisPdfExport.ts` | ✅ نعم | `src/utils/`، 959 سطرًا | راسم PDF الـStundennachweis | نعم: معالج Brutto، `StundennachweisPage`، `MonatsplanungStundennachweisPreview`، `FinalizePlanningModal`، `DocumentsPage`، مولّدات الخطة الشهرية | وضع Arbeitsstunden **لا** يستعمله (§4.6) |
| `CompanyPlannerPage.legacy.tsx` | ❌ محذوف | كان `src/pages/` (4620 سطرًا) | النسخة السابقة لصفحة التخطيط | لا | `CompanyPlannerPage.tsx` |
| `runReconstructionSolver` | ❌ محذوف | `historicalReconstructionSolver.ts:528` قبل الحذف | محلّل «إعادة البناء» القديم لوضع الساعات | لا | المحرّك النظيف + خوارزميات المعالج المحليّة |
| `buildReconstructionUnits` | ❌ محذوف | `historicalReconstructionSolver.ts:230` قبل الحذف | تقطيع الرحلات إلى «وحدات» للمحلّل | لا | `buildVehicleBlocksForHistoricalWorkingHours` |
| `createReconstructionController` | ❌ محذوف | `historicalReconstructionSolver.ts:105` قبل الحذف | متحكّم تشغيل المحلّل (إيقاف/تقدّم) | لا | `handleAutoRun` وخطواته المرئية `AUTO_RUN_STEPS` (`:6568-6579`) |
| `buildVehicleBlocks` | ❌ محذوف (بنسختين) | `ManualTimeCorrectionPanel.tsx:288` و`vehicleBlockPlanner.ts:204` قبل الحذف | بناء كتل المركبات | لا | `buildVehicleBlocksForHistoricalWorkingHours`؛ ولا اسم مصدَّر مكرّر اليوم (CLAUDE.md، «Known defects») |
| `assignBlocksToRegularDrivers` | ❌ محذوف | `ManualTimeCorrectionPanel.tsx:453` قبل الحذف | توزيع الكتل على النظاميين | لا | `assignRegularDriversToVehicleBlocks` (`historicalWorkingHoursCleanEngine.ts:934`) |
| `detectOwnerOverlaps` | ❌ محذوف | `ManualTimeCorrectionPanel.tsx:556` قبل الحذف | كشف تداخل كتل المالك | لا | فحوص المعالج بعد التطبيق (`HistoricalWorkingHoursWizard.tsx:3880-4050`) و`runInhaberNonConflictStep` (`:367`) |
| `findOwnerOverflowSlots` | ❌ محذوف | `ManualTimeCorrectionPanel.tsx:597` قبل الحذف | إيجاد خانات لفائض المالك | لا | `runInhaberFreeWindowSearch` (`:2611`) + `autoSelectionResult` (`:3106`)؛ ونسختان غير مستدعاتين: `shiftOverlappingInhaberBlocks` (`historicalWorkingHoursCleanEngine.ts:1597`) و`shiftInhaberBlocks` (المحرّك الصفّي) |
| `expandToAdjustments` | ❌ محذوف | `ManualTimeCorrectionPanel.tsx:688` قبل الحذف | تحويل قرارات الكتل إلى صفوف `historical_time_adjustments` | لا | لا شيء يكتب تعديلات اليوم؛ الإزاحة تعيش في `shiftMap` وفي `historical_wh_saved_plans.shift_map_json` |
| `finalBlockAssignmentSnapshot` | ❌ لم يوجد في `src/` قط | `Docs/TECHNICAL_REFERENCE.md:877` وحده ✅ | — | — | المقابل الاسمي `buildFinalBlockAssignmentSnapshot` (`historicalWorkingHoursCleanEngine.ts:2026`) — **موجود وغير مستدعى** (§7) |
| `blockPhaseSummary` | ❌ لم يوجد قط | لا في `src/` قبل الحذف ولا بعده ✅ | — | — | — |
| `tripAssignments` | ✅ نعم | معالج Brutto وحده (§3.4) | خريطة رحلة → سائق داخل محرّك Brutto | نعم | لا علاقة له بوضع الساعات |
| `unresolvedUnits` | ❌ لم يوجد قط | ✅ | — | — | المقابل المفهومي اليوم `effectiveUnresolvedRides` (`HistoricalWorkingHoursWizard.tsx:3712`) |
| `historical_driver_hour_targets` | ✅ جدول حيّ | `schema.sql:2968-2986` (غير مؤكد ضد قاعدة البيانات الحية) | أهداف الساعات لكل سائق وشهر | نعم: `HistoricalHourTargetsManager.tsx` والمعالج (`:7071-7120`، `:7350`) | §4.5 |
| `historical_time_adjustments` | ✅ الجدول موجود في المخطط | `schema.sql:3108-3127` (غير مؤكد ضد قاعدة البيانات الحية) | كان يحفظ تعديلات الأوقات منفصلة عن الرحلات | **لا كاتب ولا قارئ في `src/`** إلا النسخ الاحتياطي (`backup.ts:135-138`) والحذف المتسلسل (`driverStatus.ts:9`) | LEGACY؛ CLAUDE.md ما زال يقدّمه بوصفه طريقة حفظ التصحيحات في «the historical wizard» — خلاف الكود (§7) |
| `reassign_fahrtenbuch_trip` | ✅ RPC موجود | المستدعي الوحيد `MonatsplanungStundennachweisPreview.tsx:3385` | نقل رحلة إلى سائق آخر في قاعدة البيانات | **ليس في أيّ المعالجَين** ✅ | المعالجان لا يكتبان `fahrtenbuch_trips` إطلاقًا؛ تغييرهما يقع في **المستند المُصدَّر** فقط (PART_07 للمسار القياسي) |

## 6. محرّك الكتل خطوةً خطوة (§8.2)

### 6.1 الطبقة الأولى — `buildVehicleBlocksForHistoricalWorkingHours` (المحرّك النظيف) ✅
المرجع: `src/utils/historicalWorkingHoursCleanEngine.ts`. الخطوات كما يعلنها رأس الملف (`:1-12`) وكما ينفّذها الكود:

| الخطوة | ما يحدث | الموضع |
|---|---|---|
| الإعداد | `maxGap` 60 د، `minBlock` 60 د، `maxBlock` 360 د، `shortMergeGap` 60 د؛ عدّاد معرّفات الكتل يُصفَّر في كل استدعاء | `:540-552` |
| A. التطبيع | لكل رحلة غير ملغاة (`:560`): المركبة، والبداية والنهاية عبر `resolveFullDatetime` (`:259-283`) الذي يقرأ مفاتيح `raw_data_json` **بالاسم**، ثم يعود إلى `trip_date` + `start_time`/`end_time` إن غابت؛ `parseFullDatetimeMs` يحلّل نصًّا بلا إزاحة زمنية فيُقرأ بالتوقيت المحلي (`:285-292`) | `:555-580` |
| كشف التداخل الأصلي | رحلتان على المركبة نفسها تتقاطعان في البيانات الأصلية → تُعلَّمان، وتُحفظ حتى 20 حالة للعرض | `:580-612` |
| B. التجميع | حسب المركبة، ثم الترتيب بالبداية | `:614-631` |
| C. السلسلة | رحلةٌ تبدأ خلال ≤ 60 د من نهاية **الرحلة السابقة** (لا من أقصى نهاية في السلسلة) تنضمّ إليها؛ التداخل (فجوة سالبة) ينضمّ دائمًا | `:633-650` |
| D. التقسيم | سلسلةٌ أطول من 360 د تُقسم تراجعيًا عند أفضل نقطة: يُقدَّم ما يجعل النصفين ≤ 360 د، ثم الأصغر في أطول النصفين، ثم الفجوة الأكبر، ثم الأقل في عدد الأنصاف القصيرة؛ ولا تُقسم أبدًا بين رحلتين متداخلتين — فإن لم تبق نقطة صالحة تبقى السلسلة طويلة | `splitChain` `:329-381` |
| E. الدمج | سلسلةٌ أقصر من 60 د تُدمج مع جارتها على المركبة نفسها إن كانت الفجوة ≤ 60 د والطول المدموج ≤ 360 د؛ 🔎 البحث يقف عند أقرب جار في كل اتجاه (`break`)، فلا يُجرَّب جارٌ أبعد | `mergeShortChains` `:383-447` |
| الإنهاء | تحذيرات صلبة (`missing_vehicle`، `missing_time`، `zero_duration`، `negative_duration`، `original_vehicle_overlap`) → الحالة `invalid`؛ وإلا `long` ثم `short` ثم `valid`؛ ثواني Lohnart تُحسب على **غلاف الكتلة** من أول بداية إلى آخر نهاية، بعطل سنة بداية الكتلة | `finalizeBlock` `:449-534` (`:457-471`، `:505-507`، `:529`) |
| الملخّص | لكل مركبة عدد الكتل والرحلات وتغطية الصفوف | `:689-710` |

🔎 حساب Lohnart على الغلاف يعني أنّ الفجوات بين الرحلات داخل الكتلة (حتى 60 د لكل فجوة) تُعدّ ساعات عمل؛ هذا قرار في المحرّك (PART_09، E1، ISSUE 09-01) وأثره هنا أن «ميزانية» السائق تُستهلك بالغلاف لا بزمن القيادة.

### 6.2 الطبقة الثانية — `assignRegularDriversToVehicleBlocks` ✅
`historicalWorkingHoursCleanEngine.ts:934-1215`:
1. المرشّحون: الكتل `valid` فقط (`:940`)؛ `short` و`long` و`invalid` تذهب فائضًا مباشرة (`:1201-1205`).
2. الترتيب: `hours_first` (الافتراضي في التوقيع `:937`) الأطول أولًا ثم الأبكر؛ `rides_first` الأكثر رحلات ثم الأكثف ثم الأبكر (`:944-960`).
3. لكل كتلة، لكل سائق: يُتخطّى من لا هدف له أو من بلغ مجموعه (`:1014-1017`)؛ ثم سقوف بسماحية ثانية واحدة: المجموع (`targetTotalSec`)، ثم 1000 و1500 و1501 و1510 والعطلة كلٌّ على حدة (`:1021-1044`)؛ ثم فترات الاستبعاد من الملاحظات (`driver_excluded_by_note` `:1058`)؛ ثم تداخلٌ **على مستوى الرحلة** مع ما سبق إسناده للسائق (`:1068`).
4. الاختيار بين المؤهَّلين: `balanced` أدنى نسبة إنجاز، `rides_first` أكبر متبقٍّ، `hours_first` أصغر متبقٍّ (أي «الأضيق ملاءمة») (`:1079-1107`)، وكسر التعادل بالمُسند ثم بالاسم.
5. لا مُؤهَّل → رفضٌ بسببٍ مسمّى (`:1149-1150`) والكتلة إلى الفائض.
6. ✅ لا تقرأ الدالة السائق الأصلي للكتلة إطلاقًا؛ الإسناد ميزانيّ بحت (§4.4).

### 6.3 الطبقة الثالثة — خطوات المالك المحليّة في المعالج ✅
`runInhaberNonConflictStep` (`HistoricalWorkingHoursWizard.tsx:367`) → `runInhaberLongestConflictStep` (`:483`) → `runInhaberFreeWindowSearch` (`:2611`) → `autoSelectionResult` (`:3106`) → `handleApplyPlan` (`:3753`) → بدائل الملاحظات (`:3592`، `:4544`). التفاصيل في §4.4، الخطوات 7–13. نظيرتاها في المحرّك (`assignSurplusBlocksToInhaberWithoutTimeChange` `:1303`، `shiftOverlappingInhaberBlocks` `:1597`) **لا تُستدعيان** (§9).

### 6.4 الفصل بين أصناف البيانات الأربعة
| الصنف | ما هو في هذا الوضع | أين يعيش | هل يُحفظ؟ |
|---|---|---|---|
| **بيانات التخطيط** (Planungsdaten) | أهداف Lohnart لكل سائق، الأجر بالساعة، تحديد المالك، فترات الاستبعاد من الملاحظات، ونتيجة التوزيع النظامي (إسناد افتراضي) | `historical_driver_hour_targets`، `driverConfigs`، `assignmentResult` | الأهداف نعم؛ `historical_reconciliation_wh_drivers` نسخة لا تُقرأ (ISSUE 08-11)؛ التوزيع لا |
| **اقتراحات التصحيح** (Korrekturvorschläge) | كتل المالك «بلا تغيير وقت»، النوافذ الفارغة، مرشّح `autoSelection` لكل كتلة، البديل الأفضل لكل رحلة مستبعدة | حالات React (`inhaberNcResult`، `inhaberLcResult`، `inhaberFwsResult`، `autoSelection`، `driverNoteAlternatives`) | لا |
| **التصحيحات الموثّقة** (dokumentierte Korrekturen) | `shiftMap` (وقت جديد + المالك + أوقات الطلب) و`noteReassignments` (سائق بديل) | `historical_wh_saved_plans.shift_map_json` و`note_reassignments_json` (`:7180-7200`)، **وداخل ملف XLSX المُصدَّر** | نعم، لكن بلا سبب لكل رحلة ولا صفّ تدقيق؛ `historical_time_adjustments` المصمَّم لذلك غير مستعمل (§5) |
| **بيانات الرحلات الفعلية** (Ist-Daten) | صفوف `fahrtenbuch_trips` (`raw_data_json`، السائق الأصلي) والملف الأصلي في `fahrtenbuch-files` | قاعدة البيانات والتخزين | لا يغيّرها هذا الوضع ✅ (لا `update` ولا `.rpc(`) |

✅ الفصل سليم **في قاعدة البيانات**: الرحلات الفعلية لا تُمسّ، والتصحيحات تُحفظ منفصلة. ✅ وهو **مفقود في المستند**: الـXLSX المُصدَّر يدمج التصحيحات في نسخة من الملف الأصلي، باسم الملف الأصلي، بلا عمود ولا علامة تميّز الرحلة المُزاحة أو المنقولة من الأصلية (ISSUE 08-09). من يستلم الملف لا يرى «اقتراحًا موثّقًا» بل «Fahrtenbuch»، وهذا هو موضع التماس مع BOUNDARY (§9).

## 7. اكتمال المعمارية ومصادر الحقيقة (§8.3)

### 7.1 الحكم على الاكتمال
- **Mit Brutto-Gehältern:** خطّ مكتمل من البداية إلى النهاية (اختيار، أهداف، محرّك، مراجعة، XLSX، PDF)، لكن نتائجه لا تُحفظ، ولا اختبار له، وغايته مطابقة رقمٍ ماليّ بنقل رحلات (§3.10). الحالة: IMPLEMENTED مع قيود.
- **Mit Arbeitsstunden:** خطّ يعمل ويُخرج مستندًا، لكن المعمارية التي يصفها CLAUDE.md («snapshot هو المصدر الوحيد» ومحرّك صفّي ووحدة تصدير ووحدة معاينة) **ليست هي التي تعمل**: ما يعمل هو المحرّك النظيف في طبقتيه الأوليين، ثم آلاف الأسطر من الخوارزميات والفحوص والتصدير داخل ملف مكوّن React واحد 🔎. الحالة: IMPLEMENTED (المسار الحيّ) / LEGACY (المسار الموثّق). ✅ (ISSUE 08-04)

### 7.2 مواضع تعدّد المصادر أو تناقض الحسابات
| # | الموضوع | المصادر المتنافسة | أيّها يحكم فعلًا | الدليل |
|---|---|---|---|---|
| 1 | الإسناد النهائي لكل رحلة | (أ) `buildFinalBlockAssignmentSnapshot` الموثّق؛ (ب) نتيجة `assignRegularDriversToVehicleBlocks`؛ (ج) `shiftMap` + `noteReassignments` + السائق الأصلي | (ج) في التصدير وE8 والخطة المحفوظة؛ (أ) لا يُستدعى؛ (ب) يُستعمل فقط لتحديد الفائض | `historicalWorkingHoursCleanEngine.ts:2026`؛ `HistoricalWorkingHoursWizard.tsx:4241-4261`، `:5984-5996` |
| 2 | اسم السائق في ملخّص حدود المركبات | `assigned_driver_name ?? original` مقابل المستند (الأصلي) | لا اتساق؛ الملخّص يُحفظ في `boundary_rows_json` | `:4462` (ISSUE 08-18) |
| 3 | قراءة أوقات `raw_data_json` | `resolveFullDatetime` بالاسم (المحرّك وE8)؛ `parseRawTs` بالاسم (`:3759`)؛ قراءة **بالموضع** في `onFinalAssignmentReady` (`:4438-4449`) وفي `buildVehicleMonthBoundarySummary` (`:6611-6680`، يُستدعى في `:7402` و`:7511`) رغم تعليقه «using the same logic as the engine» (`:6614`) | المحرّك وE8 والتصدير بالاسم؛ القراءتان الموضعيتان تغذّيان ملخّص الحدود وحده | الآلية في §4.7؛ ISSUE 08-18 |
| 4 | ساعات Lohnart | (أ) غلاف الكتلة في المحرّك (يشمل الفجوات) لميزانية التوزيع؛ (ب) E8 لكل رحلة (`:5931`) لبوابة الرواتب وللملخّص المحفوظ | (ب) للمستند والبوابة؛ (أ) لتحديد الفائض — فالسائق قد «يمتلئ» في التوزيع بساعات لن تظهر في E8 | PART_09: ISSUE 09-26، 09-03 |
| 5 | معنى هدف 1000 | سقف «المجموع» = هدف 1000 (`:7414-7423`)، بينما ثواني 1000 في المحرّك نهارية فقط (`historicalWorkingHoursCleanEngine.ts:60`، `:170`) | ❓ يتوقّف على تعريف الـSteuerberater | ISSUE 08-16 |
| 6 | هوية المالك | `driverConfigs.isOwner` (اسم حقيقي) مقابل النصّ الحارس `'Inhaber'` الذي يُقارن به E8 (`:5988`) ويُكتب حرفيًا في إعادة التنزيل (`:7259`) | الاسم الحقيقي إن وُجد | ISSUE 08-15 |
| 7 | أهداف الساعات | `historical_driver_hour_targets` (بالشهر الألماني، يُقرأ ويُكتب) مقابل `historical_reconciliation_wh_drivers` (يُكتب ولا يُقرأ) | الأول | ISSUE 08-11، 08-13 |
| 8 | منطق التصدير | `handleExportFahrtenbuch` (`:4071-4329`) و`reExportFahrtenbuchFromSavedPlan` (`:6371-6562`)، نسختان من الترقيع نفسه؛ والثانية بلا إعادة فحص | كلاهما حيّ | ISSUE 08-14 |
| 9 | العطل | `getGermanNationalHolidays` (المحرّك النظيف) وجدول Brutto الخاص | كلٌّ في وضعه | PART_09: ISSUE 09-22 |
| 10 | فجوة الكتلة | 60 د في المحرّك النظيف (`:542-552`) مقابل `BLOCK_SEPARATOR_GAP_MINUTES = 90` في Brutto (`shiftBlockEngine.ts:31`)؛ وفي المسار القياسي 60 (`monatsplanungPhase1.ts:8`) | الشهر نفسه يُقطَّع كتلًا مختلفة بحسب الوضع (موثّق في CLAUDE.md «Known defects») | ✅ |
| 11 | قائمة السائقين | Brutto يُسقط غير النشطين (`selectableDrivers`، `HistoricalReconciliationWizard.tsx:655`)؛ Arbeitsstunden يحمّل الجميع عمدًا لأن شهرًا ماضيًا قد يضمّ من غادر (`HistoricalWorkingHoursWizard.tsx:6990-7002`) | قاعدتان متعاكستان لسؤال واحد | ISSUE 08-19 |
| 12 | كشف ملف المحاكاة | Brutto: `importsAreSimulated` (`HistoricalReconciliationWizard.tsx:19`)؛ Arbeitsstunden: `hasSimulatedRides` (`:78`) | 🔎 أداتان لسؤال واحد؛ لم أقارن سلوكهما | ❓ |

### 7.3 ما هو مصدر الحقيقة إذن؟
- **للرحلات الفعلية:** `fahrtenbuch_trips` والملف الأصلي في التخزين — لا يمسّهما أيّ الوضعين ✅.
- **لنتيجة وضع Arbeitsstunden:** الثلاثي `shiftMap` + `noteReassignments` + الرحلات غير المُزاحة بسائقها الأصلي، كما يحفظه `historical_wh_saved_plans` ويعيد بناءه التصدير — **لا** `buildFinalBlockAssignmentSnapshot`.
- **لنتيجة وضع Brutto:** الذاكرة وحدها؛ ما لم يُصدَّر لا يبقى (§3.5).
- **تناقضات CLAUDE.md مع الكود (الكود يحكم):**
  1. «The snapshot produced by `buildFinalBlockAssignmentSnapshot` is the **sole** source of truth for Stundennachweis PDF rows, Lohnart actuals, export validation, name validation, and the Fahrtenbuch XLSX driver overlay» — الدالة لا تُستدعى؛ لا PDF في هذا الوضع؛ والبقية تُحسب من `shiftMap` وE8 ✅.
  2. «The wizard also pulls in three sibling modules: `historicalRowLevelEngine.ts`… `historicalWorkingHoursFahrtenbuchExport.ts`… `historicalWorkingHoursStundennachweisPreview.ts`» — تُستورد منها أنواعٌ وأسماء فقط، ولا تُستدعى دالة منها ✅.
  3. «time corrections in the historical wizard are stored as separate `historical_time_adjustments` rows» — لا كاتب للجدول في `src/` ✅؛ التصحيحات في `historical_wh_saved_plans` (ISSUE 08-05).
  4. «Overlaps that already exist in the raw imported data … surface as amber "Originaldaten-Warnung" that does **not** block export» — صحيح في الاتجاه (لا يحجب التصدير)، لكن الكتلة ذات التداخل الأصلي تُعلَّم `invalid` وتُرسل كلها إلى فائض المالك (§4.7)، وأين تُرسم الرسالة الكهرمانية: في دالة غير مستدعاة (`historicalWorkingHoursCleanEngine.ts:2657-2661`) ✅.
  5. «`HistoricalWorkingHoursWizard.tsx` (~8.8k lines)» صحيح اليوم (8777)؛ وعبارة «`AutoShiftPlanView` … deleted in `1315797`» متسقة مع غيابه.

## 8. هل يشترك الوضعان في الكود؟

✅ **لا يشتركان في أيّ حساب.** ما يشتركان فيه:
| المشترك | التفصيل | الدليل |
|---|---|---|
| نقطة الدخول | `CompanyPlannerPage` ترسم أحدهما بحسب `planningMode` | §2 |
| صفّ `historical_reconciliations` | المفتاح الفريد `(company_id, month, year)` لا يضمّ الوضع (`schema.sql:3965`)، والتصادم غير متناظر ✅: Brutto يعمل `upsert` على هذا المفتاح **دون** `reconciliation_mode` (`HistoricalReconciliationWizard.tsx:716-731`)، فإن سبقه Arbeitsstunden أعاد استعمال صفّه نفسه — يبقى الوضع `working_hours` (القيمة الافتراضية `brutto_salary` لا تُطبَّق إلا عند الإدراج، `schema.sql:3097`) وتُعلَّق سائقو Brutto عليه؛ وإن سبق Brutto فإن Arbeitsstunden يبحث بـ`.eq('reconciliation_mode','working_hours')` فلا يجد، ثم يفشل إدراجه على المفتاح الفريد بصمت (`HistoricalWorkingHoursWizard.tsx:7305-7320`، `:7338`) | ISSUE 08-08 |
| نوع `FahrtenbuchTrip` و`supabase` | استيراد مشترك فقط | `HistoricalReconciliationWizard.tsx:25`، `:32`؛ `HistoricalWorkingHoursWizard.tsx:19`، `:27` |

وما يفترقان فيه:
| الجانب | Brutto | Arbeitsstunden |
|---|---|---|
| محرّك الكتل | `shiftBlockEngine.ts` (فجوة 90 د) | `historicalWorkingHoursCleanEngine.ts` (فجوة 60 د) + خوارزميات محليّة |
| Lohnart/العطل | خاصّ بالمعالج والمحرّك (PART_09: E5) | `computeLohnartSeconds` / `getGermanNationalHolidays` (PART_09: E1) وE8 في المعالج |
| تصدير Fahrtenbuch | `exportFahrtenbuch` (`fahrtenbuchExport.ts`، `HistoricalReconciliationWizard.tsx:33`) — يبني جدولًا من الصفوف | ترقيع نسخة من الملف الأصلي + `writeMarkedWorkbook` (`HistoricalWorkingHoursWizard.tsx:78`) |
| PDF | `stundennachweisPdfExport.ts` (`:34-40`) | لا شيء |
| كشف المحاكاة | `importsAreSimulated` (`:19`) | `hasSimulatedRides` (`:78`) |
| السائقون | النشطون فقط (`selectableDrivers` `:655`) | الجميع (`:6990-7002`) — ISSUE 08-19 |
| الحفظ | المدخلات فقط | المدخلات + خطة كاملة في `historical_wh_saved_plans` |

✅ **أثرٌ يتجاوز الوضع:** `computeLohnartSeconds` و`getGermanNationalHolidays` من المحرّك النظيف يستوردهما أيضًا المسار القياسي للخطة الشهرية (`monthlyPlanPayrollSummary.ts:75-78`، `monthlyPlanStundennachweis.ts:111-114`)، وهما محروستان بـgolden masters. فأيّ تعديل على قاعدة حساب الساعات في المحرّك النظيف يغيّر أرقام الخطة الشهرية القياسية أيضًا (ISSUE 08-20؛ التحليل في PART_09).

## 9. دوالّ إعادة إسناد الرحلات الماضية المذكورة في BOUNDARY: ما بقي منها

القيد المسجّل (22.09.2026): نقل رحلات حقيقية ماضية من السائقين إلى المالك أو إعادة توقيتها لتطابق الرواتب رُفض لأنه يُنتج سجلاتٍ قانونيةً غير صحيحة، والكود القائم الذي يفعل ذلك وُسم «لا يُوسَّع». الجدول يقتصر على ما يقع في نطاق هذا الجزء، ويحيل الباقي.

| الدالة / الموضع | موجودة في 2018fe6؟ | مستدعاة؟ | ماذا تغيّر | أين يظهر التغيير |
|---|---|---|---|---|
| نقل المالك في معالج Brutto | ✅ نعم (`HistoricalReconciliationWizard.tsx:953-1017`) | نعم | تنسب رحلات سائقٍ إلى الـInhaber لمطابقة رقم Brutto | XLSX وPDF المُصدَّران؛ لا قاعدة البيانات (ISSUE 08-01) |
| `assignRegularDriversToVehicleBlocks` | ✅ نعم (`historicalWorkingHoursCleanEngine.ts:934`) | نعم، من المعالج (`HistoricalWorkingHoursWizard.tsx:7434`، `:7562`)، ومن المحرّك الصفّي الميت (`historicalRowLevelEngine.ts:838`) | إسناد ميزانيّ للكتل يتجاهل السائق الأصلي | لا يصل إلى المستند؛ يحدّد الفائض الذي يُحمَّل على المالك (§4.4) |
| `assignSurplusBlocksToInhaberWithoutTimeChange` | ✅ نعم (`:1303`) | ❌ لا مستدعٍ في `src/` ولا في الاختبارات | — | LEGACY |
| `shiftOverlappingInhaberBlocks` | ✅ نعم (`:1597`) | ❌ في الإنتاج؛ يستدعيه الاختبار وحده (`inhaberShiftWindowDst.test.ts:107`) ويقرأ نصّه (`:299`) | — | LEGACY محروس باختبار |
| **النظائر المحليّة في معالج Arbeitsstunden** — `runInhaberNonConflictStep` `:367`، `runInhaberLongestConflictStep` `:483`، `runInhaberFreeWindowSearch` `:2611`، `autoSelectionResult` `:3106`، `handleApplyPlan` `:3753` | ✅ نعم | نعم | **تعيد توقيت** رحلات حقيقية (البداية، النهاية، التاريخ، وثلاثة أوقات طلب) وتنسبها إلى المالك | ملف XLSX المُصدَّر باسم الملف الأصلي، و`historical_wh_saved_plans` (ISSUE 08-02) |
| بدائل الملاحظات — `driverNoteAlternatives` `:3592`، `handleApplyNoteAlternatives` `:4544` | ✅ نعم | نعم | تنسب رحلةً **لم تُزح** من سائقها الأصلي إلى سائق آخر | ملف XLSX المُصدَّر (`:4256-4261`) (ISSUE 08-03) |
| `reassign_fahrtenbuch_trip` (RPC) | ✅ موجود | ليس في أيّ المعالجَين ✅ | — | المسار القياسي فقط (`MonatsplanungStundennachweisPreview.tsx:3385`) — PART_07 |
| `repairFinalOverlaps` (`monatsplanungRepairPass.ts:318`)، `assignBlocksPhase3` (`monatsplanungPhase3.ts:1289`)، حلقة النقل في معاينة الـStundennachweis، `StundennachweisPage.generatePlan` (`StundennachweisPage.tsx:733`) | ✅ كلها موجودة | خارج نطاق هذا الجزء | — | PART_07 |

✅ **ما يلزم تسجيله بدقّة:** القائمة في BOUNDARY تسمّي دوالّ المحرّك النظيف، لكن ما يعيد التوقيت فعلًا في وضع Arbeitsstunden ليس منها، بل خوارزميات مكتوبة داخل المكوّن — ولا يذكرها القيد بالاسم. ✅ ولا أحد الوضعين يكتب `fahrtenbuch_trips` (لا `update` ولا `.rpc(` في الملفين)؛ التغيير يقع في **المستند المُصدَّر**، وهو ما يتسلّمه الـSteuerberater أو جهة التدقيق. 

💡 لا أوصي بتوسيع أيٍّ من هذه المسارات. ما يتّسق مع النطاق المشروع الذي سجّله BOUNDARY («documented corrections of proven errors» مع حفظ الأصل وبيان المصدر): أن يحمل أيّ ملف يخرج من هذين المعالجين علامةً داخلية لا تُنزع تقول إنه إعادة بناء وليس سجلًّا فعليًّا، وأن يُعرض لكل رحلة متغيّرة الأصلُ والسببُ، وأن يُحسم مصير المسارات المحليّة (`handleApplyPlan` وبدائل الملاحظات ونقل المالك في Brutto) بقرار صريح من المالك، لأن الإبقاء عليها كما هي يُخرج ملفات لا يميّزها شيء عن الـFahrtenbuch الأصلي. القرار للمالك لا لهذا التدقيق.

## سجل النطاق لهذا الجزء (Scope Ledger)

**نقطة التدقيق:** الاستشهادات بأرقام الأسطر عند `2018fe6`؛ شجرة العمل عند `9ca6e33`، ولم يتغيّر بينهما أيّ ملف من الملفات الأساسية لهذا الجزء (§1). لم يُشغَّل أيّ اختبار أو بناء، ولم يُستعلم أيّ قاعدة بيانات.

**الملفات المفحوصة: 39** — أهمّها:
`src/pages/CompanyPlannerPage.tsx`، `src/components/HistoricalReconciliationWizard.tsx`، `src/utils/shiftBlockEngine.ts`، `src/components/HistoricalWorkingHoursWizard.tsx` (مقتطفات)، `src/utils/historicalWorkingHoursCleanEngine.ts`، `src/utils/historicalRowLevelEngine.ts`، `src/utils/historicalWorkingHoursFahrtenbuchExport.ts`، `src/utils/historicalWorkingHoursStundennachweisPreview.ts`، `src/components/HistoricalHourTargetsManager.tsx`، `tests/fixtures/schema.sql`، `src/App.tsx`، `src/components/Sidebar.tsx`، `src/utils/simulatedRides/marker.ts`، `src/utils/fahrtenbuchExport.ts`، `src/utils/stundennachweisPdfExport.ts`، `src/components/FahrtenbuchImportModal.tsx`، `src/utils/driverStatus.ts`، `src/utils/backup.ts`، `src/i18n/de.ts`، `src/utils/monthlyPlanPayrollSummary.ts`، `src/utils/monthlyPlanStundennachweis.ts`، `src/utils/monatsplanungPhase1.ts`، `src/utils/monatsplanungPhase3.ts`، `src/utils/monatsplanungRepairPass.ts`، `src/pages/StundennachweisPage.tsx`، `src/components/MonatsplanungStundennachweisPreview.tsx`، `supabase/migrations/20261027120000_company_module_write_gate.sql`، الاختبارات `intervalOverlap.test.ts`، `inhaberShiftWindowDst.test.ts`، `lohnart.golden.test.ts`، `holidays.golden.test.ts`، `lohnartDst.test.ts`، `rideTimestamps.test.ts`، `tripAnalysis/boundary.test.ts`، `driverReads.test.ts`، `moduleReadScope.test.ts`، `driverNotesScoping.test.ts`، ثم `CLAUDE.md` و`Docs/TECHNICAL_REFERENCE.md`؛ وتاريخ git عند `059bbf7` و`c3a8a8b^`.

**الجداول: 14** (+ حاوية التخزين `fahrtenbuch-files`): `historical_reconciliations`، `historical_reconciliation_drivers`، `historical_reconciliation_wh_drivers`، `historical_wh_saved_plans`، `historical_driver_hour_targets`، `historical_time_adjustments`، `historical_block_adjustments`، `historical_payroll_targets`، `historical_reconciliation_results`، `saved_stundennachweise`، `fahrtenbuch_trips`، `fahrtenbuch_imports`، `drivers`، `driver_notes` — كلها «غير مؤكد ضد قاعدة البيانات الحية».

**الوحدات: 15 · الدوالّ ومواضع المنطق المفحوصة: نحو 65 · المحرّكات: 7** — محرّك Brutto (`shiftBlockEngine.ts`، E5)، المحرّك النظيف (الكتل + التوزيع + E1)، الخطّ المحليّ في معالج Arbeitsstunden، E8 (`buildDriverHourSummary`)، والثلاثة الميتة: المحرّك الصفّي، وحدة التصدير، وحدة المعاينة (E9).

**القضايا (36):**
```
ISSUE 08-01 | P1 | Brutto owner transfer re-attributes real past trips to the Inhaber in exported XLSX/PDF to hit a gross figure | src/components/HistoricalReconciliationWizard.tsx:954 | verified
ISSUE 08-02 | P1 | Arbeitsstunden apply re-times real past trips (start, end, date, 3 order times) and attributes them to the Inhaber in the exported Fahrtenbuch | src/components/HistoricalWorkingHoursWizard.tsx:3753 | verified
ISSUE 08-03 | P1 | Note alternatives rewrite the Fahrername of unmoved real trips in the exported Fahrtenbuch | src/components/HistoricalWorkingHoursWizard.tsx:4544 | verified
ISSUE 08-04 | P2 | Documented WH architecture is not the running one: snapshot, readiness validator and three sibling modules are never called; CLAUDE.md "sole source of truth" is false | src/utils/historicalWorkingHoursCleanEngine.ts:2026 | verified
ISSUE 08-05 | P3 | historical_time_adjustments and three other historical_* tables have no writer or reader in src; CLAUDE.md says corrections are stored there | tests/fixtures/schema.sql:3108 | verified
ISSUE 08-06 | P2 | WH live owner/re-timing algorithms are component-local and untested; tests guard only their uncalled engine twins | src/components/HistoricalWorkingHoursWizard.tsx:2611 | verified
ISSUE 08-07 | P2 | Debug-mode export buttons bypass the salary-range gate that only autoApply enforces | src/components/HistoricalWorkingHoursWizard.tsx:4567 | verified
ISSUE 08-08 | P2 | UNIQUE(company_id, month, year) shared by both modes: WH silently fails after Brutto; Brutto reuses a WH row that keeps mode working_hours | tests/fixtures/schema.sql:3965 | verified
ISSUE 08-09 | P1 | Exported reconstructed Fahrtenbuch carries the original file name and no internal marker of re-timed or reassigned rows | src/components/HistoricalWorkingHoursWizard.tsx:4282 | verified
ISSUE 08-10 | P2 | Phase-2 assignment ignores the original driver and Inhaber blocks from steps 4/5 never enter shiftMap, so screen and export can disagree | src/components/HistoricalWorkingHoursWizard.tsx:3756 | inferred
ISSUE 08-11 | P3 | historical_reconciliation_wh_drivers is written silently and never read; its actual_* columns are never written | src/components/HistoricalWorkingHoursWizard.tsx:7336 | verified
ISSUE 08-12 | P2 | Saved WH plan replaced by delete-then-insert, not atomic | src/components/HistoricalWorkingHoursWizard.tsx:7162 | verified
ISSUE 08-13 | P2 | Hour targets: select-then-write per driver (race, N+1), updates without updateChecked, save-as-targets reports success regardless | src/components/HistoricalHourTargetsManager.tsx:128 | verified
ISSUE 08-14 | P2 | Fahrtenbuch patch logic duplicated in reExportFahrtenbuchFromSavedPlan with no re-validation | src/components/HistoricalWorkingHoursWizard.tsx:6371 | verified
ISSUE 08-15 | P2 | Saved-plan download writes the literal 'Inhaber' into Fahrername when no owner is configured | src/components/HistoricalWorkingHoursWizard.tsx:7259 | verified
ISSUE 08-16 | P2 | Regular driver total cap equals the Lohnart-1000 target while the engine's 1000 seconds are 06:00-20:00 only | src/components/HistoricalWorkingHoursWizard.tsx:7423 | unverified
ISSUE 08-17 | P3 | driver_notes read unpaginated (silent 1000-row cap) | src/components/HistoricalWorkingHoursWizard.tsx:7008 | verified
ISSUE 08-18 | P3 | Vehicle boundary summary reads raw_data_json datetimes by position; jsonb key order puts Fahrtende/Abholzeit first; persisted in boundary_rows_json | src/components/HistoricalWorkingHoursWizard.tsx:6611 | verified
ISSUE 08-19 | P3 | Opposite driver-selection rules between modes (Brutto active only, WH all) | src/components/HistoricalReconciliationWizard.tsx:655 | verified
ISSUE 08-20 | P3 | Clean engine Lohnart/holiday functions are shared with the standard monthly plan; a change ripples there | src/utils/monthlyPlanPayrollSummary.ts:75 | verified
ISSUE 08-21 | P2 | Brutto Inhaber settings overwritten on every open | src/components/HistoricalReconciliationWizard.tsx:714 | verified
ISSUE 08-22 | P2 | Brutto Fahrtenbuch match query unpaginated (silent 1000-row cap) | src/components/HistoricalReconciliationWizard.tsx:664 | verified
ISSUE 08-23 | P2 | Brutto export-all path skips the row_count check the single export enforces | src/components/HistoricalReconciliationWizard.tsx:1274 | verified
ISSUE 08-24 | P3 | Brutto Fahrtenbuch diagnostics cannot fail (tautological comparison, constant ok) | src/components/HistoricalReconciliationWizard.tsx:1194 | verified
ISSUE 08-25 | P2 | Brutto "unmovable" blocks are display-only; the full Fahrtenbuch still exports | src/components/HistoricalReconciliationWizard.tsx:2217 | verified
ISSUE 08-26 | P3 | Brutto results never persisted; result columns unwritten | src/components/HistoricalReconciliationWizard.tsx:766 | verified
ISSUE 08-27 | P2 | Brutto final gross equals the target by construction, so the document verifies nothing | src/components/HistoricalReconciliationWizard.tsx:1045 | verified
ISSUE 08-28 | P3 | Brutto rounding: Ausgleich in rounded minutes vs exact cents; +1 cent tolerance edge | src/components/HistoricalReconciliationWizard.tsx:1035 | verified
ISSUE 08-29 | P3 | computeGrossFromTrips defined and never called | src/components/HistoricalReconciliationWizard.tsx:372 | verified
ISSUE 08-30 | P3 | Eleven exported shiftBlockEngine functions have no caller | src/utils/shiftBlockEngine.ts:375 | verified
ISSUE 08-31 | P2 | Brutto pipeline has no tests (see ISSUE 09-31) | src/utils/shiftBlockEngine.ts:31 | verified
ISSUE 08-32 | P3 | CompanyPlannerPage: reconciliationMode written never read; planningMode 'historical' unreachable | src/pages/CompanyPlannerPage.tsx:101 | verified
ISSUE 08-33 | P3 | WH wizard: stale 4-step header for 8 steps, six dead result states, validation_summary_json always {} | src/components/HistoricalWorkingHoursWizard.tsx:1 | verified
ISSUE 08-34 | P3 | Block merge tries only the adjacent same-vehicle chain on each side | src/utils/historicalWorkingHoursCleanEngine.ts:383 | inferred
ISSUE 08-35 | P3 | resolveFullDatetime fallback (trip_date + time) has no cross-midnight correction | src/utils/historicalWorkingHoursCleanEngine.ts:259 | inferred
ISSUE 08-36 | P3 | Two different simulated-file detectors for the two modes | src/components/HistoricalReconciliationWizard.tsx:19 | unverified
```

**ما تعذّر فحصه:**
- قاعدة البيانات الحية: وجود الجداول الأربعة عشر وقيودها وسياساتها، وصيغة القيم الزمنية في `raw_data_json` (تحسم مدى ISSUE 08-18)، وهل توجد شهور فيها صفّان متصادمان (ISSUE 08-08).
- التشغيل: لم يُشغَّل أيّ اختبار أو بناء أو معالج؛ كل حكم على السلوك قراءةٌ للكود.
- معالج Arbeitsstunden قُرئ مقتطفاتٍ لا كاملًا؛ أجزاء العرض في `InhaberNonConflictView` و`InhaberLongestConflictView` و`InhaberFreeWindowSearchView` وتفاصيل `runInhaberLongestConflictStep` لم تُقرأ سطرًا سطرًا.
- الوحدات الثلاث الميتة فُحصت لمستدعيها فقط، لا لمنطقها الداخلي.
- سلوك `importsAreSimulated` مقابل `hasSimulatedRides` لم يُقارن (ISSUE 08-36).
- معنى Lohnart 1000 في كشف الـSteuerberater (كل الساعات أم النهارية) سؤالٌ للمالك (ISSUE 08-16)؛ وتحليل الأقساط والعطل في PART_09.
