# الجزء 19 — القسم العشرون: كل ما يجب أن يعرفه مساعد الذكاء الاصطناعي التالي قبل الاستمرار في تطوير El-Professor، وملخص نطاق التدقيق
> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخص التنفيذي

- **الغرض.** هذا الجزء يختم التقرير. يجمع للمستلم التالي، بشرًا كان أو مساعدًا آليًا، ما يجب أن يعرفه قبل أن يلمس الكود: الحالة، وما يعمل وما لا يعمل، والقواعد، والحدود التي لا تُمسّ، والدروس، والقرارات المفتوحة. ويختم بملخص نطاق التدقيق كله.
- **الحالة.** المنتج يعمل في الإنتاج على staging مُرقّى، وحرّاس النشر صمدوا حين دُمج #439 قبل اكتمال فحوصه. لكن الفحوص نفسها استشارية، فالانضباط بشري.
- **أخطر ما وُجد** أربعة بنود P0 بعد دمج PART_14 (283 بندًا: 4 / 17 / 106 / 156، من 358 خامًا):
  - **14-01:** بيانات رحلات عميل في تاريخ git لمستودع عام.
  - **14-02:** ملفات Fahrtenbuch معاد توقيتها أو منسوبة لغير سائقها، تحمل اسم الملف الأصلي ولا علامة عليها.
  - **14-03:** Stundennachweis مولَّد بـPRNG يُحفظ على مفتاح السجل المشتق، ويبقى فيه `generation_source` الخاص بـE2.
  - **14-04:** `manage-users` لا يفحص حالة المتصل.
- **الصورة العامة.** تسعة من بنود P1 السبعة عشر محرّكات رواتب لا تتفق على الليل والعطل. إصلاحها ينتظر قرارًا مكتوبًا من المالك والـSteuerberater (§3b EStG)، لا تعديل كود.
- **الاتجاه** 💡: الوسم والتضييق أولًا، ثم قاعدة رواتب واحدة، ثم قيود في القاعدة بدل الانضباط، ثم الاختبار قبل أي تعديل للتخطيط والتثبيت. 24 قرارًا مفتوحًا للمالك في 20.21.
- **النطاق.** نحو 1,020 ملفًا مذكورًا من 3,197، و106 جداول وعرض واحد، و108 وظائف مصنّفة. لم يُفحص شيء حي، ولم يُشغَّل أي اختبار.

## 20. كل ما يجب أن يعرفه مساعد الذكاء الاصطناعي التالي قبل الاستمرار في تطوير El-Professor

### 20.0 كيف يُقرأ هذا القسم

