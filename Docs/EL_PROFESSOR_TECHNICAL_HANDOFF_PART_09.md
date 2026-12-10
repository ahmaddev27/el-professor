# الجزء 09 — حساب ساعات العمل وStundennachweise (القسم 9)
> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

**الملخص التنفيذي.**

- **لا يوجد مصدر واحد للساعات.** تسعة محركات تحسب ساعات تنتهي في وثيقة اسمها «Stundennachweis» (ثمانية حيّة وواحد ميت). لكل محرك نطاق ليل خاص، ومعظمها بجدول عطل خاص (أربعة جداول في المجموع)، وبقاعدة تقريب خاصة.
- **قاعدة الليل المطلوبة** (23–06؛ 25 % على 23–00 و04–06؛ 40 % على 00–04) لا يطبقها في الدقائق إلا محركا Monatsplanung: المعاينة E2 وFinalize E3. والمعاينة تعكس النسبتين عند حساب المال (FINDINGS 18 قائم). الستة الباقية تفتح الليل 20:00، وملصقات PDF تقول «20–06».
- **ثلاثة مسارات تُخرج وثائق يعتمد عليها الرواتب وهي ناقصة أو مضللة:**
  - E3 «Finalisierter Stundennachweis» بلا عطل؛
  - E4 `/stundennachweis` يولّد الأوقات بـPRNG ويحفظها بمفتاح الأرشيف نفسه الذي تكتبه المعاينة، بلا أي علامة؛
  - قارئ الأرشيف يجمع الأعمدة فوق Grundlohn، واختباره يثبّت الرقم الخطأ.
- **قاعدة «الضغط إلى 3 Schichten للعرض فقط» تُخالَف** في E2 وE5، وتدخل الفجوات في المال.
- **الوقت:** لا محرك يقرأ `start_at`. المنطقة الزمنية هي منطقة المتصفح. عبور منتصف الليل بـ+24h ثابتة في مسارين.
- **أكثر المحركات أثراً في المال** (E2 وE3 وE4 وE5 وE8) بلا اختبارات.
- **ما صُحِّح منذ FINDINGS:** Buß- und Bettag، ونسبة الأحد في E3.
- **السجل:** 36 مشكلة (P1: 10، P2: 21، P3: 5)، بلا P0.

## 1. المنهج ونطاق هذا الجزء

- ✅ تحققتُ من أن الشجرة المفحوصة هي `staging` عند `2018fe6` (`git rev-parse --short HEAD`).
- الفحص قراءة فقط: لم يُشغَّل أي اختبار ولا build ولا `tsc`، ولم يُفتح أي ملف `.env`. كل رقم سطر في هذا الجزء صحيح عند `2018fe6`.
- قُسِّم الفحص على خمسة مسارات متوازية (كل مسار قرأ ملفاته بنفسه وأعاد أرقام الأسطر)، ثم تحقّقتُ بنفسي من النقاط الحاسمة: حدود الليل في كل محرك، جداول العطل، الدالة المرجعية `computeLohnartSeconds`، وأداة الحدود الزمنية `localDayWindow.ts`، ومُصيِّر الـPDF المشترك. ما نُقل عن المسارات دون إعادة تحقّق شخصية معلَّم بـ 🔎.
- رموز الحالة: ✅ تحققتُ منه في الكود · 🔎 مستنتج · ❓ غير مؤكد · 💡 توصية.
- **تنبيه منهجي ملزم (من البريف):** قاعدة الليل المذكورة في 9.1 (Nacht 23:00–06:00، 25 % = 23–00 و04–06، 40 % = 00–04) هي **قاعدة المشروع المتفق عليها**، ولا يعاملها هذا الجزء كمتطلب قانوني. كل مقارنة أدناه هي «الكود مقابل قاعدة المشروع»، لا «الكود مقابل القانون». لم يُجرَ هنا أي تحقق قانوني من §3b EStG أو غيره.

## 2. الأساسات المشتركة التي تقوم عليها كل المحركات

### 2.1 `src/utils/localDayWindow.ts` — حدود اليوم المحلي (DST-safe)

✅ ملف بلا سياسة (لا ساعات علاوات ولا نسب)، يقدّم أدوات حدود اليوم المحلي. تعليقه الافتتاحي (`src/utils/localDayWindow.ts:1-45`) يشرح الخلل الذي أُنشئ لإزالته: كانت كل نافذة علاوة تُبنى كـ `dayMs + N * 3600000` وكل خطوة يوم كـ `+ 86400000`، وكلاهما خاطئ بساعة في يومي تغيير التوقيت.

| الدالة | السطر | ما تفعله | ملاحظات |
|---|---|---|---|
| `localMidnightMs(ms)` | `src/utils/localDayWindow.ts:55-58` | منتصف الليل المحلي لليوم الذي يحوي `ms` عبر `new Date(y, m, d)` | يعتمد على المنطقة الزمنية للمتصفح |
| `nextLocalMidnightMs(dayMs)` | `:67-70` | منتصف ليل اليوم التالي عبر `getDate() + 1` | صحيح في يوم 23 و25 ساعة |
| `localHourMs(dayMs, hour)` | `:97-105` | لحظة بدء الساعة المحلية `hour` (0–24) في اليوم، مقصوصة داخل اليوم | القصّ يحمي الحزم من عرض سالب؛ لا ساعة مستعملة حالياً (0،4،6،20،23،24) تقع في الساعة المقفوزة |
| `localDateKey(ms)` | `:108-112` | `YYYY-MM-DD` لليوم المحلي | |
| `splitAtLocalMidnight(start, end)` | `:146-167` | يقطع فترة عند كل منتصف ليل محلي، ويوزّع الدقائق **تراكمياً** (`floor(elapsedAfter/60000) − floor(elapsedBefore/60000)`) بحيث يساوي مجموع القطع `floor` الفترة كلها | التعليق `:128-145` يوثّق أن أول نسخة من التقسيم فقدت دقيقة لكل قطعة |

مستخدمو الأداة ✅ (grep عند `2018fe6`): `historicalWorkingHoursCleanEngine.ts:19,155-163,1693`، `FinalizePlanningModal.tsx:49,489-494,803,899`، `MonatsplanungStundennachweisPreview.tsx:39,240-242,686,701,827`، `historicalRowLevelEngine.ts:20,467`، `monatsplanungRepairPass.ts:57,584-586`. لاحظ أن `src/utils/monthlyPlanStundennachweis.ts:414` يعرّف **نسخة خاصة به** باسم `splitAtLocalMidnight` (دالة محلية بتوقيع مختلف `(span: DayWindow)`)، وأن `src/utils/monthlyPlan/blocks.ts:282` يعرّف `localMidnightMs` محلياً بتوقيع `(date: string)`؛ أي أن الاسم نفسه يعني شيئين مختلفين في المستودع (🔎 خطر صيانة، لا خلل حسابي مثبت).

**المنطقة الزمنية.** ✅ لا يحدّد أي محرك ساعات المنطقة `Europe/Berlin` صراحة: كلها تستعمل `new Date(...)` ودوال `getHours/getDate/getDay` المحلية، أي **منطقة المتصفح**. ✅ الاختبارات وحدها تثبّت المنطقة: `vitest.config.ts:14` يضع `process.env.TZ = 'Europe/Berlin'` قبل تقييم أي وحدة. الإشارات إلى `Europe/Berlin` في `FinalizePlanningModal.tsx:471` و`MonatsplanungStundennachweisPreview.tsx:2630` و`driverNoteValidation.ts:154` و`monthlyPlan/availability.ts:26` تعليقات تصف قياسات، لا تحويلات. (المستورد `fahrtenbuchImportParser.ts:128` يعرّف `SOURCE_TIME_ZONE = 'Europe/Berlin'` لقراءة أوقات المصدر عند الاستيراد فقط.) 🔎 النتيجة: مستخدم يفتح الشاشة من متصفح بمنطقة أخرى يحصل على تصنيف مختلف في يومي تغيير التوقيت على الأقل، وعلى تصنيف مزاح بالكامل إن كانت المدخلات لحظات مطلقة (instants) لا نصوص وقت-حائط. انظر §6.

### 2.2 جداول العطل الرسمية — أربعة جداول مستقلة، لا اثنان

يقول `CLAUDE.md` إن هناك جدولَي عطل يختلفان في Ostersonntag. ✅ الكود يحوي **أربعة** جداول مستقلة، اثنان منها دوال محلية داخل مكوّنات:

| # | الجدول | الموقع | Bundesland؟ | من يستعمله |
|---|---|---|---|---|
| H1 | `getGermanNationalHolidays(year)` | `src/utils/historicalWorkingHoursCleanEngine.ts:69-106` | لا | المحرك النظيف (`:529`)، `historicalWorkingHoursStundennachweisPreview.ts:110`، `HistoricalWorkingHoursWizard.tsx:5939-5942` (السنة وسابقتها ولاحقتها)، `monthlyPlanStundennachweis.ts:485`، `monthlyPlanPayrollSummary.ts:235-238` (سنة البداية + سنة النهاية) |
| H2 | `getHolidaysForYear(year, bundesland)` + `isPublicHoliday` | `src/utils/germanHolidays.ts:88-150`, `:158-163` | نعم (`normaliseBundesland` `:11-38`) | `MonatsplanungStundennachweisPreview.tsx:641` (`isPublicHoliday(dateStr, bundesland)`)، `shiftRecommendationScreens.ts:129` |
| H3 | `getHolidaysForYear(year, bundesland)` **محلية** | `src/pages/StundennachweisPage.tsx:141-214` (+ `parseBundesland` `:111`) | نعم، من `companySettings?.state` (`:3232`) | صفحة `/stundennachweis` (`dateIsHoliday` `:222-224`, `getHolidaysInMonth` `:228-232`) |
| H4 | `getHolidaysForYear(y)` **محلية** | `src/components/HistoricalReconciliationWizard.tsx:189-204` | لا | وضع Brutto-Gehälter (`:900`) |

مقارنة المحتوى ✅ (قراءة مباشرة للكود؛ «✓» = موجود):

| اليوم | H1 المحرك النظيف | H2 `germanHolidays.ts` | H3 صفحة Stundennachweis | H4 Reconciliation |
|---|---|---|---|---|
| Neujahr، Karfreitag، Ostermontag، 1. Mai، Christi Himmelfahrt، Pfingstmontag، 3.10، 25.12، 26.12 | ✓ | ✓ | ✓ | ✓ |
| **Ostersonntag** | ✓ لكل الولايات (`:99,103`) | ✗ | ✓ لـ BB فقط (`:176-178`) | ✗ |
| Heilige Drei Könige (6.1) | ✗ | BW, BY, ST (`:125-128`) | BW, BY, ST (`:166-168`) | ✗ |
| Frauentag (8.3) | ✗ | ✗ | BE منذ 2019 (`:170-172`) | ✗ |
| Fronleichnam | ✗ | BW, BY, HE, NW, RP, SL (`:108-111`) | نفس القائمة (`:180-182`) | ✗ |
| Mariä Himmelfahrt (15.8) | ✗ | BY, SL (`:120-123`) | BY, SL (`:184-186`) | ✗ |
| Weltkindertag (20.9) | ✗ | ✗ | TH (`:188-190`) | ✗ |
| **Reformationstag (31.10)** | ✗ | ✗ **غائب كلياً** | BB, HB, HH, MV, NI, SN, ST, SH, TH (`:192-194`) | ✗ |
| **Allerheiligen (1.11)** | ✗ | NW, BY, RP, SL فقط (`:113-118`) — **بلا BW** | BW, BY, NW, RP, SL (`:196-198`) | ✗ |
| **Buß- und Bettag** | ✗ | **SN و TH** (`:130-147`) | SN فقط (`:200-211`) | ✗ |
| Pfingstsonntag | ✗ | ✗ | ✗ | ✗ |

