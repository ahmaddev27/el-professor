# الجزء 02 — هيكل المشروع والملفات (القسم الثالث من البريف)

> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الخلاصة التنفيذية

| # | النتيجة |
|---|---|
| 1 | ✅ المستودع على `2018fe6` فيه 3,197 ملفاً متتبَّعاً. `src/` وحده 914 ملفاً، منها 546 ملف إنتاج `.ts\|.tsx` في 194,435 سطراً و411 ملف اختبار. وفيه 305 migrations، و18 دالة Edge، و85 ملف RLS kit |
| 2 | ✅ لا طبقة repository: 77 ملفاً تستدعي Supabase مباشرة. وأكبر ملف كود هو `HistoricalWorkingHoursWizard.tsx` (8,777 سطراً، بلا اختبار) |
| 3 | ✅ أكثر من محرك للعمل نفسه: مساران كاملان للتخطيط الشهري، وخمس طرق لبناء الكتل، وأربعة تطبيقات للعطل، وخمسة بُناة Stundennachweis وخمسة بُناة Fahrtenbuch XLSX، وأربعة كتّاب XLSX، أحدها ترقيع ZIP يدوي غير موثق |
| 4 | ✅ أخطر ما ظهر: مستندات الخطة الجديدة تقرأ جدول العطل الذي يعدّ Ostersonntag عطلة وطنية، والمسار القديم لا يفعل (ISSUE 02-02). وحلقة الـtransfer غير الذرّية معروفة (ISSUE 02-01) |
| 5 | ✅ في البوابة ثغرات: ESLint لا يعمل، و`deno check` يغطي دالتين من 18 بلا إلزام، وe2e خارج CI. ومولّد PDF الـStundennachweis القانوني بلا اختبار مباشر |
| 6 | ✅ كود ميت: أربعة ملفات إنتاج غير مستوردة، و33 صادراً لا يذكرها أحد، منها ثماني دوال في `shiftBlockEngine.ts`. ودالتا Edge منشورتان بلا مستدعٍ |
| 7 | ✅ ثلاثة عشر ادعاءً في CLAUDE.md تخالف الكود، منها «كل ملف في src/ مستخدم»، و«لا اسم مُصدَّر يُعرَّف مرتين»، و«جدولا عطل»، و«لا CREATE TABLE في السلسلة»، والخط Barlow |
| 8 | **المجموع: 33 قضية (P0: 0، P1: 2، P2: 13، P3: 18).** لا يُقترح حذف أي ملف |
| 9 | لم يُشغَّل بناء ولا اختبار، ولم تُلمس أي قاعدة بيانات |


## 1. المنهج ونطاق الفحص

- ✅ الشجرة المفحوصة هي `staging` عند `2018fe6`، وقد تحققتُ من ذلك بـ `git rev-parse --short HEAD`. انتقل `staging` أثناء التدقيق إلى `e93cbfe` بعد دمج #446 الساعة 10:33Z. هذا الجزء لا يغطي ذلك الفرق، وكل أرقام الأسطر هنا هي أسطر `2018fe6`.
- ✅ مصدر الأعداد هو `git ls-files`، أي الملفات المتتبَّعة فقط. حُسبت الأسطر بـ `wc -l`.
- ✅ رسمتُ خريطة الاستيراد بسكربت Python للقراءة فقط:
  - يبدأ من `src/main.tsx` ويتبع كل `import` ثابت وكل `import()` ديناميكي حتى النهاية.
  - يتبع الاستيرادات النوعية (`import type`) في تمريرة منفصلة.
  - الناتج قائمة ملفات الإنتاج التي لا يصلها شيء، وعدد المستوردين لكل ملف. لكل ملف رقمان: مستوردو الإنتاج ومستوردو الاختبارات.
- ✅ تحققتُ من كل ملف «غير مستخدم» يرد هنا بـ `git grep` على اسمه، ولم أعتمد على السكربت وحده.
- ❓ لم يُشغَّل أي build أو اختبار أو lint، وذلك بحسب قواعد التدقيق. حالة الاختبارات في CI يغطيها الجزء 15.
- ❓ لم يُفتح أي ملف `.env*` عدا `.env.example`.

## 2. الشجرة العليا ودور كل مجلد

✅ يتتبّع المستودع **3197 ملفاً**، موزعةً كما يلي:

| المجلد | الملفات المتتبَّعة | الدور | الدليل |
|---|---|---|---|
| `Docs/` | 1512 | وثائق ولقطات تصميم: 1426 webp و45 png و37 md. يشغل `Docs/design` وحده 105 MB على القرص | ✅ `git ls-files Docs` و`du -sh` |
| `src/` | 914 | تطبيق React SPA: 551 ملف إنتاج فيها 196,140 سطراً، و363 ملف اختبار فيها 72,241 سطراً | ✅ |
| `supabase/` | 399 | 305 ملفات migration فيها 96,130 سطراً، و19 Edge Function، والمجلد المشترك `_shared` (74 ملفاً) | ✅ |
| `tests/` | 113 | عُدّة RLS، وهي 85 ملف SQL، واختبارات النشر `tests/deploy`، وfixtures، وأدوات | ✅ |
| `design-harness/` | 92 | يعرض شاشات الإنتاج على بيانات مخترَعة، ويأخذ لقطات قبل وبعد، ويحمل سكربتات إثبات «المنطق لم يتغير» | ✅ |
| `deploy/` | 53 | الـstack المستضاف ذاتياً: compose وKong وCaddy، وسكربتات الإصدار والنسخ الاحتياطي، وخدمة Excel بلغة Python | ✅ |
| `scripts/` | 35 | الـratchets، ومشغّل عُدّة RLS، ودمج الترجمات، وبناء قوالب البريد، وسكربتات جولات التدقيق الخارجي والمحاكي، وبذور SQL | ✅ |
| `e2e/` | 35 | حزمة npm منفصلة تشغّل Playwright ضد staging فقط | ✅ `e2e/playwright.config.ts:30-32` |
| `public/` | 15 | أيقونات العلامة وصورة المشاركة (`public/brand/`)، وشعاران SVG، و`.htaccess`، وملف واحد تحت `email-templates/` | ✅ |
| `.github/` | 4 | `pr-checks.yml` (743 سطراً)، و`deploy.yml` (189)، و`rollback.yml` (55)، و`actions/host/action.yml` | ✅ |
| جذر المستودع | 25 | الإعدادات ووثائق الحالة: `CLAUDE.md` و`README.md` و`HANDOFF.md` و`PROGRESS.md` و`CONTRIBUTING.md`، وملفا خطة HTML | ✅ |

**ملفات الجذر:**

- `.env.example`، و`.env.production` (متتبَّع، ويأتي تفصيله في القسم 11)؛
- `.gitattributes` و`.gitignore`، و`.nvmrc` وقيمته 24؛
- `eslint.config.js` و`index.html` و`package.json` و`package-lock.json`؛
- `postcss.config.js` و`tailwind.config.js`؛
- `style-baseline.json` و`typecheck-baseline.json`؛
- `tsconfig.json` و`tsconfig.app.json` و`tsconfig.node.json`؛
- `vite.config.ts` و`vitest.config.ts`؛
- `el-professor-plan.html` و`reidey-integration-plan.html`.

```mermaid
graph TD
  R[el-professor] --> SRC[src/ — SPA]
  R --> SUP[supabase/]
  R --> DEP[deploy/]
  R --> TST[tests/]
  R --> E2E[e2e/ — Playwright, staging only]
  R --> SCR[scripts/]
  R --> DH[design-harness/]
  R --> DOC[Docs/]
  R --> GH[.github/workflows]
  SRC --> PG[pages 53]
  SRC --> CMP[components 167]
  SRC --> UT[utils 184]
  SRC --> LB[lib 90]
  SRC --> HK[hooks 14]
  SRC --> CTX[contexts 9]
  SRC --> I18N[i18n 6]
  SRC --> TY[types 4]
  SUP --> MIG[migrations 305]
  SUP --> FN[functions 19 + _shared]
  DEP --> XS[export-service — Python openpyxl]
  DEP --> CAD[caddy/ — guard + publish]
  TST --> RLS[rls/ 85 SQL]
  TST --> TD[deploy/ — compose, Kong and GoTrue tests]
```

## 3. تخطيط `src/` ونقاط الدخول

### 3.1 المجلدات الفرعية

✅ الأعداد التالية تستبعد ملفات `*.test.ts`، وتعرض ملفات الاختبار في عمودين منفصلين:

| المجلد | ملفات الإنتاج | أسطر الإنتاج | ملفات الاختبار | أسطر الاختبار | الدور |
|---|---|---|---|---|---|
| `src/components/` | 167 | 61,483 | 40 | 5,602 | مكوّنات الشاشات والحوارات؛ 70 منها في الجذر و97 في مجلدات فرعية |
| `src/utils/` | 184 | 55,864 | 211 | 44,695 | المحركات الصرفة: التخطيط والـclean engine والاستيراد والتصدير وPDF والمحاكي والتحليل. هذا المجلد يحمل أكبر تغطية اختبارية |
| `src/pages/` | 53 | 29,432 | 22 | 5,012 | صفحات المسارات |
| `src/i18n/` | 6 | 23,317 | 6 | 941 | القواميس `de.ts` و`en.ts` و`ar.ts`، والمحرك `index.ts` و`engineMessage.ts` |
| `src/lib/` | 90 | 15,846 | 70 | 13,645 | عملاء RPC والوظائف، وقواعد الجلسة والبوابات، وعميل Supabase |
| `src/hooks/` | 14 | 2,507 | 2 | 546 | منطق بيانات مشترك بين الشاشات |
| `src/contexts/` | 9 | 2,319 | 5 | 1,137 | الـProviders |
| `src/design-preview/` | 11 | 1,569 | 2 | 44 | نموذج الموافقة `/design-preview`، ويُحذف من بناء الإنتاج |
| `src/test-utils/` | 6 | 1,505 | — | — | أدوات الاختبار: `fakeSupabase`، وfixtures للمرحلة 3، وgolden للـStundennachweis، و`weeksMonth` |
| جذر `src/` | 4 | 1,445 | 5 | 619 | `App.tsx` (820)، و`main.tsx` (35)، و`index.css` (586)، و`vite-env.d.ts` |
| `src/types/` | 4 | 437 | — | — | `car.ts` و`receipt.ts` و`role.ts` و`settings.ts` |
| `src/assets/` | 3 | 416 | — | — | الخطان Geist وGeist Mono مستضافان ذاتياً |

**المجلدات الفرعية لـ `src/components/`** (ملفات إنتاج / أسطر):

| المجلد الفرعي | الملفات / الأسطر | المجلد الفرعي | الملفات / الأسطر |
|---|---|---|---|
| `ui/` | 27 / 2,102 | `account/` | 1 / 313 |
| `tripAnalysis/` (يشمل `returnCheck/`) | 11 / 2,029 | `notes/` | 2 / 374 |
| `partner/` | 11 / 1,700 | `income/` | 2 / 297 |
| `settings/` | 6 / 1,482 | `export/` | 2 / 202 |
| `shiftRecommendation/` | 9 / 1,190 | `drivers/` | 1 / 147 |
| `admin/` | 6 / 1,151 | `legal/` | 2 / 134 |
| `auth/` | 10 / 979 | | |
| `simulatedRides/` | 5 / 552 | | |
| `signup/` | 2 / 456 | | |

**المجلدات الفرعية لـ `src/utils/`:**

| المجلد الفرعي | الملفات / الأسطر |
|---|---|
| الجذر | 106 / 38,529 |
| `simulatedRides/` | 41 / 9,371 |
| `monthlyPlan/` | 7 / 2,837 |
| `tripAnalysis/` | 12 / 2,506 |
| `shiftRecommendation/` | 8 / 1,404 |
| `returnCheck/` | 5 / 690 |
| `travelRouting/` | 5 / 527 |

### 3.2 سلسلة الإقلاع والـProviders

✅ الترتيب الفعلي في `src/main.tsx:16-33` هو:

```
LanguageProvider → EnvironmentBanner → ThemeProvider → AuthProvider → ToastProvider
  → ExportFailureBridge → AppConfigProvider → ExportPickerProvider → App
```

✅ ثم يضيف `App` ثلاثة providers في `src/App.tsx:658-660`:

```
SuperAdminProvider → CompanySettingsProvider → PlanProvider → BrowserRouter
```

- ✅ **فرق مع CLAUDE.md (طفيف):** قسم «Provider stack» يذكر `ThemeProvider → AuthProvider → ToastProvider → AppConfigProvider → App`. يُغفل `LanguageProvider`، وهو الأعلى، ويُغفل `ExportPickerProvider`، و`EnvironmentBanner`، و`ExportFailureBridge`.
- ✅ لا يوجد code-splitting على مستوى الصفحات. الـ`lazy()` الوحيد في `src/` هو `DesignPreviewApp` في `src/App.tsx:94`. كل الصفحات الـ53 مستوردة استيراداً ثابتاً.
- ✅ التحميل الديناميكي محصور في المكتبات الثقيلة:
  - `exceljs` في `src/utils/styledWorkbookDownload.ts:402`؛
  - `xlsx` في `src/utils/monthlyPlanDocumentBuilders.ts:520`؛
  - `stundennachweisPdfExport` في `src/utils/monthlyPlanStundennachweis.ts:986`؛
  - `react-dom/client` لعرض المستندات خارج الشاشة، مثل `src/components/GehaltsquittungDocument.tsx:199`.
- 🔎 لم أقِس حجم الحزمة، لأن البناء ممنوع في هذا التدقيق.

### 3.3 خريطة المسارات (`src/App.tsx`)

✅ ترتيب البوابات هو المذكور في CLAUDE.md. المسارات كما في الكود:

| المجموعة | المسارات | البوابة | الدليل |
|---|---|---|---|
| عامة (قبل الجلسة) | `/` و`/login` و`/signup` و`/auth/*`، والصفحات القانونية، و`/design-preview` | لا شيء. الصفحات القانونية و`/design-preview` تُطابَق قبل كل البوابات | `src/App.tsx:541-563` |
| الشركة: بلا بوابة إضافية | `overview` و`mein-konto`، و`abo-aktivieren` / `aktivierung` | `SubscriptionGuard` و`MustChangePasswordGuard` | `src/App.tsx:684-767` |
| الشركة: `ModuleGate` فقط | `belege` و`fahrer` و`datenimport` و`cars` و`umsaetze` و`fixkosten` و`bargeldbestand` | وحدة الشركة | نفس النطاق |
| الشركة: `PlanGate` و`ModuleGate` | `werkstatt` و`abrechnung` و`notes` و`benachrichtigungen` و`salaries`، و`dokumente` مع `:id` و`:id/bearbeiten`، و`fahrtenbuch` و`company-planner` و`monatsplan` | الخطة والوحدة | نفس النطاق |
| الشركة: `PlanGate` فقط | `stundennachweis` و`fahrtenanalyse` | الخطة | نفس النطاق |
| مدير الشركة | `users` و`roles` (عليهما `PlanGate rollen_nutzer`)، و`billing` و`settings` و`datensicherung` | `CompanyAdminRoute` | نفس النطاق |
| لوحة المنصة `ADMIN_BASE` | `index` (`SuperAdminDashboard`)، و`companies/:companyId?` و`freigaben` و`codes` و`billing` و`abnahme-diagnose` و`verzeichnisse` و`protokoll` و`einstellungen` و`plaene` و`team` و`konto` | `AdminLayout` وصلاحية المنصة | `src/App.tsx:777-802` |
| تحويل قديم | `/super-admin/*` | `LegacyAdminRedirect` | `src/App.tsx:811` |