- **الغرض.** هذا القسم مرجع قائم بذاته لمن يستلم العمل بعد هذا التدقيق. يجمع ما وجدته الأجزاء 01–13 و15 و16 و18 وتجميع PART_14، ويحيل إليها بالجزء والقسم لمن يريد التفصيل. لم يُفحص فيه شيء جديد، إلا التحقق النقطي الموصوف في 20.2 و20.12.
- **الشجرة.** كل استشهاد `path:line` مكتوب على `staging @ 2018fe6`. تقدّمت شجرة العمل أثناء التدقيق إلى `9ca6e33` بثلاثة دمجات للمالك (#446 `e93cbfe`، #447 `fd24da2`، #445 `9ca6e33`)، وتغيّر فيها 36 ملفًا. كل ملف استُشهد به هنا من غير تلك القائمة إلا `CLAUDE.md`، وقُرئ ما تحقّقتُ منه بـ`git show 2018fe6:<path>`.
- **العلامات.** ✅ تحقّقتُ منه في الكود · 🔎 مستنتج · ❓ غير مؤكد · 💡 توصية. وكل ما يخص الجداول والدوال والسياسات «غير مؤكد ضد قاعدة البيانات الحية»، لأن التدقيق لم يتصل بأي قاعدة.
- **PART_14 اكتمل** أثناء كتابة هذا الجزء. أعداد المشكلات في 20.12 وفي «ملخص نطاق التدقيق» هي أعداده بعد الدمج، ومعها الأعداد الخام من سجلات الأجزاء.
- **PART_17 اكتمل بعد هذا الجزء.** كُتب القسمان 20.19 و20.20 أولًا من PART_16 §16.4 ومن نتائج الأجزاء وPART_14. ثم أضاف المنسّق في رأس كل منهما فقرة تربطه بـPART_17، عند الموضعين اللذين كانت فيهما علامة الانتظار.
- **قبل أي تعديل** اقرأ `CLAUDE.md` في جذر المستودع، ثم `BOUNDARY` الموصوف في 20.16 هنا، ثم الجزء الذي يغطي ما ستلمسه. الكود هو الحكم حين تخالفه الوثائق: وجد الجزءان 01 و02 وحدهما 24 موضعًا يخالف فيه `CLAUDE.md` الكود (PART_01 §2.6، PART_02 §11).

### 20.1 الحالة الحالية للمشروع

| البند | الحالة | المرجع |
|---|---|---|
| المنتج | SaaS متعدد المستأجرين بالألمانية لمشغّلي Taxi وMietwagen. واجهة React 18 + TypeScript + Vite تتكلم مباشرة مع Supabase مستضاف ذاتيًا (PostgreSQL 17 وPostgREST وGoTrue وKong وStorage و18 دالة حافة خلف موجّه واحد)، وخدمة Python صغيرة بلا اعتماد تكتب ملفات Excel | PART_01 §1.1، PART_02 §2 |
| البيئات | مكدّسان كاملان (production وstaging) على خادم واحد يشاركه مشروع Reidey. `staging` ينشر عند كل دمج، و`main` لا ينشر إلا بزر المالك، والنشر يرفض شجرة لا تطابق ما يشغّله staging | PART_01، PART_15 §5.2، §7.3 |
| حجم الشجرة عند `2018fe6` | 3,197 ملفًا متتبَّعًا. `src/` 914 ملفًا، منها 907 ts/tsx (546 إنتاج في 194,435 سطرًا و361 اختبارًا). 305 ترحيلات في 96,130 سطرًا. 18 دالة حافة. 85 ملف RLS kit | PART_02 §8 ✅ |
| التاريخ | خط الأساس `059bbf7` في 08.09.2026 (355 ملفًا). حقبة Bolt قبله بلا تاريخ git. 1,263 commit حتى `2018fe6` | PART_13 §13.1 ✅ |
| الاختبارات | 411 ملف vitest بـ8,491 حالة، و85 ملف RLS kit، و89 اختبار pytest، و20 مواصفة e2e خارج CI. CI أخضر عند `2018fe6` (التشغيل `47079142727`)، قُرئت نتيجته ولم يُشغَّل محليًا | PART_15 §1–§2، §6 ✅ |
| النشر | 40 إصدار إنتاج ناجحًا، و55 نقطة رفض في `deploy.sh`، وترحيل واحد في معاملة واحدة، ولقطة `pg_dump` قبل كل ترحيل إنتاج | PART_15 §7.1–§7.3 ✅ |
| الأولويات | لم يصنّف أي جزء بندًا في P0. بعد الدمج في PART_14 صارت 283 بندًا: **4 في P0** و17 في P1 و106 في P2 و156 في P3. الأربعة: بيانات رحلات عميل في تاريخ git (14-01)، وملفات Fahrtenbuch مشتقة بلا علامة (14-02)، وStundennachweis مولَّد على مفتاح السجل المشتق (14-03)، والالتفاف على تعطيل المدير عبر `manage-users` (14-04). تسعة من بنود P1 محرّكات ووثائق رواتب تخالف قاعدة الليل والعطل | PART_14 الملخص و§2، و20.12 أدناه |
| الحركة بعد `2018fe6` | دُمجت ثلاثة PRs في 03.12: #446 (رموز الإحالة وفواتير الشهر عبر RPCs مدقّقة، وحذف مسار `/set-role`)، #447 (عدّ مميَّز للمطلوب)، #445 (رافعة إيقاف سحب Uber من اللوحة). أغلق #446 ثلاثة بنود: 04-01 و05-23 و05-24 | PART_14 §1، PART_04 |

🔎 **خلاصة الحالة.** النواة التشغيلية (المصادقة، والمستأجرون، وBelege، والسائقون، والمركبات، والإيرادات، وGehälter وGehaltsquittung، وAbrechnung، واستيراد Fahrtenbuch، ولوحة المنصة) مبنية ومحمية ومختبرة. الضعف في طبقة **الوثائق المحسوبة**: ساعات Stundennachweis وأقساطها، والملفات المصدَّرة التي تُشتق من رحلات حقيقية. هذا هو الجزء الذي يصل إلى Steuerberater.

### 20.2 الوظائف المؤكد أنها تعمل

**معيار الإدراج.** تُدرج الوظيفة هنا إذا اجتمع فيها ثلاثة شروط:
1. الجزء الذي يغطيها وسمها IMPLEMENTED ✅؛
2. يوجد اختبار يغطيها، وCI أخضر عند `2018fe6`؛
3. تحقّقتُ في هذا الجزء من سطر مركزي فيها عند `2018fe6`.

«تعمل» هنا تعني أن الكود يفعل ما يُنسب إليه، وأن CI نجح. لا تعني أنها جُرّبت على الإنتاج.

| الوظيفة | دليل التحقق النقطي عند `2018fe6` | التفصيل |
|---|---|---|
| ثبات سجل الرحلات: `fahrtenbuch_trips` لا يُعدَّل إلا في أعمدة الإسناد، ولا سياسة UPDATE عليه | ✅ `protect_fahrtenbuch_immutable_fields` معرّفة في `supabase/migrations/20261027170000_declined_trip_status.sql:156` وتنتهي في `:201` (التعريف الثاني والأخير؛ الأول في `20260922100000`) | PART_06 §6.3، §6.6، PART_16 §16.3 |
| منع استيراد الملف نفسه أو الرحلة نفسها مرتين | ✅ `UNIQUE (company_id, file_sha256)` و`CREATE UNIQUE INDEX fahrtenbuch_trips_company_source_row_key` في `20260922100000` (`:826`، `:817`) | PART_06، PART_10 |
| وسم مخرجات المحاكي بـSIMULIERT، ورفض استيرادها في المتصفح وفي القاعدة | ✅ `findSimulationMarker` في `src/utils/simulatedRides/marker.ts:105`، والثوابت في `:15-25`. ✅ `fahrtenbuch_imports_refuse_simulated_import` في `20261201130000_simulated_import_refused.sql:61` | PART_16 §16.3 |
| توصية الورديات لا تنتج رحلات | ✅ `src/utils/shiftRecommendation/boundary.test.ts` موجود ويقرأ مصدر الوحدة | PART_07، PART_16 |
| عزل المستأجرين | ✅ `get_active_company_id()` أول تعريف في `20260917130000`، وآخر ترقيع من الكتالوج في `20261015170000_remove_free_trial.sql:160`. 86 جدولًا في `public` كلها بـRLS | PART_03 §1.2، PART_12 |
| حارس الـplan cache في الـkit | ✅ `EXECUTE 'DISCARD PLANS'` داخل `_mx_become` في `tests/rls/matrix.sql:344`. السطران 261 و331 شرح لهذا الحارس، وصحّح المنسّق الاستشهاد إليه | CLAUDE.md، PART_15 |
| Gehaltsquittung كقيد دفتري ذرّي | ✅ `confirm_salary_cash_payment` معرّفة مرة واحدة في `20260914140000`، و`issue_salary_cash_receipt` في `20261004110000` | PART_05 §5.5، PART_04 |
| اشتراك مشتق من فترات التغطية | ✅ `app_private.recompute_company_subscription` في `20260919150000`، وآخر تعريف لها في `20260920150000` | PART_04، PART_05 §5.8 |
| سحب Uber اليومي | ✅ `income_uber_day_sync` بثلاثة تعريفات، آخرها في `20261202100000` | PART_05 §5.7 |
| ربط سائق Reidey بالاسم عند اليقين وحده | ✅ `app_private.partner_driver_certain_match` في `20261127120000` | PART_11، PART_05 |
| منع حذف سائق له مراجع | ✅ `app_private.driver_references` في `20261127130000` | PART_03 |
| بوابة PR تشغّل البناء والـkit وخدمة Excel | ✅ وظائف `build-and-test` و`export-service` و`rls-kit` في `.github/workflows/pr-checks.yml:31,59,712` | PART_15 §5.1 |
| محرّكات التخطيط A (المراحل 1/3/4) | ✅ `buildPhase1VehicleBlocks` في `src/utils/monatsplanungPhase1.ts:191`، و`assignBlocksPhase3` في `monatsplanungPhase3.ts:1289`، و`buildChangeSet` في `monatsplanungPhase4.ts:104`. 🔎 المرحلتان 4 و5 بلا اختبار سلوكي (15-02) | PART_07 |

الوظائف الأخرى الموسومة IMPLEMENTED ✅ في جرد PART_05 (93 صفًّا من 108) تعمل بالمعيار نفسه ما عدا الشرط الثالث. اعتمد على PART_05 §5.2–5.9 لها، ولم أُعِد التحقق منها هنا.

### 20.3 الوظائف غير المؤكدة

| الوظيفة | سبب الشك | المرجع |
|---|---|---|
| أوضاع «Alter Monat» (Brutto-Gehälter وArbeitsstunden) | IMPLEMENTED 🔎، و«التحقق القانوني UNVERIFIED». المعالج من 8,777 سطرًا بلا اختبار، ومصدّره (1,629 سطرًا) ومحرّك الصفوف (1,224) لا يحمّلهما أي اختبار (15-03) | PART_05 §5.4 صفّا 214–215، PART_08، PART_15 |
| OCR عبر دالة الحافة `extract-receipt` | EXPERIMENTAL / UNVERIFIED ❓. لا يستدعيها شيء في المستودع، ورأسها يذكر مستدعيًا خارجه (تطبيق Reidey) لم يُفحص | PART_05 صفّ 176، PART_04 |
| صحة أي نسبة قسط أو حدّ ساعات مقابل §3b EStG أو ArbZG أو MiLoG | لم يُطابَق أي رقم مع النص القانوني. الجداول تصف ما يفعله الكود فقط | PART_09 §9، PART_11 §11.23 |
| مهام cron على المضيف (الإشعارات، وتنظيف OTP، وتنظيف سجل التدقيق) | موصوفة في `CLAUDE.md` و`HANDOFF.md`، ولم يُقرأ `/etc/cron.d` | PART_04، PART_05، PART_15 |
| Passkeys وتسجيل الدخول بـGoogle على الإنتاج | الكود مبني، والتفعيل قيمة في `.env` على المضيف لم تُقرأ | PART_05 §5.2، PART_12 |
| نسخ Storage الاحتياطي | `deploy/docker-compose.yml:467-468` يضع الملفات في volume، ولا شيء في المستودع ينسخه (01-17، inferred) | PART_01 |
| كل ما بعد `20260908` في المخطط | من الترحيلات وحدها. الـfixture أقدم، والسلسلة لا تبني قاعدة جديدة (03-02) | PART_03 §13 |

### 20.4 الوظائف غير المكتملة (PARTIALLY IMPLEMENTED)

| الوظيفة | ما ينقص | المرجع |
|---|---|---|
| وضع Arbeitsstunden في Alter Monat | الواجهة تقول «wird später» (`src/i18n/de.ts:4139` عند `2018fe6`)، والمحرّك موجود | PART_01 §1.6، `src/pages/CompanyPlannerPage.tsx:343-353` |
| إيراد Uber بلا سائق (`uber:<uuid>`) | خامل حتى يصدر Reidey الحقول الأربعة. قرار المالك معلّق | PART_05 صفّ 317 |
| إعادة بناء تاريخ Uber | الأسبوع الذي طُبّق وفيه يوم ناقص لا يأخذ ذلك اليوم لاحقًا. موصوف في `CLAUDE.md` تحت «Known and left» | PART_01، PART_05 §5.7 |
| حفظ خطة الورديات `vehicle_day_plans` | القاعدة والعميل موجودان، ولا شاشة تستورد `vehicleDayPlanPersistence.ts` (05-12، 07-19) | PART_05 صفّ 220، PART_07 |
| Datensicherung | تصدير JSON فقط، ولا مسار استعادة (`src/utils/backup.ts:477-506`) | PART_05 صفّ 339 |
| نقل ملفات Excel إلى openpyxl | ملفات Fahrtenbuch القانونية ما زالت تُكتب بـSheetJS، فتحمل `Application=SheetJS` (10-02) | PART_10 |
| قواعد الإسناد في المسار A مقابل B | المساران يطبّقان قيود سائق مختلفة (11-12، 11-14) | PART_11 §11.21 |

### 20.5 الوظائف غير الموجودة (NOT IMPLEMENTED)

| الوظيفة | الدليل | المرجع |
|---|---|---|
| Lohnabrechnung رسمية (كشف راتب) | يصرّح النص في الواجهة بأنها خارج المنتج (`src/i18n/de.ts:2428`) | PART_01 §1.6 |
| مزوّد دفع | الفواتير تُعلَّم مدفوعة يدويًا. ذاكرة المشروع: فاتورتان في التاريخ كله | PART_01، PART_05 §5.8 |
| Buchhaltung (محاسبة) | لا وحدة | PART_01 |
| قارئ مفتاح الإعداد `invoice` | المفتاح يُخزَّن ولا يقرؤه شيء | PART_01، CLAUDE.md |
| سلفة الراتب | لم تُبنَ، والعمود الشبيه اسم قديم لعمود آخر | PART_01 |
| استيراد Fahrtenbuch ذرّي | الإدراج على دفعات من المتصفح مع فكّ يدوي عند الفشل (`src/hooks/useFahrtenbuch.ts:455-475`) | PART_01، PART_06 |
| مولّد Fahrtenbuch | لا مولّد مستقل. المحاكي وحده، وهو موسوم | PART_06 §6.4، PART_16 §16.1 |
| قيد «تشغيل مطبَّق واحد لكل شركة/شهر» في القاعدة | ✅ رأس `20260930100000_monthly_plan.sql:36-55` يقول إن `company_planning_runs` بلا قيد فريد ولا فهرس فريد (03-01، 07-09) | PART_03، PART_07 |
| قواعد Ruhezeiten والاستراحات وفئات التوظيف في الإسناد | غائبة (07-18) | PART_07 §7.16، PART_11 §11.6، §11.23 |
| حدّ الأجر الأدنى، وMinijob، ومتوسط §3 ArbZG، وخصم الاستراحة | غائبة، والأجر يقبل 0 | PART_11 §11.23 |
| مراجعة التعارضات `conflict_reviews` وحصة الإيراد `company_monthly_revenue_share` في الواجهة | جداول بلا شاشة | PART_05 صفّا 222–223 |
| Error boundary على جذر التطبيق، ومراقبة، وتراجع تلقائي | غائبة (15-06 إلى 15-09) | PART_15 |

### 20.6 أهم القرارات المعمارية

```mermaid
flowchart LR
  U[المتصفح: React SPA] -->|supabase-js + JWT| K[Kong]
  K --> PR[PostgREST: public و storage فقط]
  K --> GT[GoTrue]
  K --> EF[موجّه دوال الحافة main → 18 دالة]
  K --> XS[خدمة Excel بـopenpyxl، بلا اعتماد]
  PR --> DB[(PostgreSQL 17: RLS + app_private)]
  EF -->|service role أو رمز المستدعي| DB
  DB --> AP[app_private: الأسرار والتدقيق، بلا USAGE لأي دور API]
```

| القرار | ما يعنيه للمطوّر التالي | المرجع |
|---|---|---|
| لا خادم تطبيق. المتصفح يتكلم مع Supabase مباشرة، و77 ملفًا تستدعي `.from(` | الحدود الأمنية كلها في القاعدة: RLS والدوال SECURITY DEFINER. الشاشة ليست حاجزًا | PART_02 §3.4، PART_12 §9 |
| `get_active_company_id()` للجداول التجارية، و`get_user_company_id()` لغلاف الحساب | جدول تجاري جديد يأخذ الشكل نفسه: أربع سياسات، والمسند نفسه في USING وWITH CHECK، وبوابة صفحة أو `is_company_admin()` على الكتابة | PART_03 §2، PART_12 §9، CLAUDE.md |
| منفذا المنصة `platform_reads_company_data()` و`platform_writes_company_data()` ثابتان على `false` | المنصة تصل إلى بيانات شركة عبر سياق مفتوح مدقَّق أو RPC مدقَّق، لا غير | PART_12 §9، PART_04 |
| `app_private` بلا USAGE لأي دور API | دالة SECURITY INVOKER في مسار المستدعي لا تسمّي `app_private`، وإلا فشلت بـ42501 | PART_04، CLAUDE.md |
| السجل الحقيقي لا يُعدَّل، والتخطيط كله في الذاكرة ثم يُطبَّق مرة واحدة عبر RPC | لا UPDATE مباشر على `fahrtenbuch_trips`. ما يتغيّر هو أعمدة الإسناد وحدها | PART_06، PART_07 §7.9 |
| المحرّكات النقية تحت `src/utils/` لا تعتمد على اللغة | الرسالة نص ألماني ومعه `messageKey`، ولا `t(...)` داخل محرّك | CLAUDE.md، PART_02 §4 |
| ملفات Excel التشغيلية تُكتب بـopenpyxl، ولا كاتب JavaScript احتياطي | فشل الخدمة يعني رسالة وعدم وجود ملف. ملفات Fahrtenbuch القانونية لم تنتقل بعد (10-02) | PART_10 |
| الترحيلات متوافقة مع الإصدار السابق، و`SCHEMA_EPOCH` لكل كسر | التراجع لا يعيد القاعدة. ترحيل يحذف أو يعيد التسمية يرفع العهد في الـcommit نفسه | PART_15 §7.2–§7.3 |
| كل ترحيل يحمل فحصًا ذاتيًا يُفشل الإصدار | هذا ما أوقف #439 على staging (20.17) | PART_15 §6.3 |
| العُدّة (RLS kit) تبني قاعدة مؤقتة من الـfixture ثم الترحيلات من `20260908` | `matrix.sql` يسجّل سلوك اليوم بثغراته. تغيير خلية يحتاج تعديل التوقّع في الـcommit نفسه | PART_15، CLAUDE.md |

### 20.7 أهم قواعد العمل

التفصيل الكامل في PART_11 (نحو 150 قاعدة في 19 فئة، و19 تعارضًا في §11.21). هذه القواعد التي يكسرها التعديل الساذج:

| القاعدة | أين تُطبَّق | المرجع |
|---|---|---|
| الأسبوع ملك الشهر الذي فيه **يوم الاثنين** | `src/utils/weekCalculations.ts`. الأشهر مفهرسة من 0 فيها، و`get_business_month()` في SQL مفهرسة من 1 | PART_11، CLAUDE.md |
| Beleg مطبوع قبل 04:00 يُحسب على اليوم السابق | `receiptBusinessDate` في `src/utils/receiptBusinessDate.ts:38`، و`receipts.business_date` في SQL | PART_11 |
| الراتب = (Umsatz + Aktionen) × `salary_ratio` + Trinkgeld × 100 % | حساب الرواتب | PART_11 |
| 1500 و1501 متنافيان: 1500 = الليل ناقص 00–04، و1501 = 00–04 | E1 في `historicalWorkingHoursCleanEngine.ts:120-171`. 🔎 القاعدة 23–06 مطبّقة في E2 وE3 وحدهما (09-01) | PART_09 §5 |
| ضغط Schicht (3 في اليوم) للعرض والتصدير فقط | ✅ مخالَف في E2 وE5 (09-07) | PART_09 |
| Ausgleichsstunden في Stundennachweis وحده، بـLohnart 1000، ولا تنشئ رحلات | PART_09 | PART_09، CLAUDE.md |
| رحلة ملغاة لا تُسنَد ولا تُحسب | ✅ `reassign_fahrtenbuch_trip` بلا حارس `is_canceled` (06-04) | PART_06 |
| Phase 3: قيود صلبة لا تُتجاوز، وقيود قابلة للتجاوز تُسجَّل في `monthly_planning_manual_exceptions` | `assignBlocksPhase3` | PART_07 §7.5، §7.7 |
| تثبيت الخطة بوابة صلبة بلا تجاوز | `FinalizePlanningModal.tsx`. 🔎 13 فحصًا حسب PART_18 | PART_07 §7.11 |
| رقم Belegnummer يولّده النظام دائمًا، ولا يكتبه OCR | `ReceiptModal` | PART_11، CLAUDE.md |
| رقم GQ متسلسل بلا فجوات لكل شركة وسنة راتب | `confirm_salary_cash_payment` | PART_05 §5.5 |
| لا جلسة دعم من المنصة تصدر Gehaltsquittung | الشاشة والقاعدة (`platform_session_not_allowed`) | PART_05، CLAUDE.md |
| الأرقام بالتنسيق الألماني وبأرقام لاتينية في كل اللغات، والتاريخ `DD.MM.YYYY` | `de-DE` للأرقام دائمًا | CLAUDE.md، PART_11 |

### 20.8 أهم الملفات

| المجال | الملف | لماذا |
|---|---|---|
| خريطة الصلاحيات | `src/App.tsx` (المسارات `:538-804`) | سلسلة البوابات التسع؛ PART_05 §5.1 |
| السياق والجلسة | `src/contexts/AuthContext.tsx`، `src/lib/sessionPolicy.ts`، `src/lib/companyScope.ts` | من يرى ماذا، ومتى تنتهي الجلسة |
| التخطيط A | `src/pages/CompanyPlannerPage.tsx`، `src/utils/monatsplanungPhase1.ts`، `monatsplanungPhase3.ts` (2,438)، `monatsplanungPhase4.ts`، `src/components/MonatsplanungAssignmentPreview.tsx` (3,565) | المسار الوحيد الظاهر في الإنتاج الذي يكتب الرحلات |
| ما بعد التطبيق | `src/components/MonatsplanungStundennachweisPreview.tsx` (4,069)، `src/components/FinalizePlanningModal.tsx` | E2 وE3، والنقل غير الذرّي، وبوابة التثبيت |
| Alter Monat | `src/components/HistoricalWorkingHoursWizard.tsx` (8,777)، `src/utils/historicalWorkingHoursCleanEngine.ts` (2,834)، `src/components/HistoricalReconciliationWizard.tsx` (2,348)، `src/utils/shiftBlockEngine.ts` | الأكبر حجمًا والأقل اختبارًا، وفيه المسارات التي تعيد توقيت رحلات حقيقية |
| Stundennachweis | `src/pages/StundennachweisPage.tsx` (3,930)، `src/utils/stundennachweisPdfExport.ts` | E4 (PRNG) والعارض المشترك |
| Fahrtenbuch | `src/hooks/useFahrtenbuch.ts`، `src/utils/fahrtenbuchImportParser.ts`، `src/utils/fahrtenbuchExport.ts`، `src/components/FahrtenbuchImportModal.tsx` | الاستيراد والتصدير؛ PART_06، PART_10 |
| المحاكي والحدود | `src/utils/simulatedRides/marker.ts`، `src/utils/shiftRecommendation/boundary.test.ts` | وسم SIMULIERT وحدّ 08.10 |
| النقد | `src/utils/cashLedger.ts`، `src/utils/money.ts`، `src/utils/salaryCashReceipt*.ts` | الصندوق بالسنتات |
| الحافة | `supabase/functions/main/index.ts`، `supabase/functions/manage-users/index.ts` | من يُسمح له، وما يراه كل عامل |
| القاعدة | `tests/fixtures/schema.sql` (7,999)، `supabase/migrations/` (305) | ما في الإنتاج، وما بُني بعده |
| العُدّة | `tests/rls/matrix.sql` (4,689)، `tests/rls/assertions.sql` | حدود الصلاحيات كما هي اليوم |
| النشر | `deploy/deploy.sh`، `deploy/ci-release.sh`، `deploy/docker-compose.yml`، `.github/workflows/pr-checks.yml` | الإصدار وحرّاسه |
| الوثائق الحاكمة | `CLAUDE.md`، `HANDOFF.md`، `PROGRESS.md`، `CONTRIBUTING.md` | تتحدّث مع كل تغيير، وبعضها متقادم (PART_01 §2.6) |

### 20.9 أهم الدوال

**TypeScript.** كل موضع ✅ عند `2018fe6`، والملفات كلها خارج قائمة التغيير:

| الدالة | الموضع | الدور |
|---|---|---|
| `buildPhase1VehicleBlocks` | `src/utils/monatsplanungPhase1.ts:191` | بناء كتل المركبات (فجوة 60 دقيقة) |
| `assignBlocksPhase3` | `src/utils/monatsplanungPhase3.ts:1289` | إسناد السائقين. 🔎 الحد اليومي يُقرأ من عمودين غير موجودين، فهو 8 ساعات دائمًا (18-01) |
| `buildChangeSet` | `src/utils/monatsplanungPhase4.ts:104` | مجموعة التغييرات قبل التطبيق |
| `repairFinalOverlaps` | `src/utils/monatsplanungRepairPass.ts:318` | تمريرة التداخل الأخيرة |
| `computeLohnartSeconds` | `src/utils/historicalWorkingHoursCleanEngine.ts:120` | E1 |
| `getGermanNationalHolidays` / `getHolidaysForYear` | `historicalWorkingHoursCleanEngine.ts:69` / `src/utils/germanHolidays.ts:88` | جدولا العطل المختلفان في Ostersonntag (02-02، 05-09) |
| `buildFinalBlockAssignmentSnapshot` | `historicalWorkingHoursCleanEngine.ts:2026` | 🔎 لا يُستدعى (08-04)، خلافًا لـ`CLAUDE.md` |
| `getBusinessMonthRange` | `src/utils/weekCalculations.ts:161` | الشهر التجاري، مفهرس من 0 |
| `decideSession` | `src/lib/sessionPolicy.ts:122` | قاعدة انتهاء الجلسة |
| `companyScope` | `src/lib/companyScope.ts:112` | `effectiveCompanyId` |
| `deleteChecked` / `updateChecked` | `src/lib/writeOutcome.ts:54` / `:67` | كشف الكتابة التي تخفيها RLS بصمت |
| `engineText` | `src/i18n/engineMessage.ts:72` | ترجمة رسائل المحرّكات من مفتاحها |
| `findSimulationMarker` | `src/utils/simulatedRides/marker.ts:105` | رفض استيراد ملف محاكى |
| `recommendShifts` / `planForTarget` | `src/utils/shiftRecommendation/recommend.ts:181` / `target.ts:199` | المسار C |
| `calcPricing` | `src/utils/pricing.ts:122` | التسعير، توأم `compute_plan_price` |
| `subscriptionIsActive` | `src/utils/planState.ts:84` | سؤال الخادم نفسه في المتصفح |
| `receiptBusinessDate` | `src/utils/receiptBusinessDate.ts:38` | قاعدة 04:00 |
| `deliverWorkbook` | `src/utils/serviceWorkbookDownload.ts:32` | الطريق إلى خدمة Excel |

**SQL.** من سلسلة الترحيلات عند `2018fe6`، غير مؤكد ضد قاعدة البيانات الحية:

| الدالة | أول تعريف / آخر تعريف | ملاحظة |
|---|---|---|
| `get_active_company_id()` | `20260917130000` / ترقيع من الكتالوج في `20261015170000:160` | مسند كل جدول تجاري |
| `current_role_permits(page, edit)` | `20260910120000` / `20261027120000` (أربعة تعريفات) | بوابة الصفحة |
| `platform_can(capability)` | `20260916110000` | قدرات المنصة |
| `app_private.audit_write` | `20260916110000` / `20260919130000` | الكاتب الوحيد لسجل التدقيق |
| `apply_monthly_planning_run`، `reassign_fahrtenbuch_trip` | أجسامهما في الـfixture، وتُرقَّع من الكتالوج (04-04) | لا تكتبان سجل تدقيق (06-08)، و`reassign` يقبل رحلة ملغاة (06-04) |
| `replace_monthly_planning_run` | `20260612060122` / `20260612073535`، ثم ترقيعات | يترك الرحلات على سائق الخطة القديمة (07-14) |
| `confirm_salary_cash_payment` / `issue_salary_cash_receipt` | `20260914140000` / `20261004110000` | Gehaltsquittung |
| `app_private.recompute_company_subscription` | `20260919150000` / `20260920150000` | الكاتب الوحيد للأعمدة المشتقة |
| `income_uber_day_sync` | `20261130100000` / `20261202100000` | سحب Uber اليومي |
| `app_private.uber_history_week` | `20261130120000` / `20261201100000` | إعادة بناء التاريخ |
| `protect_fahrtenbuch_immutable_fields` | `20260922100000` / `20261027170000:156-201` | ثبات السجل |

### 20.10 أهم الجداول

التفصيل في PART_03 (106 جداول + view واحد)، وPART_18 للأنواع (14 مفهومًا و65 نوعًا).

| الجدول | الدور | ما يجب معرفته |
|---|---|---|
| `companies`، `user_profiles`، `roles`، `role_permissions` | غلاف الحساب | `user_profiles.id` من نوع bigint في الـdump وuuid في السلسلة: قارن عبر `user_id` (03-08) |
| `drivers`، `cars`، `car_driver_assignments` | الأسطول | ربط السائق بنص الاسم في عدة مواضع (03-04). `cars_kennzeichen_key` فريد عبر كل المستأجرين (03-06) |
| `fahrtenbuch_imports`، `fahrtenbuch_trips`، `fahrtenbuch_assignment_audit` | السجل الحقيقي | ثابت، و33 عمودًا محميًا، ولا سياسة UPDATE |
| `company_planning_runs`، `monthly_planning_manual_exceptions`، `planning_finalizations` | المسار A | بلا قيد «تشغيل مطبَّق واحد» (03-01) |
| `monthly_plans` وأخواتها، `driver_month_assignments` | المسار B | الجيل الثالث من جداول التخطيط (PART_03 §6) |
| `vehicle_day_plans`، `vehicle_day_shifts` | المسار C | بلا شاشة (07-19) |
| `historical_reconciliations`، `historical_wh_saved_plans`، `historical_time_adjustments` | Alter Monat | اللقطة الفعلية في `historical_wh_saved_plans`. `historical_time_adjustments` بلا كاتب حي (06-18). الوضعان يتشاركان UNIQUE واحدًا (08-08) |
| `saved_stundennachweise` | أرشيف Stundennachweis | E2 وE4 يكتبان بالمفتاح نفسه. E2 يكتب `generation_source`، وE4 يكتب `generation_mode` و`is_simulated` ولا يكتب `generation_source` (14-03) |
| `income`، `receipts`، `cash_transactions` | الإيراد والمصروف | `receipts.business_date` عمود مولَّد |
| `salaries`، `salary_payments`، `salary_cash_receipts`، `cash_movements` | الرواتب والنقد | `cash_movements` وحده مصدر الصندوق (05-14) |
| `subscription_coverage`، `company_subscriptions`، `subscription_invoices` | الاشتراك | الأعمدة الخمسة في `companies` مشتقة ومحمية بـtrigger |
| `partner_*`، `uber_pull_runs`، `uber_pull_schedules` | Reidey وUber | تستثني حارس حذف السائق في أعمدة JSON |
| `app_private.platform_staff`، `app_private.platform_audit_log`، `app_private.otp_challenges` | المنصة والأمن | لا يصلها أي دور API |

### 20.11 Dependencies

✅ من `package.json` و`deploy/export-service/requirements.txt` و`deploy/docker-compose.yml` عند `2018fe6`:

| الطبقة | الاعتماديات | ملاحظة |
|---|---|---|
| الواجهة | React ^18.3.1، react-router-dom ^7.9.4، @supabase/supabase-js ^2.57.4، Radix (dialog، select، tabs، tooltip، direction، label، slot)، Tailwind ^3.4.1، class-variance-authority، recharts ^3.8.1، lucide-react، date-fns ^4 | `react-is` ^19 مقبول لأن recharts يطلبه (PART_02 §7.5) |
| المستندات | jspdf ^4.2.1، html2canvas، exceljs 4.4.0 (مثبّت بدقة)، xlsx 0.20.3 | 🔎 `xlsx` من tarball على `cdn.sheetjs.com`، فـ`npm ci` يعتمد على توفّر ذلك المضيف |
| OCR | tesseract.js ^7 | يستخدمه `src/utils/receiptOcr.ts` وحده |
| الخطوط | @fontsource/barlow، @fontsource/tajawal | 🔎 الخط الأساسي Geist في `tailwind.config.js`، خلافًا لـ`CLAUDE.md` |
| أدوات التطوير | Vite ^5.4، Vitest ^2.1.9، TypeScript ^5.5، ESLint ^9 | ESLint لا تشغّله أي بوابة (02-10) |
| في غير مكانها | `@types/node` و`dotenv` في `dependencies` | `dotenv` لا يستورده شيء (PART_02 §7.5) |
| خدمة Excel | openpyxl 3.1.5، starlette، uvicorn، بتجزئات مثبّتة | الصورة مثبّتة بالـdigest |
| الحاويات | supabase/postgres 17.6.1.170، postgrest v12.2.3، gotrue v2.190.0، storage-api v1.19.3، realtime v2.34.7، edge-runtime v1.76.2، kong 2.8.1، nginx 1.27، mailpit v1.20.4، osrm-backend v26.9.0 | مشغَّلة على خادم يشاركه مشروع آخر، وحدود الذاكرة والأنوية مشتركة |
| خارجي | Resend (SMTP على المنفذ 2587)، Reidey (Uber عبره)، Google OAuth | المنفذان 465 و587 محجوبان عند مزوّد الخادم |

### 20.12 Known Bugs

**مصدر هذه القائمة** PART_14، الذي دمج 358 مشكلة من سجلات الأجزاء في 283 بندًا. الجدول يضم:
- كل بنود P0 (4)؛
- كل بنود P1 التي سجّلتها الأجزاء ضمن P1 في الأصل؛
- ثلاثة بنود نزلت إلى P2 لكن أثرها مباشر على الرواتب أو على البوابات.

**المعرّفات.** العمود الأول يحمل البند المدمج في PART_14 ودرجته بعد المواءمة. العمود الثاني يحمل معرّفات الأجزاء الأصلية، لمن يريد الصياغة الأولى.

**عمود «تحقّق هنا».** يعني أني فتحتُ السطر المستشهد به عند `2018fe6` في هذا الجزء، ورأيت ما وصفه البند.

| # | بند PART_14 | المصادر | الخلل | الدليل عند `2018fe6` | تحقّق هنا |
|---|---|---|---|---|---|
| B1 | **14-02 (P0)** | 06-02، 08-02، 08-09، 16-01 | معالج Arbeitsstunden يعيد توقيت رحلات حقيقية ويغيّر سائقها، ثم يكتب الملف **باسم الملف الأصلي** بلا علامة في الصفوف. هذا يخالف قرار 22.09.2026 | `src/components/HistoricalWorkingHoursWizard.tsx:4239-4242` (خلية السائق تصير `ownerDriverName`)، و`:4282` (`writeMarkedWorkbook(wb2, originalFileName ?? …)`) | ✅ |
| B2 | **14-02 (P0)** | 08-01، 08-03 | نقل المالك في Brutto وبدائل الملاحظات يكتبان سائقًا غير السائق الأصلي في الملفات المصدَّرة | `src/components/HistoricalReconciliationWizard.tsx:954`، و`HistoricalWorkingHoursWizard.tsx:4544` | 🔎 الموضعان موجودان، والأثر من PART_08 |
| B3 | 14-05 (P1) | 06-01، 06-03، 06-19، 10-15 | الملفات المشتقة (المصحَّحة، والمطبَّقة، وPLANUNG) تكتب السائق المسند في عمود السائق الأصلي، ويمكن رفعها ثانية كاستيراد، ولا شيء يميّزها | `src/utils/fahrtenbuchExport.ts:376-379` (`tripDriverName(trip)` في عمود السائق) | ✅ الموضع، 🔎 إعادة الاستيراد |
| B4 | **14-03 (P0)** | 09-08 | ساعات E4 مولَّدة بـPRNG أو نحو هدف راتب، وتُحفظ على مفتاح E2 نفسه. الوثيقة المولَّدة حديثًا بلا علامة، لأن `archiveSimulated` يبدأ `false`. E4 يكتب `generation_mode` و`is_simulated` ولا يكتب `generation_source`، وE2 يكتب `generation_source = 'monatsplanung'`. فإن كتب E4 فوق صف E2 بقيت قيمة E2 في `generation_source` (الـupsert لا يلمس عمودًا لا يسمّيه)، وحملت الساعات المولَّدة شارة الخطة | `src/pages/StundennachweisPage.tsx:727-733` (`prng` بـ`Math.sin`)، و`:3277` (`useState(false)`)، و`:3544-3551` مع `onConflict: 'company_id,driver_id,month,year'`. و`MonatsplanungStundennachweisPreview.tsx:1755`. و`src/pages/DocumentsPage.tsx:416-421` (الشارة) | ✅ الأسطر، 🔎 الكتابة فوق صف E2 (لم تُشغَّل) |
| B5 | **14-04 (P0)** | 12-01، 12-03 | `manage-users` لا يفحص حالة المتصل ولا حالة شركته، والتعطيل لا يحظر حساب GoTrue، فمدير معطَّل يلتفّ على تعطيله | `supabase/functions/manage-users/index.ts:97-101` (يختار `role, company_id` فقط) | ✅ |
| B6 | **14-01 (P0)** | 13-01 | ملف رحلات حقيقي لعميل (`uber.xlsx`) ومولّد Fahrtenbuch مرجعي في تاريخ git لمستودع عام، ومتاحان من `main` و`staging` | الـcommit `074e684` يضيف `uber.xlsx` وهو سلف لـ`2018fe6`. الملف غير موجود في شجرة `2018fe6`. والمولّد في `ba82a85` | ✅ |
| B7 | 14-13، 14-16، 14-21 (P1) | 09-01، 09-04، 09-10 | قاعدة الليل غير موحّدة: محرّكان على 23–06، وستة تبدأ الليل في 20:00 | `src/pages/StundennachweisPage.tsx:351-360` (مقطع 20:00–24:00)، و`src/utils/stundennachweisPdfExport.ts:724-726` (ملصق «20–06 Uhr, 25%») | ✅ |
| B8 | 14-17 (P1) | 09-05 | وثيقة «Finalisierter Stundennachweis» تكتب Feiertag وWeihnachten 0,00 دائمًا | `src/components/FinalizePlanningModal.tsx:909` (`isHol: false`) و`:920` (`feiertag: '0,00'`) | ✅ |
| B9 | 14-14، 14-15، 14-18، 14-19 (P1) | 09-02، 09-03، 09-06، 09-07 | E2 وE3 وE8 تختلف في قسط الليل وفي الأجر الأساسي على ثواني الليل وفي الضغط، فيبني E2 وE3 وثيقتين مختلفتين للتشغيل نفسه | `MonatsplanungStundennachweisPreview.tsx:528-545` (`PREM_NIGHT` واحد على كل الليل)، و`HistoricalWorkingHoursWizard.tsx:6077` (`basePayCents` على `baseSec` وحده) | ✅ الموضعان، 🔎 الأثر |
| B10 | 14-20 (P1) | 09-09 | `totalMins` في الأرشيف يجمع أعمدة الأقساط فوق Grundlohn، فيعدّ الدقائق مرتين، والاختبار يثبّت ذلك | `src/utils/stundennachweisArchiveExport.ts:66-69` | ✅ |
| B11 | 14-07 (P1) | 02-02، 02-03، 05-09، 09-22 | جدول العطل في المحرّك النظيف يعدّ Ostersonntag عطلة وطنية، والجدول الآخر لا يعدّها. مستندات المسار B تقرأ الأول | `src/utils/historicalWorkingHoursCleanEngine.ts:98-105` (`easterSunday` في القائمة) | ✅ |
| B12 | 14-06 (P1) | 02-01، 05-07، 05-08، 06-05، 07-11 | تطبيق النقل حلقة RPC لكل رحلة بلا تراجع، فيبقى النقل مطبَّقًا جزئيًا عند الفشل | `MonatsplanungStundennachweisPreview.tsx:3384` (`for (const tripId of tripIds)` ثم `supabase.rpc('reassign_fahrtenbuch_trip'`) | ✅ |
| B13 | 14-08 (P1) | 03-01، 07-09 | قاعدة «تشغيل مطبَّق واحد لكل شركة وشهر» بلا قيد ولا قفل في القاعدة | `supabase/migrations/20260930100000_monthly_plan.sql:36-55` (رأس يقرّ بغياب القيد) | ✅ |
| B14 | 14-09 (P1) | 07-01 | `blockingValidation` يطرح تحذيرات المالك مرة ثانية، فيخفي تجاوزات Dienstzeit والحد اليومي والشهري للموظفين | `src/components/MonatsplanungAssignmentPreview.tsx:1484` | ✅ الموضع، 🔎 الأثر |
| B15 | 14-10 (P1) | 05-14 | Bargeldbestand يقرأ `cash_movements` وحده، فالدفعات النقدية اليدوية للرواتب لا تُطرح من الصندوق | `src/utils/cashLedger.ts:11-41` | ✅ |
| B16 | 14-11 (P1) | 01-17 | لا نسخ احتياطي لملفات Storage (الإيصالات الموقّعة وملفات الاستيراد) في المستودع | `deploy/docker-compose.yml:467-468` | 🔎 |
| B17 | 14-12 (P1) | 13-02 | لا سجل لتدوير القيم التي كانت مكشوفة للـanon في جداول Realtime نحو 16 يومًا | `20260926100000_realtime_tables_are_not_public.sql:1` | ❓ |
| B18 | 14-38 (P2) | 06-04، 07-10 | `reassign_fahrtenbuch_trip` يقبل رحلة ملغاة، والقاعدة في المتصفح فقط | لا ذكر لـ`is_canceled` في `20260606235319_*.sql` | ✅ |
| B19 | 14-44 (P2) | 11-01، 18-01 | الحد اليومي في Phase 3 يُقرأ من عمودين لا وجود لهما في المخطط، فهو 8 ساعات دائمًا | `src/components/MonatsplanungDriverPool.tsx:76-77`، ولا ذكر للعمودين في الـfixture ولا في أي ترحيل | ✅ |
| B20 | 14-112 (P2) | 15-01 | فحوص PR استشارية، ففشلها لا يمنع الدمج (#439) | `.github/workflows/pr-checks.yml:13-15` | ✅ |
| B21 | 14-27، 14-28 (P2) | 15-02، 15-03، 02-08، 02-09 | المرحلتان 4 و5 وبوابة التثبيت ومصدّر Arbeitsstunden ومحرّك الصفوف بلا اختبار سلوكي | `src/utils/historicalWorkingHoursFahrtenbuchExport.ts:1`، وجرد PART_15 §3.2 | ✅ من الجرد |

**أُغلقت بعد `2018fe6`:** أصلح #446 ثلاثة بنود: 04-01 و05-23 (الفواتير وأكواد الإحالة من المتصفح، البند 14-34)، و05-24 (مسار `/set-role`). أما #445 و#447 فلم يغلقا بندًا (PART_14 §1).

### 20.13 Technical Debt

| الدين | الحجم | المرجع |
|---|---|---|
| محرّكات متنافسة على العمل نفسه | 5 بُناة كتل، و4 تطبيقات لجدول العطل، و5 بُناة Stundennachweis، و5 بُناة Fahrtenbuch XLSX، و4 كتّاب XLSX، ونموذجا PDF، ومساران للتخطيط الشهري | PART_02 §9 |
| محرّكات الساعات E1–E9 | تسعة، منها E9 ميت، وستة نماذج ليل، وأربعة جداول عطل | PART_09 §3 |
| تكرار الأسماء والأنواع | 43 اسمًا مصدَّرًا معرّفًا أكثر من مرة، و65 نوعًا لـ14 مفهومًا. `parseFullDatetimeMs` معرّفة في `planningQualityChecks.ts:113` وفي المحرّك النظيف `:285` (02-04) | PART_18، PART_02 |
| ملفات ضخمة | `HistoricalWorkingHoursWizard.tsx` 8,777 سطرًا، و`MonatsplanungStundennachweisPreview.tsx` 4,069، و`StundennachweisPage.tsx` 3,930، و`MonatsplanungAssignmentPreview.tsx` 3,565 | PART_02 §8 |
| الوصول المباشر إلى القاعدة | 77 ملفًا تستدعي `.from(` بلا طبقة وصول | PART_02 §3.4 |
| كود ميت | 4 ملفات إنتاج لا يستوردها شيء، و33 تصديرًا لا يُشار إليه، و`buildFinalBlockAssignmentSnapshot` لا يُستدعى (08-04) | PART_02 §10، PART_08 |
| مخطط لا يُبنى من الترحيلات | `companies` و`drivers` و`receipts` و`saved_stundennachweise` بلا `CREATE TABLE` في السلسلة (03-02). وأجسام `apply`/`reassign` في الـfixture وحده (04-04) | PART_03، PART_04 |
| ثلاثة أجيال من جداول التخطيط | `company_planning_runs` وأخواتها، ثم `monthly_plans` وأخواتها، ثم `vehicle_day_plans` | PART_03 §6 |
| وثائق متقادمة | 11 فرقًا بين `CLAUDE.md` والكود في PART_01، وفروق أخرى في PART_02. `Docs/TECHNICAL_REFERENCE.md` أقدم من المكدّس الذاتي | PART_01 §2.6، PART_02 §11 |
| أدوات لا تشغّلها البوابة | ESLint (02-10)، و`deno check` على دالتين من 18 مع `continue-on-error` (02-11)، و20 مواصفة e2e خارج CI | PART_02، PART_15 §5.4 |
| 105 وحدات من 540 لا يحمّلها أي اختبار | منها مصدّر Arbeitsstunden ومحرّك الصفوف | PART_15 §3.2 |

### 20.14 القيود التقنية

- **لا خادم تطبيق.** كل منطق محمي يجب أن يكون في القاعدة (RLS أو دالة SECURITY DEFINER) أو في دالة حافة، لا في الواجهة.
- **PostgREST يقف عند 1000 صف بصمت.** حلقات `while (true)` مع `.range()` مقصودة، ولا تُبسَّط.
- **DELETE أو UPDATE تخفيه السياسة ينجح بصفر صفوف ويُجاب بـ200.** استعمل `deleteChecked`/`updateChecked` في `src/lib/writeOutcome.ts:54`/`:67`.
- **`app_private` لا يصله أي دور API.** دالة INVOKER في مسار المستدعي تفشل بـ42501 إن سمّته.
- **خادم مشترك بموارد محدودة.** لا Docker ولا sudo لمستخدم التطوير، وعمل ثقيل واحد في كل مرة. والوصول إلى الإنتاج للمالك وحده.
- **دالة جديدة في `public` قابلة للتنفيذ لـanon افتراضيًا** حتى يسحبها ترحيل من `PUBLIC` وanon وauthenticated.
- **ترحيل لا يُعاد بالتراجع.** كل ترحيل متوافق مع الإصدار السابق، أو يرفع `deploy/SCHEMA_EPOCH`.
- **المنطقة الزمنية Europe/Berlin** في الاختبارات (`vitest.config.ts`) وفي حساب الليل والأحد والعطل.
- **`weekCalculations` مفهرس من 0، و`get_business_month()` من 1.**
- **الإنتاج لا يُلمس إلا بزر المالك**، وكل قراءة منه أمر يكتبه المطوّر ويشغّله المالك.

### 20.15 متطلبات سلامة البيانات

✅ **مطبّقة اليوم في القاعدة.** أي كود جديد يرثها ولا يضعفها. النص من PART_16 س18:

| # | القاعدة | الدليل |
|---|---|---|
| R1 | الرحلة لا تتغير بعد إدراجها إلا في أعمدة الإسناد، ولا سياسة UPDATE | `20261027170000_declined_trip_status.sql:156-201` |
| R2 | `is_simulated` للرحلة يُورَث من استيرادها ولا يتغير، و`is_simulated` للاستيراد لا يتغير | `20261020110000:107-160` |
| R3 | لا يجتمع حقيقي ومحاكى في أسبوع سائق واحد | `fahrtenbuch_trips_refuse_double_count`، `20261020110000:165-200` |
| R4 | لا استيراد محاكى جديد | `20261201130000:61-101` |
| R5 | لا يُستورد الملف نفسه مرتين، ولا الرحلة نفسها | `20260922100000:817`، `:826` |
| R6 | `imported_by` و`changed_by` يساويان `auth.uid()` عند الإدراج | CLAUDE.md «Two tables carry one clause more» |
| R7 | وثيقة Stundennachweis المحفوظة ترث علامة المحاكاة | `20261020110000:213-239` |
| R8 | خطة المركبة لا تحمل سائقًا ولا رحلة، والساعة إلزامية | `20261022140000:45-84` |
| — | Gehaltsquittung قيد دفتري: رقم بلا فجوات، ودفعة وحركة نقد في معاملة واحدة، ولا تعديل مباشر | `20260914140000` |
| — | الأعمدة الخمسة للاشتراك في `companies` لا يكتبها دور API مباشرة | `refuse_direct_subscription_write`، `20260920120000` |
| — | حذف سائق له مراجع مرفوض | `drivers_delete_guard`، `20261127130000` |
| — | سجل التدقيق للإضافة فقط | `app_private.platform_audit_log`، `20260916110000` |

💡 **قواعد تُقرَّر قبل أي مولّد أو تصدير مشتق** (PART_16 س18):

- **R9.** ملف Fahrtenbuch لا يُكتب باسم الأصل إلا إذا كان نسخة مطابقة له. البند 14-02 (B1، B2) والبند 14-05 (B3) يخالفانها اليوم.
- **R10.** كل تصحيح يُسجَّل بدليله وصاحب قراره، بجانب الأصل لا مكانه.
- **R11.** لا يُشتق رقم رحلة (أجرة، وقت، مسافة) من مجموع أو من هدف. هذا قرار 08.10.2026.
- **R12.** الخطة لا تُكتب في أعمدة Fahrtenbuch إلا بشعار يمنع استيرادها. والشعار الحالي لا يمنع (06-19).
- **R13.** كل ما يُولَّد يُوسم بعلامة لا تحملها البيانات الحقيقية، ويرفضها الاستيراد.

### 20.16 الوظائف التي يجب عدم تعديلها دون ضرورة

**أولًا: حدود مسجّلة يمنع الكود تعديلها.** إضعاف أيٍّ منها قرار للمالك، وليس خطوة تطوير (PART_16 س14، وBOUNDARY):

1. **`protect_fahrtenbuch_immutable_fields` وغياب سياسة UPDATE على `fahrtenbuch_trips`.** المرجع `20261027170000:156-201`.
2. **مشغّلات `is_simulated` الثلاثة.** المرجع `20261020110000:107-200`، وتعليقها في `:38` يقول «Do not add one» عن أي تجاوز.
3. **`fahrtenbuch_imports_a_refuse_simulated_import`.** المرجع `20261201130000:61-101`. تبقى SECURITY INVOKER و`ENABLE ALWAYS`.
4. **علامات المحاكاة الثلاث** (اسم الورقة، وعمود `Kennzeichnung`، وسطر الإشعار) و`findSimulationMarker`. المرجع `src/utils/simulatedRides/marker.ts:15-25`، `:105`. لا علم يُسقط علامة.
5. **حدود `shiftRecommendation`.** `boundary.test.ts`، و`recommend.test.ts`. لا رحلة ولا عنوان ولا أجرة ولا إكرامية (قرار 08.10.2026).
6. **قيود `vehicle_day_plans` البنيوية.** لا سائق، والساعة `NOT NULL` بلا افتراضي، و`timestamp` بلا منطقة زمنية.
7. **قرار 22.09.2026.** لا تُنقل رحلات حقيقية ماضية من السائقين إلى المالك، ولا يُعاد توقيتها لتطابق الرواتب.
   - هذه المسارات موجودة وموسومة «لا تُوسَّع»: Phase 3 مع Apply، و`repairFinalOverlaps` (يحرّر سائقين ولا يحرّك كتلًا منذ `90164b7`)، وحلقة النقل، ودوال المالك الثلاث في المحرّك النظيف، ونقل المالك في Brutto، و`generatePlan`. الحالة في PART_07 §7.17.
   - كتّاب أعمدة الإسناد في القاعدة ثلاثة لا غير: `apply` و`replace` و`reassign`.
   - كل إصلاح لها **تضييق** داخل ما هو موجود: رفض إضافي، أو وسم، أو اختبار. لا يوسّع إعادة الإسناد (PART_07 §7.20.3).

**ثانيًا: أجزاء يكلّف تعديلها كثيرًا.**

8. **المحرّكات المذهَّبة** (Phase 1/3/4، والمحرّك النظيف، وLohnart). اختبارات توصيف، فلا تُعاد لقطة دون قراءة الفرق. وقبل لمس محرّك، اكتب القاعدة التي تحفظها.
9. **منفذا المنصة الثابتان على `false`، وشكل السياسات الأربع لكل جدول تجاري، و`get_active_company_id()`.** المرجع PART_12 §9.
10. **عقد خدمة Excel** (لا اعتماد ولا volume، ولا كاتب JavaScript احتياطي). المرجع PART_10.
11. **الدوال التي يستدعيها متصفح إصدار سابق** (`platform_company_set_status`، وسياسات الكتابة المباشرة التي تبقى إصدارًا واحدًا). التراجع يعتمد عليها.

### 20.17 الدروس المستفادة

مصادر هذا القسم ثلاثة فقط، وكلها موثّقة:
- جدول التراجعات والعيوب في PART_13 §13.12.1–§13.12.2؛
- حادثة #439 في PART_15 §6.3؛
- النقطة العمياء للـplan cache في `CLAUDE.md` قسم «The RLS kit and the permission matrix».

| # | ما حدث (الدليل) | الدرس |
|---|---|---|
| L1 | **النقطة العمياء للـplan cache.** في #117 كانت شاشة Rollen ميتة بـ42501، والـRLS kit مرّ مرتين وسجّل الخلية `Y`. السبب أن المالك (superuser) نفّذ المسار نفسه أولًا في الجلسة، فخبّأ PostgreSQL خطة التنفيذ، وورث كل دور فُحص بعده تلك الخطة. الإصلاح `DISCARD PLANS` في `_mx_become` (#118، `d154b3e`)، وهو في `tests/rls/matrix.sql:344`. ثم ثبت في الخطوة H أن دورين عاديين على backend واحد يكرّران الإخفاء، وPostgREST يجمّع backend واحدًا لعدة أدوار | **مسبار يُشغَّل بعد أن نفّذ المالك المسار نفسه ليس مسبارًا.** ومَن يكتب ملف kit جديدًا يبدأ كل مسبار بخطة نظيفة. وفي `CLAUDE.md` جدول قياسات: قراءة مصدر المحسِّن خابت ثلاث مرات في الاتجاهين، فالقياس هو المرجع |
| L2 | **#439.** دُمج في `staging` بعد 40 ثانية من بدء الفحوص. العلامات الخضراء وقتها كانت لمهام تخطّت خطواتها بفلتر المسار. فشلت `rls-kit` بعد 8 ثوانٍ من الدمج، ثم فشل الفحص الذاتي للترحيل في نشر staging فتراجع. أصلحه #443 (`bd55506`) بعد 18 دقيقة | **الأخضر الذي يأتي من تخطٍّ ليس نتيجة.** انتظر `rls-kit` و`build-and-test` بالاسم. والفحوص استشارية (`pr-checks.yml:13-15`)، فالانضباط بشري: 11 من 12 PR انتظرت، وواحد يكفي |
| L3 | **صمود حرّاس النشر في #439.** معاملة لكل ترحيل، وفحص ذاتي داخلها، ورفض الإنتاج ما لم تطابق الشجرة ما يشغّله staging. فبقي الأثر في staging | الفحص الذاتي في الترحيل والمعاملة الواحدة لكل ملف خطّ الدفاع الأخير. لكن المعاملة لكل ملف لا لكل إصدار، فالتوافق الخلفي شرط لا اختيار |
| L4 | **`platform_audit_record`** فُتح لأي فعل لأي دور منصة ساعاتٍ. السبب أن `20260916140000` أعاد تعريفه ليضيف namespace، فأسقط قائمة السماح، وأعادها `20260916150000` (PART_13 §13.12.1) | **إعادة تعريف دالة تنسخ كل قواعدها، لا القاعدة التي جئت لأجلها.** واكتب فحصًا ذاتيًا يعيد تأكيد القواعد القديمة. وهذا ما فعله المشروع بعدها في كل restatement |
| L5 | **خطة تعيّنها المنصة تُكتب فوقها القديمة** نحو 4 أيام: كاتبان لـ`plan` يقرآن مجموعتين مختلفتين من الفترات (`20260920150000`) | قاعدتان تقرآن «الفترة الحالية» يجب أن تستعملا المسند نفسه حرفًا بحرف |
| L6 | **قراءة Belege تقف عند 1000 صف بصمت مرتين:** `7520766` (09.09) ثم `f6728af` (23.10) بمسار آخر، فاختفت إيصالات ما بعد 17.10 (PART_13 §13.12.2) | الإصلاح الموضعي لا يمنع التكرار. كل قراءة قد تتجاوز 1000 صف تمر عبر مساعد الترقيم |
| L7 | **استيراد أكثر من نحو 50 رحلة يفشل بـ502** نحو 16 يومًا (`90fe1d7` ← `7de2edf`)، و**لم يصل أي رفع إلى Storage** نحو 26 يومًا بسبب قائمة CORS (`a19186d`) | عيب في مسار لا تستعمله الاختبارات يعيش أسابيع. المسار الحرج يحتاج مسبارًا على البيئة الحقيقية بعد النشر، لا اختبار وحدة فقط |
| L8 | **مخططا Overview فارغان بالإنجليزية** نحو 11 يومًا: `dataKey` مترجم فوق بيانات مفاتيحها ألمانية (`3312aed`) | نصٌّ يقارَن أو يُخزَّن أو يُطابَق معرِّفٌ لا ملصق، فلا يُترجم نصفه |
| L9 | **الشريط الجانبي يخرج من الشاشة بالعربية** على الشاشات العريضة (#384 ← #388): خاصية `rtl:` في Tailwind 3.4 تُكتب بعد كل متغيّرات الشاشة | قاعدة ثابتة صارت اختبارًا (`rtlScreenVariants.test.ts`). الخطأ الذي يتكرر يُحوَّل إلى ratchet |
| L10 | **مسارات El-Professor تختفي مع كل إصدار لـReidey** (3 أيام، `1d89891`) | البنية المشتركة على المضيف تحتاج حارسًا يعيدها، وهذا هو `el-professor-caddy-guard` |
| L11 | **جداول Realtime مفتوحة للـanon** نحو 16 يومًا (`ff335dd`)، ولا سجل تدوير بعدها (13-02) | إغلاق الثغرة لا يكفي. سجّل ما كُشف وما دُوِّر |
| L12 | **`CONTRIBUTING.md` كان يأمر بـ`git merge --no-ff` إلى `main`** حتى 07.10 | وثيقة قواعد خاطئة أخطر من غيابها، لأن القادم الجديد يقرؤها أولًا |
| L13 | **عيوب حقبة Bolt** (71 `showToast` بوسائط معكوسة، و«دعوة» لا ترسل بريدًا، وكل عميل يدفع يصير `trial_expired`) ظهرت حين فُرض فحص الأنواع | Vite يحذف الأنواع ولا يفحصها. الـratchet هو ما كشفها، ولا يُتجاوز |

### 20.18 أخطاء يجب عدم تكرارها

1. **لا تدمج قبل `rls-kit` و`build-and-test`.** الأخضر من مهمة تخطّت خطواتها ليس نتيجة (L2).
2. **لا تثق بمسبار نفّذ المالك مساره قبله**، ولا تكتب «فقرة رابعة واثقة» عن سلوك المحسِّن بلا قياس (L1).
3. **لا تعيد تعريف دالة أو `platform_settings_problem` أو `platform_audit_record` دون نسخ كل فروعها** وفحص ذاتي يعيد تأكيدها (L4).
4. **لا تقرأ جدولًا قد يتجاوز 1000 صف بـselect واحد** (L6).
5. **لا تترجم معرّفًا.** ولا تضع `t(...)` داخل محرّك نقي (L8، وCLAUDE.md).
6. **لا توسّع مسارًا موسومًا «لا يُوسَّع».** ولا تكتب ملفًا مشتقًا من رحلات حقيقية باسم الملف الأصلي (14-02، 14-05، R9).
7. **لا تولّد رحلات ولا أرقام رحلات معايَرة على هدف إيراد** (قرار 08.10.2026، R11).
8. **لا تُسقط علامة SIMULIERT ولا تضف علمًا يتجاوزها** (20.16 بند 4).
9. **لا تعيد توليد لقطة golden دون قراءة الفرق.**
10. **لا تثق بالوثائق على حساب الكود.** فوجئ التدقيق بـ24 فرقًا على الأقل في الجزأين 01 و02 وحدهما.
11. **لا تدفع إلى `main`، ولا تلمس خادم Reidey**، ولا تشغّل شيئًا على الإنتاج. الإنتاج للمالك وحده.

### 20.19 أفضل اتجاه للتطوير

**الربط بـPART_17 §17.4 (أضافه المنسّق بعد اكتمال PART_17).** 💡
- **الأساس:** محرك نقي لكل وضع (الخيار 4)، داخل غلاف مستقل من شاشة ومسار وجداول (الخيار 1).
- **ما يؤخذ من محركات التخطيط (الخيار 5):** المساعدات النقية وحدها. يُرفض الخياران 2 و3 في هذه المرحلة.
- **الحدود:**
  - لا مولّد يكتب في `fahrtenbuch_trips`.
  - الأصناف الأربعة لا تختلط: `verified` و`reconstructed` و`planned` و`synthetic`.
- **لا يُبدأ أي بناء قبل الشروط ش1–ش8،** ومنها:
  - أجوبة المالك؛
  - فحوص PR ملزِمة، والعُدّة قبل نشر staging؛
  - وسم كل ملف مشتق ورفضه عند الاستيراد؛
  - golden master للمُصدِّرَين E1 وE3.

الترتيب أدناه يتفق مع ذلك، ويغطي ما يسبق المولّد.

💡 مبني على PART_16 §16.4 وعلى نتائج الأجزاء.

1. **أولًا السلامة القانونية للوثائق، قبل أي ميزة.**
   - تُفصل الملفات المشتقة من رحلات حقيقية عن الأصل في الاسم وفي البيانات (R9، 14-02، 14-05).
   - تُوسم وثيقة E4 المولَّدة ويُكتب مصدرها في `generation_source` (14-03).
   - كل ذلك **تضييق** لا يوسّع إعادة الإسناد، ويجيب عن د3 ود5 في PART_16 §16.4.
2. **ثانيًا قاعدة واحدة لليل وللعطل.**
   - قرار مكتوب من المالك والـSteuerberater (§3b EStG)، ثم تقرأ كل المحرّكات دالة واحدة. المرشّحة `computeLohnartSeconds` (`historicalWorkingHoursCleanEngine.ts:120`)، لأنها مغطاة باختبار golden.
   - ومعه جدول عطل واحد بحسب Bundesland (PART_09 §9.2، 14-13 إلى 14-21، 14-07).
3. **ثالثًا تحويل الانضباط إلى قيد.**
   - تقيّد بنيوي يُطبَّق في القاعدة: «تشغيل مطبَّق واحد» (14-08) بعد قراءة على الإنتاج يشغّلها المالك، ورفض `is_canceled` في `reassign` (14-38).
   - انتظار الفحوص قبل الدمج، بقدر ما تسمح خطة GitHub (14-112).
4. **رابعًا الاختبار قبل التعديل** في المرحلتين 4 و5، وبوابة التثبيت، ومصدّر Arbeitsstunden (14-27، 14-28). القاعدة في `CLAUDE.md`: «state the rule you believe you are preserving before editing».
5. **خامسًا تقليص المحرّكات المتنافسة** (20.13)، بعد البنود 1–4 لا قبلها. الحذف يحتاج تغطية تثبت أن السلوك المحفوظ لم يتغير.
6. **مولّد Fahrtenbuch** لا يُصمَّم قبل أجوبة د1–د13 في PART_16 §16.4. الحدود في 20.16 تبقى سارية أيًّا كان الجواب.

### 20.20 الخطوات التالية المقترحة

**الربط بـPART_17 §18 (أضافه المنسّق بعد اكتمال PART_17).** خريطة PART_17 فيها 44 مهمة صغيرة في 7 مراحل (A–G) و16 موجة تبعية (§18.8)، ولكل مهمة بوابة حقيقية.
- الخطوات N1–N14 أدناه تسبق مرحلة البناء هناك.
- كل خطوة منها تقابل شرطًا مسبقًا هناك:
  - N1 يقابل ش4 وش5.
  - N4 يقابل ش8.
  - N7 يقابل ش7.
  - N14 مع إلزامية الفحوص يقابل ش2 وش3.

💡 الترتيب: بنود P0 الأربعة أولًا، ثم الباقي بنسبة الأثر إلى الكلفة. كل خطوة واحدة من ثلاث: إصلاح ضيّق، أو اختبار، أو سؤال للمالك.

| # | الخطوة | النوع | بند PART_14 (المصادر) |
|---|---|---|---|
| N1 | وسم كل ملف Fahrtenbuch غير مطابق للأصل في اسمه وصفوفه، أو إيقاف التصدير المعاد توقيته، حسب جواب د3 ود5 | سؤال ثم إصلاح ضيّق | **14-02** (06-02، 08-01 إلى 08-03، 08-09، 16-01)، 14-05 |
| N2 | وسم وثيقة E4 المولَّدة عند إنشائها، وكتابة `generation_source` في حفظها، وفصل مفتاحها عن E2 | سؤال (د10) ثم إصلاح | **14-03** (09-08) |
| N3 | فحص حالة المتصل وحالة شركته في `manage-users`، وحظر حساب GoTrue عند التعطيل | إصلاح ضيّق | **14-04** (12-01، 12-03) |
| N4 | إعادة كتابة تاريخ git لإزالة الملفين، وسجل تدوير للقيم المكشوفة | سؤال للمالك (د14) | **14-01** (13-01)، 14-12 (13-02) |
| N5 | قرار مكتوب لقاعدة الليل والعطل، ثم توحيدها | سؤال للمالك | 14-13 إلى 14-19، 14-07 |
| N6 | إصلاح وثيقة E3 (Feiertag وWeihnachten) ومجموع الأرشيف، مع اختباريهما | إصلاح ضيّق | 14-17، 14-20 |
| N7 | رفض `is_canceled` في `reassign`، وفحص انتماء `driver_id` و`import_id` في `apply` و`replace` | ترحيل ضيّق | 14-38، 14-62 |
| N8 | قراءة على الإنتاج يشغّلها المالك (عدد الخطط `applied` لكل شركة وشهر)، ثم فهرس فريد جزئي | سؤال ثم ترحيل | 14-08 |
| N9 | اختبار وحدة لـ`blockingValidation` يثبت الإخفاء، ثم إزالة الطرح المكرر | اختبار ثم إصلاح | 14-09 |
| N10 | قرار المالك في الصندوق وفي الدفعات اليدوية | سؤال للمالك | 14-10 |
| N11 | نسخ احتياطي لـStorage على المضيف | خطوة مضيف للمالك | 14-11 |
| N12 | قراءة الحد اليومي من عمود موجود، أو إزالة الادعاء | إصلاح ضيّق | 14-44 |
| N13 | اختبارات سلوكية للمرحلتين 4 و5، وللتثبيت، وللمصدّر التاريخي | اختبار | 14-27، 14-28، 14-47 |
| N14 | ESLint و`deno check` لكل الدوال في البوابة | CI | 14-48، 14-29 |

### 20.21 قرارات صاحب المشروع المفتوحة

**من PART_16 §16.4** (تعريف المولّد والحدود). النص الكامل هناك:

| # | السؤال |
|---|---|
| د1 | أيّ الأوضاع الأربعة هو «Fahrtenbuch Generator»، وما غرضه القانوني، ومن يستلم ناتجه؟ |
| د2 | مواصفة مكتوبة، بعد أن رُفض المرجع الوحيد (مولّد HTML معايَر على إيراد) في 08.10.2026 |
| د3 | هل يبقى تصدير ملف بسائق مُسنَد أو وقت معدَّل؟ وكيف يُوسم؟ |
| د4 | صنف مصدر أوسع من `is_simulated`، وسجل للملفات الصادرة |
| د5 | مصير المسارات التي تخالف قرار 22.09: إيقاف أم وسم أم إبقاء |
| د6 | إعادة البناء: الدليل المقبول، وصاحب القرار، وتسجيل اليقين، و`historical_time_adjustments`، و`conflict_reviews` |
| د7 | هل يُقرأ أي ناتج معاد بناؤه كسجل رحلة؟ الكود يجيب «لا» اليوم |
| د8 | حفظ الخطة (`vehicle_day_plans`)، وشكل تصدير PLANUNG، وRuhezeiten والاستراحات |
| د9 | الوضع الدراسي: إبقاء أم إصلاح أم إزالة، ومن يفعّله |
| د10 | مولّد ساعات Stundennachweis بـPRNG: إبقاء أم وسم أم إزالة |
| د11 | نقل ملفات Fahrtenbuch إلى openpyxl |
| د12 | اليوم التشغيلي والمنطقة الزمنية وساعة القطع لأي ناتج جديد |
| د13 | الصلاحية: صفحة `documents` أم صفحة جديدة |
| د14 | إعادة كتابة تاريخ المستودع (13-01) |

**من PART_07 §7.20.2** (التخطيط):

| # | السؤال |
|---|---|
| ت1 | هل ملف XLSX الخام قبل التثبيت مستند يحتاج بوابة؟ (07-13) |
| ت2 | أيّ محرّك هو المستقبل: A الظاهر في الإنتاج، أم B المخفي منذ 04.10.2026 «حتى يُتّفق عليه» (`navVisibility.ts:4-7`)؟ |
| ت3 | Ruhezeiten وPausen وفئات التوظيف في التخطيط، وفي أي محرّك؟ (07-18) |
| ت4 | `vehicle_day_plans`: شاشة أم بنية بلا مستعمل؟ (07-19) |
| ت5 | جعل النقل ذرّيًا يعني كودًا جديدًا على مسار «لا يُوسَّع»، فهو قرار للمالك (14-06) |

**من أجزاء أخرى:**

| # | السؤال | المرجع |
|---|---|---|
| أ1 | ما يفرضه §3b EStG على قسط الليل والعطل، قبل أي إصلاح رواتب | PART_09 §9.2، `CLAUDE.md` قسم «Audit and remediation» |
| أ2 | هل الصندوق مضخَّم بالدفعات النقدية اليدوية للرواتب؟ | PART_05 (05-14) |
| أ3 | كيف تُدمج صفوف رواتب متداخلة الفترات لسائق واحد قبل فهرس فريد | `CLAUDE.md`، PART_05 |
| أ4 | إصدار Reidey الذي يرسل أرقام العاملين غير المربوطين (`uber:<uuid>`) | PART_05 صفّ 317 |
| أ5 | نسخ Storage الاحتياطي على المضيف | PART_01 (01-17)، PART_15 §7.4 |

---

## ملخص نطاق التدقيق

### أ. الأساس والطريقة

- **الشجرة.** `staging @ 2018fe6`. بعدها دُمجت ثلاثة PRs (#446، #447، #445)، وغيّرت 36 ملفًا منها 3 ترحيلات. قُرئت هذه الملفات بنسختها عند الأساس (`git show 2018fe6:<path>`)، ولم تُفحص تغييراتها.
- **الأجزاء.** تسعة عشر جزءًا:
  - ستة عشر جزء فحص: 01–13 و15 و16 و18؛
  - جزء تجميع للمشكلات: PART_14؛
  - جزءا توصية وتسليم: PART_17 وهذا الجزء. اكتمل PART_17 بعد هذا الجزء، وربطه المنسّق بالقسمين 20.19 و20.20.
- **الأدوات.** قراءة فقط: `git log` و`git show` و`git blame` و`git ls-files` و`grep` و`sed -n` و`wc` و`find`. لم يُشغَّل:
  - بناء ولا اختبار ولا lint ولا `tsc`؛
  - الـRLS kit ولا `deno check` ولا e2e؛
  - Docker ولا `psql` ولا أي اتصال بالشبكة.
- **من أين جاءت الأرقام.** كل رقم أدناه إما:
  - محسوب هنا من الشجرة أو من ملفات الأجزاء، والطريقة مكتوبة بجانبه؛
  - أو منقول من جزء، ويُذكر الجزء.

### ب. الملفات المفحوصة

**لكل جزء**، كما صرّح به «سجل النطاق» في الجزء نفسه. العمود الثاني محسوب هنا: مسارات كاملة ذُكرت في الجزء وتوجد في شجرة `2018fe6`.

| الجزء | ما صرّح الجزء بفتحه | مسارات كاملة مذكورة وموجودة | مسح واسع إضافي |
|---|---|---|---|
| 01 | ~75 | 83 | — |
| 02 | ~115 | 140 | جرد 3,197 ملفًا |
| 03 | ~95 | 60 | grep على 305 ترحيلات |
| 04 | 118 ترحيلًا، و19 مجلد دوال، و11 وحدة مشتركة، و40 مسارًا في `src` | 79 | — |
| 05 | 490 مذكورًا | — | جرد 526 ملف اختبار |
| 06 | ~60 | 30 | — |
| 07 | ~80 | 27 | — |
| 08 | 39 | 31 | — |
| 09 | ~34 | 29 | — |
| 10 | +30 | 46 | — |
| 11 | مقتطفات | 54 | — |
| 12 | ~60 | 64 | مسح 1,671 ملفًا متتبَّعًا |
| 13 | ~32 | 46 | 1,263 commit |
| 14 | 20+ أعيد فحصها لبنود P0 وP1 | — | تجميع 358 سطر `ISSUE` |
| 15 | ~40 | 58 | جرد 411 ملف vitest |
| 16 | قائمة | 27 | — |
| 18 | 46 | 45 | — |
| 19 | فحص عيّنات لـ20.2 و20.12 (نحو 30 موضعًا) | — | — |

**الاتحاد عبر الأجزاء: نحو 1,020 ملفًا متميزًا، أي نحو 32% من 3,197 ملفًا متتبَّعًا.** 🔎 تقدير، وطريقته:
1. استُخرج من ملفات الأجزاء كل نص يشبه مسارًا، فكانت 1,309 سلسلة. منها 718 مسارًا كاملًا موجودًا في `git ls-tree -r 2018fe6`.
2. الأسماء المذكورة بلا مجلد طوبقت مع أسماء ملفات الشجرة، فأعطت 948 مسارًا. استُبعد كل اسم يطابق أكثر من ملف، ثم فُحص الناتج فلم يبقَ فيه اسم ملتبس.
3. الطوابع الزمنية للترحيلات المذكورة وحدها (`20260922100000:826` مثلًا) طوبقت مع ملفاتها، فأعطت 116 ملفًا.
4. اتحاد الثلاثة بعد إزالة التكرار 1,020 مسارًا، وكلها موجودة في الشجرة.

**حدود هذا التقدير.** «مذكور» لا يعني «مقروء كاملًا». ومسوح grep الواسعة (305 ترحيلات، و1,671 ملفًا) لم تُحسب ملفاتها إلا حين ذُكر الملف بالاسم.

**توزيع الاتحاد على المجلدات:**

| المجلد | ملفات |
|---|---|
| `src/utils` | 240 |
| `supabase/migrations` | 162 |
| `src/lib` | 115 |
| `src/components` | 113 |
| `tests/rls` | 84 |
| `supabase/functions` | 74 |
| `src/pages` | 72 |
| `deploy` | 34 |
| `scripts` | 19 |
| `e2e` | 18 |
| `Docs` | 11 |
| `src/hooks` | 8 |
| `src/contexts` | 7 |
| `design-harness` | 5 |
| ملفات أخرى: الجذر 20، و`tests/` خارج `rls` 15، و`src/i18n` و`src/types` وغيرهما، و`.github/workflows` 3 | 58 |

### ج. حجم المستودع عند `2018fe6`

| البند | العدد | المصدر |
|---|---|---|
| ملفات متتبَّعة | 3,197 | `git ls-tree -r 2018fe6` ✅ |
| `src/` | 914 ملفًا، منها 907 ts/tsx: 546 إنتاج و361 اختبار | المنسّق وPART_02 |
| أسطر ts/tsx | 266,502 بعدّ المنسّق. PART_02 يعدّ 267,800 في `src/`: 194,435 إنتاج و72,067 اختبار | ✅ أعاد المنسّق العدّ بـ`wc -l` عند `2018fe6`: ملفات ts/tsx وعددها 907 فيها 266,502 سطر، وملفات `src/` كلها وعددها 914 فيها 268,158 سطراً. لم يُستخرج رقم PART_02 بأي من الطريقتين، والفرق دون 0.5% |
| ترحيلات | 305 ملفات (96,130 سطرًا) | PART_03 وPART_04 |
| `supabase/functions` | 94 ملفًا. 18 دالة حافة يوجّهها `main`. PART_02 يذكر 19 مجلدًا لأنه يعدّ مجلد الموجّه `main` نفسه | PART_04، و`CLAUDE.md`، و19-01 |
| `tests/` | 113 ملفًا (85 ملف RLS) | PART_15 |
| `e2e/` و`scripts/` و`deploy/` و`design-harness/` | 35 و35 و53 و92 | المنسّق |
| `Docs/` | 1,512 ملفًا (أغلبها لقطات تصميم) | المنسّق |

### د. الجداول

**106 جداول وعرض واحد (`abrechnung_weekly`).** هذا يطابق PART_03 (الأسطر 7 و37 و648). ✅ أعدتُ العدّ هنا بالطريقة التالية:

| المخطط | العدد | الطريقة |
|---|---|---|
| `public` من الـfixture | 51 | `tests/fixtures/schema.sql`، أي `--schema-only` من الإنتاج |
| `public` جديدة في الترحيلات منذ `20260908` | 35 | 36 تطابقًا لـ`CREATE TABLE` على `public`، منها تطابق كاذب واحد (كلمة «anywhere» في تعليق) |
| `app_private` | 19 | `CREATE TABLE app_private.` في الترحيلات |
| `app_meta` | 1 | `schema_migrations`، ويكتبه `deploy/deploy.sh:907` |
| **المجموع** | **106** | |

**ما لا يُرى هنا.** جداول `auth` و`storage` الخاصة بـGoTrue وstorage-api خارج هذا العدّ. ولم يُقارن أي عدد بقاعدة حية.

### هـ. الوحدات والمحرّكات

| الصنف | العدد | المرجع |
|---|---|---|
| مسارات التخطيط | 6: A (ظاهر في الإنتاج)، وB (مخفي)، وC (توصية بلا رحلات)، وWH، وBR، وSIM | PART_07، PART_16 |
| محرّكات الساعات والأقساط | 9: من E1 إلى E9، وE9 ميت | PART_09 |
| نماذج الليل | 6 | PART_09 |
| جداول أو تطبيقات العطل | 4 | PART_02 §9، PART_09 |
| بُناة الكتل | 5 (فجوات 60 و90 ومخزّنة) | PART_02 §9، 14-26 |
| بُناة Stundennachweis | 5 | PART_02 §9 |
| بُناة Fahrtenbuch XLSX | 5، و4 كتّاب XLSX | PART_02 §9، PART_08 |
| أنماط PDF | 2 | PART_02 |
| مسارات OCR | 2، واحد حي | PART_02 |
| hooks / contexts / types | 14 / 9 / 4 | PART_02 §8 |
| ملفات غير مستوردة / صادرات بلا مرجع | 4 / 33 | PART_02 §10 |
| ملفات تستدعي `.from(` | 77 | PART_02 §8 |
| مسارات الواجهة / الصفحات | 61 / 50 | PART_05 |
| دوال SQL حية | 409. منها في `public` 216 (174 DEFINER و42 INVOKER)، وفي `app_private` 193 | PART_04 |
| قواعد عمل موثّقة | ~150 في 19 فئة، و19 تعارضًا | PART_11 |
| مفاهيم أو أنواع، وأسماء مصدَّرة مكررة | 14 مفهومًا و65 نوعًا، و43 اسمًا | PART_18 |
| اختبارات | 411 ملف vitest (8,491 حالة: 8,484 نجحت و7 متخطاة في تشغيل CI ‏47079142727)، و85 ملف RLS، و89 pytest، و20 spec في e2e. 105 من 540 وحدة لا يحمّلها أي اختبار | PART_15 |
| نقاط رفض النشر / إصدارات الإنتاج | 55 / 40 | PART_15 |

### و. المشكلات حسب الأولوية

**قبل الدمج: 358 سطر `ISSUE` من 16 جزءًا.** عُدّت هنا بنمط `^(- |\| ?)?ISSUE nn-nn | Pk |` على آخر «Scope Ledger» في كل جزء، وتطابق جدول PART_14 §1:

| الجزء | المجموع | P0 | P1 | P2 | P3 |
|---|---|---|---|---|---|
| 01 | 17 | 0 | 1 | 4 | 12 |
| 02 | 33 | 0 | 2 | 13 | 18 |
| 03 | 30 | 0 | 1 | 5 | 24 |
| 04 | 19 | 0 | 0 | 5 | 14 |
| 05 | 25 | 0 | 3 | 9 | 13 |
| 06 | 27 | 0 | 5 | 11 | 11 |
| 07 | 19 | 0 | 2 | 8 | 9 |
| 08 | 36 | 0 | 4 | 16 | 16 |
| 09 | 36 | 0 | 10 | 21 | 5 |
| 10 | 20 | 0 | 0 | 7 | 13 |
| 11 | 14 | 0 | 0 | 8 | 6 |
| 12 | 21 | 0 | 1 | 7 | 13 |
| 13 | 17 | 0 | 2 | 7 | 8 |
| 15 | 21 | 0 | 3 | 12 | 6 |
| 16 | 6 | 0 | 1 | 4 | 1 |
| 18 | 17 | 0 | 0 | 2 | 15 |
| **المجموع** | **358** | **0** | **35** | **139** | **184** |

**بعد الدمج في PART_14: 283 بندًا.**

| الأولوية | البنود |
|---|---|
| P0 | **4** (14-01 إلى 14-04) |
| P1 | 17 |
| P2 | 106 (23 مجموعة مدمجة و83 بندًا مفردًا) |
| P3 | 156 |

- **طريقة الدمج** (PART_14 §1 و§8):
  - يُجمع العيب نفسه حين تسجّله عدة أجزاء؛
  - العيوب المتجاورة تبقى منفصلة وتُربط بإحالة؛
  - تغيّرت درجة 33 مصدرًا، ولكل تغيير سطر سبب في §8.1.
- **ما رفع البنود إلى P0.** كل الـP0 الأربعة جاءت من رفع درجة: 13-01، و06-02 و08-01 إلى 08-03 و08-09 و16-01، و09-08، و12-01 و12-03. لم يصنّف أي جزء فحص بندًا في P0.
- **ما أُغلق بعد الأساس.** أصلح #446 ثلاثة بنود: 04-01 و05-23 (البند 14-34) و05-24. ثم دمج المالك #450 (`f00ae1a`) في اليوم نفسه، فأُغلق نصف 14-37، وهو الترتيب والاختبار (PART_14، البند 14-37).
- **بنود هذا الجزء.** 19-01 و19-02 (P3)، في السجل أدناه. هي ملاحظات تجميع، فلا تدخل في الـ283.
- **بندا PART_17.** اكتمل PART_17 بعد دمج PART_14، فبنداه الجديدان لا يدخلان في الـ283 ولا في الـ358. تحقّق المنسّق منهما عند `2018fe6`:
  - 17-01 (P2): لا ثابت إصدار في محركات التخطيط والمحرك النظيف ومُصدِّرات Fahrtenbuch، ولا عمود إصدار في `company_planning_runs`. ثوابت الإصدار الأربعة الموجودة كلها في وحدات أحدث، مثل `FULL_MONTH_GENERATOR_VERSION` في `src/utils/simulatedRides/fullMonth.ts:387`.
  - 17-02 (P3): `findSimulationMarker` يبحث عن اسم الورقة في كل أوراق الملف، أما الإشعار وعمود الوسم فلا يبحث عنهما إلا في الورقة المقروءة (`src/utils/simulatedRides/marker.ts:109-123`).
- **المجموع بعد كل الأجزاء:** 283 بندًا مدمجًا، و17-01 و17-02. فالمجموع 285: 4 P0، و17 P1، و107 P2، و157 P3. لا تدخل فيه ملاحظتا التجميع 19-01 و19-02.

### ز. حالات الوظائف

**المصدر الوحيد للعدّ: جدول الوظائف في PART_05**، 108 صفوف في 8 مجالات (§5.2 إلى §5.9). تُعدّ أول تسمية في عمود الحالة. السكربت `status_count.py` في مجلد المسودة، ولم يُحفظ في المستودع.

| الحالة | الصفوف |
|---|---|
| IMPLEMENTED | 93 |
| EXPERIMENTAL | 4 |
| LEGACY | 4 |
| PARTIALLY IMPLEMENTED | 3 |
| NOT IMPLEMENTED | 3 |
| DEPRECATED | 1 |
| **المجموع** | **108** |

**طريقة إزالة التكرار:**
- UNVERIFIED تظهر تسميةً ثانية على 3 صفوف، فلم تُعدّ حالة مستقلة.
- الأجزاء الأخرى تسمّي وحدات مختلفة (محرّكات، جداول، مسارات)، فلم تُدمج تسمياتها مع PART_05، لأن الوحدة المعدودة ليست واحدة.
- القوائم المنتقاة في 20.2 إلى 20.5 هنا (13 و7 و7 و12 صفًا) عيّنة مُختارة للمستلم، لا تعداد شامل.

### ح. ما لم يُفحص (قائمة موحّدة من كل الأجزاء)

| المجال | ما لم يُفحص |
|---|---|
| قاعدة البيانات الحية | الإنتاج وstaging: السياسات والدوال والصفوف والأعداد ومالكو الدوال. كل ادعاء عن المخطط مستنتج من الـfixture والترحيلات |
| التشغيل | الاختبارات، والبناء، وlint، و`tsc`، والـRLS kit، والـharness، و`deno check`، وe2e. الأرقام منقولة من CI أو من الأجزاء |
| المضيف | crons، والنسخ الاحتياطي، وحارس Caddy، والـwrapper المثبَّت، وما يشغّله الإنتاج فعلًا |
| الأسرار | ملفات `.env*` (بالقاعدة)، و`e2e/.env.local` |
| GitHub | إعدادات المستودع، وحماية الفروع، والأسرار، وسجل التشغيلات قبل المذكور |
| خارج المستودع | مستودع Reidey وخادمه، وتطبيق السائق |
| ملفات العملاء | لم يُفتح أي ملف عميل حقيقي، ومنها `uber.xlsx` في التاريخ |
| القراءة الجزئية | `deploy/deploy.sh` و`deploy/ci-release.sh` لم يُقرآ كاملين، والمكوّنات الكبيرة قُرئت بالعيّنة |
| تفاصيل غير مفحوصة | `monthWorkbook` و`monthClosing` خلية خلية، وقيمة `Application` التي يكتبها openpyxl |
| القانون | صحة القواعد أمام §3b EStG وArbZG وMiLoG |
| ما بعد الأساس | 3 ترحيلات و36 ملفًا بعد `2018fe6` |
| التاريخ | PRs المبكرة من #2 إلى نحو #110 |
| Storage | الصلاحيات الحية، وحاوية `document-templates` |
| GoTrue | الإعدادات الافتراضية في وقت التشغيل |
| i18n | التغطية لكل شاشة |
| سكربتات | `scripts/fleetbook-*`، ودالتا `travel-route` و`geocode-address` |
| `Docs/audit/FINDINGS.md` | 44 من 71 بندًا لم يُعَد فحصها (PART_14 §7) |
| PART_17 | اكتمل بعد هذا الجزء. لم تُدمج إلا خلاصته في 20.19 و20.20، وبنداه 17-01 و17-02. له قائمة «ما لم يُفحص» خاصة في سجله |

### ط. الافتراضات

1. `tests/fixtures/schema.sql` يمثّل مخطط الإنتاج عند التقاطه، والترحيلات بعده طُبّقت بالترتيب. 🔎 بلا تحقق حي.
2. فرع `staging @ 2018fe6` هو ما يخدمه staging، وما يُرقّى إلى الإنتاج يطابقه في الشجرة، كما يفرض `deploy.sh`. 🔎
3. سطر `ISSUE` في دفتر الجزء هو التصريح المعتمد بالمشكلة. الصياغة في متن الجزء قد تكون أوسع.
4. «مستنتج» في الأجزاء يبقى مستنتجًا هنا ما لم يُذكر فحص في 20.2 أو 20.12.

### ي. الحدود

- **لا تحقق سلوكي.** كل ما وُسم ✅ تحقّق من نص الكود عند الأساس، لا من تشغيله.
- **العيّنة.** الملفات الكبيرة قُرئت بأجزاء، فقد يكون في المقاطع غير المقروءة ما يغيّر حكمًا.
- **التكرار.** العدد الخام 358 يعدّ العيب الواحد عدة مرات. العدد المعتمد هو الـ283 بعد الدمج.
- **التاريخ.** قيمة مكشوفة في تاريخ git تبقى مكشوفة حتى لو أُزيلت من الشجرة. ولم يُفحص ما إذا دُوِّرت.

---

## سجل النطاق لهذا الجزء (Scope Ledger)

**مصادر التجميع.** الأجزاء 01–13 و15 و16 و18، وPART_14 بعد اكتماله. قُرئت بـ`grep` و`sed -n` على الأقسام المحال إليها، لا كاملة. أما PART_17 فاكتمل بعد كتابة هذا الجزء. أضاف المنسّق خلاصته في رأس 20.19 و20.20، في الموضعين اللذين كانت فيهما علامة الانتظار، ودوّن بنديه في القسم و.

**ملفات التحكم.** `RULES.md` و`BOUNDARY.md` و`LOG.md` و`BRIEF.md`، وهي في مجلد المسودة خارج المستودع.

**ملفات أُعيد فحصها عند `2018fe6`** (عبر `git show 2018fe6:<path>`، لعيّنات 20.2 و20.12 ومراجع الجداول):
- `CLAUDE.md`، `CONTRIBUTING.md`، `.github/workflows/pr-checks.yml`، `deploy/docker-compose.yml`، `vitest.config.ts`؛
- `src/App.tsx`، `src/contexts/AuthContext.tsx`، `src/hooks/useFahrtenbuch.ts`، `src/lib/companyScope.ts`، `src/lib/sessionPolicy.ts`، `src/lib/writeOutcome.ts`؛
- `src/pages/StundennachweisPage.tsx`، `src/pages/DocumentsPage.tsx`، `src/pages/CompanyPlannerPage.tsx`؛
- `src/components/HistoricalWorkingHoursWizard.tsx`، `HistoricalReconciliationWizard.tsx`، `MonatsplanungStundennachweisPreview.tsx`، `MonatsplanungAssignmentPreview.tsx`، `MonatsplanungDriverPool.tsx`، `FinalizePlanningModal.tsx`، `FahrtenbuchImportModal.tsx`؛
- `src/utils/fahrtenbuchExport.ts`، `fahrtenbuchImportParser.ts`، `historicalWorkingHoursCleanEngine.ts`، `historicalWorkingHoursFahrtenbuchExport.ts`، `stundennachweisArchiveExport.ts`، `stundennachweisPdfExport.ts`، `cashLedger.ts`، `simulatedRides/marker.ts`، `shiftRecommendation/boundary.test.ts`، `monatsplanungPhase3.ts`؛
- `supabase/functions/main/index.ts`، `supabase/functions/manage-users/index.ts`؛
- `supabase/migrations/20260930100000_monthly_plan.sql`، `20260922100000_*`، `20261020110000_*`، `20261027170000_declined_trip_status.sql`، `20261201130000_*`؛
- `tests/fixtures/schema.sql`، `tests/rls/matrix.sql`؛
- قائمة الشجرة كاملة (`git ls-tree -r 2018fe6`) لعدّ الاتحاد ومجلدات `supabase/functions`.

**الطريقة.**
- كل ادعاء في 20.2 و20.12 عليه ✅ فُتح سطره عند الأساس في هذا الجزء.
- الأعداد محسوبة كما يصف «ملخص نطاق التدقيق».
- الدروس في 20.17 من ثلاثة مصادر فقط: PART_13 §13.12، وPART_15 §6.3، والـplan cache في `CLAUDE.md`.

**ما لم يُفحص في هذا الجزء.**
- القائمة الموحدة في «ملخص نطاق التدقيق» قسم ح.
- لم يُعَد فحص بنود P2 وP3، فهي تحمل علامة جزئها.
- لم تُدمج توصيات PART_17 بتفصيلها. ما دُمج منها خلاصة في 20.19 و20.20 أضافها المنسّق.

ISSUE 19-01 | P3 | PART_02 يعدّ «19 Edge Function»، والدوال 18. المجلد التاسع عشر هو الموجّه `main`، والعشرون `_shared`. قد يقرأ المستلم الرقمين متعارضين | Docs/EL_PROFESSOR_TECHNICAL_HANDOFF_PART_02.md:40 | verified
ISSUE 19-02 | P3 | رقمان مختلفان لأسطر TypeScript: 266,502 (المنسّق، ts/tsx) و267,800 (PART_02، `src/`). أعاد المنسّق العدّ بـ`wc -l` عند 2018fe6: 266,502 سطراً في 907 ملفات ts/tsx، و268,158 سطراً في ملفات src كلها وعددها 914. ولم يُعِد أيٌّ منهما رقمَ PART_02 | Docs/EL_PROFESSOR_TECHNICAL_HANDOFF_PART_02.md:9 | verified