الاستنتاجات:
- ✅ لا يتفق أي جدولين على المجموعة الكاملة لأي ولاية غير «بلا ولاية». `holidays.golden.test.ts:110-184` يسجّل الخلاف بين H1 وH2 فقط («recorded, not endorsed»)، ولا اختبار يقارن H3 أو H4 بأي جدول.
- 🔎 الفروق بين H2 وH3 (Reformationstag، Allerheiligen في BW، Buß- und Bettag في TH، Frauentag، Weltkindertag، Ostersonntag في BB) تعني أن **شاشة Monatsplanung (H2) وصفحة Stundennachweis (H3) قد تصنّفان اليوم نفسه للشركة نفسها تصنيفين مختلفين**. مثال حسابي مباشر من الكود: شركة `state = 'Niedersachsen'` — يوم 31.10 عطلة في H3 (`StundennachweisPage.tsx:192-194`) وليس عطلة في H2 (`germanHolidays.ts` لا يحوي 31.10 إطلاقاً).
- ❓ أيّ القوائم صحيح قانونياً لكل ولاية خارج نطاق هذا الجزء ويحتاج تحققاً منفصلاً؛ الملاحظة هنا أن الجداول **متناقضة فيما بينها**، وأن تعليق `germanHolidays.ts:1-8` يصف نفسه بأنه «Single source of truth» لـ Monatsplanung وPDF والرواتب، وهو وصف لا يطابق الكود (صفحة Stundennachweis ووضع Brutto وكل المسارات التاريخية لا تستعمله).
- ✅ جدولا H1 وH4 يتجاهلان Bundesland كلياً، فكل مسار يستعملهما (الوضع التاريخي بشقّيه، المحرك النظيف، المخطط الشهري الجديد `/monatsplan`) لا يعرف أي عطلة إقليمية.
- ✅ حساب Ostern: خوارزمية Gauss نفسها منسوخة أربع مرات (`historicalWorkingHoursCleanEngine.ts:79-92`، `germanHolidays.ts:45-61`، `StundennachweisPage.tsx:122-138`، `HistoricalReconciliationWizard.tsx:176-187`)؛ H1 وH2 يحسبان بـ UTC (`Date.UTC` + `getUTC*`)، وH3 وH4 بالتاريخ المحلي (`new Date(y, m, d)` + `getDate() + n`). كلا الأسلوبين صحيح لإنتاج مفتاح `YYYY-MM-DD` ما دام مفتاح المقارنة يُبنى بالطريقة نفسها في المستهلك (🔎).

### 2.3 الدالة المرجعية `computeLohnartSeconds` (المحرك النظيف)

✅ `src/utils/historicalWorkingHoursCleanEngine.ts:120-171`، والأنواع `:59-66`.

```ts
export interface LohnartSeconds {
  baseSec: number;       // 1000 Std (06:00–20:00, non-night)
  night25Sec: number;    // 1500 N25% (04:00–06:00 and 20:00–00:00)
  night40Sec: number;    // 1501 N40% (00:00–04:00)
  sundaySec: number;     // 1510 Son (any time on Sunday)
  holidaySec: number;    // Feiertag (any time on public holiday)
  totalSec: number;      // raw block duration
}
```

- **Input:** `startMs`, `endMs` (Unix ms)، `holidaySet: Set<'YYYY-MM-DD'>`.
- **الخوارزمية:** مشي يومي على الأيام المحلية من `new Date(y, m, d)` لبداية الفترة حتى نهايتها (`:127-133,170`)، ولكل يوم أربع حزم بالساعة المحلية عبر `localHourMs`: 40 % = `[00:00, 04:00)`، 25 % = `[04:00, 06:00) ∪ [20:00, 24:00)`، Grundlohn = `[06:00, 20:00)` (`:154-165`). التداخل يُحسب بـ `msOverlap` (`:108-110`).
- **Sonntag/Feiertag:** كامل تداخل الفترة مع اليوم يُضاف إلى `sundaySec` إذا كان `getDay() === 0`، وإلى `holidaySec` إذا كان مفتاح اليوم في `holidaySet` (`:137-138,168-169`). هذه الحزم **تراكمية فوق** حزم الليل/الأساس، لا بديلة عنها، و**تتراكم فيما بينها** إن صادف العيد يوم أحد (مثبّت عمداً في `lohnart.golden.test.ts:158-172`: 8 ساعات base + 8 sunday + 8 holiday لوردية 8 ساعات).
- **Output:** ثوانٍ كسرية (لا تقريب داخل الدالة)؛ `totalSec = (end − start)/1000` (`:124`).
- **الاستدعاء الوحيد داخل المحرك:** `:529` لكل VehicleBlock، بجدول **سنة بداية الكتلة فقط**: `getGermanNationalHolidays(new Date(blockStartMs).getFullYear())`. 🔎 كتلة تبدأ 31.12 وتنتهي 1.1 لا ترى Neujahr في `block.lohnart`. (`monthlyPlanPayrollSummary.ts:228-238` يصلح هذه الحالة بدمج سنتَي البداية والنهاية، وتعليقه يصف الخلل صراحة؛ المحرك النظيف نفسه لم يُصلَح.)
- **مقابل قاعدة المشروع:** ✅ نطاق 25 % يبدأ **20:00** لا 23:00، أي أن 20:00–23:00 (ومنها 22:00–23:00) تُعدّ ليلاً بـ 25 % هنا. التعليق `:144-148` يقرّ بذلك: «this engine's night band still opens at 20:00 and the Stundennachweis preview's still at 23:00, because choosing between them is a decision about §3b EStG». والاختبار الذهبي يثبّت ذلك: `lohnart.golden.test.ts:65-77` (وردية 18:00–23:30 → `night25: 3.5`).
- **الاختبارات:** `src/utils/lohnart.golden.test.ts` (26 لقطة: مدخلات متدهورة، يوم عادي، عبور منتصف الليل، الأحد، العطل، ثوابت: المجموع = الزمن المنقضي، لا تداخل 25/40، لا سالب)؛ `src/utils/lohnartDst.test.ts` (ليلتا 29.03.2026 و25.10.2026 مع تحكّم سلبي يعيد إنتاج الحساب القديم `oldLohnart`).

## 3. جرد المحركات: من يحسب الساعات، ومن أين يقرأ، وإلى أين يكتب

✅ في الشجرة **ثمانية مسارات حيّة** تحسب ساعات العمل أو حزم الـLohnart، ومسار تاسع ميت، ومُصيِّر PDF واحد مشترك. لا يوجد «مصدر واحد» للساعات: خمسة من هذه المسارات تحمل دوال ليل/أحد/عطلة خاصة بها، وثلاثة فقط تستدعي الدالة المرجعية `computeLohnartSeconds`.

| # | المسار / المحرك | الملف (الدوال الحاسمة) | مصدر الأوقات | حزمة الليل | جدول العطل | يكتب | الحالة |
|---|---|---|---|---|---|---|---|
| E1 | المحرك النظيف (Arbeitsstunden التاريخي) | `src/utils/historicalWorkingHoursCleanEngine.ts` (`computeLohnartSeconds` `:120-171`، الاستدعاء `:529`) | `fahrtenbuch_trips` → VehicleBlocks (مدى الكتلة) | 25 % = 20–24 + 04–06؛ 40 % = 00–04 | H1، سنة بداية الكتلة فقط | لا شيء مباشرةً (يغذّي E7/E8 والمعالج) | IMPLEMENTED |
| E2 | معاينة Stundennachweis في Monatsplanung (`new_month`) | `src/components/MonatsplanungStundennachweisPreview.tsx` (`minutesInBucket` `:236-250`، `computeNightBuckets` `:252-266`، `buildBlocks` `:268-434`، `compressShiftBlocksPerDay` `:445-519`، `calcExpectedBrutto` `:528-545`، `groupByDriver` `:547-609`، `splitBlockForDisplay` `:693-740`، `mergeAndCompressDisplaySegments` `:750-850`، `buildPdfDayRow` `:857-905`) | `fahrtenbuch_trips` المسندة لتشغيل مطبَّق | Nachtarbeit = 23–24 + 04–06؛ Nacht 0–4 = 00–04 | H2 (`isPublicHoliday` مع Bundesland) | `saved_stundennachweise` (upsert `:1768`) + ملف PDF في bucket `stundennachweise-pdfs` | IMPLEMENTED |
| E3 | لقطة التثبيت `FinalizePlanningModal` | `src/components/FinalizePlanningModal.tsx` (`computeBlockNight` `:487-497`، بناء الكتل `:637-710`، التقطيع عند منتصف الليل المحلي `:771-830`، الضغط إلى ثلاث `:866-884`، صفوف PDF `:859-930`) | `fahrtenbuch_trips` غير الملغاة | Nachtarbeit = 23–24 + 04–06؛ Nacht 0–4 = 00–04 | **لا شيء**: `isHol: false` و`feiertag: '0,00'` ثابتان (`:909`, `:920`) | `planning_finalizations` (مجاميع فقط؛ `pdfData` في الذاكرة `:958`) | PARTIALLY IMPLEMENTED |
| E4 | صفحة `/stundennachweis` (مولِّد اصطناعي) | `src/pages/StundennachweisPage.tsx` (`calcRow` `:379-409`، `nightMinsForSeg` `:351-360`، `nacht04MinsForSeg` `:366-377`، `salaryInCents` `:591-621`، `generatePlan` `:733+`، `generatePlanFromTotals` `:1155+`) | **لا رحلات**: أوقات يولّدها PRNG لبلوغ راتب مستهدف أو مجاميع مستهدفة، أو يكتبها المستخدم يدوياً (`:3436`, `:3445`, `:3476`) | Nachtarbeit = 20–06 (يشمل 00–04)؛ Nacht 0–4 = 00–04 | H3 (محلي، مع Bundesland) | `saved_stundennachweise` (upsert `:3526`) | IMPLEMENTED (لكن مصدره ليس الرحلات) |
| E5 | وضع Brutto-Gehälter (Steuerberater-Abgleich بالمبالغ) | `src/components/HistoricalReconciliationWizard.tsx` (`HIST_ZUSCHLAG_RATES` `:90-95`، `nightMinsForSeg` `:207-214`، `night0to4MinsForSeg` `:216-223`، `computeGrossFromTrips` `:372-391`، `computeGrossBreakdown` `:406-416`، `buildDriverPdfRows` `:418-500`) + `src/utils/shiftBlockEngine.ts` (`normalizeTripServiceDate` `:205-280`، `groupRidesIntoBlocks` `:282-333`، `mergeBlocksIfNeeded` `:335-373`) | `fahrtenbuch_trips` بالسائق الأصلي | Nachtarbeit = 20–06 (مع خلل، §5)؛ Nacht 0–4 = 00–04 تراكمي | H4 (محلي، بلا Bundesland) | لا يكتب Stundennachweis؛ PDF مباشر (`:1247`, `:1327`, `:1356`) | IMPLEMENTED |
| E6 | Stundennachweis المخطط الشهري الجديد (§11، `/monatsplan`) | `src/utils/monthlyPlanStundennachweis.ts` (`measureDay` `:504-560`، `splitAtLocalMidnight` `:414-427`، `holidaysAround` `:482-488`) عبر `monthlyPlanDocumentBuilders.ts:221` | `monthly_plan_blocks` المخزّنة (لا `fahrtenbuch_trips`) | E1: 20–24 + 04–06 / 00–04 | H1 للسنوات y−1..y+1 | لا شيء (وثيقة «PLANUNG / VORSCHAU») | IMPLEMENTED |
| E7 | ملخّص ساعات الرواتب للمخطط الشهري (§12) | `src/utils/monthlyPlanPayrollSummary.ts` (`computePlanDriverHours` `:325-360`، `holidaysFor` `:232-239`) عبر `monthlyPlanDocumentBuilders.ts:561-573` | `monthly_plan_blocks` (مدى الكتلة) | E1 | H1 لسنتَي البداية والنهاية | لا شيء (XLSX) | IMPLEMENTED (المصدر «احتياطي» باعتراف ملفه `:20-21`, `:466-495`) |
| E8 | ملخّص ساعات السائق في معالج Arbeitsstunden | `src/components/HistoricalWorkingHoursWizard.tsx` (`buildDriverHourSummary` `:5931-6000+`) | **كل رحلة منفردة** (لا مدى الكتلة) بعد إزاحات Inhaber وإعادة إسناد الملاحظات | E1 | H1 للسنوات y−1..y+1 (`:5939-5943`) | يُمرَّر للعرض والتحقق من نطاق الراتب (`:4372`, `:4498`) | IMPLEMENTED |
| E9 | معاينة Stundennachweis للوضع التاريخي | `src/utils/historicalWorkingHoursStundennachweisPreview.ts` (`buildStundennachweisPreview` `:55-275`) | VehicleBlocks | E1 | H1، سنة واحدة (`:121`) | — | **DEPRECATED/ميت**: مستورد في `HistoricalWorkingHoursWizard.tsx:74`، والحالة التي تحمله `:6876` لا تُضبط إلا على `null` (`:7377`, `:7503`, `:8230`, `:8277`) ولا تُقرأ |
| R | المُصيِّر المشترك | `src/utils/stundennachweisPdfExport.ts` (`exportStundennachweisAsPdf` `:944`، `getStundennachweisBlob` `:957`، `toPdfDayRow` `:219`) | ما يمرّره المستدعي فقط | لا يحسب | لا يحسب | — | IMPLEMENTED |
| A | الأرشيف وقراءاته | `src/pages/DocumentsPage.tsx` (`exportSavedPDF` `:112-131`)، `src/utils/stundennachweisArchiveExport.ts` (`totalMins` `:66-69`)، `src/utils/fahreruebersichtExport.ts` (`:190-196`) | `saved_stundennachweise` كما خُزِّن | لا يحسب | لا يحسب | — | IMPLEMENTED |