- ✅ **`/monatsplan` له ثلاثة أوضاع لا اثنان.** يقرأ `src/pages/MonthlyPlanEntryPage.tsx:12-13,48-62` المعامل `?art=`:
  - `standard` يعرض `MonthlyPlanPage`؛
  - `schichten` يعرض `ShiftRecommendationPage`؛
  - `simuliert` (الثابت `SIMULATED_ART`) يعرض `SimulatedRidesPage`.
  
  يذكر CLAUDE.md في قسم `/monatsplan opens on a choice` بطاقتين فقط. **فرق طفيف.**
- ✅ الصفحات الثلاث الأخيرة لا تظهر في `App.tsx`، ويُوصل إليها عبر `MonthlyPlanEntryPage` وحده. كل صفحة أخرى من الـ53 مسجلة في `App.tsx`.

### 3.4 الوصول إلى البيانات

✅ لا توجد طبقة repository، وهذا يطابق CLAUDE.md. الاستدعاءات المباشرة في ملفات الإنتاج تحت `src/`:

| نوع الاستدعاء | عدد الملفات |
|---|---|
| `.from('…')` على `supabase` | 77 |
| `.rpc(` | 39 |
| `.storage` | 12 |
| `functions/v1` أو `functions.invoke` | 17 |

✅ أكثر المكوّنات كثافةً في `.from(` داخل `components/` و`pages/`:

| الملف | الاستدعاءات |
|---|---|
| `HistoricalWorkingHoursWizard.tsx` | 15 |
| `MonatsplanungStundennachweisPreview.tsx` | 14 |
| `HistoricalReconciliationWizard.tsx` | 12 |
| `SalaryDetailsModal.tsx` | 10 |
| `HistoricalHourTargetsManager.tsx` | 8 |
| `StundennachweisPage.tsx` | 7 |
| `OverviewPage.tsx` | 7 |
| `NotesPage.tsx` | 7 |

✅ يستورد `src/lib/supabase.ts` (150 سطراً) 114 ملفَ إنتاج.

- 🔎 **خطر تعديل:** أي تغيير على عميل Supabase أو على شكل جدول يمس عشرات الشاشات مباشرةً، ولا توجد طبقة وسيطة تحصر الأثر.
- 💡 التوصية للتوثيق فقط، دون أي حذف: أي إعادة هيكلة يجب أن تبدأ بجرد الاستعلامات لكل جدول.

## 4. الملفات المهمة حسب المجال (البنود التسعة للبريف)

**كيف تُقرأ الجداول:**

- «المستدعون» = ملفات إنتاج تستورد الملف، أي `import` ثابت أو ديناميكي. يُذكر بعدها عدد ملفات الاختبار التي تستورده.
- «مستخدم؟» تعني أن الملف قابل للوصول من `src/main.tsx` ✅.
- عدد الأسطر من `wc -l` على `2018fe6`.
- «آخر تعديل» من `git log -1`.
- مصدر الدوال والأنواع: سطر `export` في الملف ✅.

### 4.1 محركات التخطيط (Planning Engines)

| الملف (الأسطر، آخر تعديل) | المسؤولية | أهم الدوال/المكوّنات | أهم الأنواع | Dependencies | المستدعون | مستخدم؟ | Legacy؟ | مخاطر التعديل |
|---|---|---|---|---|---|---|---|---|
| `src/utils/monatsplanungPhase1.ts` (658، 24.10.2026) | المرحلة 1 من التخطيط القياسي: بناء كتل المركبات من الرحلات | `buildPhase1VehicleBlocks`. الثوابت: `VEHICLE_BLOCK_GAP_MINUTES = 60` في `:8`، و`DEFAULT_MAX_VEHICLE_BLOCK_DURATION_MINUTES = 270` في `:9` | `Phase1Trip` و`Phase1VehicleBlock` و`Phase1Result` و`Phase1Options` | لا توجد تبعيات تشغيلية. نوعياً: `i18n/engineMessageTypes` | `MonatsplanungAssignmentPreview` و`CompanyPlannerPage` و`driverNoteValidation` و`monatsplanungPhase3` (4 إنتاج، 4 اختبار) | ✅ IMPLEMENTED | ✅ الثابت المُصدَّر `MAX_VEHICLE_BLOCK_DURATION_MINUTES` لا يُذكر في أي ملف آخر | 🔎 عالية: تغيير حدود الكتل يغيّر كل إسناد لاحق، ثم ما يكتبه `apply_monthly_planning_run` على الرحلات |
| `src/utils/monatsplanungPhase3.ts` (2,438، 22.10) | المرحلة 3: إسناد السائقين إلى الكتل، بخوارزمية greedy ثم تمريرة إصلاح، وتقييم الاستثناء اليدوي | `assignBlocksPhase3` و`evaluateManualCandidate` و`applyManualAssignment` و`unassignBlock` و`undoManualResolution` و`applyDienstzeitException` و`applyLeaveOpen` | `Phase3Options` و`Phase3Result` و`RejectReason` و`AssignedBlock` و`UnassignedBlock` و`StructuredNote` و`DriverPlanState` | `driverNoteValidation` | **15 ملف إنتاج، و13 اختباراً**. منها: `HistoricalWorkingHoursWizard` و`MonthlyPlanPage` و`fahrtenbuchExport` و`monthlyPlan/availability` (نوعياً) و`simulatedRides/{calendarRun,driverMonthPlan,fullMonth}` و`lib/simulationInputsClient` | ✅ IMPLEMENTED | — | ✅ **الأعلى في المجال:** ثلاثة أنظمة تعتمد عليه، وهي التخطيط القياسي والخطة الشهرية الجديدة (أنواع وملاحظات) والمحاكي. فصل الأسباب الصلبة عن القابلة للتجاوز موثق في CLAUDE.md |
| `src/utils/monatsplanungPhase4.ts` (307، 04.10) | المرحلة 4: بناء مجموعة التغييرات وفحص الاتساق | `buildChangeSet` | `ChangeRow` و`Phase4Result` و`Phase4Summary` و`Phase4ConsistencyIssue` | أنواع فقط | `MonatsplanungAssignmentPreview` وحده | ✅ IMPLEMENTED | — | ✅ **لا يستورده أي ملف اختبار.** هو المدخل المباشر لما يُكتب عند «Plan anwenden» |
| `src/utils/monatsplanungRepairPass.ts` (628، 23.10) | تمريرة إصلاح التداخلات النهائية | `repairFinalOverlaps` و`applyRepairPass` و`buildInhaberFreeWindows` و`fmtRepairMs` | `RepairPassResult` و`RepairMove` و`ConflictPair` و`UnrepairableBlock` | `driverNoteValidation` و`localDayWindow` و`monatsplanungPhase3` | `MonatsplanungAssignmentPreview` (1 إنتاج، 1 اختبار) | ✅ IMPLEMENTED | 🔎 يعيد إسناد رحلات ماضية؛ الحدود المسجلة لهذا السلوك في الجزء 06 | عالية |
| `src/components/MonatsplanungAssignmentPreview.tsx` (3,565، 01.12) | واجهة المراحل 3 و4 و5 والتطبيق | `handleApply` في `:822`، يستدعي RPC `apply_monthly_planning_run` في `:869` و`replace_monthly_planning_run` في `:933`. ويصدّر `evaluateApplyGate` و`buildStundennachweisRunRef` | `ApplyGateInput` و`ApplyGateBlocker` و`StundennachweisRunRef` | Phase3/4، RepairPass، `FinalizePlanningModal`، `MonatsplanungStundennachweisPreview`، `supabase`، `xlsx` | `CompanyPlannerPage` (1 إنتاج، 2 اختبار) | ✅ IMPLEMENTED | — | ✅ **حرجة:** هذا الملف هو الكاتب الوحيد للخطة إلى `fahrtenbuch_trips` عبر RPC |
| `src/pages/CompanyPlannerPage.tsx` (917، 01.12) | مدخل `/company-planner` | `CompanyPlannerPage`. الحالة `planningMode` في `:100` تأخذ القيم `selection`، و`new_month`، و`historical`، و`hist_mode_selection`، و`historical_reconciliation`، و`hist_working_hours` | — | المعالجان التاريخيان، والمعاينة، و`useFahrtenbuch`، وPhase1/3 | `App.tsx` | ✅ IMPLEMENTED | — | متوسطة: توجيه فقط |
| `src/utils/monthlyPlan/` (7 ملفات، 2,837 سطراً، 04.10 إلى 03.11) | **محرك الخطة الشهرية الجديدة** (`/monatsplan?art=standard`)، وهو منفصل عن Phase 1/3/4 | `buildBlocks` في `blocks.ts`، و`assignBlocks` و`searchAssignments` و`planQuality` في `assign.ts`، و`buildAvailability` و`validatePlan` و`computeHoursRange` و`ownerFreeTime` | `PlanBlock` و`PlanTripInput` و`BlockAssignment` و`PlanViolation` و`HoursRange` | `localDayWindow` و`driverNoteValidation`، ونوعياً `monatsplanungPhase3` | `MonthlyPlanPage` و`monthlyPlanDocuments` و`monthlyPlanScreens` و`monthlyPlanMessages`. ويستورد `simulatedRides/{driverMonthPlan,fullMonth}` الملف `hoursRange.ts` | ✅ IMPLEMENTED (فيه 3 إلى 6 ملفات اختبار لكل وحدة) | — | عالية: المحاكي يعتمد على `hoursRange` |
| `src/pages/MonthlyPlanPage.tsx` (2,229، 01.12) | شاشة الخطة الشهرية الجديدة والحفظ والتأكيد | `MonthlyPlanPage`. يكتب عبر `monthlyPlanPersistence` بالـRPC `monthly_plan_save` (`src/utils/monthlyPlanPersistence.ts:228`) و`monthly_plan_confirm` (`:263`) | — | 17 ملفاً | `MonthlyPlanEntryPage` | ✅ IMPLEMENTED | — | ✅ **لا اختبار يستورد الصفحة** |
| `src/utils/shiftRecommendation/` (8 ملفات، 1,404) والشاشة `src/pages/ShiftRecommendationPage.tsx` (355) | توصية بالورديات من الأشهر المستوردة دون أي رحلة. `planForTarget` في `target.ts` | `recommendShifts` و`planForTarget` | — | — | `ShiftRecommendationPage` عبر `MonthlyPlanEntryPage` | ✅ IMPLEMENTED | — | ✅ `boundary.test.ts` يمنع توسيعه نحو الرحلات |
| `src/utils/simulatedRides/` (41 ملفاً، 9,371) والشاشة `src/pages/SimulatedRidesPage.tsx` (411) | «Fahrten simulieren»: شهر تقويمي محاكى مع وسم `SIMULIERT` | `fullMonth.ts` (1,398 سطراً)، و`calendarRun.ts`، و`driverMonthPlan.ts`، و`monthWorkbook.ts`، و`fareTariff.ts`، و`studyMode.ts` | — | Phase3، و`monthlyPlan/hoursRange`، و`fahrtenbuchExport` | `SimulatedRidesPage` عبر `MonthlyPlanEntryPage` | ✅ IMPLEMENTED (EXPERIMENTAL بمعنى أنه بيانات اصطناعية موسومة) | ✅ كود وضع الأسابيع باقٍ عمداً ولا تصله أي شاشة، بحسب CLAUDE.md | عالية: الإخراج موسوم ومرفوض عند الاستيراد. التفصيل في الجزء 16 |
| `src/utils/vehicleDayPlanPersistence.ts` (570، 22.10) | حفظ خطة ورديات المركبات (`vehicle_day_plans` و`vehicle_day_shifts`) عبر `vehicle_day_plan_save` في `:316` و`vehicle_day_plan_confirm` في `:343` | `save` و`confirm` و`load` | — | `supabase` | **لا مستدعٍ في الإنتاج**، والمستورد الوحيد اختباره | ❌ غير موصول. ✅ يطابق قول CLAUDE.md «No screen calls the client yet» | PARTIALLY IMPLEMENTED: الجداول والـRPC موجودة دون واجهة | منخفضة حالياً |

### 4.2 محركات Fahrtenbuch وAlter Monat

| الملف | المسؤولية | أهم الدوال | أهم الأنواع | Dependencies | المستدعون | مستخدم؟ | Legacy؟ | مخاطر التعديل |
|---|---|---|---|---|---|---|---|---|
| `src/utils/fahrtenbuchImportParser.ts` (1,173، 27.10) | تحليل ملف Uber XLSX إلى صفوف رحلات، أي الحقائق المستوردة `start_at` و`time_source` و`source_row_key` | `buildTripRows` و`deriveTripTimes` و`classifyTimestampCell` و`findOrderTransmissionColumn` و`applySourceRowKeys` و`isValidKennzeichen` | `BuiltRow` و`BuildContext` و`ColMap` و`DriverMatchInfo` | `xlsx` | 10 ملفات إنتاج و9 اختبارات. منها `FahrtenbuchImportModal` و`useFahrtenbuch` و`returnCheck/parse` و`simulatedRides/{driverMonthPlan,period}` و`planPriceInput` | ✅ IMPLEMENTED | — | ✅ **حرجة:** اختباره يقرأ الـmigration `20260922100000` ويفشل إن افترق الطرفان |
| `src/hooks/useFahrtenbuch.ts` (697، 01.12) | قراءة الاستيرادات والرحلات وكتابتها، مع ترقيم 1000 صف | `useFahrtenbuch` | `FahrtenbuchTrip` و`FahrtenbuchImport` و`TripInsertRow` و`DuplicateImportFileError` | `react` و`supabase` | 13 ملفاً | ✅ | — | عالية: يعرّف نوع `FahrtenbuchTrip` المستخدم في كل المحركات |
| `src/components/FahrtenbuchImportModal.tsx` (1,459) | واجهة الاستيراد | المكوّن الافتراضي. ثوابت `HEADER_KEYWORDS` و`STATUS_COL_CANDIDATES` | — | `xlsx` و`date-fns` والمحلّل | `FahrtenbuchTripsView` و`FahrtenbuchPage` | ✅ | — | ✅ لا يستورده أي اختبار |
| `src/utils/historicalWorkingHoursCleanEngine.ts` (2,834، 23.10) | **محرك الكتل الحي لوضع Arbeitsstunden** | `buildVehicleBlocksForHistoricalWorkingHours` في `:536` (فجوة افتراضية 60 دقيقة في `:542`)، و`assignRegularDriversToVehicleBlocks` في `:934`، و`assignSurplusBlocksToInhaberWithoutTimeChange` في `:1303`، و`shiftOverlappingInhaberBlocks` في `:1597`، و`buildFinalBlockAssignmentSnapshot` في `:2026`، و`validateHistoricalWorkingHoursExportReadiness` في `:2493`، و`computeLohnartSeconds` في `:120`، و`getGermanNationalHolidays` في `:69` | `CleanHistoricalRide` و`FinalBlockAssignmentRow` و`FinalBlockAssignmentSnapshotResult` | لا توجد خارجية | 6 ملفات إنتاج، منها `monthlyPlanStundennachweis` و`monthlyPlanPayrollSummary`، و5 اختبارات بينها golden | ✅ IMPLEMENTED | — | ✅ **حرجة:** `computeLohnartSeconds` يغذي مستندات الخطة الشهرية الجديدة أيضاً، لا الوضع التاريخي وحده |
| `src/utils/historicalRowLevelEngine.ts` (1,224) | محرك Arbeitsstunden على مستوى الصف، والتحقق من التداخل قبل التصدير | `runHistoricalArbeitsstundenRowLevelEngine` في `:793`، و`validateRowLevelOverlapsForExport` في `:787` | `FinalExportRow` و`RowLevelOverlapValidation` | الـclean engine | الـwizard ومُصدِّر Fahrtenbuch التاريخي | ✅ | ✅ `toCompatOverlapResult` في `:1202` لا يُستدعى في أي مكان، ويوحي اسمه بطبقة توافق | ✅ **لا ملف اختبار يستورده** |
| `src/components/HistoricalWorkingHoursWizard.tsx` (8,777، 27.11) | معالج Arbeitsstunden: أكبر ملف في المستودع | المكوّن الافتراضي و`buildVehicleMonthBoundarySummary`. يحمل 15 استدعاء `.from(` | `DriverHourSummaryRow` و`VehicleBoundaryRow` | الـclean engine، ومحرك الصف، ومُصدِّر Fahrtenbuch، و`xlsx`، و`writeOutcome` | `CompanyPlannerPage` | ✅ | ✅ الدالة المُصدَّرة `buildVehicleMonthBoundarySummaryFromSnapshot` في `:6716` لا تُستدعى. حُذف `AutoShiftPlanView` في `1315797` كما يذكر CLAUDE.md | ✅ **عالية جداً:** لا اختبار، وهو ضمن قائمة `style-baseline.json` |
| `src/utils/shiftBlockEngine.ts` (1,036، 22.10) | محرك وضع Brutto-Gehälter | `groupRidesIntoBlocks` في `:282`، و`extendShiftsForSalary` في `:668`، و`enforceBlockCoverageInvariant` في `:779`، و`validateCoverage` في `:493`. الثوابت: `BLOCK_SEPARATOR_GAP_MINUTES = 90` في `:31`، و`MAX_SCHICHTEN_PER_DAY = 3` في `:942` | `Schicht` و`DriverShiftConfig` و`CoverageResult` | لا توجد | `HistoricalReconciliationWizard` وحده (1 اختبار) | ✅ | ✅ **ثماني دوال مُصدَّرة لا يذكرها أي ملف آخر**: `detectOverlaps` في `:375`، و`detectTransferWarnings` في `:406`، و`checkRidesOutsidePreferredWindow` في `:463`، و`buildCoverageSummary` في `:597`، و`insertPflichtnotiz` في `:608`، و`detectAndSplitLongShifts` في `:850`، و`compressSchichtenByDate` في `:950`، و`summarizeTransferWarnings` في `:1011` | عالية: المعالج ليس له اختبار |
| `src/components/HistoricalReconciliationWizard.tsx` (2,348، 30.11) | معالج Brutto-Gehälter / Steuerberater-Abgleich | المكوّن الافتراضي. ونسخة خاصة من `easterSunday` في `:176` و`getHolidaysForYear` في `:189` | — | `shiftBlockEngine` و`stundennachweisPdfExport` و`fahrtenbuchExport` | `CompanyPlannerPage` | ✅ | ✅ جدول عطل خاص مكرر، انظر القسم 8 | ✅ لا اختبار |
| `src/pages/StundennachweisPage.tsx` (3,930، 27.11) | صفحة Stundennachweis اليدوية | `generatePlan` في `:733` و`generatePlanFromTotals` في `:1155` يولّدان صفوف أيام. ونسخة خاصة من `easterSunday` في `:122` و`getHolidaysForYear` في `:141` | `DayRow` و`Timesheet` و`TotalsTarget` | `stundennachweisPdfExport` و`fahreruebersichtExport` | `App.tsx` (2 اختبار) | ✅ | ✅ جدول عطل خاص | عالية: المخرَج وثيقة قانونية |
| `src/utils/fahrtenbuchExport.ts` (583) | تصدير Fahrtenbuch من الرحلات المستوردة بوضعي `original` والتدقيق | `exportFahrtenbuch` و`exportFahrtenbuchAudit` و`applySourceCellFormats` و`tripDriverName` | `FahrtenbuchExportBlockedError` | `xlsx`، وأنواع Phase3 | 6 ملفات إنتاج و7 اختبارات | ✅ | ✅ `validateExportDriverNotes` لا يُذكر إلا في `Docs/audit` | عالية: وضع `original` يجب أن يعيد الترويسات حرفياً |
| `src/utils/monthlyPlanFahrtenbuchExport.ts` (867) | Fahrtenbuch المخطّط للخطة الشهرية الجديدة | `buildPlannedFahrtenbuch` و`loadPlannedFahrtenbuch` و`downloadMonthlyPlanFahrtenbuch` | `MonthlyPlanForExport` و`PlanBlockRowForExport` | `xlsx` و`fahrtenbuchExport` | `monthlyPlanDocumentBuilders` (2 اختبار) | ✅ | — | متوسطة |
| `src/utils/historicalWorkingHoursFahrtenbuchExport.ts` (1,629، 26.10) | XLSX النهائي لوضع Arbeitsstunden مع فحص التداخل | `exportHistoricalWorkingHoursFahrtenbuch` و`buildFinalExportedFahrtenbuchRows` و`validateFinalExportedFahrtenbuchOverlaps` | `FinalExportedRow` و`FahrtenbuchExportResult` | الـclean engine ومحرك الصف | الـwizard | ✅ | — | ✅ **لا اختبار**. يحتوي منطق مراجعة التداخل الخاص به |
| `src/utils/monatsplanungXlsxExport.ts` (451) | تصدير «run» مطبَّق | `exportAppliedRunXlsx` و`validateAppliedRun` و`fetchAppliedRuns` | `AppliedRunSummary` و`ExportMode` | `xlsx` و`fahrtenbuchExport` | 4 مكوّنات | ✅ | — | ✅ لا اختبار |

### 4.3 مولّدات PDF

**مكتبات PDF في الإنتاج ✅:**

- `jspdf` في 7 ملفات: `GehaltsquittungDocument.tsx`، `MietwagenauftragModal.tsx`، `TrinkgeldQuittungModal.tsx`، `driverSalaryPdf.ts`، `receiptPdf.ts`، `stundennachweisPdfExport.ts`، `subscriptionPdf.ts`.
- `html2canvas` في 5 ملفات: `DriverSalarySummaryCard.tsx`، `GehaltsquittungDocument.tsx`، `MietwagenauftragModal.tsx`، `TrinkgeldQuittungModal.tsx`، `AbrechnungPage.tsx`.

نتيجة ذلك نمطان لتوليد الوثائق. الأول نصي مرسوم بأوامر jsPDF. الثاني لقطة DOM عبر html2canvas تُدرج صورةً في jsPDF، أو تُنزَّل صورةً كما في Abrechnung.

| الملف (الأسطر) | المسؤولية | الدوال | Dependencies | المستدعون | مستخدم؟ | اختبار؟ | مخاطر التعديل |
|---|---|---|---|---|---|---|---|
| `src/utils/stundennachweisPdfExport.ts` (960) | **PDF الـStundennachweis القانوني**. نصي بأوامر jsPDF | `exportStundennachweisAsPdf` و`getStundennachweisBlob` و`toPdfDayRow` و`deserializePdfRowDate`. الأنواع: `PdfDayRow` و`PdfDriver` و`PdfTotals` و`HistoricalLohnartReconciliation` | `jspdf` و`date-fns` | 7 ملفات إنتاج: `FinalizePlanningModal`، `HistoricalReconciliationWizard`، `MonatsplanungStundennachweisPreview`، `DocumentsPage`، `StundennachweisPage`، `monthlyPlanDocumentBuilders`، `monthlyPlanStundennachweis` | ✅ IMPLEMENTED | ✅ **لا يستورده أي اختبار مباشرة.** يذكره ملفا اختبار بـ`vi.mock` فقط (`src/pages/DocumentsPage.writeRefusal.test.ts:55` و`src/pages/StundennachweisPage.plan.test.ts:35`)، ويقرأ `simulatedRides/readers.test.ts:134` نصّه المصدري | ✅ **حرجة:** هو الكاتب المشترك لأربعة مسارات Stundennachweis مختلفة (القسم 9) |
| `src/components/GehaltsquittungDocument.tsx` (268) | ورقة Gehaltsquittung (إيصال راتب نقدي) | `GehaltsquittungSheet` و`exportGehaltsquittungPdf` و`printGehaltsquittung` | `html2canvas` و`jspdf` و`salaryCashReceiptDocument.ts` (501 سطراً، النص الألماني) | `GehaltsquittungList` و`GehaltsquittungModal` و`SalaryPaymentCashView` و`SalaryPaymentReceiptPreview` | ✅ | 🔎 النص مختبر عبر `salaryCashReceiptDocument`، والرسم غير مختبر | عالية: وثيقة موقّعة، والصياغة مثبّتة حرفياً بحسب CLAUDE.md |
| `src/components/TrinkgeldQuittungModal.tsx` (636) و`src/components/MietwagenauftragModal.tsx` (740) | Trinkgeld-Quittung وMietwagenauftrag (`A4Document`) | المكوّن الافتراضي، يرسم ورقة A4 ثم html2canvas ثم jsPDF | `html2canvas` و`jspdf` | 🔎 صفحات Dokumente | ✅ | — | متوسطة: الوثيقة تبقى `dir="ltr" lang="de"` |
| `src/utils/receiptPdf.ts` (363) | PDF لقائمة الـBelege | `generateReceiptPdf` | `jspdf` و`date-fns/locale` | `BelegePage` | ✅ | ❌ | منخفضة |
| `src/utils/driverSalaryPdf.ts` (314) | PDF راتب سائق | `generateDriverSalaryPdf` | `jspdf` | `SalaryDetailsModal` | ✅ | ❌ | متوسطة |
| `src/utils/subscriptionPdf.ts` (223، آخر تعديل 08.09) | فاتورة الاشتراك، وبيانات البائع من `platform_invoice_seller()` | `generateSubscriptionPdf` | `jspdf` | `SubscriptionBillingPage` | ✅ | ❌ | متوسطة: وثيقة مالية |
| `src/components/DriverSalarySummaryCard.tsx` (518) و`src/pages/AbrechnungPage.tsx` (1,807) | بطاقة صورة PNG تُرسل للسائق | html2canvas | — | — | ✅ | — | ✅ ضمن قائمة `style-baseline.json`: الشكل جزء من المضمون |

### 4.4 مولّدات Excel

**أربعة كتّاب XLSX مختلفة في الكود ✅:**

1. **SheetJS** (`xlsx` 0.20.3 من tarball على cdn.sheetjs.com، في `package.json:55`). يستورده 15 ملف إنتاج.
2. **ExcelJS** (4.4.0). يُستورد ديناميكياً في `src/utils/styledWorkbookDownload.ts:402` فقط.
3. **خدمة Python/openpyxl** في `deploy/export-service/export_service/` (`main.py` 150 سطراً، `writer.py` 80، `contract.py` 236، `auth.py` 123، `limits.py` 33). يصلها المتصفح عبر `src/lib/exportService.ts`.
4. **مُرقِّع ZIP مكتوب يدوياً** في `src/utils/historicalWorkingHoursFahrtenbuchExport.ts`:
   - يفك الملف الأصلي ويعيد ضغطه بـ`DecompressionStream`/`CompressionStream('deflate-raw')` (`:494` و`:510`).
   - له جدول CRC-32 خاص (`:377-389`).
   - يرقّع خلايا محددة ويُبقي باقي مدخلات الـZIP بايتاتها الأصلية (الشرح في `:1-11`).

   هذا الكاتب الرابع **لا يذكره CLAUDE.md** في قسم «The Excel export service». القسم يسمّي «الملفات التي بقيت على SheetJS أو ExcelJS» ولا يذكر هذا الملف بين المستثنيات ❓.

| الملف (الأسطر) | المسؤولية | الدوال | المستدعون | مستخدم؟ | Legacy؟ | المخاطر |
|---|---|---|---|---|---|---|
| `src/utils/excelExport.ts` (838) | تصدير الجداول التشغيلية بشكل Uber: ترويسة في A1 ثم البيانات | `exportTableToExcel` و`exportSheetsToExcel` و`buildPlainWorkbook` و`buildTableWorkbook` و`fractionToPercent` و`exportIncomeToExcel` | 13 ملف إنتاج و13 اختباراً | ✅ IMPLEMENTED | ✅ `exportSalariesToExcel` (`src/utils/excelExport.ts:70`) **لا يستدعيه أي ملف في `src/`**. يصف تدقيق Excel السابق (`Docs/audit/EXCEL_AUDIT_2026-09-29_raw.md:84`) هذا المسار بأنه يصدّر قيماً قديمة | متوسطة |
| `src/utils/serviceWorkbookDownload.ts` (62) و`src/utils/workbookPayload.ts` (79) و`src/lib/exportService.ts` (184) | تحويل الـWorkbook إلى payload، ثم `POST /export/v1/workbook`، ثم التنزيل. لا fallback | `deliverWorkbook` و`workbookToPayload` و`fetchWorkbook` | `excelExport` و`tripAnalysisReport` و`SimulatedRidesPage` | ✅ | — | ✅ **عالية:** هذا هو حد قاعدة «no fallback, ever» |
| `src/utils/styledWorkbookDownload.ts` (432) | ExcelJS للمستندات المنسّقة | `downloadStyledWorkbook` و`styledWorkbookBlob` و`applyStyledWorkbook` | `fahreruebersichtExport` و`monthlyPlanDocumentBuilders` | ✅ | 🔎 مُبقى عمداً، بحسب CLAUDE.md | متوسطة |
| `src/utils/monthlyPlanDocumentBuilders.ts` (706) | حزمة مستندات الخطة الشهرية: Stundennachweis وFahrtenbuch وملخص الرواتب | تجميع، و`markSimulated` | `MonthlyPlanDocumentsStep` | ✅ | — | عالية |
| `src/utils/fahreruebersichtExport.ts` (338) | Fahrerübersicht، وصيغة استيراد | `exportFahreruebersichtToExcel` و`exportFahreruebersichtImportFormat` | `MonatsplanungStundennachweisPreview` و`StundennachweisPage` | ✅ | — | متوسطة |
| `deploy/export-service/` (8 ملفات اختبار pytest) | الكاتب الوحيد للملفات التشغيلية. بلا اعتماد على قاعدة البيانات، ويسأل GoTrue من هو المتصل | `main.py` و`writer.py` و`contract.json` | Kong `/export/v1/` | ✅ IMPLEMENTED | — | ✅ **عالية:** يفشل `tests/deploy/export-service.test.ts` إن اكتسبت الخدمة أي credential |