```mermaid
flowchart LR
  FT[(fahrtenbuch_trips)] --> E2[E2 Preview Monatsplanung]
  FT --> E3[E3 FinalizePlanningModal]
  FT --> E5[E5 Brutto-Gehälter + shiftBlockEngine]
  FT --> E1[E1 Clean Engine VehicleBlocks]
  E1 --> E8[E8 buildDriverHourSummary]
  E1 -.dead.-> E9[E9 buildStundennachweisPreview]
  MPB[(monthly_plan_blocks)] --> E6[E6 §11 Stundennachweis PLANUNG]
  MPB --> E7[E7 §12 Payroll Summary]
  E6 -. computeLohnartSeconds .- E1
  E7 -. computeLohnartSeconds .- E1
  PRNG[[PRNG / Eingabe von Hand]] --> E4[E4 /stundennachweis]
  E2 --> R[stundennachweisPdfExport]
  E3 --> R
  E4 --> R
  E5 --> R
  E6 --> R
  E2 --> SS[(saved_stundennachweise)]
  E4 --> SS
  SS --> A[Dokumente-Archiv / Fahrerübersicht / Re-Render]
  A --> R
```

ملاحظات الجرد:
- ✅ `CLAUDE.md` يذكر «four competing premium tables» في `Docs/audit/REMEDIATION-PLAN.md`؛ الكود يحمل فعلياً **ستة نماذج حساب ليل مختلفة** (E1، E2، E3، E4، E5، وE1 بصيغة كل رحلة في E8 التي تختلف في الأساس لا في النطاق)، وأربعة جداول عطل (§2.2).
- ✅ تعليق رأس `monthlyPlanStundennachweis.ts:12-21` وتعليق `monthlyPlanPayrollSummary.ts:14-21` يعترفان كتابةً بأن «the product already has two Stundennachweis builders that disagree» (E2 وE3)، وأن E3 «hard-codes `isHol: false` and so loses every holiday hour». هذا الاعتراف صحيح ✅، لكنه ناقص: هناك أيضاً E4 وE5 بقواعد ثالثة ورابعة.
- ✅ E4 لا يقرأ `fahrtenbuch_trips` إطلاقاً (لا توجد سلسلة `fahrtenbuch_trips` في الملف)، فـ«Stundennachweis» الصادر من `/stundennachweis` وثيقة **مولَّدة لبلوغ هدف مالي** لا سجل لما قُود. ومع ذلك يُحفَظ في جدول الأرشيف نفسه وبالمفتاح نفسه الذي يحفظ فيه E2 الوثيقة المبنية على الرحلات (§8.4).

## 4. الحسابات واحداً واحداً: المعادلة، الدالة، المدخل، المخرج، التقريب، الاختبار، حالات الفشل

اصطلاح: «الوقت المدفوع» = ما يدخل عمود Grundlohn في الوثيقة. «النطاق» = نافذة الساعة المحلية. كل المراجع ✅ ما لم يُذكر غير ذلك.

### 4.1 Arbeitsstunden / Schichtdauer (مدة الوردية ومجموع اليوم)

| المحرك | المعادلة | الموقع | المدخل → المخرج | التقريب | الاختبار |
|---|---|---|---|---|---|
| E1 | `totalSec = (endMs − startMs)/1000` لمدى VehicleBlock كاملاً (من أول رحلة إلى آخرها، فالفجوات داخل الكتلة مدفوعة) | `historicalWorkingHoursCleanEngine.ts:120-171` | ms → ثوانٍ | بلا تقريب | `lohnart.golden.test.ts`، `lohnartDst.test.ts` |
| E2 | الرحلات المتلامسة أو المتداخلة فقط تُدمج في كتلة (`:358`)؛ `paid = max(actual, 30)` (`MIN_STUNDENNACHWEIS_SHIFT_MINUTES` `:202`)؛ عبور منتصف الليل بـ`+24*60*60*1000` ثابت (`:303`) | `MonatsplanungStundennachweisPreview.tsx:268-434` | رحلات → دقائق | `Math.floor` في `minutesInBucket` (`:236-250`) | **لا اختبار** 🔎 |
| E3 | الرحلات المتلامسة تُدمج لكل `(driver, trip_date)`؛ `duration_minutes` بـfloor؛ **بلا حد أدنى 30 دقيقة** | `FinalizePlanningModal.tsx:637-710` | رحلات → دقائق | floor | **لا اختبار** 🔎 |
| E4 | `total = segDuration(von1,bis1)+segDuration(von2,bis2)+segDuration(von3,bis3)`؛ `segDuration` يلفّ بـ1440 (حساب HH:MM) | `StundennachweisPage.tsx:342-346`, `:379-383` | نصوص HH:MM → دقائق | دقائق صحيحة | **لا اختبار** |
| E5 | `groupRidesIntoBlocks` يفصل عند فجوة > 90 دقيقة ويضيف **حاجزاً حتمياً 5–15 دقيقة قبل الكتلة وبعدها** (`deterministicBuffer` `shiftBlockEngine.ts:151-168`, `:301-308`)، ثم `mergeBlocksIfNeeded` حتى 3 (الفجوة تُدفع)، ثم `segDuration` | `HistoricalReconciliationWizard.tsx:418-500`، `shiftBlockEngine.ts:282-373` | رحلات → دقائق | دقائق صحيحة | `shiftBlockEngine.scope.test.ts` (النطاق فقط، لا القيم) |
| E6 | `workedMinutes = Math.round(assessDay(windows).dayMinutes)`؛ `assessDay` يدمج النوافذ المتداخلة فقط (`shiftDayLimits.ts:59-78`) | `monthlyPlanStundennachweis.ts:504-560` | `monthly_plan_blocks` → دقائق | `Math.round` | `monthlyPlanStundennachweis.test.ts`، `shiftDayLimits.test.ts` |
| E7 | `totalSec` مجموع `computeLohnartSeconds` لكل كتلة **دون دمج المتداخل** | `monthlyPlanPayrollSummary.ts:325-360` | كتل → ثوانٍ | يُعرض بساعات عشرية | `monthlyPlanPayrollSummary.test.ts` |
| E8 | مجموع مدد **كل رحلة** (لا مدى الكتلة) | `HistoricalWorkingHoursWizard.tsx:5931-6000` | رحلات → ثوانٍ | — | لا اختبار مباشر |

حالات الفشل:
- ✅ 🔎 **أربعة أسس مختلفة للوقت المدفوع لنفس الرحلات**: مدى الكتلة مع الفجوات (E1/E6/E7)، الرحلات المتلامسة فقط مع حد أدنى 30 دقيقة (E2)، الرحلات المتلامسة بلا حد أدنى (E3)، الرحلات مع حاجز مخترع 5–15 دقيقة على كل طرف وفجوات ≤ 90 دقيقة (E5)، وكل رحلة منفردة (E8). لذلك يختلف مجموع ساعات السائق نفسه في الشهر نفسه باختلاف الشاشة التي أنتجت الوثيقة.
- ✅ E5 يدفع دقائق لم يُقَد فيها: `startMin: Math.max(0, currentStart - bufBefore)` و`endMin: Math.min(1439, currentEnd + bufAfter)` (`shiftBlockEngine.ts:304-305`, `:323-324`). التعليق يسمّيه «buffer» لكنه يدخل Grundlohn والـBrutto (`computeGrossFromTrips` `HistoricalReconciliationWizard.tsx:372-391`).
- ✅ E4: الأوقات ليست من الرحلات أصلاً (§3، §8.4).

### 4.2 Grundlohnstunden

| النموذج | المحركات | التعريف |
|---|---|---|
| «تقسيم» (partition) | E1، E7 | `baseSec` = الوقت خارج كل حزم الليل، أي 06:00–20:00 فقط؛ `base + night25 + night40 = total` (`monthlyPlanPayrollSummary.ts:47-51`) |
| «الأساس = كل الوقت + زيادة فوقه» | E2، E3، E4، E5، E6 | Grundlohn = مجموع دقائق اليوم كلها (`buildPdfDayRow` `MonatsplanungStundennachweisPreview.tsx:892`؛ `calcRow` `StundennachweisPage.tsx:401`؛ `buildDriverPdfRows` `HistoricalReconciliationWizard.tsx:466`؛ Finalize `FinalizePlanningModal.tsx:916`؛ E6 `workedMinutes`) |

- ✅ النتيجة: عمود «Grundlohn» في Stundennachweis المخطط الشهري (E6) يساوي كل الوقت، وعمود «Std. Grundlohn» في ملخص الرواتب لنفس الخطة (E7) يساوي 06–20 فقط. تعليق `monthlyPlanPayrollSummary.ts:466-495` يقرّ بأن «acceptance criterion 22 is not met».
- ✅ لا يوجد في أي محرك Grundlohnstunden «مضغوطة»؛ الضغط إلى 3 Schichten عرضي (لكن E2 يدفع الفجوة، §4.10).

### 4.3 Pausen (الاستراحات)

- ✅ **لا يخصم أي محرك حيّ استراحة.** لا يوجد في E1–E8 حساب لـ§4 ArbZG (30 دقيقة بعد 6 ساعات، 45 بعد 9).
- ✅ الفجوة بين Schichten تُعامل بثلاث طرق: تُستبعد (E2 في `total_minutes` على البطاقة، E3، E4، E6)، أو **تُدفع** (E1/E7 داخل الكتلة؛ E2 في صفوف PDF والـBrutto بعد الضغط؛ E5 حتى 90 دقيقة وبعد الدمج).
- ✅ E4 وحده «يفرض» استراحة، لكن كقاعدة شكلية لتوليد البيانات: `enforceMandatorySplit` (`StundennachweisPage.tsx:656-700`) يقسم أي يوم > 300 دقيقة إلى Schicht 1 وSchicht 2 بفاصل 40 دقيقة **بسحب البداية 40 دقيقة إلى الوراء**، فيبقى المجموع كما هو. أي أن الاستراحة تُخترع بنقل الأوقات، لا بخصم الوقت.
- ✅ `shiftBlockEngine.ts` يحوي `detectAndSplitLongShifts` (`:850`) مع ثابت استراحة، لكنه غير مستعمل خارج الاختبارات (`shiftBlockEngine.scope.test.ts`) — LEGACY.
- ✅ `shiftDayLimits.ts:33-34` (`MAX_SHIFT_MINUTES = 270`، `MAX_DAY_MINUTES = 510`) يُستعمل للتحذير فقط (`exceedsShiftLimit`/`exceedsDayLimit`)، لا لخصم.
- ✅ المحاكي وحده (خارج هذا الجزء، `driverMonthPlan.ts` كما في `CLAUDE.md`) يضع استراحة 30 دقيقة بين جزأين؛ لا وثيقة Stundennachweis تقرأ ذلك.

### 4.4 Nachtstunden: النطاقات الفعلية

| المحرك | «Nachtarbeit» (العمود الأول) | «Nacht 0–4» | تداخل؟ | الدالة |
|---|---|---|---|---|
| E1/E6/E7/E8 | 20:00–24:00 + 04:00–06:00 | 00:00–04:00 | لا (تقسيم) | `computeLohnartSeconds` `:154-165` |
| E2 | 23:00–24:00 + 04:00–06:00 | 00:00–04:00 | لا | `computeNightBuckets` `:252-266` |
| E3 | 23:00–24:00 + 04:00–06:00 | 00:00–04:00 | لا | `computeBlockNight` `:487-497` |
| E4 | 20:00–06:00 **كاملاً** (يشمل 00–04) | 00:00–04:00 | **نعم**: 00–04 تُعدّ في العمودين | `nightMinsForSeg` `:351-360`، `nacht04MinsForSeg` `:366-377` |
| E5 | 20:00–06:00 كاملاً (يشمل 00–04) | 00:00–04:00 | نعم | `nightMinsForSeg` `:207-214`، `night0to4MinsForSeg` `:216-223` |

حالة فشل حرجة ✅: في E4 وE5 تقيس `nightMinsForSeg` النطاق [20:00, 24:00) ثم [24:00, 30:00) على محور «دقائق منذ بداية يوم البداية». مقطع **يبدأ بعد منتصف الليل** (مثلاً 01:00–03:00) قيمته `f = 60`، فيقع كلياً تحت 1200 ولا يبلغ 1440، والنتيجة **صفر دقائق Nachtarbeit**. تقسيم E5 عند منتصف الليل (`normalizeTripServiceDate` `shiftBlockEngine.ts:205-280`) يجعل كل جزء بعد منتصف الليل من هذا النوع، فـ04:00–06:00 لا تُعدّ ليلاً أبداً في E5. 00–04 تُلتقط فقط عبر `night0to4MinsForSeg`.