### 4.5 المصادقة والجلسة وحدود الصلاحيات (Authentication)

| الملف (الأسطر، آخر تعديل) | المسؤولية | الدوال والأنواع | المستدعون | الاختبار | المخاطر |
|---|---|---|---|---|---|
| `src/contexts/AuthContext.tsx` (912، 01.12) | الجلسة، والملف الشخصي، وحالة الشركة، و`signIn`، وقاعدة الخمول/«تذكرني» | `useAuth` و`AuthProvider` و`userStatusBlockReason`. الأنواع: `BlockReason` و`CompanyStatus` و`PageKey` و`SignInOptions` | **60 ملف إنتاج** | 2 | ✅ **عالية جداً:** هو البوابة 3 في `App.tsx`، ومصدر `isAdmin` |
| `src/contexts/SuperAdminContext.tsx` (491، 16.10) | `platform_whoami()`، و`effectiveCompanyId`، والسياق المفتوح | `useSuperAdmin` و`SuperAdminProvider`. الأنواع: `CompanyListItem` و`PlatformAccessStatus` | **75 ملف إنتاج** (الأعلى بين الـcontexts) | 1 | ✅ **عالية جداً:** كل استعلام مستأجر يقرأ `effectiveCompanyId` |
| `src/contexts/PlanContext.tsx` (177) و`src/utils/planState.ts` (169) | خريطة الميزات والخطط، وآلة حالة `can()` | `usePlan` و`buildPlanState` و`subscriptionIsActive` و`planAllows`. الأنواع: `FeatureKey` و`Plan` | 24 و4 | 3 و1 | عالية: `subscriptionIsActive` نسخة المتصفح من شرط `get_active_company_id()` |
| `src/lib/sessionPolicy.ts` (167) و`src/lib/sessionWatch.ts` (267) | قاعدة الستين دقيقة، والثلاثين يوماً، والمؤقت المشترك بين التبويبات | `decideSession` و`nextCheckDelay` و`createSessionWatch` و`readRememberUntil` و`recordRememberChoice` و`sessionIdOf` | `AuthContext` و`PasskeyButton` | 3 و1 | عالية: الثوابت مثبّتة في الاختبارات |
| `src/lib/adminGate.ts` (446) | منطق التوجيه بعد الدخول، و`rememberedPanelPath` (منع open redirect)، و`googleSignInRefusal` | `decideAdminGate` و`platformAccountRoute` و`tenantAccessGate` و`legacyAdminTarget` | 14 | 1 | ✅ **عالية:** التحقق من مسار العودة حاجز أمني |
| `src/lib/otpClient.ts` (385، 14.09) | طلب الرموز لمرة واحدة والتحقق منها عبر `otp-request` و`otp-verify` | `requestOtp` و`verifyOtp` و`normalizeEmail`. الأنواع: `OtpPurpose` و`OtpRequestResult` | 12 | 2 | متوسطة |
| `src/lib/googleSignIn.ts` (253) و`src/lib/oauthAccountClient.ts` | Google OAuth، وعلامة `sessionStorage`، و`nextAfterReconcile` | `startGoogleSignIn` و`consumeGoogleSignInIntent` | `GoogleButton` و`AuthContext` و`AuthCallbackPage` | 1 | عالية |
| `src/lib/passkeyClient.ts` (525) | WebAuthn و passkeys | `decodeCreationOptions` و`listPasskeys` و`deletePasskey` و`passkeyCeremonyFailure` | 5 | 1 | متوسطة |
| `src/lib/platformAccess.ts` (289، آخر تعديل **03.12**) و`src/lib/companyScope.ts` (183) و`src/hooks/useCompanyScope.ts` (36) | قراءة القدرات ونطاق الشركة و`readOnly` | `parsePlatformWhoami` و`platformAccessCan` و`companyScope` و`scopedWriteRights` و`useCompanyScope` | 12 و3 و19 | 8 و1 و0 | عالية. 💡 هذه مرآة واجهة فقط، والحد الفعلي هو RLS (الجزء 07) |
| `src/lib/writeOutcome.ts` (78) | `deleteChecked` و`updateChecked`، أي كشف الرفض الصامت | `classifyWrite` | 17 | 1 | ✅ عالية: انظر قاعدة «200 مع صفر صفوف» في CLAUDE.md |
| `src/lib/supabase.ts` (150، 17.09) | العميل الوحيد، و`authRedirect`، و`appOrigin` | `supabase` و`isSupabaseConfigured` و`authRedirect` | **114 ملف إنتاج** | 0 | ✅ عالية: لا توجد طبقة Repository، فكل مكوّن يكلّم العميل مباشرة |

### 4.6 الـHooks والـContexts وi18n والأنواع

| المسار | الوصف | ملاحظات |
|---|---|---|
| `src/hooks/` (14 ملفاً غير اختبار) | `useFahrtenbuch` (697 سطراً)، و`useDatabase` (512، مع fallback إلى `localStorage`، تستورده 4 صفحات)، و`useCompanyScope`، و`useOtpSessionHandoff`، و`usePasskeysEnabled`، وغيرها | ✅ `useDatabase` LEGACY بحسب CLAUDE.md («legacy quirk, not a pattern to extend»). ✅ تسعة رموز مُصدَّرة من `hooks/` لا يذكرها أي ملف آخر |
| `src/contexts/` | Auth وSuperAdmin وPlan وCompanySettings وAppConfig وLanguage وToast وTheme وExportPicker | ✅ سبعة رموز مُصدَّرة من `contexts/` لا يذكرها أي ملف آخر |
| `src/i18n/` | `de.ts` (المصدر و`TranslationKey`) و`en.ts` و`ar.ts`، ولكلٍّ منها 7,402 مفتاحاً بعدّ نمط السطور. يُستورد `index.ts` في **142 ملف إنتاج** و36 اختباراً. `engineMessage.ts`: `engineText` لرسائل المحركات | ✅ **CLAUDE.md يقول «all 7117 since 27.11.2026»، والعدد الحالي 7,402** (القسم 11). ✅ `engineMessageText` في `src/i18n/engineMessage.ts` لا يُستدعى |
| `src/types/` (4 ملفات فقط) | `car.ts` و`receipt.ts` و`role.ts` و`settings.ts` | ✅ `CarDriverAssignment` في `types/car.ts`، و`CashTransaction` و`CashTransactionFormData` في `types/receipt.ts`، لا تُستخدم. 🔎 معظم الأنواع الحقيقية معرَّفة داخل ملفات المحركات والـhooks، لا في `types/`. مثال ذلك `FahrtenbuchTrip` في `useFahrtenbuch.ts` |
| `src/lib/` (90 ملفاً، 15,846 سطراً) | عملاء RPC للوحة المنصة (`platformSettings` 891، `panelExports` 859، `platformReadModels` 485، `platformBilling` 408)، وعملاء المصادقة، و`tripAnalysisView` (554) | ✅ 166 رمزاً مُصدَّراً من `lib/` لا يذكرها أي ملف آخر، وهي في معظمها أنواع. 🔎 تسعة ملفات صغيرة منه بلا أي اختبار، منها `salaryCashReceipts.ts` (327) و`tripAnalysisClient.ts` (205) و`platformCompanyDeletion.ts` (169) و`platformEmailChange.ts` (125) و`sendDocumentClient.ts` (120) |

## 5. مجلد `supabase/`

✅ لا يحتوي `supabase/` إلا مجلدين: `migrations/` و`functions/`. لا يوجد `config.toml` ولا `seed.sql`، فالمكدس مستضاف ذاتياً عبر `deploy/docker-compose.yml`.

### 5.1 الـMigrations

| المقياس | القيمة ✅ |
|---|---|
| عدد الملفات | **305** ملفات `.sql` |
| مجموع الأسطر | **96,130** |
| أول ملف | `00000000000000_baseline_schema.sql` (308 أسطر، أُضيف في `6366fe2` بتاريخ 10.09.2026) |
| أقدم ملف «حقيقي» | `20250930122526_raspy_cliff.sql`. 🔎 الأسماء العشوائية من حقبة Bolt (`raspy_cliff`، `bright_peak`) تخص ملفات 2025 الأولى |
| أكبر الملفات | `20261023120000_driver_month_assignments.sql` (2,015)، و`20260919150000_subscription_coverage.sql` (1,891)، و`20260930100000_monthly_plan.sql` (1,660)، و`20261022140000_vehicle_day_plans.sql` (1,635)، و`20260917140000_platform_support_sessions.sql` (1,618)، و`20260916130000_platform_write_rpcs.sql` (1,535) |
| ما يطبّقه RLS kit | الملفات من `20260908` فصاعداً فوق الـfixture `tests/fixtures/schema.sql` (`scripts/rls-test.mjs:114,126`) |

**توزيع الملفات حسب الشهر ✅:**

| الشهر | 2025-09 | 2025-10 | 2025-11 | 2026-03 | 2026-04 | 2026-05 | 2026-06 | 2026-07 | 2026-09 | 2026-10 | 2026-11 | 2026-12 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| عدد الملفات | 10 | 18 | 2 | 20 | 25 | 14 | 52 | 3 | **65** | **76** | 12 | 7 |

🔎 لا ملفات بين 2025-12 و2026-02، ولا في 2026-08.

**ملاحظات بنيوية:**

1. ✅ **طابع زمني مكرر:** `20260916150000` يحمله ملفان: `…_platform_audit_record_allowlist.sql` و`…_platform_settings_price_book.sql`.
   - الترتيب بينهما يحدده فرز اسم الملف كاملاً: `ls … | sort` في `deploy/deploy.sh:916`، و`.sort()` في `scripts/rls-test.mjs:114,126`. يأتي `audit_record_allowlist` قبل `platform_settings_price_book` أبجدياً.
   - يعتمد CLAUDE.md على هذا الترتيب صراحةً حين يقول إن إعادة تعريف `platform_audit_record` بعد `20260916150000_platform_audit_record_allowlist.sql` ستُسقط قواعده.
   - النتيجة صحيحة اليوم، لكنها هشة. 🔎 دفتر `app_meta.schema_migrations` يميّز الملفين باسم الملف كما يبدو، والقرار ❓ غير مؤكد ضد قاعدة البيانات الحية.
2. ✅ **عبارة «لا CREATE TABLE» في CLAUDE.md قديمة:** قسم *Known defects* يقول إن `companies` و`drivers` و`receipts` و`saved_stundennachweise` «have no `CREATE TABLE` anywhere in the chain». لكن `00000000000000_baseline_schema.sql:1-14` أُضيف تحديداً لينشئها. 🔎 ربما يقصد النص أن المكدس الحي لم يُبنَ من هذا الملف، فقد بُني من dump (`--schema=public`). مع ذلك فالصياغة الحرفية لم تعد صحيحة. يفصّل الجزء 05 ما إذا كانت السلسلة كاملة تبني قاعدة فارغة اليوم ❓.
3. 🔎 الـmigrations الحديثة تنتهي بكتل `DO` للتحقق الذاتي، بحسب CLAUDE.md وعيّنات قرأتُها. أي migration تعيد تعريف دالة مشتركة يجب أن تنسخ فروعها حرفياً، مثل `platform_settings_problem` و`platform_audit_record`. هذا أكبر مصدر لخطر التعديل في هذا المجلد (الجزءان 05 و07).

### 5.2 Edge Functions

- **19 مجلداً** تحت `supabase/functions/`: 18 دالة، والموجّه `main`، ومجلد `_shared`.
- `_shared` فيه **74 ملفاً**، منها **33 اختبار vitest**. أسطر غير الاختبارات **12,511**.
- أكبر وحدات `_shared`: `uber-pull-core.ts` (674)، و`uber-pull-delivery.ts` (658)، و`otp-core.ts` (614)، و`geocode-core.ts` (598)، و`abrechnung-mail.ts` (505).

**الموجّه** `supabase/functions/main/index.ts` (279 سطراً):

- `PUBLIC_FUNCTIONS` في `:81` = `company-signup` و`otp-request` و`otp-verify`.
- `FUNCTION_ENV` في `:98` يحدد متغيرات البيئة لكل دالة.
- دالة بلا مدخل في `FUNCTION_ENV` تُرفض بـ404، كما في `:234`.

| الدالة (الأسطر) | الدور | من يستدعيها ✅ (اسم المسار في `src/` أو غيره) | الحالة |
|---|---|---|---|
| `company-signup` (245) | تسجيل شركة جديدة مع رمز | `SignupPage.tsx` و`accountFunctionResponses.ts` و`e2e/setup-staging.sh` | IMPLEMENTED، عامة |
| `otp-request` (122) و`otp-verify` (163) | الرموز لمرة واحدة | `otpClient.ts` و`AccountPage.tsx` و`useOtpSessionHandoff.ts` | IMPLEMENTED، عامة |
| `manage-users` (630) | مستخدمو الشركة: إنشاء ودعوة وقائمة | `UserManagement.tsx` و`companyRoles.ts` و`accountFunctionResponses.ts` وغيرها | IMPLEMENTED |
| `platform-staff` (ملفان، 779) | فريق المنصة، وتغيير البريد بلا رمز | `UserManagement`، و`PasskeyCard`، و`adminGate` 🔎 (بعض المطابقات تعليقات) | IMPLEMENTED |
| `generate-activation-code` (195) | توليد رمز تفعيل وإرساله | `ActivationCodesManagement.tsx` | IMPLEMENTED |
| `validate-discount-code` (190) | التحقق من رمز الخصم | `signup/PlanSelection.tsx` | IMPLEMENTED |
| `oauth-account` (64) | تسوية حساب Google | `AuthContext` و`oauthAccountClient` و`googleAccount` و`CompleteRegistrationPage` | IMPLEMENTED |
| `notify-expiries` (217) | مهمة cron الليلية: TÜV والتجربة، ونقطة دخول سحب Uber المجدول وإعادة بناء التاريخ وتذكيرات Abrechnung (`main/index.ts:108-114`) | **لا شيء في `src/`**. يستدعيها سطر cron على المضيف بمفتاح الخدمة | IMPLEMENTED. 🔎 الاسم لم يعد يصف كل ما تفعله |
| `send-document` (225) | إرسال وثيقة (Abrechnung) إلى السائق بالبريد | `src/lib/sendDocumentClient.ts` | IMPLEMENTED |
| `partner-connect` (224) و`partner-pull` (227) و`partner-intake` (526) | تكامل Reidey: الربط، وسحب الأسطول، واستقبال الملاحظات والـBelege | `PartnerConnectCard`، و`FleetImportCard` مع `partnerFleetImport`، و`usePartnerCatchUp` | IMPLEMENTED |
| `uber-earnings-pull` (286) | زر سحب أرباح Uber اليدوي، والتاريخ | `UberEarningsImportModal` و`uberBackfill.ts` | IMPLEMENTED |
| `geocode-address` (130) و`travel-route` (158) | الترميز الجغرافي ومسار OSRM | `geocodeClient.ts` و`travelRouteClient.ts` | IMPLEMENTED |
| `extract-receipt` (207) | OCR بـClaude vision | ✅ **لا مستدعي.** `deploy/docker-compose.yml:548-551`: «deployed but unreachable … left without an API key» | **DEPRECATED/LEGACY**: منشورة ومعطّلة عمداً |
| `update-income-weeks` (180) | ❓ إعادة حساب أسابيع الدخل | ✅ **لا مستدعي** (نفس المرجع) | **LEGACY** |

🔎 **Deno check لا يغطي إلا دالتين.** `pr-checks.yml:271-281` يشغّله على `travel-route` و`geocode` فقط، دون أن يكون مانعاً. أما وحدات `_shared` النقية فتُختبر بـvitest عبر `vitest.config.ts`، بينما يبقى «الغراء» الخاص بـDeno في بقية الدوال خارج أي فحص في CI (الجزء 18).

## 6. المجلدات خارج `src/` و`supabase/`

### 6.1 `deploy/` (53 ملفاً)

| الملف أو المجلد | الدور ✅ | الحالة |
|---|---|---|
| `deploy/deploy.sh` (1,369) | الإصدار كاملاً: الحراسات، والـmigrations مع الدفتر في `app_meta.schema_migrations`، وKong، وتبديل الحزمة، وفحوص الصحة. ترتيب الـmigrations يأتي من `ls … \| sort` في `:916` | IMPLEMENTED. مخاطره **عالية جداً** |
| `deploy/docker-compose.yml` (1,065) | المكدس الكامل: Supabase وKong والدوال وخدمة Excel، وOSRM والـgateways بـprofiles | IMPLEMENTED |
| `deploy/ci-release.sh` (287) | الغلاف المقيّد لمفتاح النشر: `release` و`rollback` و`status`. يُثبَّت على المضيف يدوياً | IMPLEMENTED. ✅ تعديله يتطلب إعادة تثبيت يدوية |
| `deploy/kong.yml` (362) | توجيه الـgateway، وكتلة `auth-v1-closed` | IMPLEMENTED |
| `deploy/caddy/` (6 ملفات، `guard.sh` 183 سطراً) | قسم مواقعنا داخل Caddyfile الخاص بـridy، وحارس يعيده بعد كل إصدار من ridy | IMPLEMENTED |
| `deploy/export-service/` (26 ملفاً) | خدمة Python/openpyxl (القسم 4.4) | IMPLEMENTED |
| `deploy/SCHEMA_EPOCH` | القيمة **3** | IMPLEMENTED |
| `deploy/init-db/roles.sql` | أدوار قاعدة البيانات. كلمة المرور من env عبر `\set` في psql، ولا قيمة مكتوبة في الملف ✅ | IMPLEMENTED |
| `otp-housekeeping.sh` (76)، `backup-ya-mobility.sh` (41)، `rotate-secrets.sh` (84)، `set-resend.sh`، `set-staging-mail-relay.sh`، `set-staging-password.sh`، `set-mailpit-password.sh`، `osrm-build-data.sh` | سكربتات مضيف تُثبَّت أو تُشغَّل يدوياً | IMPLEMENTED (host-only) |
| `nginx-spa.conf` و`osrm-gateway.conf` و`geocoder-gateway.conf` | إعدادات nginx | IMPLEMENTED |
| `deploy/migrate-storage.py` | ترحيل الملفات من مشروع Supabase المستضاف لمرة واحدة (10.09.2026) | **LEGACY**: أداة لمرة واحدة |
| `deploy/ridy-caddy-snippet.Caddyfile` | المقطع الأقدم الذي حلّ محله `deploy/caddy/` والحارس. لا يذكره إلا `Docs/migration` و`HANDOFF.md` 🔎 | **LEGACY/DEPRECATED** |
| `deploy/backup-ridy.sh` | نسخة احتياطية لـridy قبل أول نشر، لمرة واحدة 🔎 | **LEGACY** |

### 6.2 `tests/` (113 ملفاً)

| المجلد | المحتوى ✅ | من يشغّله |
|---|---|---|
| `tests/rls/` | **85 ملف SQL، و66,774 سطراً**: `assertions.sql` و`matrix.sql` و`tenant-state.sql` و`permission-coverage.sql`، وملف لكل شريحة | `scripts/rls-test.mjs` محلياً على الـVPS، ووظيفة `rls-kit` في CI (`pr-checks.yml:712-743`) عند تغيّر ملفات قاعدة البيانات فقط |
| `tests/deploy/` (18 ملفاً) | 10 ملفات `.test.ts` تقرأ `deploy.sh` و`docker-compose.yml`، وstubs، وملفات e2e `.mjs` للـgateways، و`placement-fixture.sql` | vitest، عبر `vitest.config.ts` (`tests/deploy/**/*.test.ts`) ووظائف CI الخاصة |
| `tests/fixtures/` (4 ملفات) | `schema.sql` (dump الإنتاج بـ`--schema-only`)، و`storage-shim.sql`، و`owner-simulation.sql`، و`seed-partner-demo.sql` | RLS kit |
| `tests/staging/` (2 ملفان) | `cash-ledger-parity.sql` و`geocode-placement.sql` | يدوياً، للقراءة فقط على staging |
| `tests/support/` (2 ملفان) | شيمات `date-fns` لـvitest | `vitest.config.ts` |
| `tests/tools/` (2 ملفان) | `plan-cache-repro.sql` و`module-gate-cost.sql` | أداة مستقلة، خارج أي بوابة عمداً |

### 6.3 `e2e/` (35 ملفاً)

- حزمة npm منفصلة، Playwright مع Chrome المثبّت: 20 spec و6 ملفات `lib`.
- ✅ الإعداد يرفض أي مضيف غير `app.elprofessor.eu` (`e2e/playwright.config.ts:30-32`).
- ✅ **لا يشغّله أي workflow.** لا ذكر لـplaywright أو e2e في `.github/`، فهو يدوي بالكامل (الجزء 18).

### 6.4 `scripts/` (35 ملفاً)

| الفئة | الملفات ✅ | الحالة |
|---|---|---|
| بوابة البناء | `typecheck-ratchet.mjs`، `style-ratchet.mjs` و`style-ratchet-core.mjs`، `build-email-templates.mjs`، `rls-test.mjs` | IMPLEMENTED |
| i18n | `i18n-merge.mjs` (مع اختبار) | IMPLEMENTED |
| تقارير وتدقيق لمرة واحدة | `audit-round3-*.mts`، `audit-round4-*`، `fleetbook-*`، `round8*.mts`، `routeAudit.mts`، `routeLegs.mts`، `reportFixture.ts`، `inspect-exports.mjs` | EXPERIMENTAL / أدوات تدقيق |
| SQL يدوي | `active-company-parity.sql`، `seed-demo-company*.sql`، `demo-remove-e2e-income.sql`، `reports/subscription-conflicts.sql` (586 سطراً، تقرير U0 لمرة واحدة) | 🔎 أغلبها LEGACY بعد انتهاء مهمته |
| بيانات تجريبية | `scripts/demo/december-2026.mjs`، Fahrtenbuch اصطناعي لشركة العرض على staging | EXPERIMENTAL |
| `schema-diff.mjs` | مقارنة المخطط | ✅ **ترويسته قديمة:** `scripts/schema-diff.mjs:1-3` تقول إن الجداول الأربعة «never CREATEd»، والـbaseline أنشأها منذ 10.09 |

### 6.5 `design-harness/` (92 ملفاً، نحو 15,113 سطراً)

- **الغرض:** يرسم شاشات الإنتاج على بيانات مخترعة، بـVite مستقل يبدّل `supabase` والـhooks عند الحل.
- **عائلات الملفات ✅:** `shots-*` (18)، و`identity-*` (14، براهين «الشكل فقط»)، و`flows-*` (7)، و`fixtures-*` (3)، وتوابع `capture` و`exports` و`prove`. ولـbatch4 harness خاص به.
- **التشغيل:** يدوي عبر سكربتات `harness:*` في `package.json:19-26`. لا يشغّله CI.
- 🔎 مستخدم حتى آخر تعديل في 03.12.2026، لكنه خارج كل بوابة.

### 6.6 `Docs/` (1,512 ملفاً متتبَّعاً)

- `Docs/design/` (1,478 ملفاً، **نحو 105 MB** بحسب `du`): لقطات الشاشات، 1,471 صورة في `Docs/` كله، وخطط التصميم.
- `Docs/audit/` (20): FINDINGS، وخطة المعالجة، وتدقيقات Excel والمراجعات.
- `Docs/migration/` (6)، و`Docs/reports/` (2)، و`TECHNICAL_REFERENCE.md`، و`RLS_FIX_EXPLANATION.md`، و`operating-rules.md`، وملف متطلبات، وملف تكامل.
- ✅ ملفات `EL_PROFESSOR_TECHNICAL_HANDOFF_PART_*.md` الحالية **غير متتبَّعة**، فهي مخرجات هذا التدقيق.
- ✅ `Docs/TECHNICAL_REFERENCE.md` موسوم في CLAUDE.md بأنه قديم جزئياً.

### 6.7 `public/` و`.github/`

**`public/` (15 ملفاً):**

- `brand/` (11) للأيقونات وصورة المشاركة، و`email-templates/logo.png`.
- ✅ **`public/Logo_white.svg` و`public/professor_logo_white.svg` لا يذكرهما أي ملف في المستودع.** بحثتُ بلا حساسية لحالة الأحرف في `src` و`index.html` و`scripts` و`deploy` و`supabase` و`design-harness` و`e2e`. آخر تعديل لهما commit الأساس `2026-09-08`. 🔎 LEGACY. ❓ قد يشير إليهما رابط خارجي.
- ✅ **`public/.htaccess`** قواعد Apache `mod_rewrite` من commit الأساس. الإنتاج يخدم الحزمة بـnginx (`deploy/nginx-spa.conf`). 🔎 LEGACY لا أثر له.

**`.github/` (4 ملفات):**

- `workflows/pr-checks.yml` (743 سطراً) فيه الوظائف `build-and-test` (`:31`)، و`export-service` (`:59`)، و`osrm` (`:95`)، و`geocoder` (`:292`)، و`osrm-gateway` (`:488`)، و`rls-kit` (`:712`).
- `workflows/deploy.yml` (189) فيه `push` و`verify-main` و`deploy-staging` و`deploy-production`.
- `workflows/rollback.yml` (55).
- `actions/host/action.yml`.

## 7. أدوات البناء والاختبار ونقاط الدخول

### 7.1 بوابة البناء (`package.json:8`)

```text
npm run build = typecheck-ratchet.mjs → style-ratchet.mjs → vitest run → vite build → build-email-templates.mjs
```

| الأداة | ما تفعله ✅ | ملاحظات |
|---|---|---|
| **Typecheck ratchet** (`scripts/typecheck-ratchet.mjs:42`) | يشغّل `tsc --noEmit -p tsconfig.app.json` ويقارن عدد الأخطاء بـ`typecheck-baseline.json` | **`maxErrors` = 156** (الرقم الأصلي في CLAUDE.md 376). يفشل البناء إن زاد العدد أو نقص. ✅ `tsconfig.app.json:23` يشمل `src` فقط، فلا تفحص `tsc` الدوال (Deno) ولا `scripts/` ولا `tests/deploy/` ولا `design-harness/`. وبحسب `tsconfig.node.json:21` يُفحص `vite.config.ts` وحده |
| **Style ratchet** (`scripts/style-ratchet.mjs` و`style-ratchet-core.mjs`) | يعدّ لكل ملف الأنماط inline والألوان المكتوبة صراحةً، ويقارنها بـ`style-baseline.json` | **13 ملفاً في القائمة**: الوثائق (`GehaltsquittungDocument`، `MietwagenauftragModal`، `TrinkgeldQuittungModal`، `DriverSalarySummaryCard`، `AbrechnungPage`، `StundennachweisPage`)، و`HistoricalWorkingHoursWizard`، و`EnvironmentBanner`، و`GoogleButton`، و`RoleModal`، و`settingsEditorKit`، و`OverviewPage`، و`SettingsPage` |
| **vitest** (`vitest.config.ts`) | `TZ=Europe/Berlin`، والبيئة `node` (لا jsdom)، وشيمات `date-fns` | يشمل 4 أنماط: `src/**/*.test.ts`، و`supabase/functions/_shared/**/*.test.ts`، و`tests/deploy/**/*.test.ts`، و`scripts/**/*.test.ts` |
| **vite** (`vite.config.ts`) | مكوّن React الإضافي، و`define __DESIGN_PREVIEW__`، و`optimizeDeps` | ✅ لا `manualChunks`، والـ`lazy()` الوحيد في `src/App.tsx:94` للـdesign preview. 🔎 الحزمة كلها في chunk رئيسي واحد مع استيرادات ديناميكية قليلة (القسم 3.2) |
| **ESLint** (`eslint.config.js`) | قواعد typescript-eslint الموصى بها مع react-hooks، ويتجاهل `dist` و`e2e` | ✅ **لا تشغّله أي بوابة.** السكربت `lint` في `package.json:14` موجود، لكنه ليس في `build` ولا في أي workflow |
| **RLS kit** (`npm run test:rls`، `scripts/rls-test.mjs`) | قاعدة مؤقتة في حاوية `supabase/postgres` | خارج `npm run build`. في CI يعمل فقط حين تتغير ملفات قاعدة البيانات (`pr-checks.yml:712-743`) |

### 7.2 الاختبارات بالأرقام ✅

**411 ملف اختبار** `*.test.ts|tsx|mts`:

| المكان | العدد |
|---|---|
| `src/utils` | 209 |
| `src/lib` | 70 |
| `src/components` | 40 |
| `supabase/functions/_shared` | 33 |
| `src/pages` | 22 |
| `tests/deploy` | 10 |
| `src/i18n` | 6 |
| `src/contexts` | 5 |
| `scripts` | 4 أو أكثر |
| `src/hooks` | 2 |
| `src/design-preview` | 2 |