### 4.5 Nachtzuschlag 25 % / 40 % (القيمة المالية)

| المحرك | 23–24 أو 20–24 | 00–04 | 04–06 | الموقع |
|---|---|---|---|---|
| القاعدة المطلوبة (§9.1) | 25 % (23–24 فقط) | 40 % | 25 % | — |
| E1 (حزم الثواني فقط، بلا مال) | night25 (20–24) | night40 | night25 | `:154-165` |
| E2 `calcExpectedBrutto` | **40 %** على n23 | **0 %** | **40 %** على n04 | `MonatsplanungStundennachweisPreview.tsx:528-545` (`PREM_NIGHT = 0.40` `:197`) |
| E4 `salaryInCents` | 40 % على عمود `nachtarbeit` (20–06 كاملاً) | 40 % (لأنها ضمن 20–06)، ولا زيادة إضافية على `nachtarbeit04` | 40 % | `StundennachweisPage.tsx:591-621` |
| E5 `computeGrossBreakdown` | 25 % (20–24) | 25 % + 25 % تراكمي = 50 % نظرياً، لكن `nightMinsForSeg` يُرجع صفراً بعد منتصف الليل (§4.4) فعملياً 25 % | 0 % عملياً (§4.4) | `HistoricalReconciliationWizard.tsx:90-95`, `:406-416` |
| E3 | لا مال (`expectedBrutto: null`) | — | — | `FinalizePlanningModal.tsx:840-847` |
| E6/E7 | لا مال | — | — | — |
| تسميات PDF | «Nachtarbeit-Zuschlag (20–06 Uhr, 25%)»، «Nacht 0–4-Zuschlag (00–04 Uhr, +25%)» | | | `stundennachweisPdfExport.ts:724`, `:726` |

- ✅ E2 يعكس القاعدة: يدفع 40 % حيث يجب 25 %، و0 % حيث يجب 40 %. لا اختبار يغطيه.
- ✅ تسميات الـPDF («20–06 … 25%» و«+25%») لا تطابق أي محرك: E2 وE3 يقيسان 23–06، وE4 يدفع 40 %.
- ✅ التقريب: E2 يجمع السنتات كسوراً ثم `Math.round(cents)/100` في النهاية؛ E4 `Math.round` في النهاية؛ E5 `Math.round` لكل مكوّن (`:409-413`)، فمجموع المكوّنات قد يختلف بسنت عن تقريب المجموع.

### 4.6 Sonntag

| المحرك | المعادلة | الأحد إذا كان عطلة |
|---|---|---|
| E1/E7 | ثوانٍ يقع يومها المحلي أحداً (`:154-165`) | يُعدّ مع العطلة (تراكمي) |
| E2 بطاقة/Brutto | دقائق المقاطع التي `display_date` أحد (`:585-588`, `:536-538`) | يُعدّ **ويُدفع** 50 % + 125 % معاً |
| E2 صفوف PDF | `sunMin = isSun && !isHol ? totalMin : 0` (`:877`) | يُستبعد |
| E3 | `daySon = isSun ? dayGrund : 0` (`FinalizePlanningModal.tsx:906`) | يُعدّ (لأن `isHol: false` دائماً) |
| E4 | `(row.isSun && !row.isHol) ? total : 0` (`:392`) | يُستبعد في الصف وفي المال (`:608-610`) |
| E5 | `if (isSun && !isHol) sun += dur` (`:469`) | يُستبعد |
| E6 | `sonntagMinutes = isHoliday ? 0 : cumulated`، ويُحفظ `sonntagMinutesCumulated` (`:531`, `:551`) | يُستبعد في العمود ويُحفظ الرقم التراكمي |

- ✅ النتيجة: الأحد الذي هو عطلة يُدفع مرتين في Brutto E2، ومرة في E4، ويظهر كأحد لا كعطلة في E3. تعليق E6 (`:548-550`) يقول «The column rule all three existing builders use: Feiertag wins»؛ هذا **غير دقيق** لـE3 (لا عطل أصلاً) ولـBrutto E2 (يدفع الاثنين).

### 4.7 Feiertag

| المحرك | الجدول | المعادلة | الملاحظة |
|---|---|---|---|
| E1 | H1، **سنة البداية فقط** (`:529`) | ثوانٍ في يوم عطلة | كتلة 31.12 → 01.01 لا ترى Neujahr |
| E2 | H2 مع Bundesland | كل دقائق اليوم (`:878`) + Brutto 125 % | — |
| E3 | **لا شيء** | `isHol: false`، `feiertag: '0,00'` ثابتان (`FinalizePlanningModal.tsx:909`, `:920`) | كل ساعة عطلة تضيع في الوثيقة «المثبّتة» |
| E4 | H3 مع Bundesland | `feiertag = row.isHol ? total : 0` + 125 % | تعليق `:612-613` يذكر «Silvester 31.12» لكن H3 لا يحويه (✅ لا يوجد `12-31` في `:141-214`) |
| E5 | H4، بلا Bundesland | `if (isHol) hol += dur` + 100 % (`:90-95`) | نسبة مختلفة عن E2/E4 (125 %) |
| E6 | H1 للسنوات y−1..y+1 | من `computeLohnartSeconds` | بلا Bundesland |
| E7 | H1 لسنتَي البداية والنهاية (`:232-239`) | كذلك | بلا Bundesland |

### 4.8 الفئات الخاصة: Weihnachten / 1. Mai / Heiligabend / Silvester / Samstag

- ✅ عمود «Weihn. 1. Mai» في الـPDF (`stundennachweisPdfExport.ts:308-318`): E2 وE4 وE6 يملؤونه بكل دقائق يوم 25.12 أو 26.12 أو 1.5 (`MonatsplanungStundennachweisPreview.tsx:879-881`؛ `StundennachweisPage.tsx:395-397`؛ `monthlyPlanStundennachweis.ts:452-457`). هذه الأيام عطل في كل الجداول، فالدقائق نفسها تظهر في Feiertag وWeihnachten معاً.
- ✅ E3 يكتب `'0,00'` دائماً (`:921`)؛ E5 يكتب `''` دائماً (`HistoricalReconciliationWizard.tsx:496`).
- ✅ E7 له حزمة «Std. Weihnachten» بنسبة 150 % تشمل 25.12 و26.12 و1.5 (`monthlyPlanPayrollSummary.ts:62-73`). **لا محرك** يعالج 24.12 أو 31.12 من الساعة 14:00.
- ✅ Samstag: لا عمود في الـPDF (`stundennachweisPdfExport.ts` يستبعده)، لكنه يُحسب ويُخزَّن:
  - E4: `isSat && !isHol` (`:391`)؛
  - E6: `isSaturday ? workedMinutes : 0` **بلا استثناء العطلة** (`:555`)؛
  - E2 عند الحفظ: من `paid_duration_minutes` حسب `service_date` (`:1685-1687`)، أي أساس مختلف عن صفوف PDF؛
  - E7: لكل دقيقة تقع في سبت (`walkDayClasses`)، وتعليق `:466-495` يقرّ بالخلاف مع E6 (حسب service_date).

### 4.9 Total Monthly Working Hours

| المكان | المعادلة | الموقع | الصحة |
|---|---|---|---|
| PDF، صف المجاميع | مجموع أعمدة الصفوف كما مرّرها المستدعي | `stundennachweisPdfExport.ts` (`toPdfDayRow` `:219`) | يتبع المحرك |
| بطاقة E2 | `g.total_minutes += b.paid_duration_minutes` (`:578`) — بلا الفجوات | `MonatsplanungStundennachweisPreview.tsx:547-609` | يختلف عن صفوف PDF لنفس السائق (§4.10) |
| أرشيف Dokumente والتصدير | `totalMins = grundlohn + nachtarbeit + nacht04 + samstag + sonntag + feiertag + weihnachten` | `stundennachweisArchiveExport.ts:66-69`، يُعرض في `DocumentsPage.tsx:214`, `:439` ويُصدَّر `:187` | **خاطئ**: Grundlohn يساوي كل الدقائق، فكل دقيقة ليل/سبت/أحد/عطلة تُعدّ 2–4 مرات |
| `working_days` في الأرشيف (E4) | `rows.filter(r => r.grundlohn).length` | `StundennachweisPage.tsx` (handleSave) | صحيح لصفوف E4 |
| E7 | مجموع `totalSec` بلا دمج التداخل | `monthlyPlanPayrollSummary.ts:347` | 🔎 يعدّ التداخل مرتين إن وُجد |

- ✅ اختبار `stundennachweisArchiveExport.test.ts:163-166` **يثبّت** الجمع المضاعف: سجل بـ`grundlohn_min: 480, nachtarbeit_min: 90, samstag_min: 30` يُنتظر له `totalHours = 10` (600 دقيقة) بينما الوقت المعمول 480. التعليق `:57-65` يعترف بجزء Samstag فقط.

### 4.10 أثر الضغط إلى ثلاث Schichten على الأرقام

- ✅ E2: `compressShiftBlocksPerDay` (`:445-519`) يجمع المدد بلا الفجوة، لكن `splitBlockForDisplay` (`:693-740`) و`mergeAndCompressDisplaySegments` (`:750-850`) يعيدان حساب `seg_minutes` من الطوابع الزمنية المدموجة، فـ**الفجوة تدخل** دقائق صفوف الـPDF وBrutto (`calcExpectedBrutto` يقرأ `splitBlockForDisplay`). هذا يناقض قاعدة `CLAUDE.md` «Schicht compression … must not alter stored minutes, premium buckets, or Brutto figures». تعليق رأس `monthlyPlanStundennachweis.ts:12-60` يؤكد هذا الخلل.
- ✅ E3: الضغط يجمع المدد (`dayGrund` `:903`)، لكن Von/Bis المطبوعة تمتد على الفجوة، فـ«بداية–نهاية» Schicht في الوثيقة أطول من رقم Grundlohn.
- ✅ E5: `mergeBlocksIfNeeded` يدمج بالمدى، فالفجوة تُدفع (`shiftBlockEngine.ts:356-360`)، ثم `slice(0, 3)` (`HistoricalReconciliationWizard.tsx:456`).
- ✅ E6: الوحيد الذي يفصل بوضوح: المجاميع من `merged` والعرض من `compressToThree` مع علامة `(n)`.

## 5. القسم 9.1 — مطابقة قاعدة الليل في المشروع، محركاً محركاً

القاعدة المطلوب فحصها (قاعدة المشروع، لا رأي قانوني): **Nacht = 23:00–06:00؛ 25 % = 23:00–00:00 و04:00–06:00؛ 40 % = 00:00–04:00؛ 22:00–23:00 ليست ليلاً.**

✅ لا يوجد في الكود ثابت واحد يعرّف هذه القاعدة. كل محرك يكتب حدوده بأرقام حرفية داخله.

| المحرك | بداية الليل | 22–23 ليل؟ | 23–00 | 00–04 (الكمية) | 04–06 | 00–04 (المال) | الحكم |
|---|---|---|---|---|---|---|---|
| E1 المحرك النظيف `computeLohnartSeconds` (`:154-165`) | **20:00** | **نعم** (و20–22 أيضاً) | 25 % | ✓ 40 % | ✓ 25 % | بلا مال في المحرك | ❌ مخالف (20:00) |
| E2 المعاينة `computeNightBuckets` (`:252-266`) | 23:00 | لا | ✓ | ✓ | ✓ | **0 %** (`calcExpectedBrutto` `:528-545`) | الكمية ✓ / المال ❌ (معكوس: 40 % على حزمة 25 %، 0 % على 00–04) |
| E3 Finalize `computeBlockNight` (`:487-497`) | 23:00 | لا | ✓ | ✓ | ✓ | لا مال | ✓ الكمية (لكن بلا عطل، §4.7) |
| E4 `/stundennachweis` `nightMinsForSeg` (`:351-360`) | **20:00** | **نعم** | ضمن «Nachtarbeit» 20–06 | ✓ في عمود منفصل **ومكرر** في Nachtarbeit | ✓ إن بدأ المقطع قبل منتصف الليل فقط | 40 % (كجزء من 20–06) ولا زيادة إضافية (`:591-621`) | ❌ مخالف (20:00، 40 % على كل الليل، عمودان متداخلان، خلل بعد منتصف الليل) |
| E5 Brutto-Gehälter `nightMinsForSeg` (`:207-214`) | **20:00** | **نعم** | 25 % | ✓ عبر `night0to4MinsForSeg` | ❌ **صفر** (المقاطع بعد منتصف الليل تبدأ من 00:00 في يومها) | 25 % فقط عملياً (الـ25 % التراكمية الأخرى لا تتحقق لأن `nightMinsForSeg` = 0) | ❌ مخالف |
| E6 Stundennachweis المخطط الشهري (`monthlyPlanStundennachweis.ts:62-100`) | **20:00** (من E1) | **نعم** | 25 % | ✓ | ✓ | لا مال | ❌ مخالف؛ التعليق `:73-82` يسجّل الخلاف عمداً |
| E7 ملخص الرواتب (`monthlyPlanPayrollSummary.ts:47-51`) | **20:00** | **نعم** | 25 % | ✓ | ✓ | لا مال؛ تسمية «Nacht (20-06)» (`:457`) | ❌ مخالف |
| E8 ملخص ساعات المعالج + `computeFinalSalaryCents` (`HistoricalWorkingHoursWizard.tsx:6068-6083`) | **20:00** | **نعم** | 25 % | ✓ 40 % | ✓ 25 % | 40 % **بلا أجر أساسي** (أدناه) | ❌ مخالف |
| تسميات الـPDF (`stundennachweisPdfExport.ts:724`, `:726`) | «20–06» | — | — | «+25%» | — | — | ❌ لا تطابق القاعدة ولا E2/E3 |
| تسميات Fahrerübersicht (`fahreruebersichtColumns.ts:74-75`) | «Std. Nacht (20-06)» | — | — | «(00-04)» | — | — | ❌ |

ملاحظات المطابقة:
- ✅ **محركان فقط (E2 وE3) يطبّقان نطاق 23–06** في الكمية، وكلاهما في مسار `new_month`. كل مسار آخر يفتح الليل في 20:00، بما فيه المخطط الشهري الجديد `/monatsplan` (E6/E7). لذلك يُظهر Stundennachweis التخطيطي لنفس وردية المساء Nachtarbeit أكثر من وثيقة `new_month`، كما يقرّ `monthlyPlanStundennachweis.ts:73-82`.
- ✅ تعليق E6 نفسه يقول إن حدّ 20:00 «is the one §3b EStG names» وإن أحداً لم يتحقق من أيّهما ضد النص؛ قاعدة المشروع (23:00) **غير مكتوبة في أي مكان من الكود** بوصفها القاعدة المعتمدة. ❓ أيّ النطاقين هو قرار المالك النهائي لا يظهر في الشجرة.
- ✅ **المال معكوس في E2** — هذا هو `Docs/audit/FINDINGS.md` البند 18، وما زال قائماً عند 2018fe6: `cents += seg.nachtarbeit_minutes * … * PREM_NIGHT` حيث `nachtarbeit = n23 + n04` و`PREM_NIGHT = 0.40`، ولا سطر يدفع `nacht0bis4_minutes`.
- ✅ **E8 لا يدفع أجراً أساسياً عن ثواني الليل**: `basePayCents = Math.round(row.baseSec * r)` (`HistoricalWorkingHoursWizard.tsx:6077`) و`baseSec` في نموذج التقسيم هو 06–20 فقط، بينما الليل يأخذ الزيادة وحدها (`:6078-6079`). تعليق الدالة نفسه يصف الـ25 % والـ40 % بأنها «surcharge» (`:6066`). هذا هو بندا FINDINGS 16 و17، وما زالا قائمين. أثره: `validateFinalSalaryRanges` (`:4374`) بوابة تصدير صارمة، فسائق ليلي يُقرأ «unter Mindestgehalt» ويُحجب التصدير، أو يُقلَّل راتبه المعروض. 🔎 لا يدخل هذا الرقم أي وثيقة Stundennachweis، لكنه يقرر هل يُسمح بالتصدير.
- ✅ في E4: Nachtarbeit (20–06) وNacht 0–4 متداخلان، فإذا جُمع العمودان (كما يفعل `totalMins` في الأرشيف، §4.9) تُعدّ 00–04 ثلاث مرات (Grundlohn + Nachtarbeit + Nacht 0–4).
- ✅ عمود `nachtarbeit_min` في `saved_stundennachweise` يحمل **معنيين مختلفين** بحسب من كتب السجل: 23–00 + 04–06 (E2)، أو 20–06 شاملاً 00–04 (E4). Fahrerübersicht (`fahreruebersichtExport.ts:190-196`) يطبع الاثنين تحت تسمية «(20-06)». العمود `generation_source` يميّز `'monatsplanung'` (E2 `:1755`)، لكن E4 لا يكتبه في الـupsert (يقرؤه فقط `StundennachweisPage.tsx:3366`)، فيبقى NULL أو قيمة سابقة. ❓ «غير مؤكد ضد قاعدة البيانات الحية» كم سجلاً من كل نوع موجود.
- ✅ حالة DST في حزم الليل: E1/E6/E7/E3 تحسب الحدود عبر `localHourMs`/`localMidnightMs` (آمنة لـDST، `lohnartDst.test.ts`)؛ E2 يحسب الحزم عبر `minutesInBucket` الذي يمشي بـ`localMidnightMs`/`nextLocalMidnightMs`/`localHourMs` (`MonatsplanungStundennachweisPreview.tsx:236-250`، آمن لـDST)؛ E4 وE5 يحسبان على نصوص HH:MM فلا يعرفان DST أصلاً (ليلة التحويل تُحسب 24 ساعة دائماً).

## 6. القسم 9.2 — الحالات الزمنية الخاصة

| الحالة | E1 النظيف / E6 / E7 | E2 المعاينة | E3 Finalize | E4 `/stundennachweis` | E5 Brutto |
|---|---|---|---|---|---|
| **مصدر الطابع الزمني للرحلة** | VehicleBlocks من المعالج (`resolveActualRideWindow` في `HistoricalWorkingHoursWizard.tsx`) / `monthly_plan_blocks` | `resolveActualRideWindow` (`planningQualityChecks.ts:185-235`) ثم `parseTimestamp(trip_date, start_time)` احتياطاً (`MonatsplanungStundennachweisPreview.tsx:295-302`) | `parseTsMs` (`:455`) | نصوص HH:MM مولَّدة | `trip_date` + `start_time`/`end_time` (`shiftBlockEngine.ts:205-280`) |
| **عبور منتصف الليل** | يُحسب على ms مطلقة عبر الحد المحلي ✓ | إن كانت النهاية ≤ البداية: `+24*60*60*1000` ثابتة (`:303`) | `endMs += 86400000` (`:422`, `:663`) | `segDuration` يلفّ بـ1440؛ و`generatePlan` يقصّ عند 23:59 فلا عبور | يُقسم المقطع إلى «حتى 23:59» و«00:00 حتى النهاية» (`:246-275`) |
| **التقسيم حسب اليوم التقويمي** | `splitAtLocalMidnight` (E6 `monthlyPlanStundennachweis.ts:414-427`)؛ E7 `walkDayClasses` | `splitBlockForDisplay` (`:693-740`) | `splitAtLocalMidnight` (`:771-830`) — تعليق يقيس 33 رحلة / 401 دقيقة في 19 وثيقة على 4 أشهر كانت تُنسب لليوم الخطأ | لا ينطبق (لا عبور) | بـ`normalizeTripServiceDate`، ودقيقة 23:59–24:00 مفقودة (النهاية 1439 لا 1440، `:255`) |
| **حدود الشهر** | E6: القطع خارج الشهر تُسمّى «period_outside_month» وتُستثنى من المجاميع (`:634-660`)؛ **E7 بلا مرشح شهر عمداً** (`monthlyPlanPayrollSummary.ts:317-318`) فيعدّها | صفوف PDF لأيام الشهر فقط (`buildPdfRows` `:920-930`)؛ القطعة بعد منتصف ليل آخر يوم تسقط من الصفوف والمجاميع، لكنها تبقى في بطاقة `total_minutes`/`sunday_minutes` والـBrutto (`:578-588`, `:528-545`) | 🔎 يجمّع حسب `service_date` بعد التقسيم، فيومٌ من الشهر التالي يظهر صفاً في الوثيقة | أيام الشهر فقط | صفوف لأيام الشهر فقط (`HistoricalReconciliationWizard.tsx:441-446`)؛ المقطع في الشهر التالي يسقط |
| **المنطقة الزمنية** | التوقيت المحلي للمتصفح؛ `TZ=Europe/Berlin` في `vitest.config.ts:14` للاختبارات فقط | المتصفح | المتصفح | المتصفح (`new Date(year, month, day)`) | المتصفح |
| **DST** | آمن (`localHourMs`، `lohnartDst.test.ts`، `inhaberShiftWindowDst.test.ts`) | الحزم آمنة (`:236-250`)، لكن `+24h` الثابتة تُخطئ ساعة في ليلة التحويل | الحزم آمنة (`:471` يشرح الحد المحلي)، `+86400000` تُخطئ ساعة | غير مدرك (HH:MM) | غير مدرك |
| **الثواني / ms** | ثوانٍ كاملة، بلا تقريب | ms → دقائق بـ`floor` لكل حزمة (`:247`) | ms → دقائق بـ`floor` | دقائق صحيحة | دقائق صحيحة |
| **التقريب** | لا تقريب في المحرك؛ E6 `Math.round` (`:406-408`، `:530`)؛ E7 ساعات عشرية عند العرض | floor لكل حزمة، ثم `Math.round` للسنتات في النهاية | floor؛ نصوص عشرية بخانتين | `Math.round` للسنتات في النهاية | `Math.round` لكل مكوّن مالي (`:409-413`) |
| **التداخل** | E6 يدمج نوافذ السائق على مستوى الشهر قبل التقسيم (`:625-628`)؛ **E7 لا يدمج** فيعدّ المتداخل مرتين (🔎 لا يحدث إلا في خطة مكسورة) | تدمج الرحلات المتداخلة/المتلامسة في كتلة (`:358`)، وتُدمج المقاطع المتداخلة من كتل مختلفة في اليوم نفسه (`:924-927`) | تدمج المتلامسة فقط | `validateRowDurations` (`:436+`) يمنع الحفظ والتصدير عند خلل المدد | لا فحص |
| **الفجوات** | داخل الكتلة مدفوعة | مستثناة من الكتلة، لكنها تُدفع بعد الضغط (§4.10) | مستثناة من المجموع، ممتدة في Von/Bis المطبوعة | لا رحلات | ≤ 90 دقيقة مدفوعة + حاجز 5–15 دقيقة على كل طرف |
| **الاستراحات** | لا خصم | لا خصم | لا خصم | تُخترع بنقل البداية 40 دقيقة (`enforceMandatorySplit` `:656-700`) | لا خصم |

ملاحظات:
- ✅ `parseFullDatetimeMs` (`planningQualityChecks.ts:113-119`) يحذف لاحقة `Z` ثم يقرأ النص بالتوقيت المحلي: `raw.replace(' ', 'T').replace(/(\.\d+)?(Z)?$/, '')`. أي أن طابعاً زمنياً بتوقيت UTC في `raw_data_json` يُقرأ كوقت محلي. 🔎 تصدير Uber يكتب أوقاتاً محلية بلا منطقة، فالأثر العملي مقيّد بمصادر تكتب `Z`؛ ❓ غير مؤكد ضد قاعدة البيانات الحية.
- ✅ **لا محرك Stundennachweis يقرأ الأعمدة الجديدة `start_at`/`end_at`/`time_source`** (لا ظهور لـ`start_at` في `MonatsplanungStundennachweisPreview.tsx` ولا `FinalizePlanningModal.tsx` ولا `shiftBlockEngine.ts` ولا `historicalWorkingHoursCleanEngine.ts`)، رغم أن `CLAUDE.md` يقول عنها «`start_at` is the ride's real start; read it for anything new» وإن `trip_date` في تصدير Uber «dates a day early for a ride starting just after midnight». E5 يبني يوم الخدمة من `trip_date` + `start_time` مباشرة (`shiftBlockEngine.ts:205-230`)، فرحلة 00:10 المؤرخة باليوم السابق تُنسب لليوم السابق. 🔎 E2 وE3 يمرّان عبر `resolveActualRideWindow` الذي يفضّل أعمدة البداية والنهاية الكاملة في `raw_data_json`، فيصيبان التاريخ حين تكون تلك الأعمدة موجودة.
- ✅ لا يوجد أي استدعاء صريح لـ`Europe/Berlin` في المحركات؛ الاسم يظهر في تعليقين فقط (`FinalizePlanningModal.tsx:471`، `MonatsplanungStundennachweisPreview.tsx:2630`). 🔎 مشغّل يفتح الشاشة من متصفح بمنطقة زمنية أخرى يحصل على حزم ليل وأحد وعطل مختلفة لنفس الرحلات.
- ✅ تعدد قواعد التقريب (floor في E2/E3، round في E6، round لكل مكوّن في E5، لا تقريب في E1) يجعل مقارنة المجاميع بين وثيقتين لنفس الشهر تختلف بدقائق وسنتات حتى حين يتفق النطاق.