- منها **4 ملفات golden** (`*.golden.test.ts`).
- إجمالي أسطر اختبارات `src/` **72,067** مقابل **194,435** سطر إنتاج في 546 ملف `.ts|.tsx`.
- عوالم الاختبار الأخرى: 85 ملف RLS بـSQL، و8 ملفات pytest لخدمة Excel، و20 spec لـPlaywright (يدوية)، وبراهين الـharness (يدوية).

### 7.3 CI

| الوظيفة | ما تشغّله ✅ | الثغرات |
|---|---|---|
| `build-and-test` (`pr-checks.yml:31-52`) | `npm ci` ثم `npm run build`، ثم فحص الحزمة بحثاً عن `service_role` و`data-design-preview` | لا ESLint |
| `export-service` (`:59`) | pytest، وبناء الصورة | — |
| `osrm` (`:95`) و`geocoder` (`:292`) و`osrm-gateway` (`:488`) | تعمل حين يمس التغيير مجالها | ✅ **`deno check` لدالتين فقط** (`travel-route` في `:271-282` و`geocode-address` في `:460-471`)، مع `continue-on-error: true`. فلا يفحص CI أنواع بقية الدوال الست عشرة |
| `rls-kit` (`:712-743`) | الـkit كاملاً | حين تتغير ملفات DB فقط |
| `deploy.yml` (189) و`rollback.yml` (55) | `verify-main`، و`deploy-staging` عند كل push إلى `staging`، و`deploy-production` يدوياً | e2e ليس جزءاً من أي خطوة |

✅ **`.env.production` ملف متتبَّع في git** (`git ls-files`)، ولم أفتحه التزاماً بالقواعد. يقول `pr-checks.yml:10-11` و`deploy.yml:49` إن بناء الفحص يستخدمه عمداً، وإن الإنتاج يعيد البناء بقيم البيئة. 🔎 المتوقع أنه يحمل قيم `VITE_*` العامة بطبيعتها فقط، أي التي تُشحن داخل الحزمة. ❓ لم يُتحقق من محتواه.

### 7.4 نقاط الدخول

| نقطة الدخول | الملف ✅ |
|---|---|
| الواجهة | `index.html` ← `src/main.tsx` ← `src/App.tsx` |
| الـdesign preview | `src/design-preview/DesignPreviewApp` (lazy، خارج الإنتاج) |
| الـharness | `design-harness/vite.config.ts` و`design-harness/batch4/vite.config.ts` |
| الدوال | `supabase/functions/main/index.ts` (الموجّه) ثم `<fn>/index.ts` |
| خدمة Excel | `deploy/export-service/export_service/main.py` |
| الإصدار | `deploy/deploy.sh` عبر `deploy/ci-release.sh` |
| e2e | `e2e/playwright.config.ts` |
| RLS kit | `scripts/rls-test.mjs` |

### 7.5 التبعيات (`package.json`) ✅

- `@types/node` و`dotenv` في `dependencies` (`package.json:39,43`) بدل `devDependencies`. ✅ `dotenv` لا يستورده أي ملف في المستودع (`git grep` على `from 'dotenv'` و`require('dotenv')` و`dotenv/config` بلا نتيجة)، فهو تبعية غير مستخدمة. 🔎 أثرهما على الحزمة صفر، لكنه خلط تصنيفي.
- `react-is` ^19.2.5 (`:50`) بجانب React ^18.3.1 (`:48`). ✅ هو peer dependency لـrecharts، ويقبل `^16.8.0 || ^17.0.0 || ^18.0.0 || ^19.0.0` بحسب `package-lock.json`، فالإصدار 19 مسموح. 🔎 مع ذلك فهو لا يطابق الإصدار الرئيسي لـReact.
- `xlsx` من tarball على `cdn.sheetjs.com` (`:55`)، لا من npm. الـlockfile يثبّته، لكن `npm ci` يعتمد على توفر ذلك المضيف.
- `exceljs` مثبّت بإصدار دقيق `4.4.0` (`:44`).
- `tesseract.js` ^7 يستخدمه `src/utils/receiptOcr.ts` (92 سطراً) وحده.
- `@fontsource/barlow` (`:29`): ✅ الخط الأساسي في `tailwind.config.js:22-27` هو Geist، ويُبقي `src/index.css:1-6` على Barlow لبطاقة المشاركة فقط. فقول CLAUDE.md «The font is Barlow» قديم (القسم 11).

## 8. أعداد الملفات والأسطر حسب المجال، وأكبر الملفات

| المجال | الملفات المتتبَّعة | أسطر الملفات النصية ✅ |
|---|---|---|
| `src/` | 914 | 267,800، منها 194,435 إنتاجاً في 546 ملف `.ts|.tsx` و72,067 اختبارات |
| `supabase/` | 399 | 122,719: الـmigrations 96,130، والدوال 17,558 إنتاجاً و9,007 اختبارات |
| `tests/` | 113 | 81,344، منها `tests/rls` 66,774 و`schema.sql` 7,999 |
| جذر المستودع | 25 | 18,270، أغلبها `package-lock.json` وCLAUDE.md وHANDOFF وPROGRESS |
| `Docs/` | 1,512 | 16,318 سطر نص. ✅ 1,471 صورة لا تُعدّ أسطرها |
| `design-harness/` | 92 | 15,113 |
| `scripts/` | 35 | 7,982 |
| `deploy/` | 53 | 7,004. ✅ ثلاث fixtures JSON من سطر واحد ضخم: `month_closing.json` 459,719 بايت، و`operational_report.json` 678,489، و`simulation_report.json` 126,176 |
| `e2e/` | 35 | 4,273 |
| `.github/` | 4 | 1,081 |
| `public/` | 15 | ملفات ثنائية في معظمها |

**أكبر ملفات الكود، دون الاختبارات ✅:**

| # | الملف | الأسطر |
|---|---|---|
| 1 | `src/components/HistoricalWorkingHoursWizard.tsx` | **8,777** |
| 2 | `tests/fixtures/schema.sql` | 7,999 |
| 3 | `src/i18n/de.ts` / `en.ts` / `ar.ts` | 7,839 / 7,765 / 7,430 |
| 4 | `tests/rls/matrix.sql` | 4,689 |
| 5 | `src/components/MonatsplanungStundennachweisPreview.tsx` | 4,069 |
| 6 | `src/pages/StundennachweisPage.tsx` | 3,930 |
| 7 | `src/components/MonatsplanungAssignmentPreview.tsx` | 3,565 |
| 8 | `src/utils/historicalWorkingHoursCleanEngine.ts` | 2,834 |
| 9 | `src/utils/monatsplanungPhase3.ts` | 2,438 |
| 10 | `tests/rls/subscriptions.sql` | 2,433 |
| 11 | `src/components/HistoricalReconciliationWizard.tsx` | 2,348 |
| 12 | `tests/rls/vehicle-day-plans.sql` | 2,277 |
| 13 | `src/pages/MonthlyPlanPage.tsx` | 2,229 |
| 14 | `supabase/migrations/20261023120000_driver_month_assignments.sql` | 2,015 |
| 15 | `src/pages/AbrechnungPage.tsx` | 1,807 |
| 16 | `src/pages/CompaniesPage.tsx` | 1,664 |

🔎 **أرقام CLAUDE.md للملفات الكبيرة ما زالت صحيحة تقريباً:**

| الملف | CLAUDE.md | الفعلي |
|---|---|---|
| `HistoricalWorkingHoursWizard.tsx` | 8.8k | 8,777 |
| `StundennachweisPage.tsx` | 3.9k | 3,930 |
| `MonatsplanungStundennachweisPreview.tsx` | 4.1k | 4,069 |
| `historicalWorkingHoursCleanEngine.ts` | 2.8k | 2,834 |

## 9. الملفات المتشابهة، والمحركات المتنافسة على العمل نفسه

### 9.1 بناء «الكتل» من الرحلات: خمس طرق

| المحرك | الملف:السطر ✅ | قاعدة الفصل بين الكتل | يكتب ماذا؟ |
|---|---|---|---|
| التخطيط القياسي القديم | `src/utils/monatsplanungPhase1.ts:8` | `VEHICLE_BLOCK_GAP_MINUTES = 60` ثابت، والحد الأقصى الافتراضي للكتلة 270 دقيقة (`:9`) | `fahrtenbuch_trips` عبر `apply_monthly_planning_run` |
| Brutto-Gehälter | `src/utils/shiftBlockEngine.ts:31` | `BLOCK_SEPARATOR_GAP_MINUTES = 90` | الـStundennachweis، ثم الـPDF |
| Arbeitsstunden (clean engine) | `src/utils/historicalWorkingHoursCleanEngine.ts:536-551` | 60 افتراضياً، وقابل للضبط بالخيارات | الـXLSX المُرقَّع والـPDF |
| الخطة الشهرية الجديدة | `src/utils/monthlyPlan/blocks.ts:373` (`buildBlocks`) | `switchMinutes` من المستخدم (`src/pages/MonthlyPlanPage.tsx:673,807-830`)، وحدّا مدة الكتلة 90/360 كافتراضين (`:57`, `:65`) | جداول `monthly_plan*` عبر `monthly_plan_save` |
| تحليل الرحلات (Fahrtenanalyse) | `src/utils/tripAnalysis/blocks.ts:38` (**يحمل الاسم نفسه `buildBlocks`**) | `blockGapMinutes` من `trip_analysis_settings.block_gap_minutes` (`src/lib/tripAnalysisView.ts:39,76`)، بلا افتراض منتج | لا يكتب شيئاً، تقارير فقط |

✅ CLAUDE.md يذكر خلافاً واحداً، 60 مقابل 90، بين `monatsplanungPhase1` و`shiftBlockEngine`. الواقع خمس طرق، وثلاث منها تتلقى الفجوة من المستخدم أو الإعدادات.

🔎 الشهر نفسه ينتج كتلاً مختلفة بحسب الشاشة التي عالجته. هذا مقبول إن كانت كل شاشة تخدم غرضاً مستقلاً، ولكنه يعني أن أي «كتلة» في الوثائق ليست مفهوماً واحداً.

ثوابت «فجوة تبديل المركبة» المتوازية ✅:

- `MIN_` و`DEFAULT_VEHICLE_SWITCH_BUFFER_MINUTES = 30` في `src/utils/monatsplanungPhase3.ts:14-15`.
- `DEFAULT_CAR_SWITCH_GAP_MINUTES = 30` في `src/components/FinalizePlanningModal.tsx:53`.
- `INHABER_MIN_GAP_MS` (30 دقيقة) في `src/components/HistoricalWorkingHoursWizard.tsx:1778`.

القيم متطابقة اليوم، لكنها ثلاثة تعريفات منفصلة.

### 9.2 مساران كاملان للتخطيط الشهري يعملان معاً

| | المسار القديم | المسار الجديد |
|---|---|---|
| المسار | `/company-planner` (`CompanyPlannerPage`) | `/monatsplan?art=standard` (`MonthlyPlanEntryPage` ثم `MonthlyPlanPage`) |
| المحرك | Phase 1/3/4 مع RepairPass | `src/utils/monthlyPlan/*` |
| الحفظ | `apply_monthly_planning_run` و`replace_monthly_planning_run`، تكتب على الرحلات | `monthly_plan_save` و`monthly_plan_confirm` (`src/utils/monthlyPlanPersistence.ts:228,263`) |
| المستندات | `MonatsplanungStundennachweisPreview` و`FinalizePlanningModal` و`monatsplanungXlsxExport` | `monthlyPlanDocumentBuilders` و`monthlyPlanStundennachweis` و`monthlyPlanFahrtenbuchExport` |
| الحالة | IMPLEMENTED، وما زال مسجَّلاً في `App.tsx` | IMPLEMENTED (أحدث، من 04.10.2026) |

- ✅ المساران يتشاركان `monatsplanungPhase3.ts`، فالمسار الجديد يستورد منه أنواعاً ومنطق ملاحظات.
- 🔎 CLAUDE.md يصف «The planning pipeline (the core of the product)» بالمسار القديم وحده، ويذكر `/monatsplan` في قسم منفصل. لا يقول أي النصين هو المعتمد للإنتاج ولا هل سيُستبدل القديم ❓. هذا قرار للمالك، والتوثيق هنا دون أي اقتراح بالحذف.

### 9.3 جداول العطل الرسمية: أربع تطبيقات

| التطبيق | الملف:السطر ✅ | Ostersonntag | Bundesland | المستهلكون |
|---|---|---|---|---|
| مشترك 1 | `src/utils/germanHolidays.ts:88` (`getHolidaysForYear`) و`:158` (`isPublicHoliday`) | لا، إلا في BB | نعم | `MonatsplanungStundennachweisPreview` (`:31`، `:640`) و`shiftRecommendationScreens.ts:126` |
| مشترك 2 | `src/utils/historicalWorkingHoursCleanEngine.ts:69` (`getGermanNationalHolidays`) | **نعم، وطنياً** (`:98-105`) | لا | الـwizard، و`monthlyPlanPayrollSummary.ts:232`، و`monthlyPlanStundennachweis.ts:482` |
| نسخة خاصة | `src/components/HistoricalReconciliationWizard.tsx:176,189` | لا | لا، تسع عطل وطنية ثابتة | المعالج نفسه |
| نسخة خاصة | `src/pages/StundennachweisPage.tsx:122,141` (Ostersonntag لـBB في `:176`) | لا، إلا في BB | نعم | الصفحة نفسها. 🔎 النص مختلف عن `germanHolidays.ts` (diff بطول 148 سطراً) |

**النتيجة ✅:**

- CLAUDE.md يتحدث عن «Two holiday tables still disagree». الواقع أربعة تطبيقات.
- مستندات **الخطة الشهرية الجديدة** (`monthlyPlanStundennachweis` و`monthlyPlanPayrollSummary`) تقرأ الجدول الذي يعدّ Ostersonntag عطلة وطنية.
- مستندات **المسار القديم** (`MonatsplanungStundennachweisPreview`) تقرأ الجدول الآخر.
- لذلك يُصنَّف يوم أحد الفصح بشكل مختلف بين المسارين. 🔎 الأثر المالي في الجزء الخاص بالرواتب. الكود هنا يثبت الاختلاف فقط.

### 9.4 بُناة Stundennachweis

| | الباني ✅ |
|---|---|
| 1 | `src/pages/StundennachweisPage.tsx`: يولّد الصفوف يدوياً (`generatePlan` في `:733` و`generatePlanFromTotals` في `:1155`) |
| 2 | `src/components/MonatsplanungStundennachweisPreview.tsx`: المسار القديم، مع منطق أقساط مضمَّن في المكوّن بحسب CLAUDE.md |
| 3 | `src/utils/monthlyPlanStundennachweis.ts`: الخطة الجديدة |
| 4 | `src/utils/historicalWorkingHoursStundennachweisPreview.ts` (275 سطراً، آخر تعديل 08.09) مع الـwizard |
| 5 | `HistoricalReconciliationWizard` بمساره الخاص عبر `shiftBlockEngine` |

الخمسة تكتب PDF عبر `stundennachweisPdfExport.ts`.

### 9.5 بُناة Fahrtenbuch XLSX

| | الباني ✅ |
|---|---|
| 1 | `fahrtenbuchExport.ts`: الرحلات المستوردة |
| 2 | `monthlyPlanFahrtenbuchExport.ts`: الخطة الجديدة |
| 3 | `historicalWorkingHoursFahrtenbuchExport.ts`: ترقيع ZIP يدوي |
| 4 | `monatsplanungXlsxExport.ts`: الـrun المطبَّق |
| 5 | `simulatedRides/monthWorkbook.ts`: الشهر المحاكى `SIMULIERT`، عبر خدمة Excel |

### 9.6 كتّاب Excel، وطرق PDF، وOCR

- **Excel:** أربعة كتّاب: SheetJS، وExcelJS، وopenpyxl، والمُرقِّع اليدوي (القسم 4.4).
- **PDF:** نمطان: jsPDF النصي، وhtml2canvas مع jsPDF (القسم 4.3).
- **OCR:** تطبيقان:
  - Tesseract الحي في `src/utils/receiptOcr.ts`. تحليل النص في `src/utils/receiptTextParse.ts`، ويعيد `receiptOcr.ts` تصدير دواله.
  - دالة `extract-receipt` الميتة.

### 9.7 أسماء مُصدَّرة متطابقة بتعريفات مختلفة

بحثتُ في `exports` لكل ملف إنتاج. وجدتُ **159 اسماً** مُصدَّراً من أكثر من ملف، أغلبها إعادة تصدير من `index.ts`. استبعدتُ إعادات التصدير، فبقيت **تعريفات مستقلة تحمل الاسم نفسه** ✅:

| الاسم | التعريفان | الاختلاف |
|---|---|---|
| `parseFullDatetimeMs` | `src/utils/historicalWorkingHoursCleanEngine.ts:285` يعيد `number` و**0 عند الفشل**. `src/utils/planningQualityChecks.ts:113` يعيد `number \| null` | ✅ **تعاقدان متعاكسان باسم واحد.** يذكر CLAUDE.md هذا الاسم تحديداً بين التكرارات التي «are gone»، ويقول «no exported name is defined twice any more». الادعاء خاطئ. `planningQualityChecks.ts` (آخر تعديل 08.09) يستورده `FinalizePlanningModal` و`MonatsplanungAssignmentPreview` و`MonatsplanungStundennachweisPreview` و`CompanyPlannerPage` و`tripAnalysis/{adapter,text}` |
| `toCents` | `src/utils/money.ts:16` يرمي `RangeError`، و`src/utils/simulatedRides/figures.ts:16` يعيد `null` لكسر السنت | 🔎 مقصود: نسخة المحاكي «لا تقرّب أبداً»، لكن الاسم واحد |
| `buildBlocks` | `monthlyPlan/blocks.ts:373` و`tripAnalysis/blocks.ts:38` | تواقيع مختلفة كلياً |
| `addDays` و`daysInMonth` | `shiftRecommendation/timeline.ts:29,42` مقابل `simulatedRides/figures.ts:10` و`simulatedRides/time.ts:66` | أدوات تاريخ مكررة |
| `monthKey` و`germanDate` و`parseGermanDate` | `fixedCostMonths.ts:30` و`shiftRecommendationScreens.ts:52,474` و`salaryCashReceiptDocument.ts:156` و`lib/platformSettings.ts:761` و`utils/cashEntry.ts:32` | تنسيق وتحليل تواريخ مكرر |
| `toSavePayload` | `monthlyPlanPersistence.ts:142` و`vehicleDayPlanPersistence.ts:195` | خطتان مختلفتان |
| `unlinkedDrivers` و`saveRefusalMessage` | `lib/platformHome.ts:144` و`lib/tripAnalysisView.ts:325`، ثم `lib/companyRoles.ts:223` و`lib/platformPlansClient.ts:206` | أغراض مختلفة باسم واحد |

💡 لا يُقترح هنا أي دمج أو حذف. الغرض أن يعرف من يعدّل أحد هذه الأسماء أن البحث بالاسم وحده سيُرجع تعريفين بمعنيين مختلفين.

## 10. الكود الميت والقديم وغير المستخدم

> كل ما يلي للتوثيق فقط. **لا يُقترح حذف أي ملف.** بعض هذه الوحدات محفوظ عمداً لاختبار أو لاحتمال rollback أو لشريحة قادمة.

### 10.1 ملفات إنتاج لا يصلها `src/main.tsx`

مشيتُ الاستيرادات الثابتة والديناميكية من `src/main.tsx`. الملفات التالية لا يصلها المسار، ويستوردها اختبار فقط ✅:

| الملف | الأسطر | آخر تعديل | ما هو | الحالة |
|---|---|---|---|---|
| `src/utils/conflictReviewRecord.ts` | 333 | 24.10.2026 | تسجيل مراجعة تعارض في `public.conflict_reviews` (migration `20261023200000`). ترويسته تصرّح بأنه الجانب الكاتب، كما هو `vehicleDayPlanPersistence` | **PARTIALLY IMPLEMENTED**: الجدول والعميل موجودان، والشاشة لا تستدعيه |
| `src/utils/monthlyRevenueShare.ts` | 126 | 27.10.2026 | «الجانب المنتجي» لحصة الإيراد الشهرية | 🔎 **DEPRECATED بالفعل**: الحصة القديمة على الأجرة المحاكاة أُلغيت في 29.11 بحسب CLAUDE.md |
| `src/utils/planPriceInput.ts` | 83 | 04.10.2026 | قراءة سعر شهري بالألمانية لنافذة إدارة الخطط | 🔎 LEGACY: شاشة الخطط الحالية لا تستورده ❓ |
| `src/utils/vehicleDayPlanPersistence.ts` | 570 | 22.10.2026 | حفظ خطة الورديات (`vehicle_day_plan_save`/`_confirm`) | **PARTIALLY IMPLEMENTED**: CLAUDE.md نفسه يقول «No screen calls the client yet» |
| `src/components/income/uberHistoryFixtures.ts` | 34 | 01.12.2026 | تقرير مخترع لاختبارَي `UberHistoryApprovalCard.test.ts` و`uberHistoryApproval.test.ts` | ليس ميتاً: أداة اختبار مكانها `src/components/` بدل `src/test-utils/` |

✅ لذلك فإن قول CLAUDE.md «every file under `src/` is reachable from `src/main.tsx`» **غير صحيح اليوم**. فيه أربعة ملفات إنتاج لا يصلها المسار، وأداة اختبار في مجلد الإنتاج.

### 10.2 صادرات لا يذكرها أحد غير تعريفها

عددتُ ظهور كل اسم مُصدَّر في `src/` و`supabase/functions` و`scripts` و`design-harness` و`tests` كتوكن. استبعدتُ ملفات `index.ts`. النتيجة **33 صادراً** لا يظهر اسمها إلا مرة واحدة، أي في التعريف نفسه ✅. (عدّ سابق بطريقة أخرى أعطى 31.)

| الملف | الصادرات |
|---|---|
| `src/utils/shiftBlockEngine.ts` | **8 دوال**: `buildCoverageSummary`، `checkRidesOutsidePreferredWindow`، `compressSchichtenByDate`، `detectAndSplitLongShifts`، `detectOverlaps`، `detectTransferWarnings`، `insertPflichtnotiz`، `summarizeTransferWarnings`، والنوع `GenerationSettings` |
| `src/components/HistoricalWorkingHoursWizard.tsx:6716` | `buildVehicleMonthBoundarySummaryFromSnapshot` |
| `src/utils/historicalRowLevelEngine.ts:1202` | `toCompatOverlapResult` |
| `src/utils/monatsplanungPhase1.ts` | `MAX_VEHICLE_BLOCK_DURATION_MINUTES` |
| `src/utils/fahrtenbuchExport.ts` | `validateExportDriverNotes` |
| `src/utils/monthlyPlanStundennachweis.ts` | `downloadAllPlanStundennachweise` |
| `src/utils/stundennachweisArchiveExport.ts` | `exportArchiveMonthToExcel` |
| `src/utils/invoiceDueDate.ts` | `invoiceDueDate` |
| `src/lib/platformBillingClient.ts` | `fetchInvoicedCompanyIds` |
| `src/lib/sendDocumentClient.ts` | `blobToBase64` |
| `src/i18n/engineMessage.ts` | `engineMessageText` |
| `src/utils/simulatedRides/*` | `approachSeconds`، `runsAreSimulated`، `useImportSimulated`، `realVehicleWindows`، `ROUTE_STATUSES`، `studyModeFromRow` |
| أنواع | `DriverSort`، `UserSort`، `VehicleSort` (`lib/platformReadModels.ts`)، و`CarDriverAssignment` (`types/car.ts`)، و`CashTransaction` و`CashTransactionFormData` (`types/receipt.ts`)، و`PeriodComparison`، و`ConflictReviewStatus` |

✅ وفوق هذه القائمة، `exportSalariesToExcel` (`src/utils/excelExport.ts:70`) لا يستدعيه أي ملف إنتاج، ولا يذكره إلا `excelExportCore.test.ts`.

✅ المكوّن الوحيد الذي يُصدَّر ولا يُرسم أبداً كوسم JSX هو `SelectGroup` (`src/components/ui/Select.tsx:10`).

🔎 أهمية هذا للقارئ: CLAUDE.md يحذّر من «A component inside a live file is the case to look for next time». الـ8 دوال في `shiftBlockEngine` و`buildVehicleMonthBoundarySummaryFromSnapshot` في الـwizard من هذه الحالة بالضبط: كود ميت داخل ملفات حية.

### 10.3 دوال Edge منشورة بلا مستدعٍ

| الدالة | الدليل ✅ | الحالة |
|---|---|---|
| `supabase/functions/extract-receipt` (207) | لا يذكرها `src/` (`git grep`). ما زالت في `FUNCTION_ENV` وفي compose، ويوثّق `deploy/docker-compose.yml:548-551` أنها غير مستخدمة | **LEGACY** وتنفق `ANTHROPIC_API_KEY` لأي حامل token (CLAUDE.md) |
| `supabase/functions/update-income-weeks` (180) | لا مستدعٍ في `src/`، والمرجع نفسه في compose | **LEGACY** |

### 10.4 مسارات قديمة داخل كود حي

| المسار | الدليل ✅ | الحالة |
|---|---|---|
| fallback `localStorage` في `src/hooks/useDatabase.ts:55,100,122-123` | قراءات بديلة عند انقطاع الاتصال لا يكتبها أي شيء | **LEGACY** (CLAUDE.md: «a legacy quirk, not a pattern to extend») |
| كود «الأسابيع» في المحاكي (`simulatedRides/figures.ts`، ومركز مجموعة العناوين، وذيل الـ100 دقيقة) | لا تصله أي شاشة منذ 01.12.2026. يبقى لأن اختبارات `generator.test.ts` تثبّت المولّد | **LEGACY** محفوظ عمداً |
| `uber_pull_candidates` و`uber_pull_claim` و`income_import_uber_system` | لا يستدعيها شيء، وتبقى من أجل rollback (CLAUDE.md) | **DEPRECATED** |
| `platform_company_set_status` | الواجهة لم تعد تستدعيه منذ panel r2، ويبقى لمتصفح rollback | **DEPRECATED** |
| `public.handle_new_user()` | لا trigger يستدعيها (CLAUDE.md). «غير مؤكد ضد قاعدة البيانات الحية» | **LEGACY** |
| `/super-admin/*` و`/admin/login` | تحويلات فقط للإشارات المرجعية القديمة | **DEPRECATED** |

### 10.5 بقايا خارج `src/`

- ✅ `public/.htaccess` وملفّا `public/Logo_white.svg` و`public/professor_logo_white.svg` (القسم 6.7).
- ✅ `deploy/migrate-storage.py` و`deploy/ridy-caddy-snippet.Caddyfile` و`deploy/backup-ridy.sh` (القسم 6.1).
- ✅ `scripts/reports/subscription-conflicts.sql` تقرير U0 لمرة واحدة، وترويسة `scripts/schema-diff.mjs:1-3` قديمة (القسم 6.4).
- ✅ ملفّا migration بالطابع الزمني نفسه `20260916150000`: `_platform_audit_record_allowlist.sql` و`_platform_settings_price_book.sql`. الترتيب بينهما يحدده اسم الملف بعد الطابع، عبر `sort` في `deploy/deploy.sh:916` وفي `scripts/rls-test.mjs:114,126`. 🔎 ليس عطلاً اليوم، لكن migration ثالثاً بالطابع نفسه سيُرتَّب أبجدياً لا زمنياً.

## 11. تعارضات CLAUDE.md مع الكود (الكود هو المرجع)

| # | ما يقوله CLAUDE.md | ما يقوله الكود ✅ |
|---|---|---|
| 1 | «every file under `src/` is reachable from `src/main.tsx`» | أربعة ملفات إنتاج غير مستوردة (القسم 10.1) |
| 2 | «no exported name is defined twice any more»، ويذكر `parseFullDatetimeMs` بين ما «is gone» | `parseFullDatetimeMs` معرَّف مرتين بعقدين مختلفين: `historicalWorkingHoursCleanEngine.ts:285` و`planningQualityChecks.ts:113`. وثمة تعريفات مزدوجة أخرى (القسم 9.7) |
| 3 | «Two holiday tables still disagree» | أربعة تطبيقات للعطل، اثنان منها نسخ خاصة داخل مكوّنات (القسم 9.3) |
| 4 | «Two block-building pipelines still disagree» (60 مقابل 90) | خمس طرق لبناء الكتل (القسم 9.1) |
| 5 | «`companies`, `drivers`, `receipts` and `saved_stundennachweise` … have no `CREATE TABLE` anywhere in the chain» | `supabase/migrations/00000000000000_baseline_schema.sql` (308 أسطر، commit `6366fe2`، 10.09.2026) ينشئ الأربعة، وترويسته في `:1-14` تقول ذلك. 🔎 هل تُقلع قاعدة جديدة من السلسلة وحدها؟ «غير مؤكد ضد قاعدة البيانات الحية»، ولم يُشغَّل شيء |
| 6 | Provider stack: `ThemeProvider → AuthProvider → ToastProvider → AppConfigProvider → App` | `src/main.tsx:16-33` يغلّف الكل بـ`LanguageProvider`، ويضع `ExportPickerProvider` (`:26`) بين `AppConfigProvider` و`App` |
| 7 | «The font is Barlow» | الخط الأساسي Geist (`tailwind.config.js:22-27`)، ويستورد `src/index.css:1-6` الخطين. 🔎 الوصف قديم منذ إعادة تصميم Glass |
| 8 | «`MonthlyPlanEntryPage` reads `?art=`: absent shows two cards, `standard` … and `schichten`» | قيمة ثالثة `simuliert` (`src/pages/MonthlyPlanEntryPage.tsx:13`) تفتح `SimulatedRidesPage` |
| 9 | «all 7117 [keys] since 27.11.2026» | ✅ عددتُ نحو 7,402 مفتاح في `de.ts`. الرقم في CLAUDE.md تاريخي لا خاطئ، لكنه لم يُحدَّث |
| 10 | قسم Excel يذكر SheetJS وExcelJS وopenpyxl | كاتب رابع بترقيع ZIP يدوي في `historicalWorkingHoursFahrtenbuchExport.ts` (القسم 4.4) |
| 11 | `notify-expiries` «reads the four types» للإشعارات | ✅ ترويسة الدالة تقول «Three jobs, one door» (`supabase/functions/notify-expiries/index.ts:20-32`): `uber_pull` و`abrechnung` إضافة إلى TÜV. وتأخذ `PARTNER_SEAL_KEY` (`supabase/functions/main/index.ts:113-115`). الاسم لم يعد يصف المسؤولية |
| 12 | `Docs/TECHNICAL_REFERENCE.md` «predates the self-hosted stack in places» | صحيح، وهو مذكور في CLAUDE.md نفسه. لا تعارض، والتوثيق هنا للتذكير |
| 13 | قسم typecheck ratchet يتحدث عن 376 خطأ | الخط الأساسي الحالي **156** (`typecheck-baseline.json`). 376 هو الرقم التاريخي، والنص يوضح ذلك جزئياً |