## 7. القسم 9.3 — مولِّدات Stundennachweis PDF

### 7.1 المُصيِّر المشترك `stundennachweisPdfExport.ts`

✅ كل ملف PDF لـStundennachweis في المنتج يمرّ عبر `exportStundennachweisAsPdf` (`:944`) أو `getStundennachweisBlob` (`:957`). المُصيِّر لا يحسب ساعات، ويطبع ما يمرّره المستدعي. مستدعوه سبعة (✅ بـgrep):

| المستدعي | السطر | فردي / جماعي | الحفظ |
|---|---|---|---|
| E2 المعاينة | `MonatsplanungStundennachweisPreview.tsx:947` (فردي `:1632-1644`، جماعي حلقة `:1646-1665`، وتحذير فقط فوق 5 ملفات `:1653-1655`) | الاثنان | `getStundennachweisBlob` `:1700` يُرفع إلى `stundennachweise-pdfs` ويُحفظ السجل |
| E3 Finalize | `FinalizePlanningModal.tsx:1046` (`handleDownloadStunden` `:1037-1060`) | فردي لكل سائق | لا يُحفظ (`pdfData` في الذاكرة) |
| E4 `/stundennachweis` | `StundennachweisPage.tsx:2164` عبر `exportPDF` (`:2117-2165`)، يُستدعى مرة واحدة `:3496` | فردي | السجل فقط (لا ملف) |
| E5 Brutto-Gehälter | `HistoricalReconciliationWizard.tsx:1247` (جماعي مع 200 ms بين الملفات)، `:1327`، `:1356` | الاثنان | لا يُحفظ |
| E6 المخطط الشهري | `monthlyPlanStundennachweis.ts:1002` (جماعي مع تأكيد فوق حد) و`monthlyPlanDocumentBuilders.ts:440` (blob للحزمة) | الاثنان | لا يُحفظ |
| الأرشيف | `DocumentsPage.tsx:126` (`exportSavedPDF` `:112-131`) | فردي | يقرأ |

**التخطيط** ✅ (`:286-494`):
- A4 عمودي، هوامش 10 مم، Helvetica، عنوان «Stundennachweis» في الوسط.
- تحت العنوان سطر فرعي: إما «historisch»، أو `planningNotice` لـE6 («PLANUNG / VORSCHAU — kein Arbeitszeitnachweis» `:145-151`, `:349-351`).
- ترويسة: السائق وPersonalnummer يساراً، و«Monat / Jahr» يميناً.
- جدول بصف لكل يوم من أيام الشهر. أعمدته: التاريخ، اليوم، Von/Bis لثلاث Schichten، Grundlohn، «Nacht-arbeit»، «Nacht 0–4 Uhr»، Sonntag، Feiertag، «Weihn. 1. Mai» (`:308-318`).
- تلوين: الأحد رمادي `C_SUN`، والعطلة برتقالي فاتح `C_HOL` (`:299-300`).
- قيمة Bis طويلة عبر منتصف الليل (مثل `01:18+ (01.06.)`) تُطبع بخط أصغر (`:435-438`).
- **لا عمود Samstag**.
- صف مجاميع «Summe (Dez.):» أو «Finale Summe:» بساعات عشرية بخانتين (`:452-465`، `minsToDecimal` `:170-172`).
- خانتا توقيع للعامل وصاحب العمل (`:493-494`).
- ختم «SIMULIERT» واسم ملف معلَّم عند `simulated` (`:257`, `:953`).

**الصفحات**: الصفحة الأولى تحمل الجدول دائماً. تُضاف صفحة ثانية فقط لملاحق الوضع التاريخي (`addPage` `:542`, `:641`, `:913`).

**الملاحق التاريخية** ✅:
- جدول «Brutto-Abgleich» (`:722-734`): Grundlohn، «Nachtarbeit-Zuschlag (20–06 Uhr, 25%)»، «Nacht 0–4-Zuschlag (00–04 Uhr, +25%)»، Sonntag 50 %، Feiertag 100 %، Ausgleich.
  - تمرّره E5 وحدها (`historicalGrossReconciliation`، `HistoricalReconciliationWizard.tsx:1049-1067`).
  - نسبه تطابق `HIST_ZUSCHLAG_RATES` اسمياً، لكن الساعات تحتها ناقصة (§4.4).
- جدول تصحيحات Lohnart «Plan-Ist / Hist. Korrektur / Finale Summe» (`:819-824`)، من `historicalCorrections` في E5.
- فرع Inhaber «Inhaber / Ausgleichsfahrer — keine Lohnabrechnungs-Zielwerte» (`:511-528`) **لا يصل إليه أي مستدعٍ**.
- جدول `historicalLohnartReconciliation` (`:530-624`) **لا يصل إليه أي مستدعٍ** كذلك.
- ✅ تحقق: لا يظهر `isOwnerDriver` ولا `historicalLohnartReconciliation` خارج الملف إلا في التعريف (`:140`, `:142`). الحالة: DEPRECATED (كود ميت داخل ملف حيّ).

### 7.2 مقارنة الوثائق التي تخرج من كل مسار

| البند | E2 المعاينة | E3 المثبّتة | E4 `/stundennachweis` | E5 Brutto | E6 PLANUNG | الأرشيف (إعادة التصيير) |
|---|---|---|---|---|---|---|
| مصدر الساعات | رحلات الخطة المطبّقة | رحلات التشغيل | **PRNG/هدف راتب أو إدخال يدوي** | رحلات بالسائق الأصلي + حواجز | `monthly_plan_blocks` | `rows_json` + أعمدة المجاميع |
| Schichten في اليوم | ≤ 3 بالضغط، الفجوة تُدفع | ≤ 3 بالضغط، الفجوة لا تُدفع وتظهر في Von/Bis | ≤ 3 بالبناء | ≤ 3 بـ`slice(0,3)` بعد دمج بالمدى | ≤ 3 للعرض مع `(n)`، المجاميع من النوافذ الحقيقية | كما حُفظ |
| حد أدنى للوردية | 30 دقيقة | لا | لا | لا | لا | — |
| نطاق الليل | 23–06 | 23–06 | 20–06 (Nacht 0–4 مكررة) | 20–06 (مع خلل بعد منتصف الليل) | 20–06 | كما حُفظ (معنيان، §5) |
| Feiertag | H2 + Bundesland | **دائماً 0,00** | H3 + Bundesland | H4 بلا Bundesland | H1 بلا Bundesland | كما حُفظ |
| أحد في عطلة | Feiertag يغلب | يُعدّ أحداً (لا عطل) | Feiertag يغلب | Feiertag يغلب | Feiertag يغلب | — |
| Weihn./1. Mai | كل دقائق 25.12/26.12/1.5 | دائماً 0,00 | كذلك | دائماً فارغ | كذلك | — |
| تنسيق الخلايا | HH:MM | عشري بخانتين | HH:MM | عشري بخانتين | عشري (`formatPlanHours` `:400-403`) | كما حُفظ |
| علامة على الوثيقة | لا | «Finalisierter Stundennachweis» (`:1053`) | **لا شيء يقول إن الأوقات مولَّدة** | «historisch» | «PLANUNG / VORSCHAU — kein Arbeitszeitnachweis» | لا |
| Personalnummer | ✓ | **لا يُمرَّر** (`driver: { name }` `:1048`) | ✓ | ✓ | ✓ | ✓ |
| Brutto في الوثيقة | لا (على البطاقة فقط) | لا | لا | نعم (جدول الملحق) | لا | لا |
| SIMULIERT | ✓ من الرحلات | ✓ (`importsAreSimulated`) | فقط إن جاء السجل من أرشيف محاكى (`archiveSimulated` `:3365`, `:3505`) | ✓ | ✓ | `is_simulated` |

ملاحظات:
- ✅ **E4 يطبع وثيقة بعنوان «Stundennachweis» وخانتَي توقيع، وساعاتها مولَّدة لبلوغ راتب أو مجاميع مستهدفة** (`generatePlan` `:733+`، `generatePlanFromTotals` `:1155+`). لا يحمل الملف أي سطر يميّزه عن وثيقة مبنية على الرحلات: لا `planningNotice` ولا `isHistorical` ولا تحذير ثابت (`:3496-3506` يمرّر `generationWarnings` فقط). 🔎 قارئ الوثيقة لا يملك وسيلة لمعرفة أنها ليست سجلاً لما عُمل.
- ✅ **E3 يحذف كل ساعات العطل** في الوثيقة التي تُسمّى «Finalisierter Stundennachweis» (`FinalizePlanningModal.tsx:909`, `:920-921`). هذا هو بندا FINDINGS 11 و24، وما زالا قائمين عند 2018fe6.
- ✅ E3 وE2 يبنيان وثيقتين مختلفتين لنفس التشغيل. يختلفان في حد الـ30 دقيقة، وفي أن الفجوة تُدفع أو لا، وفي العطل، وفي تنسيق الخلايا. هذا هو بندا FINDINGS 13 و52، وما زالا قائمين. تعليق رأس `monthlyPlanStundennachweis.ts:12-21` يقرّ بالخلاف.
- ✅ ما صُحِّح منذ FINDINGS: نسبة الأحد في E3 صارت بالدقائق الفعلية بعد `splitAtLocalMidnight` (التعليق `:832-839`، البندان 14 و25)، وصيغة Buß- und Bettag في H2 وH3 (`germanHolidays.ts:130-147`، `StundennachweisPage.tsx:200-211`، البندان 46 و56).

## 8. الاتساق: مصدر واحد أم لا، الحسابات المكررة، أكثر من 3 Schichten، ساعات في المجاميع لا في الصفوف

### 8.1 هل للساعات مصدر واحد؟

✅ **لا.** قاعدة «مصدر واحد» في `CLAUDE.md` تخص المعالج التاريخي وحده: «The snapshot produced by `buildFinalBlockAssignmentSnapshot` is the **sole** source of truth for Stundennachweis PDF rows…». داخل المعالج (E1 وE8) القاعدة محترمة في الغالب. ✅ مع استثناء واحد: `buildDriverHourSummary` يحسب لكل رحلة، والتعيين يجري على امتداد الكتلة (§4.9).

على مستوى المنتج، الساعات التي تصل إلى وثيقة اسمها «Stundennachweis» تُحسب في **سبعة أماكن مستقلة**:
- E1 + E8 (المعالج)؛
- E2 (`groupByDriver` و`buildPdfRows`)؛
- E3 (`FinalizePlanningModal`)؛
- E4 (`calcRow`)؛
- E5 (`buildDriverPdfRows`)؛
- E6 (`measureDay`)؛
- E7 (`computePlanDriverHours`).

ولكل منها نطاق ليل وجدول عطل وقاعدة تقريب خاصة به (§3، §5، §6).

```mermaid
flowchart LR
  T[(fahrtenbuch_trips)] --> E2[E2 Preview]
  T --> E3[E3 Finalize]
  T --> E5[E5 Brutto]
  T --> W[WH-Wizard] --> E1[E1 computeLohnartSeconds] --> E8[E8 Summary/Salary]
  P[(monthly_plan_blocks)] --> E6[E6 Stundennachweis PLANUNG]
  P --> E7[E7 Payroll Summary]
  G[PRNG / Zielgehalt] --> E4[E4 /stundennachweis]
  E2 -->|upsert| A[(saved_stundennachweise)]
  E4 -->|upsert, same key| A
  A --> D[DocumentsPage / Archiv-Export]
  E2 & E3 & E4 & E5 & E6 & D --> R[stundennachweisPdfExport]
```

✅ أشد ما في الرسم: **E2 وE4 يكتبان في الجدول نفسه وبالمفتاح الفريد نفسه** `(company_id, driver_id, month, year)` (`MonatsplanungStundennachweisPreview.tsx:1768`، `StundennachweisPage.tsx:3526`). لذلك:
- آخر حفظ يمحو السابق، سواء كان مبنياً على الرحلات أو مولَّداً.
- E4 لا يكتب `generation_source` (✅ الحمولة `:3527-3555` لا تحويه).
- الشارة في `DocumentsPage.tsx:416-421` تظهر فقط لـ`'fahrtenbuch'` أو `'monatsplanung'`. السجل المولَّد يظهر بلا شارة، وإن كان قد استبدل سجلاً من الخطة فإن قيمة `generation_source` القديمة 🔎 تبقى لأن upsert لا يلمس العمود (❓ غير مؤكد ضد قاعدة البيانات الحية: يتوقف على default العمود وسلوك `ON CONFLICT DO UPDATE` في PostgREST، الذي يحدّث الأعمدة المرسلة فقط).
- ✅ لا يكتب أحد `generation_source: 'fahrtenbuch'` في الكود الحي؛ القيمة تظهر في اختبار فقط (`stundennachweisArchiveExport.test.ts:78`). LEGACY: قيمة من مسار قديم.

### 8.2 الحسابات المكررة

| المفهوم | عدد التطبيقات | أين |
|---|---|---|
| حزم الليل | 7 | `computeLohnartSeconds` (E1 `:120-171`)، `computeNightBuckets` (E2 `:252-266`)، `computeBlockNight` (E3 `:487-497`)، `nightMinsForSeg`+`nacht04MinsForSeg` (E4 `:351-377`)، `nightMinsForSeg`+`night0to4MinsForSeg` (E5 `:207-223`، نسخة شبه حرفية من E4 بالخلل نفسه)، `measureDay` (E6)، `walkDayClasses` (E7) |
| جدول العطل | 4 | H1–H4 (§2.2) |
| مدة المقطع HH:MM | 2 | `segDuration` في E4 `:342-346` وE5 `:225-229` |
| بناء كتل الورديات | 4 | E2 `buildBlocks`، E3 `:637-710`، `shiftBlockEngine.groupRidesIntoBlocks` (E5)، Phase 1 / المحرك النظيف |
| الضغط إلى 3 | 5 | E2 `compressShiftBlocksPerDay` و`mergeAndCompressDisplaySegments`، E3 `:866-884`، `shiftBlockEngine.mergeBlocksIfNeeded`، `shiftDayLimits.compressToThree` (E6)، ودالة رابعة غير مستعملة `compressSchichtenByDate` (`shiftBlockEngine.ts:950`) |
| الأجر الإجمالي | 5 | `calcExpectedBrutto` (E2)، `salaryInCents` (E4)، `computeGrossBreakdown` (E5)، `computeFinalSalaryCents` (E8)، ونماذج الزيادات داخل `FinalizePlanningModal` (`CLAUDE.md` يذكرها) |

🔎 الحزم الأربع التي تحمل الخلل نفسه (E4 وE5) نسختان متطابقتان تقريباً. أي إصلاح لإحداهما لا يصل إلى الأخرى.

### 8.3 أكثر من 3 Schichten

| المسار | الطريقة | ما يحدث للدقائق |
|---|---|---|
| E2 | دمج أصغر فجوة حتى 3 (`:445-519`) ثم للعرض (`:750-850`) | **الفجوة المدموجة تُضاف إلى الصف وإلى Brutto** (§4.10)، والبطاقة تجمع `paid_duration_minutes` بلا فجوة (`:578`) |
| E3 | دمج حتى 3 (`:866-884`) | المجموع بلا فجوة، لكن Von/Bis المطبوعة تمتد فوقها؛ القارئ يرى نطاقاً أطول من المجموع |
| E4 | بالبناء، لا تتجاوز 3 | — |
| E5 | `mergeBlocksIfNeeded` (`shiftBlockEngine.ts:335-373`) يضمن ≤ 3، ثم `slice(0,3)` (`:456`) غير ضار | المدة تُحسب من Von/Bis المدموجة فـ**الفجوة تُدفع** |
| E6 | `compressToThree` للعرض، والمجاميع من النوافذ الحقيقية (`monthlyPlanStundennachweis.ts:12-60`) | لا دقيقة زائدة؛ الوحيد الذي يفصل العرض عن الحساب كما يطلب `CLAUDE.md` |
| E1/E8 | لا ضغط في الحساب | — |

✅ `CLAUDE.md` ينص على أن «Schicht compression (max 3 shifts/day) is display- and export-only. It must not alter stored minutes, premium buckets, or Brutto figures». **E2 وE5 يخالفانه**، وE3 يخالفه في الشكل (Von/Bis). E6 وحده يطابقه.

### 8.4 ساعات تظهر في المجاميع لا في الصفوف، أو العكس

| الحالة | الموضع | الأثر |
|---|---|---|
| **Ausgleichsstunden في E2** | تُضاف إلى البطاقة وإلى `expected_brutto` (`MonatsplanungStundennachweisPreview.tsx:1578-1590`، `:2263-2273`، `:1149-1150`) | لا تظهر في صفوف PDF ولا في `grundlohn_min` المحفوظ. `CLAUDE.md` يقول إن Ausgleich «exist only in the Stundennachweis, always as Lohnart `1000`»، والكود يضعها في كل مكان **إلا** الـStundennachweis |
| **E5: «Finale Summe:»** | صف المجاميع يطبع مجموع الصفوف (`totals` من `buildDriverPdfRows`، `HistoricalReconciliationWizard.tsx:1022`, `:1102`) | الحاشية تحته تقول «Finale Summe = Plan-Ist aus rekonstruierten Fahrten + historische Korrektur.» (`stundennachweisPdfExport.ts:475`). الرقم المطبوع لا يشمل التصحيح؛ التصحيح في جدول الصفحة الثانية فقط (`finalMins` `:1075`) |
| **قطع خارج الشهر في E2** | `buildPdfRows` يمرّ على أيام الشهر فقط (`:920-930`) | دقائق ما بعد منتصف ليل آخر يوم في البطاقة وBrutto، لا في الصفوف ولا المجاميع المحفوظة |
| **E7 بلا مرشح شهر** | `monthlyPlanPayrollSummary.ts:317-318` | يعدّ ما يستثنيه E6 لنفس الخطة (`monthlyPlanStundennachweis.ts:634-660`) |
| **`samstag_min`** | يُحسب في E2 من `paid_duration_minutes` حسب `service_date` (`:1685-1687`) وفي E4 من الصفوف | يُحفظ ولا يُطبع (لا عمود Samstag، `stundennachweisPdfExport.ts:308-318`)، وأساسه في E2 يختلف عن صفوف الوثيقة |
| **أرشيف `totalMins`** | `stundennachweisArchiveExport.ts:66-69` يجمع كل الأعمدة | إجمالي ساعات أكبر من Grundlohn (يعدّ دقيقة الليل والأحد والعطلة مرة ثانية فوق Grundlohn)، والاختبار يثبّته (`:163-166`) |
| **E3 Von/Bis** | `:866-884` | النطاق المطبوع أطول من المجموع |

✅ في الاتجاه المعاكس (صفوف بلا مجموع) لم أجد حالة: كل مُصيِّر يجمع المجاميع من الصفوف أو يمرّرها كما هي، باستثناء E5 أعلاه.

## 9. ملاحظات إضافية وتوصيات

### 9.1 ملاحظات لم ترد في الأقسام السابقة

- ✅ **فحص اتساق قديم في E2 يُطلق تحذيراً كاذباً.** ملف XLSX التشخيصي في المعاينة يقارن `nachtarbeit_minutes` مع `night_23_00 + night_00_04 + night_04_06` (`MonatsplanungStundennachweisPreview.tsx:1002`, `:1056-1059`)، ثم يكتب النتيجة في ورقة «Warnungen» (`:1191`). لكن `computeNightBuckets` يعرّف Nachtarbeit بأنها `n23 + n04` فقط (`:252-266`). لذلك تظهر «Nachtarbeit Inkonsistenz» لكل كتلة فيها دقيقة واحدة بين 00:00 و04:00. الفحص يحمل التعريف القديم (Nachtarbeit = 23–06 كاملة)، وتحذير يظهر دائماً لا يقرؤه أحد.
- ✅ **حفظ صامت في المعالج.** حفظ إعدادات السائقين في `historical_reconciliation_wh_drivers` محاط بـ`catch { /* silent save */ }` (`HistoricalWorkingHoursWizard.tsx:7337`). أهداف الساعات (`target_night_25_hours` وغيرها) قد لا تُحفظ دون أن يعرف المستخدم.
- ✅ **التنزيل الجماعي في E2** يحذّر فوق 5 ملفات ثم يواصل في حلقة متزامنة بلا تأخير بين الملفات (`:1653-1663`). E5 يضع 200 ms بين الملفات، وE6 يطلب تأكيداً ويضع فاصلاً زمنياً (`monthlyPlanStundennachweis.ts:980-990`). 🔎 المتصفح قد يحجب بعض تنزيلات E2.
- ✅ **E3 لا يمرّر Personalnummer** إلى الوثيقة المثبّتة (`FinalizePlanningModal.tsx:1048`)، والمسارات الأخرى كلها تمرّره.
- ✅ **الاختبارات**: لا يوجد ملف اختبار يستدعي `calcExpectedBrutto` أو `computeNightBuckets` (E2)، ولا `calcRow` أو `salaryInCents` (E4)، ولا `nightMinsForSeg` (E4 وE5)، ولا `computeBlockNight` (E3)، ولا `buildDriverPdfRows` (E5)، ولا `computeFinalSalaryCents` (E8).
  - ✅ الأسماء تظهر في تعليقين فقط: `monthlyPlanStundennachweis.test.ts:331` و`stundennachweisArchiveExport.test.ts:171`.
  - ✅ المحركات المغطاة: E1 (golden + DST)، E6، E7، `shiftDayLimits`، جداول العطل H1 وH2، والأرشيف.
  - 🔎 كل الأخطاء المالية الكبيرة في §5 تقع في المحركات غير المغطاة.

### 9.2 توصيات (💡، بلا تعديل للكود)

💡 **قرار واحد مكتوب لقاعدة الليل قبل أي إصلاح.**
- القاعدة المطلوبة (23–06؛ 25 % على 23–00 و04–06؛ 40 % على 00–04) لا يطبقها إلا E2 وE3، وE2 نفسه يعكس النسبتين في المال.
- تعليق E6 (`monthlyPlanStundennachweis.ts:73-82`) اختار 20:00 بحجة §3b EStG. الخياران متعارضان قانونياً.
- `CLAUDE.md` يقول إن إصلاحات الرواتب «blocked on establishing what §3b EStG actually requires». هذا القرار للمالك وللـSteuerberater، لا لمطوّر.
- بعد القرار، يُستحسن أن تقرأ كل المحركات دالة واحدة (`computeLohnartSeconds` هي المرشحة، فهي مختبرة golden ومقاومة لـDST) وجدول عطل واحد بـBundesland.

💡 **فصل الوثيقة المولَّدة عن السجل.** وثيقة E4 مبنية على PRNG أو على راتب مستهدف، ويُستحسن ألا تحمل عنوان «Stundennachweis» بلا علامة. يكفي أحد أمرين:
- أن تُطبع كما يطبع E6 «PLANUNG / VORSCHAU»؛
- أو ألا تُحفظ في `saved_stundennachweise` تحت المفتاح نفسه الذي يكتبه E2، وأن تكتب `generation_source` في كل حال.

💡 **إغلاق ثغرات E3 قبل اعتباره «finalisiert»**:
- العطل وWeihnachten (البندان 11 و24)؛
- حد 30 دقيقة وتطابقه مع E2 (13 و52)؛
- Personalnummer.

💡 **احترام قاعدة الضغط في `CLAUDE.md`** («display- and export-only») في E2 وE5 كما يفعل E6. أي: تُحسب المجاميع والمال من النوافذ الحقيقية، ويُترك الضغط للعرض.

💡 **إصلاح مجموع الأرشيف** `totalMins` واختباره معاً: الرقم الصحيح هو Grundlohn (وAusgleich إن وُجد)، لا مجموع الأعمدة. الاختبار الحالي يثبّت الخطأ.

💡 **قراءة `start_at` / `end_at`** في كل محرك يبني ساعات من الرحلات، كما يطلب `CLAUDE.md` لكل شيء جديد. واستعمال `localDayWindow` بدل `+24h` الثابتة وبدل حساب HH:MM.

💡 **تثبيت المنطقة الزمنية** للحساب على `Europe/Berlin` صراحة، لا بالاعتماد على المتصفح.

💡 **إضافة اختبارات characterization** (على نمط golden الموجود) لـE2 وE3 وE4 وE5 وE8 قبل أي تعديل، حتى يظهر كل تغيير في المال كفرق مقصود.

💡 **حذف الكود الميت** أو توثيقه، لأنه يوحي بمحركات بديلة حيّة:
- E9؛
- فرعا Inhaber و`historicalLohnartReconciliation` في المُصيِّر؛
- أربع دوال غير مستعملة في `shiftBlockEngine`.

## سجل النطاق لهذا الجزء (Scope Ledger)

### الملفات المفحوصة: نحو 34 ملفاً

**الكود والإعداد (24):**