## سجل النطاق لهذا الجزء (Scope Ledger)

### الملفات المفحوصة

**الجرد الآلي ✅:** عُدّت كل الملفات المتتبَّعة، وعددها **3,197** ملفاً (`git ls-files`)، وأُحصيت أسطر الملفات النصية منها. وبُني رسم الاستيراد لـ**546** ملف إنتاج `.ts|.tsx` في `src/`، ومعه الصادرات والمستوردون وعدد الاختبارات لكل ملف، واستُخرجت قابلية الوصول من `src/main.tsx`.

**فُتح محتواها مباشرة، كلياً أو جزئياً بـ`sed -n` (نحو 115 ملفاً):**

| الفئة | الملفات |
|---|---|
| الإعداد | `package.json`، `vite.config.ts`، `vitest.config.ts`، `tsconfig.app.json`، `tsconfig.node.json`، `tailwind.config.js`، `eslint.config.js`، `typecheck-baseline.json`، `style-baseline.json`، `index.html`، `src/main.tsx`، `src/App.tsx`، `src/index.css` |
| CI | `.github/workflows/pr-checks.yml`، `deploy.yml`، `rollback.yml`، `.github/actions/host/action.yml` |
| محركات التخطيط | `monatsplanungPhase1/3/4.ts`، `monatsplanungRepairPass.ts`، `MonatsplanungAssignmentPreview.tsx`، `CompanyPlannerPage.tsx`، `FinalizePlanningModal.tsx`، `monthlyPlan/blocks.ts`، `MonthlyPlanPage.tsx`، `MonthlyPlanEntryPage.tsx`، `monthlyPlanPersistence.ts`، `vehicleDayPlanPersistence.ts`، `shiftRecommendation/*` (رؤوس)، `planningQualityChecks.ts` |
| Fahrtenbuch والمحركات التاريخية | `fahrtenbuchImportParser.ts`، `useFahrtenbuch.ts`، `historicalWorkingHoursCleanEngine.ts`، `historicalRowLevelEngine.ts`، `HistoricalWorkingHoursWizard.tsx` (مقاطع)، `shiftBlockEngine.ts`، `HistoricalReconciliationWizard.tsx` (مقاطع)، `StundennachweisPage.tsx` (مقاطع)، `MonatsplanungStundennachweisPreview.tsx` (مقاطع)، `germanHolidays.ts`، `monthlyPlanStundennachweis.ts`، `monthlyPlanPayrollSummary.ts`، `shiftRecommendationScreens.ts`، `tripAnalysis/blocks.ts`، `lib/tripAnalysisView.ts` |
| PDF وExcel | `stundennachweisPdfExport.ts`، `excelExport.ts`، `serviceWorkbookDownload.ts`، `workbookPayload.ts`، `lib/exportService.ts`، `styledWorkbookDownload.ts`، `historicalWorkingHoursFahrtenbuchExport.ts` (مقاطع)، `money.ts`، `simulatedRides/figures.ts`، وملفات `deploy/export-service/export_service/*.py` |
| المصادقة | `AuthContext.tsx`، `SuperAdminContext.tsx`، `PlanContext.tsx`، `planState.ts`، `sessionPolicy.ts`، `sessionWatch.ts`، `adminGate.ts`، `otpClient.ts`، `googleSignIn.ts`، `passkeyClient.ts`، `platformAccess.ts`، `companyScope.ts`، `useCompanyScope.ts`، `writeOutcome.ts`، `lib/supabase.ts`، `useDatabase.ts` |
| غير المستخدمة | `conflictReviewRecord.ts`، `monthlyRevenueShare.ts`، `planPriceInput.ts`، `uberHistoryFixtures.ts` |
| supabase | رؤوس الدوال الـ19 (`*/index.ts`)، و`supabase/functions/main/index.ts`، و`notify-expiries/index.ts`، و`00000000000000_baseline_schema.sql`، ورؤوس أكبر 6 migrations |
| deploy | `deploy.sh` (مقاطع)، `docker-compose.yml` (مقاطع)، `ci-release.sh`، `init-db/roles.sql`، `caddy/guard.sh` (رأس) |
| scripts وe2e وpublic | `schema-diff.mjs`، `rls-test.mjs`، `typecheck-ratchet.mjs`، `demo/december-2026.mjs` (رأس)، `e2e/playwright.config.ts`، `public/.htaccess` |

### الجداول

لم يُفحص أي جدول حي. ما ورد عن الجداول مأخوذ من نص الـmigrations وCLAUDE.md، وهو «غير مؤكد ضد قاعدة البيانات الحية».

### الأعداد

| البند | العدد ✅ |
|---|---|
| ملفات `src/` | 914 (546 ملف إنتاج `.ts|.tsx`) |
| ملفات اختبار vitest | 411 (4 منها golden) |
| ملفات RLS kit | 85 |
| migrations | 305، في 96,130 سطراً |
| دوال Edge | 18، إضافة إلى الموجّه `main` و`_shared` |
| hooks / contexts / types | 14 / 9 / 4 |
| مسارات تخطيط شهري | 2 |
| بُناة كتل | 5 |
| تطبيقات العطل | 4 |
| بُناة Stundennachweis | 5 |
| بُناة Fahrtenbuch XLSX | 5 |
| كتّاب XLSX | 4 |
| أنماط PDF | 2 |
| OCR | 2 (واحد حي) |
| ملفات إنتاج غير مستوردة | 4، إضافة إلى أداة اختبار واحدة |
| صادرات لا يظهر اسمها إلا في تعريفها | 33 |
| ملفات تستدعي `.from(` مباشرة | 77 |

### القضايا

| المعرّف | الأولوية | العنوان | المرجع | الحالة |
|---|---|---|---|---|
| ISSUE 02-01 | P1 | تطبيق الـtransfer حلقة غير ذرّية تستدعي RPC لكل رحلة، وتترك تحويلاً مطبَّقاً جزئياً عند الفشل (معروف) | `src/components/MonatsplanungStundennachweisPreview.tsx:3385` | verified |
| ISSUE 02-02 | P1 | مستندات الخطة الجديدة تقرأ جدول العطل الذي يعدّ Ostersonntag وطنياً، والمسار القديم يقرأ الجدول الآخر، فيُصنَّف اليوم نفسه بطريقتين | `src/utils/historicalWorkingHoursCleanEngine.ts:98-105`، `src/utils/monthlyPlanStundennachweis.ts:482`، `src/components/MonatsplanungStundennachweisPreview.tsx:640` | verified (الأثر المالي inferred) |
| ISSUE 02-03 | P2 | نسختان خاصتان من جداول العطل داخل مكوّنات | `src/components/HistoricalReconciliationWizard.tsx:176`، `src/pages/StundennachweisPage.tsx:122` | verified |
| ISSUE 02-04 | P2 | `parseFullDatetimeMs` معرَّف مرتين بعقدين متعاكسين (0 مقابل null) | `src/utils/planningQualityChecks.ts:113`، `src/utils/historicalWorkingHoursCleanEngine.ts:285` | verified |
| ISSUE 02-05 | P2 | خمس طرق لبناء الكتل بقواعد فجوات مختلفة | `src/utils/monatsplanungPhase1.ts:8`، `src/utils/shiftBlockEngine.ts:31` | verified |
| ISSUE 02-06 | P2 | مساران كاملان للتخطيط الشهري يعملان معاً بلا مرجع موثَّق | `src/pages/CompanyPlannerPage.tsx:100`، `src/pages/MonthlyPlanEntryPage.tsx:13` | verified |
| ISSUE 02-07 | P2 | `stundennachweisPdfExport.ts` (مستند قانوني، 7 مستوردين) بلا اختبار مباشر، ويُستبدل بـmock في الاختبارات | `src/utils/stundennachweisPdfExport.ts:1` | verified |
| ISSUE 02-08 | P2 | `monatsplanungPhase4.ts` و`historicalRowLevelEngine.ts` بلا اختبارات | `src/utils/monatsplanungPhase4.ts:1` | verified |
| ISSUE 02-09 | P2 | `HistoricalWorkingHoursWizard.tsx` من 8,777 سطراً بلا اختبار، وفيه كود ميت | `src/components/HistoricalWorkingHoursWizard.tsx:6716` | verified |
| ISSUE 02-10 | P2 | ESLint لا تشغّله أي بوابة | `package.json:14` | verified |
| ISSUE 02-11 | P2 | `deno check` على دالتين من 18 فقط، ومع `continue-on-error` | `.github/workflows/pr-checks.yml:271-282` | verified |
| ISSUE 02-12 | P2 | e2e (Playwright) لا يعمل في CI | `e2e/playwright.config.ts:30-32` | verified |
| ISSUE 02-13 | P2 | أربع وحدات إنتاج غير مستوردة، منها عميلا كتابة لجداول قائمة | `src/utils/conflictReviewRecord.ts:1`، `src/utils/vehicleDayPlanPersistence.ts:1` | verified |
| ISSUE 02-14 | P2 | `extract-receipt` منشورة بلا مستدعٍ، وتنفق مفتاح API لأي token صالح | `deploy/docker-compose.yml:548-551` | verified |
| ISSUE 02-15 | P2 | الوصول المباشر لـSupabase من 77 ملفاً، بلا طبقة repository | `src/hooks/useDatabase.ts:55` | verified |
| ISSUE 02-16 | P3 | ثماني دوال مُصدَّرة ميتة داخل `shiftBlockEngine.ts` الحي | `src/utils/shiftBlockEngine.ts:375` | verified |
| ISSUE 02-17 | P3 | `update-income-weeks` منشورة بلا مستدعٍ | `deploy/docker-compose.yml:548-551` | verified |
| ISSUE 02-18 | P3 | ملفّا migration بطابع زمني واحد `20260916150000` | `deploy/deploy.sh:916` | verified |
| ISSUE 02-19 | P3 | `.env.production` متتبَّع في git (لم يُفتح) | `.env.production` | verified (المحتوى unverified) |
| ISSUE 02-20 | P3 | `dotenv` تبعية غير مستخدمة، و`@types/node` في `dependencies` | `package.json:39,43` | verified |
| ISSUE 02-21 | P3 | `react-is` 19 بجانب React 18 | `package.json:48,50` | verified |
| ISSUE 02-22 | P3 | `xlsx` من tarball على CDN خارجي | `package.json:55` | verified |
| ISSUE 02-23 | P3 | لا تقسيم للحزمة حسب المسار؛ `lazy()` واحد | `src/App.tsx:94` | verified |
| ISSUE 02-24 | P3 | كاتب XLSX رابع (ترقيع ZIP) غير موثق في CLAUDE.md | `src/utils/historicalWorkingHoursFahrtenbuchExport.ts:1` | verified |
| ISSUE 02-25 | P3 | `exportSalariesToExcel` بلا مستدعٍ إنتاجي | `src/utils/excelExport.ts:70` | verified |
| ISSUE 02-26 | P3 | `.htaccess` لـApache وشعاران غير مرجعيين في `public/` | `public/.htaccess:1` | verified |
| ISSUE 02-27 | P3 | ثلاثة عشر ادعاءً في CLAUDE.md قديمة أو مخالفة للكود (القسم 11) | `CLAUDE.md` | verified |
| ISSUE 02-28 | P3 | fixtures JSON من سطر واحد بحجم نحو 1.26 MB | `deploy/export-service/tests/fixtures/operational_report.json` | verified |
| ISSUE 02-29 | P3 | `Docs/design` بنحو 105 MB من الصور داخل المستودع | `Docs/design/` | verified |
| ISSUE 02-30 | P3 | `notify-expiries` يدير ثلاث مهام لا يصفها اسمه | `supabase/functions/notify-expiries/index.ts:20-32` | verified |
| ISSUE 02-31 | P3 | ترويسة `schema-diff.mjs` تنفي وجود `CREATE TABLE` الذي أضافه الـbaseline | `scripts/schema-diff.mjs:1-3` | verified |
| ISSUE 02-32 | P3 | أداة اختبار داخل مجلد مكوّنات الإنتاج | `src/components/income/uberHistoryFixtures.ts:1` | verified |
| ISSUE 02-33 | P3 | ثلاثة تعريفات منفصلة لفجوة تبديل المركبة (30 دقيقة) | `src/utils/monatsplanungPhase3.ts:14-15`، `src/components/FinalizePlanningModal.tsx:53` | verified |

**المجموع:** 33 قضية (P0: 0، P1: 2، P2: 13، P3: 18).

### ما لم يُفحص

- لم يُشغَّل أي بناء ولا اختبار ولا lint ولا `tsc` ولا RLS kit ولا harness. لا يؤكد شيء هنا أن البوابة خضراء على `2018fe6`.
- لا قاعدة بيانات حية، ولا staging، ولا إنتاج. كل ما يخص المخطط «غير مؤكد ضد قاعدة البيانات الحية».
- لم يُفتح أي ملف `.env*` عدا `.env.example`، ومن غير المفتوح `.env.production` المتتبَّع، ولم تُفتح صور `Docs/design`.
- لم تُقرأ الـmigrations الـ305 كاملة، ولا ملفات RLS الـ85، ولا specs الـe2e العشرون؛ قُرئت رؤوسها وأعدادها فقط.
- المكونات الكبيرة (الـwizard، وStundennachweisPage، والمعاينات) قُرئت على مقاطع، لا كاملة.
- `design-harness/` و`scripts/` الخاصة بالتدقيقات أُحصيت وصُنِّفت، ولم تُراجع منطقياً.
- staging تقدّم بعد `2018fe6` إلى `e93cbfe` (#446) ثم `9ca6e33` (#445، #447). لم تُراجع تغييراتها، والأرقام هنا على `2018fe6`.