| الفئة | الملفات |
|---|---|
| المحركات | `src/utils/historicalWorkingHoursCleanEngine.ts`، `src/components/MonatsplanungStundennachweisPreview.tsx`، `src/components/FinalizePlanningModal.tsx`، `src/pages/StundennachweisPage.tsx`، `src/components/HistoricalReconciliationWizard.tsx`، `src/utils/shiftBlockEngine.ts`، `src/utils/monthlyPlanStundennachweis.ts`، `src/utils/monthlyPlanPayrollSummary.ts`، `src/utils/monthlyPlanDocumentBuilders.ts`، `src/components/HistoricalWorkingHoursWizard.tsx` (جزئياً)، `src/utils/historicalWorkingHoursStundennachweisPreview.ts` (E9) |
| الأساسات المشتركة | `src/utils/shiftDayLimits.ts`، `src/utils/localDayWindow.ts`، `src/utils/germanHolidays.ts`، `src/utils/planningQualityChecks.ts` |
| المُصيِّر والأرشيف والتصدير | `src/utils/stundennachweisPdfExport.ts`، `src/utils/stundennachweisArchiveExport.ts`، `src/pages/DocumentsPage.tsx`، `src/utils/fahreruebersichtColumns.ts`، `src/utils/fahreruebersichtExport.ts` |
| أخرى | `src/App.tsx`، `vitest.config.ts`، `tests/fixtures/schema.sql`، `Docs/audit/FINDINGS.md`، و`CLAUDE.md` مرجعاً |

**الاختبارات (10):**
- `lohnart.golden`، `lohnartDst`، `holidays.golden`، `buss-und-bettag`
- `inhaberShiftWindowDst`، `shiftDayLimits`
- `monthlyPlanStundennachweis`، `monthlyPlanPayrollSummary`
- `stundennachweisArchiveExport`، `shiftBlockEngine.scope`

### الجداول: 17 جدولاً، ودلو تخزين واحد

- **السجل والإثبات:** `saved_stundennachweise`، `planning_finalizations`.
- **الرحلات والتشغيل:** `fahrtenbuch_trips`، `fahrtenbuch_imports`، `company_planning_runs`، `planning_run_adjustments`، `monthly_planning_manual_exceptions`.
- **المعالجات التاريخية:** `historical_reconciliations`، `historical_reconciliation_drivers`، `historical_reconciliation_wh_drivers`.
- **المخطط الشهري:** `monthly_plans`، `monthly_plan_blocks`، `monthly_plan_block_trips`، `monthly_plan_drivers`.
- **المرجعية:** `drivers`، `driver_notes`، `company_settings`.
- **دلو التخزين:** `stundennachweise-pdfs`.

غير مؤكد ضد قاعدة البيانات الحية إلا ما يظهر في `tests/fixtures/schema.sql`.

### الوحدات والدوال والمحركات

| ما عُدّ | العدد | التفصيل |
|---|---|---|
| محركات حساب الساعات | 9 | E1–E9، منها E9 ميت |
| المُصيِّر والأرشيف | 2 | مُصيِّر PDF مشترك (R) وقارئ أرشيف (A) |
| مستدعو المُصيِّر | 6 | |
| جداول العطل | 4 | H1–H4 |
| تطبيقات حزم الليل | 7 | |
| دوال الأجر الإجمالي | 5 | |
| تطبيقات الضغط إلى 3 | 5 | إضافة إلى دالة سادسة غير مستعملة |
| دوال/فروع ميتة | 7 | E9، وأربع دوال في `shiftBlockEngine`، وفرعان في المُصيِّر |

### المشكلات

```
ISSUE 09-01 | P1 | قاعدة الليل غير موحّدة: E2/E3 وحدهما على 23–06، وستة محركات تفتح الليل 20:00 | src/utils/historicalWorkingHoursCleanEngine.ts:154-165 | verified
ISSUE 09-02 | P1 | E2 يدفع 40 % على 23–00/04–06 و0 % على 00–04 (FINDINGS 18 قائم) | src/components/MonatsplanungStundennachweisPreview.tsx:528-545 | verified
ISSUE 09-03 | P1 | E8 لا يدفع الأجر الأساسي على ثواني الليل ويقود بوابة التصدير (FINDINGS 16/17 قائمان) | src/components/HistoricalWorkingHoursWizard.tsx:6077 | verified
ISSUE 09-04 | P1 | nightMinsForSeg يعيد 0 لمقطع يبدأ بعد منتصف الليل (E4 وE5)؛ 04–06 ليست ليلاً في E5 | src/pages/StundennachweisPage.tsx:351-360 | verified
ISSUE 09-05 | P1 | وثيقة E3 «Finalisierter Stundennachweis»: Feiertag وWeihnachten دائماً 0,00 (FINDINGS 11/24 قائمان) | src/components/FinalizePlanningModal.tsx:909 | verified
ISSUE 09-06 | P1 | E2 وE3 يبنيان وثيقتين مختلفتين للتشغيل نفسه (حد 30 دقيقة، الفجوة، العطل) (FINDINGS 13/52 قائمان) | src/components/FinalizePlanningModal.tsx:637-710 | verified
ISSUE 09-07 | P1 | ضغط E2 يضيف الفجوة المدموجة إلى صفوف PDF وBrutto لا إلى البطاقة، خلافاً لـCLAUDE.md | src/components/MonatsplanungStundennachweisPreview.tsx:750-850 | verified
ISSUE 09-08 | P1 | ساعات E4 مولَّدة بـPRNG/هدف راتب، تُطبع «Stundennachweis» بلا علامة وتُحفظ بمفتاح E2 نفسه بلا generation_source | src/pages/StundennachweisPage.tsx:3526 | verified
ISSUE 09-09 | P1 | totalMins في الأرشيف يجمع كل الأعمدة فوق Grundlohn (عدّ مضاعف)، والاختبار يثبّته | src/utils/stundennachweisArchiveExport.ts:66-69 | verified
ISSUE 09-10 | P1 | ملصقات PDF وFahrerübersicht تقول «20–06 Uhr, 25%» و«+25%» خلافاً للقاعدة | src/utils/stundennachweisPdfExport.ts:724-726 | verified
ISSUE 09-11 | P2 | E7 Grundlohn = 06–20 (تقسيم) وE6 Grundlohn = كل الوقت لنفس الخطة؛ معيار 22 غير محقق | src/utils/monthlyPlanPayrollSummary.ts:47-51 | verified
ISSUE 09-12 | P2 | الأحد الواقع في عطلة يُعالج بشكل مختلف في كل محرك (E3 يعدّه أحداً) | src/components/FinalizePlanningModal.tsx:906 | verified
ISSUE 09-13 | P2 | عمود nachtarbeit_min في الأرشيف يحمل معنيين (E2: 23–00+04–06، E4: 20–06) | src/pages/StundennachweisPage.tsx:3535 | verified
ISSUE 09-14 | P2 | E5 يدفع حواجز مخترعة 5–15 دقيقة وفجوات حتى 90 دقيقة | src/utils/shiftBlockEngine.ts:151-168 | verified
ISSUE 09-15 | P2 | صفوف PDF في E2 تُسقط القطع خارج الشهر بينما تبقيها البطاقة وBrutto | src/components/MonatsplanungStundennachweisPreview.tsx:920-930 | verified
ISSUE 09-16 | P2 | فحص «Nachtarbeit Inkonsistenz» القديم يطلق تحذيراً كاذباً لكل كتلة تمس 00–04 | src/components/MonatsplanungStundennachweisPreview.tsx:1056-1059 | verified
ISSUE 09-17 | P2 | عمود Weihnachten يضم 1. Mai (يكرر Feiertag)؛ 24.12/31.12 من 14:00 غائبة؛ تعليق E4 يدّعي Silvester | src/pages/StundennachweisPage.tsx:613 | verified
ISSUE 09-18 | P2 | Ausgleichsstunden في E2 على البطاقة وBrutto لا في صفوف الـStundennachweis ولا الأرشيف، خلافاً لـCLAUDE.md | src/components/MonatsplanungStundennachweisPreview.tsx:1578-1590 | verified
ISSUE 09-19 | P2 | صف «Finale Summe:» في E5 يطبع Plan-Ist فقط والحاشية تقول Plan-Ist + Korrektur | src/utils/stundennachweisPdfExport.ts:452 | verified
ISSUE 09-20 | P2 | عبور منتصف الليل بـ+24h ثابتة (خطأ ساعة في ليلة DST) في E2/E3، وحساب HH:MM غير مدرك لـDST في E4/E5 | src/components/MonatsplanungStundennachweisPreview.tsx:303 | verified
ISSUE 09-21 | P2 | الاستدعاء الداخلي في E1 يستعمل عطل سنة البداية فقط | src/utils/historicalWorkingHoursCleanEngine.ts:529 | verified
ISSUE 09-22 | P2 | أربعة جداول عطل مستقلة تختلف فيما بينها | src/utils/historicalWorkingHoursCleanEngine.ts:69-106 | verified
ISSUE 09-23 | P2 | لا محرك Stundennachweis يقرأ start_at/end_at؛ E5 يؤرخ بـtrip_date (Uber يسبق بيوم) | src/utils/shiftBlockEngine.ts:205-230 | verified
ISSUE 09-24 | P2 | parseFullDatetimeMs يحذف Z ويقرأ وقت UTC كأنه محلي | src/utils/planningQualityChecks.ts:113-119 | verified
ISSUE 09-25 | P2 | كود ميت: E9، أربع دوال في shiftBlockEngine، فرعا Inhaber وhistoricalLohnartReconciliation في المُصيِّر | src/utils/stundennachweisPdfExport.ts:505-624 | verified
ISSUE 09-26 | P2 | ملخص E8 يحسب لكل رحلة والتعيين لكل امتداد كتلة؛ وحفظ أهداف السائقين يبتلع الخطأ | src/components/HistoricalWorkingHoursWizard.tsx:7337 | verified
ISSUE 09-27 | P2 | E7 يجمع الكتل بلا دمج للتداخل وبلا مرشح شهر، فيعدّ ما يستثنيه E6 | src/utils/monthlyPlanPayrollSummary.ts:325-360 | inferred
ISSUE 09-28 | P2 | E6 يعدّ Samstag حتى في العطل، وتعليقه «all three builders: Feiertag wins» غير دقيق | src/utils/monthlyPlanStundennachweis.ts:548-555 | verified
ISSUE 09-29 | P2 | لا محرك يخصم استراحة؛ E4 يخترع استراحة 40 دقيقة بسحب البداية | src/pages/StundennachweisPage.tsx:656-700 | verified
ISSUE 09-30 | P2 | المنطقة الزمنية هي منطقة المتصفح؛ Europe/Berlin مضبوطة في الاختبارات فقط | vitest.config.ts:14 | verified
ISSUE 09-31 | P2 | لا اختبارات لحزم/مال E2 وE3 وE4 وE5 وE8 | src/components/MonatsplanungStundennachweisPreview.tsx:252-266 | verified
ISSUE 09-32 | P3 | قواعد تقريب متباينة (floor/round/لا شيء/لكل مكوّن) بين المحركات | src/components/MonatsplanungStundennachweisPreview.tsx:247 | verified
ISSUE 09-33 | P3 | samstag_min يُحفظ ولا يُطبع، وأساسه في E2 يختلف عن صفوف الوثيقة | src/components/MonatsplanungStundennachweisPreview.tsx:1685-1687 | verified
ISSUE 09-34 | P3 | وثيقة E3 المثبّتة بلا Personalnummer | src/components/FinalizePlanningModal.tsx:1048 | verified
ISSUE 09-35 | P3 | التنزيل الجماعي في E2 بلا فاصل زمني، والتحذير فوق 5 لا يوقفه | src/components/MonatsplanungStundennachweisPreview.tsx:1653-1663 | verified
ISSUE 09-36 | P3 | قيمة generation_source 'fahrtenbuch' لا يكتبها أي مسار حي (LEGACY) | src/pages/DocumentsPage.tsx:416 | verified
```

**تصحيحات منذ FINDINGS** (ليست مشكلات): نسبة الأحد بالتاريخ في E3 (البندان 14 و25)، وBuß- und Bettag (البندان 46 و56).

**المجموع:** 36 مشكلة؛ P0: 0، P1: 10، P2: 21، P3: 5. منها 35 verified و1 inferred.

### ما لم أستطع فحصه

- قاعدة البيانات الحية، وسياسات RLS الحالية لـ`saved_stundennachweise` بعد الـfixture، وسلوك upsert على `generation_source` لسجل قائم.
- تشغيل أي اختبار، ولا أي حساب على بيانات حقيقية.
- `HistoricalWorkingHoursWizard.tsx` كاملاً (8.8 ألف سطر).
- `monthlyPlanDocuments.ts`، و`HistoricalHourTargetsManager`، و`AbnahmeDiagnosticPage`، و`monatsplanungRepairPass`، و`tripAnalysisShifts`.
- ترحيلات جداول أهداف الساعات التاريخية.
- بند FINDINGS 27 (محللا Bundesland)، لم أُعِد التحقق منه.
- الصحة القانونية لأي نسبة أو نطاق مقابل §3b EStG.
