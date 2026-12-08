# الجزء 01 — نظرة عامة شاملة على El-Professor والمعمارية التقنية الكاملة (§1 و§2)

> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخص التنفيذي لهذا الجزء

- **ما هو المنتج:** El-Professor منصة SaaS متعددة المستأجرين لشركات التاكسي وMietwagen في ألمانيا. تحوّل سجل رحلات Uber (Fahrtenbuch) إلى توزيع للسائقين، وإلى Stundennachweise قانونية تطابق أرقام Steuerberater، وتدير حول ذلك:
  - Belege وUmsätze وGehälter (مع Gehaltsquittung)؛
  - Kassenbuch وAbrechnung الأسبوعية؛
  - Fahrzeuge وWerkstatt.
- **المعمارية:**
  - تطبيق React 18/TypeScript/Vite يتحدث مباشرة إلى Supabase مستضاف ذاتيًا، بلا خادم تطبيقات.
  - الحد بين الشركات سياسات RLS داخل PostgreSQL 17.
  - منطق الخادم في 18 دالة طرفية خلف موجّه واحد، وفي خدمة Python واحدة لكتابة Excel.
- **التشغيل:** مكدّسان كاملان (production وstaging) على VPS واحد يشاركه منتج الشريك (Reidey). CI على GitHub Actions، وترقية الإنتاج زر يدوي مشروط بمطابقة شجرة staging.
- **الجاهزية:**
  - معظم الوحدات IMPLEMENTED.
  - Monatsplan وFahrtenanalyse وFahrten simulieren وStudienmodus تجريبية، وروابط الأولين مخفية على الإنتاج.
  - وضع Arbeitsstunden وخطط المركبات اليومية جزئية.
  - لا يوجد Lohnabrechnung رسمي، ولا وحدة Buchhaltung، ولا مزوّد دفع.
- **مصطلحات الموجز:** «Firmenverwaltung» و«Integrationen» و«Buchhaltung» ليست عناوين في الواجهة. يربطها الجدول 1.7 بما يقابلها فعلًا.
- **أهم النتائج:**
  - ISSUE 01-17 (P1): ملفات storage بلا نسخ احتياطي وفق `HANDOFF.md`.
  - ISSUE 01-16: نسخة سكربت النسخ الاحتياطي في المستودع تُسقط `app_private`.
  - ISSUE 01-13: استيراد Fahrtenbuch غير ذرّي.
  - ISSUE 01-01: لا CSP مع جلسة في `localStorage`.
  - ISSUE 01-06: الدوال العامة محمية بمفتاح anon فقط.
  - إضافة إلى ذلك 11 فرقًا موثقًا بين `CLAUDE.md` والكود.
- **حدود التدقيق:** قاعدة البيانات الحية لم تُفحص. كل ما يخصها «غير مؤكد ضد قاعدة البيانات الحية»، والتدقيق على `2018fe6` لا على `e93cbfe`.


> **ملاحظة نطاق:** هذا الجزء يغطي §1 (النظرة العامة) و§2 (المعمارية التقنية) من الموجز. التدقيق كله على الشجرة `staging @ 2018fe6`. انتقل فرع staging أثناء التدقيق إلى `e93cbfe` (دُمج #446، وهو ما يمسّ دوال الكتابة في لوحة المنصة)، ولم يُدقَّق هذا الفرق هنا. كل ما يخص قاعدة البيانات مستنتج من سلسلة `supabase/migrations/` ومن `tests/fixtures/schema.sql`، وهو «غير مؤكد ضد قاعدة البيانات الحية».
>
> **مفتاح العلامات:** ✅ تحققتُ منه في الكود · 🔎 مستنتج · ❓ غير مؤكد · 💡 توصية.

---

## 1. نظرة عامة شاملة على المشروع

### 1.1 ما هو El-Professor؟

El-Professor منصة SaaS متعددة المستأجرين (multi-tenant) باللغة الألمانية أساسًا. تخدم مشغّلي أساطيل التاكسي وسيارات الأجرة بسائق (Mietwagen) في ألمانيا. ✅ (`CLAUDE.md:9`، و`src/i18n/de.ts:1796` في نص الصفحة الرئيسية: «Die einzige Plattform, die Fahrerverwaltung, Buchhaltung, Abrechnungen, Flottenüberwachung und Gehaltsmanagement vereint.»)

- **الواجهة:** تطبيق React من صفحة واحدة (SPA) يتحدث مباشرة إلى Supabase مستضاف ذاتيًا: PostgreSQL وPostgREST وGoTrue وStorage وRealtime وEdge Functions. ✅ (`deploy/docker-compose.yml:1-12`، `src/lib/supabase.ts:70-80`)
- **الخادم:** لا يوجد خادم تطبيقات خاص بالمنتج. الاستثناءات اثنان:
  - خدمة Python عديمة الحالة تكتب ملفات Excel (`deploy/export-service`) ✅ (`deploy/docker-compose.yml:632`، `deploy/export-service/export_service/main.py:47-81`).
  - دوال Deno الطرفية (Edge Functions) خلف موجّه واحد ✅ (`supabase/functions/main/index.ts:203-262`).
- **الحد بين المستأجرين:** تفرضه سياسات RLS داخل PostgreSQL نفسه. يقول ملف compose إن الإبقاء على مكوّنات Supabase بدل كتابة خادم خاص هو للحفاظ على هذه السياسات بوصفها «the only real tenant boundary in the product». ✅ (`deploy/docker-compose.yml:7-12`)

**مجال العمل:** الأعمال الورقية الألمانية للرواتب والامتثال:

- استيراد سجل الرحلات الشهري (Fahrtenbuch، ملف XLSX من تصدير Uber).
- توزيع السائقين على كتل المركبات.
- إنتاج إثباتات ساعات العمل القانونية (Stundennachweise) وFahrtenbuch مصحَّح، تتطابق مع أرقام الرواتب لدى المستشار الضريبي (Steuerberater).

✅ (`CLAUDE.md:15`، `src/pages/CompanyPlannerPage.tsx:100`، `src/i18n/de.ts:4142`، `src/i18n/de.ts:4160-4161`)

### 1.2 لماذا طُوّر؟ وما المشكلات التجارية والإدارية التي يحلها؟

🔎 مستنتج من الكود ومن نصوص الواجهة؛ لا توجد وثيقة «رؤية منتج» رسمية محدَّثة في المستودع. وثائق الحقبة السابقة حُذفت في 27.11.2026 (`CLAUDE.md`، قسم *Repository hazards*).

| المشكلة | كيف يعالجها المنتج | الدليل |
|---|---|---|
| تحويل سجل رحلات Uber الخام إلى سجلات عمل قانونية لكل سائق | استيراد Fahrtenbuch، ثم بناء كتل المركبات، ثم توزيع السائقين، ثم Stundennachweis | ✅ `src/hooks/useFahrtenbuch.ts:404-475`، `src/pages/CompanyPlannerPage.tsx:266-340` |
| مطابقة الساعات والعلاوات (ليل/أحد/عطلة) مع كشف الرواتب لدى Steuerberater | وضع «Alter Monat / Steuerberater-Abgleich» بنمطين: Brutto وArbeitsstunden | ✅ `src/i18n/de.ts:4124`، `:4145`، `:4161` |
| حساب رواتب السائقين بنظام النسبة من الإيراد | صفحة Gehälter: (Umsatz + Aktionen) × نسبة السائق + Trinkgeld | ✅ `src/components/Sidebar.tsx:34-55` (`/salaries`)؛ القاعدة نفسها 🔎 من `CLAUDE.md` *Domain rules* |
| تسوية النقد الأسبوعية بين السائق والشركة | Abrechnung أسبوعية ورسالة بريد مجدولة | ✅ `supabase/functions/notify-expiries/index.ts:30-37` |
| توثيق صرف الرواتب نقدًا | إيصال مرقَّم Gehaltsquittung (`GQ-YYYY-NNNN`) عبر RPC ذرّي | ✅ `src/lib/salaryCashReceipts.ts:26`؛ تفاصيل RPC خارج نطاق هذا الجزء |
| إدارة إيصالات المصاريف (Belege) وصندوق النقد (Kassenbuch) | Belege مع OCR محلي في المتصفح، وKassenbuch/Bargeldbestand | ✅ `src/utils/receiptOcr.ts`، `src/i18n/de.ts:20` |
| مواعيد الفحص الفني (TÜV) وتنبيهات الانتهاء | Werkstatt وBenachrichtigungen ومهمة بريد ليلية | ✅ `supabase/functions/notify-expiries/index.ts:1-56` |
| جلب أرباح Uber يوميًا دون إدخال يدوي | سحب صباحي آلي عبر شريك (Reidey) | ✅ `supabase/functions/notify-expiries/index.ts:20-29` |

### 1.3 المستخدمون المستهدفون ونوع الشركات

**أنواع الشركات:** شركات تاكسي وMietwagen صغيرة ومتوسطة في ألمانيا، تعمل عبر Uber وتدفع لسائقيها رواتب موظفين خاضعة للضريبة. ✅ (`CLAUDE.md:9`؛ المصطلحات Mietwagenauftrag وTrinkgeld-Quittung في `src/components/MietwagenauftragModal.tsx` و`src/components/TrinkgeldQuittungModal.tsx`)

**المستخدمون:**

| الفئة | الدور في النظام | الدليل |
|---|---|---|
| مالك الشركة / مديرها | `user_profiles.role = 'admin'`، يرى Benutzer وRollen وAbonnement وEinstellungen وDatensicherung | ✅ `src/App.tsx:320-330`، `:749-766` |
| موظفو الشركة (Disponent، محاسب داخلي…) | أدوار نظامية (viewer, editor, supervisor) وأدوار تعرّفها الشركة، مع صلاحيات لكل صفحة (`role_permissions`) | ✅ `src/contexts/AuthContext.tsx:199`، `:377`، `:801` |
| فريق المنصة (El-Professor نفسه) | `platform_staff` بأدوار owner / support / billing / read_only، ولوحة `/admin` | ✅ `src/App.tsx:776-796`؛ الأدوار 🔎 من `CLAUDE.md` *Platform staff* |
| السائقون | ليسوا مستخدمي الواجهة. يتلقون رسائل بريد (Abrechnung وتذكيرات) بلغاتهم: ar/en/de/tr/ru | ✅ `src/lib/driverLanguage.ts:18-22` |
| تطبيق السائق لدى الشريك (Reidey) | يرسل ملاحظات وإيصالات عبر `partner-intake`، وقد يستدعي OCR عبر `extract-receipt` | ✅ `supabase/functions/main/index.ts:126-132`؛ ❓ الاستدعاء الفعلي من تطبيق الشريك (`supabase/functions/extract-receipt/index.ts:10-12` يقول ذلك، والمستودع الآخر لم يُفحص) |

### 1.4 الهدف الحالي والرؤية المستقبلية

- **الهدف الحالي** 🔎: تشغيل المنتج لشركات حقيقية على بيئتين (production وstaging)، وتغطية الامتثال الألماني للرواتب (Stundennachweis، Gehaltsquittung، Kassenbuch) بأكبر قدر من الأتمتة: سحب Uber اليومي، والمطابقة، والإشعارات. يتجه العمل الأخير نحو:
  - لوحة المنصة (Panel R1–R3)؛
  - إعادة بناء تاريخ أرباح Uber يومًا بيوم؛
  - التكامل مع الشريك.

  الدليل ✅ (`git log`: الإيداعات `2018fe6`، `cdf9411`، `c883eab`).
- **الرؤية المستقبلية** ❓: لا توجد في الكود وثيقة رؤية رسمية. أقرب ما يوجد خطة تحسينات بمراحل في `Docs/audit/REMEDIATION-PLAN.md`، وقوائم «Waiting on the owner» في `README.md:309`. هذه مؤشرات إلى أولويات، لا رؤية منتج. 💡 يُنصح بوثيقة رؤية قصيرة يملكها المالك، منفصلة عن سجل التقدم.

### 1.5 الوظائف الرئيسية كما تظهر في الواجهة

القائمة الجانبية للشركة (`NAV_ITEMS`) ✅ (`src/components/Sidebar.tsx:34-70`)، والتسميات الألمانية من `src/i18n/de.ts:14-41`. المسارات من `src/App.tsx:695-770`.

| التسمية في الواجهة | المسار | بوابة الخطة (`PlanGate` feature) | بوابة الوحدة (`ModuleGate`) | الحالة |
|---|---|---|---|---|
| Übersicht | `/overview` | — | — | IMPLEMENTED ✅ |
| Belege | `/belege` | — | `belege` | IMPLEMENTED ✅ |
| Fahrer | `/fahrer` | — | `fahrer` | IMPLEMENTED ✅ |
| Fahrzeuge | `/cars` | — | `cars` | IMPLEMENTED ✅ |
| Umsätze | `/umsaetze` | — | `umsaetze` | IMPLEMENTED ✅ |
| Fixkosten | `/fixkosten` | — | `fixkosten` | IMPLEMENTED ✅ |
| Kassenbuch (المسار والكود: Bargeldbestand) | `/bargeldbestand` | — | `bargeldbestand` | IMPLEMENTED ✅ |
| Werkstatt | `/werkstatt` | `werkstatt` | `werkstatt` | IMPLEMENTED ✅ |
| Abrechnung | `/abrechnung` | `abrechnung` | `abrechnung` | IMPLEMENTED ✅ |
| Notizen | `/notes` | `notizen` | `notes` | IMPLEMENTED ✅ |
| Benachrichtigungen | `/benachrichtigungen` | `benachrichtigungen` | `benachrichtigungen` | IMPLEMENTED ✅ |
| Gehälter | `/salaries` | `gehaelter` | `salaries` | IMPLEMENTED ✅ |
| Dokumente | `/dokumente`, `/dokumente/:id` | `dokumente` | `dokumente` | IMPLEMENTED ✅ |
| Fahrtenbuch | `/fahrtenbuch` | `dokumente` | `fahrtenbuch` | IMPLEMENTED ✅ (`src/App.tsx:717`) |
| Monatsplanung | `/company-planner` | `dokumente` | `company_planner` | IMPLEMENTED ✅ (`src/App.tsx:729`) |
| Stundennachweis (بلا رابط في القائمة؛ يُفتح من Dokumente) | `/stundennachweis` | `dokumente` | — | IMPLEMENTED ✅ (`src/App.tsx:728`، `src/pages/DocumentsPage.tsx:250`، `:661`) |
| Monatsplan | `/monatsplan` | `dokumente` | `monatsplan` | EXPERIMENTAL ✅: الرابط مخفي على production (`src/components/navVisibility.ts:20-27`) |
| Fahrtenanalyse (رابط من Fahrtenbuch) | `/fahrtenanalyse` | `dokumente` | — | EXPERIMENTAL ✅ (`src/App.tsx:743`، `src/components/navVisibility.ts:41-43`) |
| Benutzer / Rollen | `/users`, `/roles` | `rollen_nutzer` | — (`CompanyAdminRoute`) | IMPLEMENTED ✅ (`src/App.tsx:749-750`) |
| Datenimport | `/datenimport` | — | `datenimport` | IMPLEMENTED ✅ (`src/App.tsx:702`) |
| Datensicherung | `/datensicherung` | — (`CompanyAdminRoute`) | — | PARTIALLY IMPLEMENTED ✅: تصدير JSON فقط، ولا مسار استرجاع (`src/utils/backup.ts:383-506`) |
| Abonnement | `/billing` | — (`CompanyAdminRoute`) | — | IMPLEMENTED ✅ |
| Einstellungen | `/settings` | — (`CompanyAdminRoute`) | — | IMPLEMENTED ✅ |
| Mein Konto | `/mein-konto` | — | — | IMPLEMENTED ✅ |

**لوحة المنصة** (`/admin`، تُسجَّل فقط عند `isSuperAdmin`) ✅ (`src/App.tsx:776-796`). صفحاتها:

- Heute؛
- Unternehmen (`companies/:companyId?`)؛
- Freigaben؛
- Codes؛
- Abos & Zahlungen (`billing`)؛
- Abnahme-Diagnose؛
- Verzeichnisse؛
- Protokoll؛
- Einstellungen؛
- Pläne (`plaene`)؛
- Team.

التسميات في `src/i18n/de.ts:314-318`، `:4876-4879`، `:7127`، `:7776-7782`.

### 1.6 حالة المشروع الحالية

**الوضع العام** ✅: المنتج حيّ على بيئتين، production وstaging، لكل منهما مكدّس كامل منفصل (`deploy/docker-compose.yml:1-40`، `.github/workflows/deploy.yml:22-60`).

- الكود ضخم:
  - `src/pages`: 53 ملفًا، نحو 29.4 ألف سطر.
  - `src/components`: 167 ملفًا، نحو 61.5 ألف سطر.
  - `src/utils`: 184 ملفًا، نحو 55.9 ألف سطر.
  - `src/lib`: 90 ملفًا، نحو 15.8 ألف سطر.
- عدد ملفات الاختبار تحت `src` و`supabase/functions`: 396.
- سلسلة الترحيلات: 305 ترحيلًا.
- عُدّة RLS: 85 ملفًا في `tests/rls`.

كل هذه الأعداد ✅ بالعدّ (`find`/`wc`) على الشجرة.

#### أ. وظائف جاهزة للاستخدام (IMPLEMENTED)

✅ في الكود، و❓ لم يُتحقق من سلوكها الحي:

- **إدارة الأسطول والمال:** Belege، Fahrer، Fahrzeuge، Umsätze، Fixkosten، Kassenbuch، Werkstatt، Notizen، Benachrichtigungen، Gehälter، Abrechnung.
- **المستندات:**
  - Gehaltsquittung؛
  - Trinkgeld-Quittung؛
  - Mietwagenauftrag؛
  - Stundennachweis PDF؛
  - تصدير Fahrtenbuch XLSX.

  المستندات المبنية بـ jsPDF ✅ (`src/utils/stundennachweisPdfExport.ts`، `src/components/GehaltsquittungDocument.tsx`، `src/components/TrinkgeldQuittungModal.tsx`، `src/components/MietwagenauftragModal.tsx`، `src/utils/driverSalaryPdf.ts`، `src/utils/subscriptionPdf.ts`، `src/utils/receiptPdf.ts`).
- **استيراد Fahrtenbuch:** رفع الملف إلى bucket `fahrtenbuch-files`، ثم إدراج صف الاستيراد، ثم إدراج الرحلات بدفعات من 200. عند الفشل يتراجع التعويض يدويًا ✅ (`src/hooks/useFahrtenbuch.ts:378-512`).
- **Monatsplanung القياسية:** المراحل 1–4 في الذاكرة، والتطبيق عبر RPC ✅ (`src/pages/CompanyPlannerPage.tsx:100`، `:266-290`).
- **Steuerberater-Abgleich (وضع Brutto)** ✅ (`src/pages/CompanyPlannerPage.tsx:294-296`، `src/i18n/de.ts:4124`).
- **الحسابات والصلاحيات:** Benutzer، Rollen (أدوار خاصة بالشركة)، Einstellungen، Abonnement، Mein Konto.
- **الدخول:** كلمة مرور، ودخول Google خلف مفتاح، وPasskeys خلف مفتاح ✅ (`deploy/.env.example`: الأسماء `GOOGLE_SIGNIN_ENABLED`، `PASSKEY_SIGNIN_ENABLED`؛ `src/components/account/PasskeyCard.tsx`).
- **تكامل الشريك (Reidey):** Connect وIntake وPull، والسحب اليومي الآلي لأرباح Uber ✅ (`supabase/functions/main/index.ts:126-150`، `supabase/functions/notify-expiries/index.ts:20-29`).
- **المهام الليلية:**
  - إشعارات TÜV؛
  - Abrechnung الأسبوعية وتذكيرها؛
  - سحب Uber.

  كلها خلف باب واحد هو `notify-expiries`، تشغّله أسطر cron على المضيف ✅ (`supabase/functions/notify-expiries/index.ts:20-56`). سطر cron نفسه ❓ لأنه على المضيف وليس في المستودع.
- **لوحة المنصة الكاملة** ✅ (`src/App.tsx:776-796`).
- **خدمة تصدير Excel بـ openpyxl** ✅ (`deploy/export-service/export_service/main.py:47-81`).

#### ب. وظائف قيد التطوير (PARTIALLY IMPLEMENTED)

- **وضع Arbeitsstunden** (Steuerberater-Abgleich بالساعات وLohnarten): الواجهة تعرضه بشارة «Neu»، ونص التلميح يقول إن مطابقة كل Lohnart «wird später» ✅ (`src/pages/CompanyPlannerPage.tsx:343-353`، `src/i18n/de.ts:4139`). 🔎 المحرّك موجود (`HistoricalWorkingHoursWizard.tsx`)، لكن الوعد الكامل لم يكتمل.
- **حجز أرباح Uber «ohne Fahrer»:** الكود موجود، والتفعيل ينتظر إصدارًا من الشريك يرسل `meta.unmatched[]`. 🔎 من `CLAUDE.md` (*Domain rules*)؛ ❓ حالة إصدار الشريك.
- **إعادة بناء تاريخ Uber يومًا بيوم:** القياس والتجهيز والتطبيق مع موافقة المسؤول. 🔎 من `CLAUDE.md`؛ تفاصيله في أجزاء أخرى.
- **خطط المركبات اليومية** (`vehicle_day_plans`، الترحيل `20261022140000_vehicle_day_plans.sql`): الجداول والـ RPC موجودة، ولا شاشة تستدعي `src/utils/vehicleDayPlanPersistence.ts` ✅ (لا مستورد له في `src` سوى تعليق في `src/utils/conflictReviewRecord.ts:10`).
- **Datensicherung:** تصدير JSON فقط، ولا استرجاع ✅ (`src/utils/backup.ts:477-506`).

#### ج. وظائف تجريبية (EXPERIMENTAL)

- **Monatsplan** (`/monatsplan`): يعرض اختيارًا بين الخطة القياسية وتوصية الورديات (`?art=standard|schichten`) ✅ (`src/pages/MonthlyPlanEntryPage.tsx:1-80`). الرابط مخفي على production فقط، والمسار مسجَّل في كل البيئات ✅ (`src/components/navVisibility.ts:15-27`).
- **Fahrtenanalyse** (`/fahrtenanalyse`): قراءة وتحليل، ومنها تبويب Rückkehrpflicht. الرابط مخفي على production ✅ (`src/components/navVisibility.ts:29-43`).
- **Fahrten simulieren** (مولّد رحلات موسومة `SIMULIERT`):
  - يُفتح من زر في Fahrtenbuch إلى `/monatsplan?art=simuliert&from=fahrtenbuch` ✅ (`src/components/FahrtenbuchTripsView.tsx:468-474`، `src/pages/MonthlyPlanEntryPage.tsx:44-62`).
  - هذا الزر **غير** مخفي بـ `navVisibility`، فهو ظاهر على production أيضًا. 🔎 قرار المالك وفق الذاكرة، ❓ لم يُتحقق منه.
  - قاعدة البيانات ترفض استيراد ملف محاكى منذ `20261201130000_simulated_import_refused.sql` ✅ (اسم الملف).
- **Studienmodus** (`20261202140000_study_mode.sql`): يعيد تحجيم الأجرة نحو `Umsatz` مستهدف، وتوسم مخرجاته «STUDY MODE». 🔎 من `CLAUDE.md`، و✅ وجود الترحيل.
- **أعلام الميزات (Feature flags):** علم واحد مقروء فعلًا هو `travel_estimator` ✅ (`src/hooks/useAppAddressLocator.ts:20`، `src/utils/travelRouting/locatorPlan.ts:21`).

#### د. وظائف تُركت أو استُبدلت (DEPRECATED / LEGACY)

| العنصر | الحالة | الدليل |
|---|---|---|
| الفترة التجريبية المجانية (trial) | DEPRECATED: أزيلت في 15.10.2026، وبقيت أعمدة `trial_*` والمفتاح `trial` | ✅ `supabase/migrations/20261015170000_remove_free_trial.sql` |
| مدخل اللوحة القديم `/super-admin/*` و`/admin/login` | LEGACY: تحويلات فقط | ✅ `src/App.tsx:405-430`، `:558-560`، `:674` |
| fallback إلى `localStorage` في `useDatabase` | LEGACY؛ يستخدمه 12 ملفًا | ✅ `src/hooks/useDatabase.ts:55`، `:100-122` |
| الدالة الطرفية `update-income-weeks` | LEGACY: لا يستدعيها أي ملف في `src`، وتردّ بـ `Access-Control-Allow-Origin: *` | ✅ `supabase/functions/update-income-weeks/index.ts:5-8`؛ عدّ المستدعين = 0 |
| الدالة الطرفية `extract-receipt` (OCR بـ Claude) | لا تستدعيها الواجهة، وتعليقها يقول إن تطبيق سائق الشريك يستدعيها | ✅ `supabase/functions/extract-receipt/index.ts:10-35`؛ ❓ الاستدعاء من الشريك |
| تبويبات استيراد Uber الأسبوعية والشهرية | REPLACED بالسحب اليومي («اليوم هو وحدة الدخل الوحيدة») | 🔎 من `CLAUDE.md` |
| وضع «الأسابيع» في محاكي الرحلات، والطلبات المرفوضة، وحصة 30–33 % على الأجور المحاكاة | REMOVED من الشاشة؛ يبقى كود الأسابيع لاختبارات المولّد | 🔎 من `CLAUDE.md` |
| خادم PHP/MySQL المزعوم | لم يوجد قط، وحُذفت وثائقه | 🔎 `CLAUDE.md` *Repository hazards* |
| `ManualTimeCorrectionPanel`، `historicalReconstructionSolver`، `AutoShiftPlanView`، `ConfirmationModal` | REMOVED | 🔎 `CLAUDE.md` *Dead code*؛ ✅ لا توجد هذه الملفات في `src` |
| جداول القوالب `document_templates` / `document_blocks` / `document_variables` وbucket `document-templates` | LEGACY / UNVERIFIED: لا تقرؤها الواجهة إلا في النسخ الاحتياطي | ✅ `grep`: المرجع الوحيد `src/utils/backup.ts` |

#### هـ. وظائف مخطط لها ولم تُنفَّذ (NOT IMPLEMENTED)

- **Lohnabrechnung رسمية:** لا يُنتج المنتج كشف رواتب رسميًا. نص الواجهة نفسه يقول «Diese Angaben ersetzen keine offizielle Lohnabrechnung» ✅ (`src/i18n/de.ts:2428`).
- **دفع إلكتروني:** لا يوجد مزوّد دفع (Stripe وPayPal وMollie وغيرها). الفواتير يدوية ويُعلَّم دفعها يدويًا في اللوحة ✅ (`grep` لا يجد أي مزوّد؛ كلمة "stripe" في `src/utils/excelExport.ts:343` شريط تصميم).
- **وحدة «Buchhaltung»:** غير موجودة كوحدة. الكلمة اسم دور المنصة `billing` في الواجهة ✅ (`src/i18n/de.ts:327`) ونص تسويقي ✅ (`src/i18n/de.ts:1796`).
- **مفتاح الإعداد `invoice`** (بادئة رقم الفاتورة): مخزَّن ولا يقرؤه شيء. 🔎 من `CLAUDE.md`، ولم يُعد التحقق.
- **سلفة الراتب:** لم تُبنَ. ❓ من ذاكرة المشروع، لا من الكود.
- **منع الإدخال الجماعي لاستيراد Fahrtenbuch عبر RPC ذرّي:** الاستيراد سلسلة طلبات من المتصفح مع تعويض، لا معاملة واحدة ✅ (`src/hooks/useFahrtenbuch.ts:455-475`). 💡 مرشح لـ RPC ذرّي.

### 1.7 العلاقة بين الوحدات (بمصطلحات الواجهة الفعلية)

**تنبيه على المصطلحات:** ليست كل مصطلحات الموجز عناوين في الواجهة. عُدّت المصطلحات في القاموس الألماني ✅ (`grep -c` على `src/i18n/de.ts`):

| المصطلح | عدد الظهور | ملاحظة |
|---|---|---|
| `Firmenverwaltung` | 0 | لا يظهر |
| `Integrationen` | 0 | لا يظهر |
| `Buchhaltung` | 4 | دور منصة ونص تسويقي فقط |
| `Benutzerverwaltung` | 3 | عنوان صفحة Benutzer |
| `Lohnabrechnung` | 16 | يُذكر مصدرًا خارجيًا للأرقام، لا وحدة |

الجدول التالي يربط كل مصطلح بما يقابله فعلًا.

| مصطلح الموجز | ما يقابله في الواجهة | المسار / المكوّن | الجداول الرئيسية (من استعلامات الشاشة) | الحالة |
|---|---|---|---|---|
| Firmenverwaltung | لا عنوان بهذا الاسم. بيانات الشركة في **Einstellungen** (`company_settings`)، ودورة حياة الشركة في لوحة المنصة **Unternehmen** و**Freigaben** | `/settings`، `/admin/companies/:companyId?`، `/admin/freigaben` | `companies`، `company_settings` | IMPLEMENTED ✅ (`src/App.tsx:752`، `:777-796`) |
| Benutzerverwaltung | **Benutzer** (عنوان الصفحة «Benutzerverwaltung») و**Rollen** | `/users`، `/roles`؛ الدالة الطرفية `manage-users` | `user_profiles`، `roles`، `role_permissions` | IMPLEMENTED ✅ (`src/i18n/de.ts:2732`، `src/App.tsx:749-750`) |
| Fahrer | **Fahrer** | `/fahrer` | `drivers`، `partner_driver_links` | IMPLEMENTED ✅ |
| Fahrzeuge | **Fahrzeuge** | `/cars` | `cars`، `car_driver_assignments` | IMPLEMENTED ✅ |
| Fahrtenbuch | **Fahrtenbuch** (`doc.fahrtenbuch`) مع الاستيراد والتصدير | `/fahrtenbuch`؛ `useFahrtenbuch` | `fahrtenbuch_imports`، `fahrtenbuch_trips`، `fahrtenbuch_assignment_audit`؛ bucket `fahrtenbuch-files` | IMPLEMENTED ✅ |
| Monatsplanung | **Monatsplanung** (`/company-planner`) و**Monatsplan** (`/monatsplan`، تجريبي) | `CompanyPlannerPage`، `MonthlyPlanEntryPage` | `company_planning_runs`، `monthly_planning_manual_exceptions`، `planning_finalizations`، `planning_run_adjustments` | IMPLEMENTED / EXPERIMENTAL ✅ |
| Arbeitsstunden | وضع **«Mit Arbeitsstunden»** داخل Steuerberater-Abgleich | `HistoricalWorkingHoursWizard` | `historical_*`، `historical_wh_saved_plans` | PARTIALLY IMPLEMENTED ✅ (`src/i18n/de.ts:4145`، `:4139`) |
| Stundennachweise | **Stundennachweis** وحفظه ضمن **Dokumente** | `/stundennachweis`، `/dokumente` | `saved_stundennachweise`؛ bucket `stundennachweise-pdfs` | IMPLEMENTED ✅ (`src/pages/DocumentsPage.tsx:256`) |
| Lohnabrechnung | لا وحدة. **Gehälter** تحسب الراتب، وتقرأ أرقام «Brutto in Lohnabrechnung» القادمة من خارج النظام | `/salaries` | `salaries`، `salary_payments`، `income` | NOT IMPLEMENTED (ككشف رسمي) ✅ (`src/i18n/de.ts:2428`، `:5571-5573`) |
| Steuerberater-Abgleich | **«Alter Monat / Steuerberater-Abgleich»** بنمطيه **«Mit Brutto-Gehältern»** و**«Mit Arbeitsstunden»** | داخل `/company-planner` | `historical_reconciliations` وأبناؤها | IMPLEMENTED (Brutto) / PARTIALLY (Arbeitsstunden) ✅ (`src/i18n/de.ts:4124`، `:4161`) |
| Abrechnung | **Abrechnung** (أسبوعية، نقدية) وبريدها المجدول | `/abrechnung`؛ مهمة `{"job":"abrechnung"}` | `income`، `receipts`، `abrechnung_handovers`، `abrechnung_deliveries` | IMPLEMENTED ✅ |
| Belege | **Belege** (مع OCR محلي، وإيصالات الشريك) | `/belege` | `receipts`، `receipt_edits`، `partner_receipt_submissions` | IMPLEMENTED ✅ |
| Buchhaltung | لا وحدة. أقرب ما يوجد: **Umsätze** و**Fixkosten** و**Kassenbuch** و**Belege**، والتصدير إلى Excel | `/umsaetze`، `/fixkosten`، `/bargeldbestand` | `income`، `fixed_costs` ✅، `cash_movements`، `salary_cash_receipts` | NOT IMPLEMENTED (كوحدة) ✅ |
| Integrationen | لا عنوان بهذا الاسم. التكاملات بطاقات داخل **Einstellungen** (`PartnerConnectCard`، `UberPullScheduleCard`) و**Datenimport** (`FleetImportCard`، `PartnerConnectCard`) | `/settings`، `/datenimport` | `partner_connections`، `partner_driver_links`، `uber_pull_runs`، `uber_pull_schedules` | IMPLEMENTED ✅ (`src/pages/SettingsPage.tsx`، `src/pages/DataImportPage.tsx`) |

#### مسار البيانات بين الوحدات

المخطط التالي يجمع الكود الذي فُحص أعلاه 🔎:

```mermaid
flowchart LR
  subgraph Stammdaten["Stammdaten (بيانات أساسية)"]
    FW["Einstellungen / Unternehmen<br/>(Firmenverwaltung)"]
    BV["Benutzer + Rollen<br/>(Benutzerverwaltung)"]
    FA["Fahrer"]
    FZ["Fahrzeuge"]
  end
  subgraph Quellen["مصادر البيانات"]
    UBER["Uber-Export XLSX"]
    REI["Reidey (Partner)<br/>Uber-Tagesabzug, Belege, Notizen"]
  end
  FB["Fahrtenbuch<br/>(fahrtenbuch_imports/trips)"]
  MP["Monatsplanung<br/>(Phase 1-4 → Apply-RPC)"]
  HA["Steuerberater-Abgleich<br/>Brutto | Arbeitsstunden"]
  SN["Stundennachweis<br/>(PDF, saved_stundennachweise)"]
  GH["Gehälter<br/>(salaries, Gehaltsquittung)"]
  UM["Umsätze (income)"]
  BE["Belege (receipts)"]
  KB["Kassenbuch<br/>(Bargeld − Belege − GQ)"]
  AB["Abrechnung (wöchentlich)"]
  STB["Steuerberater<br/>(extern: Lohnabrechnung)"]

  UBER --> FB
  REI --> UM
  REI --> BE
  FA --> MP
  FZ --> MP
  FB --> MP
  MP --> SN
  FB --> HA
  STB -. Zielwerte .-> HA
  HA --> SN
  UM --> GH
  FA --> GH
  UM --> AB
  BE --> AB
  UM --> KB
  BE --> KB
  GH --> KB
  SN -. Dokumente .-> STB
  BV -. Rechte je Seite .-> FB
  FW -. company_id / RLS .-> FB
```

**شرح العلاقات:**

1. **الأساس:** Einstellungen/Unternehmen تملك `company_id`، وكل جدول أعمال يحمله وتعزله RLS. الوصول إلى البيانات يمر عبر `get_active_company_id()`. 🔎 من `CLAUDE.md` *Multi-tenancy*، وتفصيله في جزء آخر.
2. **Benutzerverwaltung:** تحدد بـ `role_permissions` ما يُرى وما يُعدَّل في كل صفحة (`page_key`). الواجهة تسأل `can(page,'edit')` ✅ (`src/contexts/AuthContext.tsx:801`). الحاجز الحقيقي في قاعدة البيانات `current_role_permits()` 🔎.
3. **Fahrtenbuch هو الأصل:**
   - Monatsplanung تبني كتل المركبات منه، وتوزّع Fahrer عليها، وتكتب التوزيع على `fahrtenbuch_trips` عبر RPC فقط، لأن الجدول append-only (🔎 `CLAUDE.md`).
   - Stundennachweis يُشتق من الرحلات الموزَّعة.
4. **Steuerberater-Abgleich:** يقرأ الرحلات نفسها، ويطابقها مع أرقام المستشار الضريبي (Brutto أو ساعات/Lohnarten)، وينتج Stundennachweise متطابقة.
5. **المال:**
   - Umsätze (`income`) تغذّي Gehälter وAbrechnung وKassenbuch.
   - Belege تُطرح من Kassenbuch وتدخل Abrechnung.
   - صرف Gehälter نقدًا (Gehaltsquittung) يُنقص Kassenbuch عبر `cash_movements`.
   - كل ذلك ✅ في جداول شاشة Kassenbuch: `cash_movements`، `income`، `receipts`، `salary_cash_receipts`.
6. **Integrationen (Reidey/Uber):** تكتب في Umsätze (السحب اليومي) وفي Belege وNotizen (إيصالات وملاحظات تطبيق السائق)، وتربط سائقي الشريك بـ Fahrer.

---

## 2. المعمارية التقنية الكاملة للنظام

### 2.1 Frontend

| البند | ما هو مستخدم فعلًا | الدليل |
|---|---|---|
| Framework | React 18 (`react ^18.3.1`)، تطبيق صفحة واحدة يُركَّب من `src/main.tsx` | ✅ `package.json:48`، `src/main.tsx:16-27` |
| لغة البرمجة | TypeScript (`typescript ^5.5.3`). فحص الأنواع ليس جزءًا من Vite؛ يقوم به «typecheck ratchet» يقارن عدد الأخطاء بخط أساس | ✅ `package.json:72`؛ سكربت `build` يبدأ بـ `node scripts/typecheck-ratchet.mjs` |
| Build Tools | Vite 5 (`vite ^5.4.2`) مع `@vitejs/plugin-react`. سكربت `build` = typecheck ratchet ← style ratchet ← `vitest run` ← `vite build` ← توليد قوالب البريد | ✅ `package.json:74`، `vite.config.ts:11`، سكربت `build` في `package.json` |
| Routing | `react-router-dom ^7.9.4` بـ `BrowserRouter`، وجهازا توجيه منفصلان: عام (بلا جلسة) ومصادَق. خادم nginx يعيد `index.html` لكل مسار | ✅ `package.json:51`، `src/App.tsx:539-565`، `:661-800`، `deploy/nginx-spa.conf` |
| State Management | React Context فقط: `AuthContext`، `SuperAdminContext`، `PlanContext`، `CompanySettingsContext`، `AppConfigContext`، `LanguageContext`، `ThemeContext`، `ToastContext`، `ExportPickerContext`. لا Redux ولا Zustand ولا react-query | ✅ `ls src/contexts`؛ `grep '@tanstack'` = 0 |
| UI Libraries | Radix UI primitives وclass-variance-authority وtailwind-merge وclsx (33 ملفًا في `src/components/ui`)، وlucide-react للأيقونات، وrecharts للرسوم البيانية | ✅ `package.json:31-52` |
| Styling | Tailwind CSS 3.4 (`darkMode: 'class'`) مع tokens بصيغة متغيرات CSS في `src/index.css`. خطّا Barlow وTajawal مستضافان ذاتيًا. «style ratchet» يعدّ الأنماط المضمّنة والألوان الثابتة لكل ملف | ✅ `tailwind.config.js:30-31`، `package.json:29-30`، `scripts/style-ratchet.mjs` |
| Form Management | لا مكتبة نماذج (لا react-hook-form ولا formik): حالة محكومة بـ `useState` في كل مكوّن | ✅ `grep` لاستيراد zod/yup/react-hook-form/formik = 0 |
| Validation | لا مكتبة تحقق. التحقق يدوي في المكوّنات، وأقواه في قاعدة البيانات (CHECK، triggers، ونتائج RPC بصيغة `{ok, reason}`) | ✅ (العدّ أعلاه)؛ 🔎 جانب قاعدة البيانات من `CLAUDE.md` |
| Data Fetching | `@supabase/supabase-js ^2.57.4` مباشرة من المكوّنات: `.from(` في 79 ملفًا، و`.rpc(` في 39، و`fetch` إلى `functions/v1` في 12، و`functions.invoke` في 5. قناة Realtime واحدة. لا طبقة Repository ولا تخزين مؤقت للاستعلامات | ✅ عدّ `grep -l` على `src` (بلا اختبارات)؛ `src/contexts/CompanySettingsContext.tsx:130` |
| Authentication Integration | GoTrue عبر supabase-js: `persistSession`، `autoRefreshToken`، `detectSessionInUrl`، ومفتاح التخزين `receipt-app-auth` في `localStorage`. سياسة الجلسة: 60 دقيقة خمول، أو 30 يومًا مع «Angemeldet bleiben»، ومهلة 5 دقائق للدخول الطازج | ✅ `src/lib/supabase.ts:68-80`، `src/lib/sessionPolicy.ts:33-44` |
| Error Handling | نظام Toast (`ToastContext`)، وجسر لأخطاء التصدير (`ExportFailureBridge`)، وحالة `loadFailed` لكل شاشة. **لا Error Boundary على مستوى التطبيق**: واحد فقط داخل `MonatsplanungAppliedRuns` | ✅ `src/main.tsx:20-21`؛ `grep componentDidCatch\|ErrorBoundary` = ملف واحد: `src/components/MonatsplanungAppliedRuns.tsx` |
| Internationalization | ثلاث لغات: `de` (المصدر والاحتياط) و`en` و`ar` (من اليمين إلى اليسار). الأرقام والتواريخ دائمًا بالتنسيق الألماني وبأرقام لاتينية. لغات بريد السائقين خمس: ar/en/de/tr/ru | ✅ `src/i18n/index.ts:65`، `src/lib/driverLanguage.ts:18`؛ نحو 7.4 ألف مفتاح في `src/i18n/de.ts` |
| Code splitting | استيراد كسول واحد فقط في `App.tsx` (معاينة التصميم). كل المسارات في حزمة رئيسية واحدة، وتُحمَّل `xlsx` و`exceljs` و`stundennachweisPdfExport` كسولًا | ✅ `grep -c 'lazy(' src/App.tsx` = 1؛ لا `manualChunks` في `vite.config.ts` |

#### شجرة المزوّدات (Provider stack) كما في الكود

```mermaid
flowchart TB
  LP["LanguageProvider"] --> EB["EnvironmentBanner (STAGING)"]
  LP --> TP["ThemeProvider"]
  TP --> AP["AuthProvider (GoTrue-Session, Profil, Rechte)"]
  AP --> TO["ToastProvider"]
  TO --> EFB["ExportFailureBridge"]
  TO --> ACP["AppConfigProvider (get_public_config / get_app_config)"]
  ACP --> EPP["ExportPickerProvider"]
  EPP --> APP["App (Gate-Kette)"]
  APP --> SAP["SuperAdminProvider (platform_whoami → effectiveCompanyId)"]
  SAP --> CSP["CompanySettingsProvider (company_settings + Realtime)"]
  CSP --> PP["PlanProvider (companies + company_modules + plan_features)"]
  PP --> BR["BrowserRouter → Routes"]
```

✅ `src/main.tsx:16-27`، `src/App.tsx:658-661`.

⚠️ **فرق مع `CLAUDE.md`:** يذكر `CLAUDE.md` الترتيب «ThemeProvider → AuthProvider → ToastProvider → AppConfigProvider → App»، ويُسقط أربعة عناصر حقيقية: `LanguageProvider` (الأعلى)، و`EnvironmentBanner`، و`ExportFailureBridge`، و`ExportPickerProvider`. الكود هو المرجع (ISSUE 01-02).

#### سلسلة البوابات (Gate chain) كما في `App()`

```mermaid
flowchart TD
  S([طلب صفحة]) --> DP{"/design-preview<br/>و __DESIGN_PREVIEW__?"}
  DP -- نعم --> DPA["DesignPreviewApp (بيانات مخترعة)"]
  DP -- لا --> LG{"/impressum أو /datenschutz?"}
  LG -- نعم --> LGP["LegalPage"]
  LG -- لا --> AL{"authLoading?"}
  AL -- نعم --> SP["AuthLoadingScreen"]
  AL -- لا --> U{"user?"}
  U -- لا --> PUB["Router عام: / , /login, /signup, /auth/*, /einladung"]
  U -- نعم --> PL{"profileLoaded?"}
  PL -- لا --> W["انتظار / خطأ الملف الشخصي"]
  PL -- نعم --> UB{"userBlockReason?"}
  UB -- نعم --> ABP["AccountBlockedPage"]
  UB -- لا --> GR{"needsCompanyRegistration<br/>(Google بلا شركة)?"}
  GR -- نعم --> CRP["CompleteRegistrationPage"]
  GR -- لا --> AP{"approval pending/rejected<br/>(لغير موظفي المنصة)?"}
  AP -- نعم --> PRP["صفحة انتظار / رفض"]
  AP -- لا --> TG{"tenantAccessGate"}
  TG -- companySuspended --> CSPG["CompanySuspendedPage"]
  TG -- "≠ allow" --> ABP2["AccountBlockedPage"]
  TG -- allow --> PROV["Providers + BrowserRouter"]
  PROV --> G1["PlatformAccountGuard"] --> G2["MustChangePasswordGuard"] --> G3["SubscriptionGuard"]
  G3 --> R["Route: PlanGate → ModuleGate → CompanyAdminRoute → الصفحة"]
  PROV --> ADM{"isSuperAdmin?"}
  ADM -- نعم --> ADMR["/admin/* (AdminLayout)"]
```

✅ أسطر الكود:

| البوابة | الموضع |
|---|---|
| معاينة التصميم | `src/App.tsx:516` |
| الصفحات القانونية | `:528-530` |
| `authLoading` | `:533` |
| غياب `user` | `:537-565` |
| `profileLoaded` | `:576` |
| `userBlockReason` | `:589-590` |
| `needsCompanyRegistration` | `:598` |
| approval pending/rejected | `:603-606` |
| `tenantAccessGate` | `:633-646` |
| المزوّدات | `:658-661` |
| الحرّاس الثلاثة | `:676-682` |
| `PlanGate` | `:115` |
| `ModuleGate` | `:165-169` |
| `CompanyAdminRoute` | `:320-330` |
| مسارات المنصة | `:776-796` |

⚠️ **فروق مع سلسلة `CLAUDE.md` ذات الخطوات التسع** (ISSUE 01-03):

1. تأتي قبل السلسلة بوابتان لا يذكرهما الملف: معاينة التصميم، والصفحات القانونية.
2. لا يذكر الملف انتظار `profileLoaded` و`tenantAccessGate`. هذه الأخيرة توحّد حالة الشركة والاشتراك في قرار واحد.
3. لا يذكر الملف `PlatformAccountGuard` و`ModuleGate` (وحدات لكل شركة، تفشل مفتوحة عن قصد: `src/App.tsx:146-160`) و`CompanyAdminRoute`.
4. الخطوة 9 («`isAdmin` / `isSuperAdmin` conditionally *register* the route») صحيحة لمسارات `/admin` فقط. مسارات Benutzer وRollen وAbonnement وEinstellungen مسجّلة دائمًا، ويحرسها `CompanyAdminRoute` بإعادة توجيه، لا بعدم التسجيل (`src/App.tsx:320-330`).

#### كيف تتواصل مكوّنات الواجهة فيما بينها ومع الخادم

- **بين المكوّنات:**
  - عبر السياقات أعلاه.
  - `useSuperAdmin().effectiveCompanyId` هو الشركة التي يُستعلم عنها، ويأتي من `platform_whoami().company_context` عبر `companyScope()` ✅ (`src/contexts/SuperAdminContext.tsx:232`، `:393`، `:452`).
  - `useCompanyScope()` يعطي `can/canEdit/canDelete` مع مراعاة سياق القراءة فقط.
  - `TenantShell` يعيد تركيب `AppLayout` كاملًا عند تغيّر الشركة الفعّالة (`key={effectiveCompanyId}`) ✅ (`src/App.tsx:303-306`).
- **مع الخادم:** كل الطلبات من المتصفح إلى Kong على نطاق API واحد لكل بيئة:
  - `/rest/v1/*`: PostgREST للجداول والـ RPC.
  - `/auth/v1/*`: GoTrue.
  - `/storage/v1/*`: الملفات.
  - `/functions/v1/*`: الدوال الطرفية.
  - `/export/v1/*`: خدمة Excel.
  - `/realtime/v1/*`: قناة Realtime.

  ✅ `deploy/kong.yml:60-360`.
- **إعادة القراءة:**
  - `AppConfigProvider` يعيد القراءة عند عودة التركيز إذا كان آخر جواب أقدم من 5 دقائق ✅ (`src/lib/appConfig.ts:43`).
  - `SuperAdminContext` يعيد سؤال `platform_whoami` عند التركيز والظهور ✅ (`src/contexts/SuperAdminContext.tsx:271-275`).

### 2.2 Backend

#### Backend Architecture

لا يوجد خادم تطبيقات (لا Laravel ولا Node API) ✅. منطق الخادم موزّع على أربع طبقات:

1. **PostgreSQL** (`supabase/postgres:17.6.1.170`):
   - السياسات (RLS) والدوال (`SECURITY DEFINER` / `INVOKER`) والمحفزات؛
   - مخطط مخفي `app_private` لا تبلغه أدوار API.

   ✅ `deploy/docker-compose.yml:66-72`؛ 🔎 تفاصيل `app_private` من `CLAUDE.md` و`supabase/migrations/`.
2. **PostgREST v12.2.3:** يعرض المخططين `public` و`storage` فقط، كواجهة REST للجداول والدوال (`/rest/v1/rpc/<name>`) ✅ (`deploy/docker-compose.yml:122-123`).
3. **Edge Functions** على `supabase/edge-runtime:v1.76.2`: 18 دالة خلف موجّه `main` ✅ (`deploy/docker-compose.yml:556-557`، `supabase/functions/main/index.ts:203-262`).
4. **خدمة Python** `export-service` (Starlette وuvicorn وopenpyxl) لكتابة Excel ✅ (`deploy/export-service/export_service/main.py:47-81`، `deploy/export-service/requirements.txt`).

| المكوّن الذي يطلبه الموجز | موجود؟ | التفصيل |
|---|---|---|
| Supabase Integration | ✅ نعم، مستضاف ذاتيًا لا Supabase Cloud | `deploy/docker-compose.yml:1-5` |
| Edge Functions | ✅ نعم: 18 دالة و74 وحدة مشتركة في `_shared` | `ls supabase/functions` |
| Server-side Services | ✅ جزئيًا: `export-service` فقط، وبوابتا nginx اختياريتان لـ OSRM والـ geocoder الخاصين بالشريك | `deploy/docker-compose.yml:632`، `:809-811`، `:875-877` |
| REST Endpoints | ✅ PostgREST التلقائي، وكل دالة طرفية نقطة `POST /functions/v1/<name>[/route]`، و`POST /export/v1/workbook` | `deploy/kong.yml:123-298`؛ `export_service/main.py:81` |
| RPC Functions | ✅ كثيرة (SECURITY DEFINER للكتابات التي تمنعها RLS، وRPCs المنصة المدققة). عددها الدقيق خارج هذا الجزء | 🔎 `supabase/migrations/` (305 ملفًا) |
| Background Processes | ⚠️ لا عامل خلفي دائم. كل ما يعمل في الخلفية أسطر cron على المضيف تستدعي دالة طرفية أو SQL | ✅ `supabase/functions/notify-expiries/index.ts:1-56`؛ `deploy/otp-housekeeping.sh:8-13` |
| Scheduled Jobs | ✅ على المضيف لا في المستودع: إشعارات/Abrechnung/سحب Uber (نبضة كل 10 دقائق إلى `notify-expiries`)، وتنظيف OTP، وحذف سجل التدقيق القديم، والنسخ الاحتياطي اليومي، وحارس Caddy (systemd) | 🔎 `HANDOFF.md:240`، `:265`؛ ✅ `deploy/caddy/el-professor-caddy-guard.{path,service,timer}`؛ ❓ أسطر cron نفسها |
| External APIs | ✅ Uber (عبر الشريك Reidey)، وReidey، وGoogle OAuth (GoTrue)، وResend (SMTP)، وAnthropic (`extract-receipt`)، وOSRM وNominatim (لدى الشريك) | `supabase/functions/main/index.ts:98-170`؛ `deploy/.env.example` (أسماء فقط) |
| Event Processing | ⚠️ محفزات PostgreSQL فقط (تدقيق كتابات الدعم، حماية حقول الرحلات، إعادة احتساب الاشتراك…)، وRealtime لقناة `company_settings` واحدة. لا طابور رسائل | ✅ `src/contexts/CompanySettingsContext.tsx:130`؛ 🔎 المحفزات من `CLAUDE.md` |
| Authentication Services | ✅ GoTrue v2.190.0 (كلمة مرور، وGoogle خلف مفتاح، وPasskeys خلف مفتاح، ورموز OTP خاصة عبر `otp-request` / `otp-verify`) | `deploy/docker-compose.yml:143-169`؛ `supabase/functions/main/index.ts:81` |
| File Processing Services | ✅ storage-api v1.19.3 (ملفات على قرص المضيف، volume `storage-data`)، و`export-service` لـ Excel. PDF وOCR في المتصفح | `deploy/docker-compose.yml:467-468`، `:1053` |

#### الدوال الطرفية (Edge Functions)

✅ من `supabase/functions/*/index.ts` و`supabase/functions/main/index.ts:81-170`. عمود «مستدعو `src`» = عدد ملفات `src` (بلا اختبارات) التي تذكر اسم الدالة.

| الدالة | عامة؟ | بيئة إضافية فوق الأساس (`SUPABASE_URL`، `SUPABASE_ANON_KEY`، `APP_URL`، `EXTRA_CORS_ORIGINS`) | الغرض | مستدعو `src` |
|---|---|---|---|---|
| `company-signup` | نعم (مفتاح anon) | service role، OTP، SMTP | تسجيل شركة ومالكها | 2 |
| `otp-request` | نعم | service role، OTP، SMTP | إرسال رمز لمرة واحدة | 2 |
| `otp-verify` | نعم | service role، OTP، SMTP | التحقق من الرمز وإصدار جلسة | 3 |
| `manage-users` | لا | service role، OTP، SMTP | إدارة حسابات الشركة | 9 |
| `platform-staff` | لا | service role، OTP، SMTP | فريق المنصة وتغيير البريد بلا رمز | 10 |
| `generate-activation-code` | لا | service role، SMTP | رموز التفعيل وإرسالها | 1 |
| `notify-expiries` | لا (يقارن الـ bearer بمفتاح service role) | service role، SMTP، `PARTNER_SEAL_KEY`، `PARTNER_REIDEY_BASE_URL` | ثلاث مهام: TÜV، `abrechnung`، `uber_pull` (ومعها `uber_history`) | 0 (cron) |
| `oauth-account` | لا | service role | تسوية حساب Google | 4 |
| `send-document` | لا | service role، SMTP | إرسال مستند إلى صاحبه | 1 |
| `partner-intake` | لا (السلطة ترويسة `X-Partner-Key`) | service role، partner | ملاحظات وإيصالات تطبيق السائق | 1 |
| `partner-connect` | لا | service role، partner | ربط أسطول الشريك | 1 |
| `partner-pull` | لا | service role، partner | سحب قائمة سائقي الشريك | 2 |
| `uber-earnings-pull` | لا | service role، partner | سحب أرباح Uber يدويًا | 3 |
| `travel-route` | لا | — | زمن الطريق عبر OSRM | 4 |
| `geocode-address` | لا | — | ترميز العناوين عبر Nominatim | 3 |
| `validate-discount-code` | لا | service role | التحقق من رمز الخصم | 1 |
| `update-income-weeks` | لا | — | ترحيل قديم لأوصاف أسابيع `income` | **0** |
| `extract-receipt` | لا | `ANTHROPIC_API_KEY` | OCR بـ Claude عبر `receipt_ocr_allow()` | **0** (الشريك وفق التعليق) |

**كيف يعمل الموجّه** ✅ (`supabase/functions/main/index.ts:203-262`):

1. لـ `PUBLIC_FUNCTIONS` يطلب مفتاح anon نفسه.
2. لغيرها يطلب JWT موقّعًا بـ `JWT_SECRET`.
3. ثم يبحث عن مدخل في `FUNCTION_ENV`، ويغلق عند غيابه (404).
4. ثم يتحقق من وجود الملف.
5. ثم ينشئ عاملًا بحدود 256 MB و60 ثانية، ولا يمرّر إليه إلا متغيرات قائمته.

⚠️ **تحقق JWT هنا توثيق لا تفويض:** مفتاح anon نفسه JWT موقّع بالسر ذاته، فيعبر بوابة الدوال «غير العامة» أيضًا. التعليق يقرّ بذلك صراحة (`supabase/functions/main/index.ts:126-131`). كل دالة تتحقق من الجلسة والدور بنفسها. 🔎 لم يُفحص هنا أن كل دالة ترفض مفتاح anon. هذا لجزء الأمن، وهو مسجّل ISSUE 01-06.

#### المهام المجدولة والخلفية (Scheduled / Background)

| المهمة | المحرّك | أين تُعرَّف | الحالة |
|---|---|---|---|
| إشعارات TÜV (يومية) | cron المضيف ← `notify-expiries` (جسم بلا `job`) | 🔎 `HANDOFF.md:1075` (07:10) | IMPLEMENTED؛ السطر ❓ على المضيف |
| Abrechnung الأسبوعية وتذكيرها | نبضة `*/10` ← `{"job":"abrechnung"}` | ✅ `supabase/functions/notify-expiries/index.ts:30-37` | IMPLEMENTED |
| سحب Uber الصباحي (7 أيام) وإعادة بناء التاريخ | نبضة ← `{"job":"uber_pull","mode":"send"}` | ✅ `supabase/functions/notify-expiries/index.ts:20-29`؛ 🔎 `HANDOFF.md:240`، `:265` | IMPLEMENTED |
| تنظيف رموز OTP والتسجيلات غير المؤكدة | `deploy/otp-housekeeping.sh` ← `/etc/cron.d/el-professor-otp` | ✅ `deploy/otp-housekeeping.sh:8-13` | IMPLEMENTED (تثبيت يدوي) |
| حذف سجل تدقيق المنصة القديم (12/36 شهرًا) | cron ← `app_private.platform_audit_purge()` | 🔎 `CLAUDE.md` *Platform staff* | IMPLEMENTED (تثبيت يدوي) ❓ |
| النسخ الاحتياطي اليومي | `deploy/backup-<PROJECT_NAME>.sh` ← `cron.daily` | ✅ `deploy/backup-<PROJECT_NAME>.sh:30-31` | ⚠️ انظر الملاحظة أدناه |
| إعادة قسم Caddy الذي يمحوه نشر الشريك | `deploy/caddy/guard.sh` بوحدة systemd path وtimer | ✅ `deploy/caddy/el-professor-caddy-guard.path`، `.timer` | IMPLEMENTED (تثبيت يدوي) |
| ممسحتا الاشتراك الليليتان (`subscription_invoices_apply_all`، `recompute_all_company_subscriptions`) | — | 🔎 `CLAUDE.md`: «nothing calls them» | NOT IMPLEMENTED (لا cron، عن قصد) |

⚠️ **نسخة سكربت النسخ الاحتياطي في المستودع قديمة وناقصة** (ISSUE 01-16):

- **ما في المستودع:** `deploy/backup-<PROJECT_NAME>.sh:30-31` (اسم الملف الفعلي يحمل قيمة `PROJECT_NAME` لمكدّس الإنتاج، وأُخفيت هنا عمدًا؛ الملف الآخر `deploy/backup-ridy.sh` للشريك) يفرّغ ثلاثة مخططات فقط (`--schema=public --schema=auth --schema=storage`)، ويحتفظ 30 يومًا (`:36`).
- **ما يغيب عنه:** `app_private`، وفيه `platform_staff` وإعدادات المنصة وسجل التدقيق وتحديات OTP، و`app_meta`، وفيه سجل الترحيلات.
- **ما تصفه الوثائق:** `HANDOFF.md:1904` يصف نسخة المضيف بأنها «five schemas» مع «44 kept». و`Docs/operating-rules.md:55-62` يقول إن النسخة الاحتياطية «exist only on the VPS and are in no repository»، وإنها أسقطت `app_private` خمسة أيام سابقًا.

إذن نسخة المضيف (❓ لم تُفحص) تختلف عن نسخة المستودع. من يعيد تثبيت نسخة المستودع يعيد الخلل الذي وصفته `operating-rules.md` بالضبط: استرجاع «يبدو سليمًا» بلا سجل تدقيق ولا فريق منصة. ولا يُنسخ محتوى ملفات storage (الـ volume) أصلًا، فالمفرَّغ هو الصفوف فقط (🔎 `HANDOFF.md:1904`). 💡 مزامنة نسخة المستودع مع المضيف، أو حذفها مع إحالة صريحة، وإضافة نسخ لملفات volume `storage-data`.

#### واجهات خارجية (External APIs) وكيف يتصل بها النظام

| الخدمة الخارجية | من يتصل بها | كيف | الدليل |
|---|---|---|---|
| Reidey (الشريك، ومن خلاله Uber) | `partner-connect`، `partner-pull`، `uber-earnings-pull`، `notify-expiries` (`uber_pull`، `uber_history`) | HTTPS إلى `PARTNER_REIDEY_BASE_URL` برمز مختوم (`PARTNER_SEAL_KEY`) يُفتح داخل الدالة فقط | ✅ `supabase/functions/main/index.ts:98-150`، `supabase/functions/partner-pull/index.ts:1` |
| تطبيق سائق Reidey (اتجاه معاكس) | `partner-intake` | الشريك يرسل الملاحظات والإيصالات، والسلطة ترويسة `X-Partner-Key` | ✅ `supabase/functions/main/index.ts:126-132` |
| Google OAuth | GoTrue نفسه | مفتاح `GOOGLE_SIGNIN_ENABLED` ومعرّف العميل وسرّه | ✅ `deploy/docker-compose.yml:176-195` |
| Resend (بريد) | GoTrue ودوال `_shared/mail.ts` | SMTP على المنفذ 2587 (STARTTLS). على staging يمر البريد عبر Mailpit الذي يرحّل إلى Resend | 🔎 `CLAUDE.md` *Known defects*؛ ✅ `deploy/docker-compose.yml:1020-1026` |
| Anthropic | `extract-receipt` فقط | Anthropic SDK بالمفتاح `ANTHROPIC_API_KEY` | ✅ `supabase/functions/extract-receipt/index.ts:39`، `supabase/functions/main/index.ts:164` |
| OSRM وNominatim (يشغّلهما الشريك على المضيف نفسه) | `travel-route`، `geocode-address` | عبر بوابتي nginx في المكدّس (`deploy/osrm-gateway.conf`، `deploy/geocoder-gateway.conf`) على الشبكة المشتركة | ✅ `supabase/functions/main/index.ts:155-161`، `deploy/docker-compose.yml:809`، `:875` |
| Tesseract (OCR) | المتصفح | مكتبة `tesseract.js` محليًا، لا خدمة خارجية | ✅ `src/utils/receiptOcr.ts` |

### 2.3 Infrastructure

#### Hosting

✅ خادم VPS واحد يشغّل مكدّسين كاملين منفصلين لـ El-Professor: production وstaging. يشاركهما على الخادم نفسه مشروع آخر هو منتج الشريك (ridy/Reidey)، وهو صاحب المنفذين 80 و443 عبر Caddy الخاص به (`deploy/caddy/elprofessor.caddy:1-15`).

- **التوجيه:** كتل مواقع El-Professor قسم موسوم في نهاية ملف Caddy الخاص بالشريك. نشر الشريك يمحو هذا القسم، فيعيده حارس systemd خلال ثوانٍ (`deploy/caddy/guard.sh`، `el-professor-caddy-guard.path/.timer`).
- **الشبكة:** المكدّسات لا تنشر منافذ على المضيف (عدا 127.0.0.1:8025 لـ Mailpit). تنضم إلى شبكة الشريك الخارجية `ridy_default`، ويصلها Caddy باسم الحاوية ✅ (`deploy/docker-compose.yml:1045-1046`، `:1063-1065`).
- **اسم مشروع compose:** قيمة `PROJECT_NAME` تحدد أسماء volumes الإنتاج، فتغييرها يُظهر قاعدة فارغة. لا قيمة افتراضية لها عن قصد. 🔎 `CLAUDE.md` *Environments*؛ ✅ ورود `PROJECT_NAME` في compose.

#### البيئات (Development / Staging / Production)

| البيئة | الويب | الـ API | الفرع / الإطلاق | ملاحظات |
|---|---|---|---|---|
| Development | `npm run dev` (خادم Vite) | أي Supabase يشير إليه `.env` المحلي | — | بلا Docker محليًا وفق `CLAUDE.md`؛ معاينة التصميم مفعّلة في dev |
| Staging | `https://app.elprofessor.eu` (خلف `basic_auth` يحقنه الحارس بدل العلامة `__STAGING_WEB_AUTH__`) | `https://api-staging.elprofessor.eu` | كل push إلى `staging` | لافتة «STAGING»، Mailpit، نسخة من بيانات الإنتاج 🔎 |
| Production | `https://elprofessor.eu` (و`www` يحوّل إليه) | `https://api.elprofessor.eu`، والنطاق `.de` القديم يحوّل أو يوجّه إلى المكدّس نفسه «so existing links and mails still land» | زر يدوي (`workflow_dispatch` مع تأكيد `production`) | — |

✅ `deploy/caddy/elprofessor.caddy:23-24`، `:46-50`، `:82-123`؛ `deploy/caddy/guard.sh:56-84`؛ `.github/workflows/deploy.yml:38-60`، `:104-125`.

⚠️ **فرق مع `CLAUDE.md`:** يصف الملف موقع staging بأنه يُدخل إليه بحسابات الإنتاج المنسوخة، ولا يذكر طبقة `basic_auth` في Caddy أمام ويب staging (`deploy/caddy/elprofessor.caddy:85-92`). 🔎 هذه طبقة حماية إضافية حقيقية. ملفات e2e تحمل أسماء `E2E_STAGING_USER` و`E2E_STAGING_PASS` لها ✅ (`e2e/.env.example`).

ℹ️ يوجد في الملف موقع ثالث، `openpyxl.elprofessor.eu`: مشروع منفصل مفتوح بلا تسجيل دخول، يُثبَّت بسكربته الخاص، وليس جزءًا من هذا المستودع ✅ (`deploy/caddy/elprofessor.caddy:160-200`). ❓ لم يُفحص.

#### Build وCI/CD

```mermaid
flowchart LR
  PR["Pull Request → staging / main"] --> PC["pr-checks.yml:<br/>build-and-test · export-service · osrm · geocoder · osrm-gateway · rls-kit"]
  PUSHS["push → staging"] --> DS["deploy.yml / deploy-staging:<br/>npm ci → npm run build (vars VITE_*) → Bundle-Prüfung → .github/actions/host release staging"]
  PUSHM["push → main"] --> VM["deploy.yml / verify-main:<br/>nur Build, kein Deploy"]
  WD["workflow_dispatch auf main<br/>+ confirm = production"] --> DP["deploy-production:<br/>status staging → main-Baum == Staging-Release? → Build → host release production"]
  RB["rollback.yml (workflow_dispatch)"] --> HR["host: rollback env"]
  DS --> W["Host-Wrapper el-professor-release<br/>(deploy/ci-release.sh: release · rollback · status)"]
  DP --> W
  HR --> W
  W --> D["deploy/deploy.sh:<br/>Guards → Migrationen → Kong → Bundle → Health"]
```

**سكربت `build`** (`package.json`) ✅ ينفّذ بالترتيب:

1. typecheck ratchet؛
2. style ratchet؛
3. `vitest run`؛
4. `vite build`؛
5. بناء قوالب البريد.

**نسخة Node:** 24 (`.nvmrc`) ✅.

**فحوص حزمة الإنتاج** ✅ (`.github/workflows/deploy.yml:168-180`). يجب أن:

- تشير الحزمة إلى `api.elprofessor.eu` لا إلى staging؛
- لا تحوي الكلمة `service_role`؛
- لا تحوي معاينة التصميم؛
- لا يُضبط فيها `VITE_DEPLOY_ENV` بقيمة غير `production`.

**ترقية production** ✅ (`.github/workflows/deploy.yml:126-150`):

- تسأل المضيف عمّا يشغّله staging (`status`).
- ترفض إن لم يكن الإطلاق `ok`.
- ترفض إن لم تكن شجرة `main` مطابقة لإطلاق staging.

**الإطلاق على المضيف** (`deploy/deploy.sh`، 1369 سطرًا؛ 🔎 تفاصيله في `CLAUDE.md` *Environments*، لم يُقرأ السكربت كاملًا هنا):

- حرّاس `.env`؛
- لقطة `pg_dump` قبل الترحيلات على production؛
- الترحيلات، كل ملف في معاملة واحدة مع سطره في `app_meta.schema_migrations`؛
- إعادة إنشاء Kong مع فحص أن المسارات المغلقة تردّ 403؛
- تبديل الحزمة وبقية المكدّس؛
- فحوص الصحة: `version.txt`، إعدادات GoTrue، ومجس `/export/v1/workbook`.

**الحقبة الحالية للمخطط:** `deploy/SCHEMA_EPOCH` = 3 ✅. التراجع لا يعبر حقبة.

#### متغيرات البيئة (الأسماء فقط)

✅ الأسماء من `.env.example` و`deploy/.env.example` و`e2e/.env.example` و`deploy/docker-compose.yml` و`supabase/functions/main/index.ts` و`.github/workflows/deploy.yml`. لم يُفتح أي ملف `.env` آخر. ⚠️ `.env.production` متتبَّع في git ولم يُفتح (ISSUE 01-15).

| المجموعة | الأسماء | الغرض |
|---|---|---|
| واجهة (وقت البناء، GitHub vars) | `VITE_SUPABASE_URL`، `VITE_SUPABASE_ANON_KEY`، `VITE_APP_URL`، `VITE_DEPLOY_ENV` | عنوان الـ API، والمفتاح العام anon، والأصل في روابط البريد، وتمييز البيئة (لافتة، إخفاء روابط، معاينة التصميم) |
| أسرار CI | `DEPLOY_SSH_KEY`، `DEPLOY_KNOWN_HOSTS`، `DEPLOY_HOST` | مفتاح النشر المقيَّد بالـ wrapper، ومفتاح المضيف المثبَّت، والعنوان |
| قاعدة البيانات وJWT | `POSTGRES_PASSWORD`، `JWT_SECRET`، `JWT_EXPIRY`، `ANON_KEY`، `SERVICE_ROLE_KEY`، `DB_MEM_LIMIT` | كلمة مرور Postgres، وسر توقيع الرموز، والمفتاحان المشتقان، وحد الذاكرة |
| عناوين | `PUBLIC_URL`، `APP_URL`، `KONG_BIND_PORT`، `EXTRA_CORS_ORIGINS` | أصل الـ API العام، وأصل الويب (CORS وروابط)، ومنفذ Kong الداخلي، وأصول CORS إضافية |
| بريد | `SMTP_HOST`، `SMTP_PORT`، `SMTP_USER`، `SMTP_PASS`، `SMTP_SENDER`، `SMTP_SENDER_NAME`، `MAILPIT_RELAY_ALL` | خادم SMTP (Resend أو Mailpit)، والمرسل، وترحيل Mailpit على staging |
| OTP | `OTP_PEPPER` | مفتاح HMAC لرموز المرة الواحدة؛ يجب ألا يُشارَك بين البيئتين |
| الشريك | `PARTNER_SEAL_KEY`، `PARTNER_REIDEY_BASE_URL` | ختم رمز الشريك المخزَّن، وعنوان API الشريك |
| Google | `GOOGLE_SIGNIN_ENABLED`، `GOOGLE_CLIENT_ID`، `GOOGLE_CLIENT_SECRET`، `GOOGLE_CLIENT_SHARED` | مفتاح الميزة، وعميل OAuth، والتصريح بمشاركة العميل بين البيئتين |
| Passkeys | `PASSKEY_SIGNIN_ENABLED`، `PASSKEY_RP_ID`، `PASSKEY_RP_DISPLAY_NAME`، `PASSKEY_RP_ORIGINS`، `PASSKEY_CHALLENGE_EXPIRY`، `PASSKEY_MAX_PER_USER`، `RATE_LIMIT_PASSKEY` | إعداد WebAuthn في GoTrue |
| إشعارات أمان GoTrue | `NOTIFY_PASSWORD_CHANGED`، `NOTIFY_EMAIL_CHANGED`، `NOTIFY_PHONE_CHANGED`، `NOTIFY_IDENTITY_LINKED`، `NOTIFY_IDENTITY_UNLINKED`، `NOTIFY_MFA_FACTOR_ENROLLED`، `NOTIFY_MFA_FACTOR_UNENROLLED` | تشغيل رسائل التنبيه الأمنية |
| حدود GoTrue | `RATE_LIMIT_TOKEN`، `RATE_LIMIT_VERIFY`، `RATE_LIMIT_OTP`، `RATE_LIMIT_EMAIL_SENT` | حدود لكل عميل (مفتاحها `X-Client-IP`) |
| Realtime | `REALTIME_ENC_KEY`، `REALTIME_SECRET_KEY_BASE` | تشفير خدمة Realtime |
| تشغيل وموارد | `PROJECT_NAME`، `CPU_SHARES`، `OSRM_MEM_LIMIT`، `KONG_CONFIG_SHA`، `NGINX_CONFIG_SHA`، `OSRM_GATEWAY_CONFIG_SHA`، `GEOCODER_CONFIG_SHA` | اسم مشروع compose (لا قيمة افتراضية)، والحصص، وبصمات ملفات الإعداد لإعادة إنشاء الحاوية المعنية فقط |
| دوال فقط | `SUPABASE_URL`، `SUPABASE_ANON_KEY`، `SUPABASE_SERVICE_ROLE_KEY`، `ANTHROPIC_API_KEY` | ما يمرّره الموجّه لكل دالة وفق `FUNCTION_ENV` |
| خدمة Excel | `GOTRUE_URL` | للتحقق من المتصل (`/auth/v1/user`) |
| e2e | `E2E_BASE_URL`، `E2E_API_URL`، `E2E_ANON_KEY`، `E2E_ADMIN_EMAIL`، `E2E_ADMIN_PASSWORD`، `E2E_MAILPIT_URL`، `E2E_MAILPIT_USER`، `E2E_MAILPIT_PASS`، `E2E_STAGING_USER`، `E2E_STAGING_PASS`، `E2E_SSH_HOST`، `E2E_RESET_EMAILS` | اختبارات Playwright ضد staging فقط |

#### طوبولوجيا التشغيل

```mermaid
flowchart TB
  B["Browser (SPA)"] -->|HTTPS| C["Caddy des Partners :443<br/>(Abschnitt El-Professor, Guard)"]
  C -->|"elprofessor.eu / app.elprofessor.eu"| WEB["web: nginx 1.27<br/>(dist/, SPA-Fallback)"]
  C -->|"api.elprofessor.eu / api-staging.elprofessor.eu<br/>+ X-Client-IP"| K["Kong 2.8.1"]
  K -->|/auth/v1| GT["GoTrue v2.190.0"]
  K -->|"/auth/v1/signup|otp|magiclink"| X["403 request-termination"]
  K -->|/rest/v1 key-auth| PR["PostgREST v12.2.3"]
  K -->|/storage/v1| ST["storage-api v1.19.3<br/>(volume storage-data)"]
  K -->|/functions/v1| FN["edge-runtime v1.76.2<br/>Router main → 18 Funktionen"]
  K -->|/export/v1| EX["export-service (Python/openpyxl)"]
  K -->|/realtime/v1 key-auth| RT["realtime v2.34.7"]
  PR --> DB[("Postgres 17.6<br/>public · app_private · app_meta · auth · storage")]
  GT --> DB
  ST --> DB
  RT --> DB
  FN --> K
  EX -->|/auth/v1/user| GT
  FN -->|HTTPS| REI["Reidey / Uber"]
  FN -->|SMTP 2587| RS["Resend"]
  GT -->|SMTP| RS
  FN --> OG["osrm-gateway / geocoder-gateway (nginx)"] --> RID["OSRM / Nominatim des Partners"]
  FN -->|HTTPS| AN["Anthropic (nur extract-receipt)"]
  MP["Mailpit (nur staging)"] -. Relay .-> RS
  CRON["Host-Cron"] -->|"POST /functions/v1/notify-expiries"| K
```

✅ `deploy/docker-compose.yml:66-1065`، `deploy/kong.yml:60-360`، `deploy/caddy/elprofessor.caddy:17-123`.

### 2.4 File Processing

| النوع | موجود؟ | أين وكيف | الدليل |
|---|---|---|---|
| **XLSX import** | ✅ IMPLEMENTED | 1. استيراد Fahrtenbuch في المتصفح بـ SheetJS (`XLSX.read`).<br/>2. يُرفع الملف الأصلي إلى bucket `fahrtenbuch-files`.<br/>3. الرحلات تُدرج بدفعات من 200.<br/>4. القراءة نفسها موجودة في الـ Wizard التاريخي، وفي `fahrtenbuchExport.ts` لوضع «original». | `src/components/FahrtenbuchImportModal.tsx:471`، `:826`؛ `src/hooks/useFahrtenbuch.ts:373-379`، `:464-476`؛ `src/components/HistoricalWorkingHoursWizard.tsx:4092`، `:6380` |
| **XLSX export (عمليات)** | ✅ IMPLEMENTED | 1. الصفحات تبني جدولًا.<br/>2. `deliverWorkbook` ترسله حمولةً (`workbookContract`، الإصدار 1) إلى `POST /export/v1/workbook`.<br/>3. خدمة Python تكتب الملف بـ openpyxl.<br/>4. عند فشل الخدمة لا يُنتج أي ملف، ولا fallback إلى JavaScript، عن قصد. | `src/utils/serviceWorkbookDownload.ts`، `src/lib/exportService.ts`، `src/lib/workbookContract.ts`؛ `deploy/export-service/export_service/main.py:81` |
| **XLSX export (مستندات قانونية/تخطيطية)** | ✅ IMPLEMENTED / LEGACY التقنية | Fahrtenbuch المصحَّح ووثائق الخطة الشهرية والـ Wizard ما زالت على SheetJS وExcelJS في المتصفح. ExcelJS يُحمَّل كسولًا. | `src/utils/styledWorkbookDownload.ts:402`؛ 🔎 قائمة الملفات في `CLAUDE.md` *Excel export service* |
| **CSV** | ⚠️ جزئي | لا تصدير CSV. نافذة استيراد Fahrtenbuch تقبل `.csv` في `accept`، ويمر الملف عبر `XLSX.read` نفسه. ❓ لم يُختبر سلوك ملف CSV فعلي. | `src/components/FahrtenbuchImportModal.tsx:826`؛ `grep text/csv` = ملف واحد |
| **PDF generation** | ✅ IMPLEMENTED (في المتصفح فقط) | jsPDF لـ Stundennachweis وGehaltsquittung وTrinkgeld-Quittung وMietwagenauftrag وملخص راتب السائق وفاتورة الاشتراك وإيصال Beleg. html2canvas لتحويل بطاقات وجداول إلى صور (صورة Abrechnung مثلًا). `window.print` لطباعة Gehaltsquittung. | `src/utils/stundennachweisPdfExport.ts`، `src/utils/driverSalaryPdf.ts`، `src/utils/subscriptionPdf.ts`، `src/utils/receiptPdf.ts`، `src/components/GehaltsquittungDocument.tsx`، `src/components/MietwagenauftragModal.tsx`، `src/components/TrinkgeldQuittungModal.tsx`، `src/pages/AbrechnungPage.tsx` |
| **PDF storage** | ✅ | ملفات Stundennachweis PDF تُرفع إلى `stundennachweise-pdfs`. النسخ الموقّعة من Gehaltsquittung تُرفع إلى `salary-receipts` باسم جديد في كل مرة، و`upsert: false`. | `src/components/MonatsplanungStundennachweisPreview.tsx:1731-1732`؛ `src/lib/salaryCashReceipts.ts:26`، `:319` |
| **PDF parsing / import** | ❌ NOT IMPLEMENTED | لا مكتبة لقراءة PDF، فلا `pdfjs`. | `package.json:44-55` |
| **Document Templates** | ⚠️ LEGACY / UNVERIFIED | 1. المستندات مبنية في الكود، لا من قوالب قابلة للتحرير.<br/>2. الجداول `document_templates` و`document_blocks` و`document_variables` لا يقرؤها إلا النسخ الاحتياطي.<br/>3. bucket `document-templates` لا يذكره الكود.<br/>4. قوالب البريد تُولَّد بـ `scripts/build-email-templates.mjs` إلى `public/email-templates/`، وقوالب رسائل الدوال قابلة للتجاوز من إعدادات المنصة (`mail.template.*`). | `src/utils/backup.ts`؛ `grep "'document-templates'"` = 0؛ `supabase/functions/_shared/mail-template.ts` |
| **JSON export** | ✅ PARTIALLY | Datensicherung تصدّر ملف `backup-<Datum>.json` من جداول الشركة. لا مسار استرجاع. | `src/utils/backup.ts:383`، `:477-491` |
| **JSON import** | ✅ محدود | فقط في `HistoricalHourTargetsManager`: استيراد أهداف الساعات التاريخية من ملف `.json`. | `src/components/HistoricalHourTargetsManager.tsx:274`، `:528` |
| **OCR** | ✅ IMPLEMENTED (محلي) + ⚠️ دالة خادم | 1. Tesseract في المتصفح لقراءة Beleg وعدّاد الكيلومترات. الصورة تُقرأ ثم تُرمى ولا تُرفع.<br/>2. الدالة `extract-receipt` (Claude vision) لا تستدعيها الواجهة. | `src/utils/receiptOcr.ts`، `src/components/ReceiptModal.tsx:115-116`؛ `supabase/functions/extract-receipt/index.ts:10-35` |
| **File storage (buckets)** | ✅ | 1. `fahrtenbuch-files`: ملفات الاستيراد الأصلية.<br/>2. `company-logos`: شعار الشركة برابط عام عبر `getPublicUrl`.<br/>3. `stundennachweise-pdfs`.<br/>4. `salary-receipts`.<br/>5. `documents`: أدلة الملاحظات، وصور إيصالات الشريك عبر `partner-intake`.<br/>التخزين storage-api على قرص المضيف (volume `storage-data`). | `src/pages/SettingsPage.tsx:176`؛ `src/utils/noteProvenance.ts:71`؛ `supabase/functions/partner-intake/index.ts:137`؛ `deploy/docker-compose.yml:467-468` |

**سياسات الملفات** 🔎 من `CLAUDE.md` *Multi-tenancy*؛ تفصيلها لجزء الأمن، و«غير مؤكد ضد قاعدة البيانات الحية»:

- **المفتاح:** أول مجلد في اسم الكائن هو `company_id`.
- **القراءة:** شرطها `get_user_company_id()`.
- **الكتابة:** العضوية أو جلسة دعم مفتوحة.

⚠️ **ملاحظة سلامة بيانات:** لا يوجد نسخ احتياطي لمحتوى ملفات الـ buckets في المستودع. سكربت النسخ يفرّغ صفوف مخطط `storage` لا الملفات (ISSUE 01-16، ISSUE 01-17).

### 2.5 مخطط المعمارية الشامل (Mermaid)

```mermaid
flowchart TB
  subgraph Client["Client — React 18 SPA (Vite, TypeScript)"]
    UI["Seiten & Komponenten<br/>(Radix + Tailwind-Tokens, i18n de/en/ar)"]
    CTX["Contexts: Auth · SuperAdmin · Plan · CompanySettings · AppConfig · Language · Theme · Toast · ExportPicker"]
    ENG["Reine Engines (src/utils):<br/>Phase 1/3/4, Clean Engine, Lohnart, Simulator, Schichtempfehlung"]
    DOC["Dokumente im Browser:<br/>jsPDF · html2canvas · SheetJS/ExcelJS · Tesseract-OCR"]
    SB["supabase-js Client<br/>(Session in localStorage)"]
    UI --> CTX --> SB
    UI --> ENG
    UI --> DOC
  end

  subgraph Edge["Rand (Host des Partners)"]
    CADDY["Caddy :443 (Abschnitt + Guard)<br/>HSTS, X-Frame-Options, X-Client-IP"]
  end

  subgraph Stack["Ein Stack je Umgebung (docker compose: production | staging)"]
    KONG["Kong 2.8.1 (deklarativ)"]
    AUTH["GoTrue (Passwort, Google*, Passkeys*)"]
    REST["PostgREST (public, storage)"]
    STOR["storage-api → Volume"]
    RT["Realtime (1 Kanal)"]
    FUNC["Edge Runtime: Router main + 18 Funktionen"]
    XLS["export-service (openpyxl)"]
    subgraph PG["PostgreSQL 17.6"]
      PUB["public: Geschäftstabellen + RLS (get_active_company_id)<br/>RPCs (SECURITY DEFINER / INVOKER)"]
      PRIV["app_private: OTP, platform_staff, Audit-Log, Settings, Uber-History"]
      META["app_meta.schema_migrations"]
    end
    WEB["nginx: dist/"]
    MAIL["Mailpit (nur staging)"]
  end

  subgraph Ext["Externe Dienste"]
    REIDEY["Reidey-API (Uber-Einnahmen, Fahrerliste)"]
    DRVAPP["Reidey-Fahrer-App (Belege, Notizen)"]
    RESEND["Resend SMTP"]
    GOOG["Google OAuth"]
    ANTH["Anthropic API"]
    ROUTE["OSRM / Nominatim (Partner)"]
  end

  HOST["Host: cron (notify-expiries, OTP-Pflege, Audit-Purge, Backup), systemd Caddy-Guard"]
  GH["GitHub Actions: pr-checks, deploy, rollback → el-professor-release → deploy.sh"]

  SB -->|HTTPS| CADDY
  CADDY --> WEB
  CADDY --> KONG
  KONG --> AUTH & REST & STOR & RT & FUNC & XLS
  REST --> PUB
  PUB --- PRIV
  AUTH --> PG
  STOR --> PG
  FUNC -->|service role / Nutzer-Token| KONG
  FUNC --> REIDEY & RESEND & ANTH & ROUTE
  DRVAPP -->|X-Partner-Key| CADDY
  AUTH --> GOOG
  AUTH --> RESEND
  MAIL -.-> RESEND
  XLS -->|/auth/v1/user| AUTH
  HOST --> KONG
  GH -->|SSH, restricted| HOST
```

\* خلف مفاتيح في `.env`. ✅ كل العقد من الملفات المذكورة في 2.1–2.4. العلاقات بين `public` و`app_private` 🔎 من `CLAUDE.md` وأسماء الترحيلات.

### 2.6 فروق بين `CLAUDE.md` (أو التعليقات) والكود

| # | ما يقوله النص | ما يفعله الكود | الدليل | ISSUE |
|---|---|---|---|---|
| 1 | ترتيب المزوّدات: `ThemeProvider → AuthProvider → ToastProvider → AppConfigProvider → App` (`CLAUDE.md:234`) | فوقها `LanguageProvider`، وبجانبها `EnvironmentBanner`، ومعها `ExportFailureBridge` و`ExportPickerProvider` | `src/main.tsx:16-27` | 01-02 |
| 2 | سلسلة بوابات من 9 خطوات (`CLAUDE.md:242` وما بعده) | 11 مرحلة على الأقل، مع `ModuleGate` و`CompanyAdminRoute` و`PlatformAccountGuard` و`tenantAccessGate`. Benutzer وRollen وEinstellungen مسجلة دائمًا ومحروسة بإعادة توجيه | `src/App.tsx:516-682`، `:320-330` | 01-03 |
| 3 | «Components call `supabase.from(...)` directly (~63 files)» (`CLAUDE.md:455`) | 79 ملفًا غير اختباري يحتوي `.from('` (يشمل `storage.from`) | عدّ `grep -l` | — (P3، معلوماتي) |
| 4 | `extract-receipt` «spends `ANTHROPIC_API_KEY` on any request that carries a valid token, and does no role or tenant check» (`CLAUDE.md:728`) | الدالة تتحقق عبر RPC `receipt_ocr_allow()` بصفة المتصل، مع ميزانية ساعية، وتعليقها يقول إن تطبيق سائق الشريك يستدعيها | `supabase/functions/extract-receipt/index.ts:10-35`، `:150` | 01-05 |
| 5 | «Nothing reads a flag yet» (`CLAUDE.md:439`) | `useFlag('travel_estimator')` مقروء | `src/hooks/useAppAddressLocator.ts:20` | 01-12 |
| 6 | compose: «publishes NO host ports at all» | Mailpit ينشر `127.0.0.1:8025` | `deploy/docker-compose.yml:34` مقابل `:1045-1046` | 01-04 |
| 7 | compose: «Mailpit accepts every message and delivers none» | `MP_SMTP_RELAY_CONFIG` و`MP_SMTP_RELAY_ALL` يرحّلان إلى Resend (وهو ما يقوله `CLAUDE.md` نفسه) | `deploy/docker-compose.yml:995` مقابل `:1020-1026` | 01-04 |
| 8 | الوحدة اسمها Bargeldbestand في الكود و`CLAUDE.md` | التسمية الظاهرة في الواجهة «Kassenbuch» | `src/i18n/de.ts:20` | 01-09 |
| 9 | `CLAUDE.md` لا يذكر حماية ويب staging | Caddy يحقن `basic_auth` أمام `app.elprofessor.eu` | `deploy/caddy/elprofessor.caddy:85-92`، `deploy/caddy/guard.sh:56-84` | — (معلوماتي) |
| 10 | `HANDOFF.md:1904`: النسخ الاحتياطي «five schemas» و«44 kept». `operating-rules.md:55`: السكربت على المضيف فقط | نسخة المستودع تفرّغ 3 مخططات وتحتفظ 30 يومًا | `deploy/backup-<PROJECT_NAME>.sh:30-31`، `:36` | 01-16 |
| 11 | «There is no application server of our own, with one small exception» | صحيح، مع ملاحظة أن 18 دالة طرفية تحمل منطقًا خادميًا معتبرًا (مثل إدارة المستخدمين وسحب Uber ومهام cron) | `supabase/functions/*` | — |

> ℹ️ **ملاحظة توقيت:** دوال الكتابة في لوحة المنصة وُصفت هنا وفق `2018fe6` فقط. دمج #446 (`e93cbfe`) على staging بعد بداية التدقيق قد يغيّر بعضها، ولم يُفحص.

---

## سجل النطاق لهذا الجزء (Scope Ledger)

### الملفات المفحوصة

**نحو 75 ملفًا قُرئت قراءة مباشرة** (كليًا أو بمقاطع `sed -n` حول نتائج `grep`)، **وأكثر من 600 ملف شملها العدّ والبحث** بـ `grep`/`wc`/`find`:

- 546 ملف مصدر غير اختباري في `src`؛
- 19 دليل دوال؛
- 305 ترحيلًا، شملتها أسماء الملفات فقط.

الملفات الرئيسية:

| المجال | الملفات |
|---|---|
| الواجهة | `package.json`، `vite.config.ts`، `tailwind.config.js`، `.nvmrc`، `src/main.tsx`، `src/App.tsx`، `src/lib/supabase.ts`، `src/lib/sessionPolicy.ts`، `src/lib/appConfig.ts`، `src/lib/driverLanguage.ts`، `src/i18n/index.ts`، `src/i18n/de.ts` (بـ `grep`)، `src/components/Sidebar.tsx`، `src/components/navVisibility.ts` |
| السياقات (9 ملفات) | `src/contexts/*`، خصوصًا `AuthContext.tsx` و`SuperAdminContext.tsx` و`PlanContext.tsx` و`CompanySettingsContext.tsx` و`AppConfigContext.tsx` |
| الصفحات والمكوّنات | `src/pages/CompanyPlannerPage.tsx`، `src/pages/MonthlyPlanEntryPage.tsx`، `src/pages/DataImportPage.tsx`، `src/pages/SettingsPage.tsx`، `src/pages/DocumentsPage.tsx`، `src/components/FahrtenbuchTripsView.tsx`، `src/components/FahrtenbuchImportModal.tsx`، `src/components/ReceiptModal.tsx`، `src/hooks/useFahrtenbuch.ts`، `src/hooks/useDatabase.ts`، `src/hooks/useAppAddressLocator.ts` |
| أدوات الملفات | `src/utils/backup.ts`، `src/utils/excelExport.ts`، `src/utils/styledWorkbookDownload.ts`، `src/lib/salaryCashReceipts.ts`، `src/utils/noteProvenance.ts`، `src/lib/driverNoteProvenance.ts`، `src/components/HistoricalHourTargetsManager.tsx` |
| الخادم | `supabase/functions/main/index.ts`، `supabase/functions/_shared/http.ts`، رؤوس `index.ts` للدوال الـ 18، `supabase/functions/extract-receipt/index.ts`، `supabase/functions/update-income-weeks/index.ts`، `supabase/functions/notify-expiries/index.ts`، `supabase/functions/partner-intake/index.ts` |
| البنية | `deploy/docker-compose.yml`، `deploy/kong.yml`، `deploy/nginx-spa.conf`، `deploy/caddy/elprofessor.caddy`، `deploy/caddy/guard.sh`، `deploy/backup-<PROJECT_NAME>.sh`، `deploy/backup-ridy.sh` (رأسه)، `deploy/otp-housekeeping.sh` (رأسه)، `deploy/SCHEMA_EPOCH`، `deploy/.env.example`، `.env.example`، `e2e/.env.example` |
| خدمة Excel | `deploy/export-service/export_service/{main.py,auth.py,limits.py}`، `requirements.txt`، `Dockerfile` |
| CI | `.github/workflows/{pr-checks,deploy,rollback}.yml`، `.github/actions/host/action.yml` (أسماء المدخلات) |
| الوثائق | `CLAUDE.md`، `HANDOFF.md` (أسطر محددة)، `Docs/operating-rules.md:55-72`، `README.md` (بنيته) |

### الجداول المحددة

**43 جدولًا** ذُكرت بالاسم في هذا الجزء، من استعلامات الشاشات و/أو أسماء الترحيلات. كلها «غير مؤكد ضد قاعدة البيانات الحية»، وتفصيل مخططها لأجزاء أخرى.

| المجموعة | الجداول |
|---|---|
| الشركة والحسابات | `companies`، `company_settings`، `company_modules`، `user_profiles`، `roles`، `role_permissions` |
| السائقون والمركبات | `drivers`، `driver_notes`، `cars`، `car_driver_assignments` |
| Fahrtenbuch | `fahrtenbuch_imports`، `fahrtenbuch_trips`، `fahrtenbuch_assignment_audit` |
| التخطيط | `company_planning_runs`، `monthly_planning_manual_exceptions`، `planning_finalizations`، `planning_run_adjustments`، `vehicle_day_plans`، `vehicle_day_shifts` |
| Steuerberater-Abgleich | `historical_reconciliations`، `historical_reconciliation_drivers`، `historical_reconciliation_wh_drivers`، `historical_driver_hour_targets`، `historical_wh_saved_plans` |
| المستندات | `saved_stundennachweise`، `document_templates`، `document_blocks`، `document_variables` |
| المال | `income`، `receipts`، `receipt_edits`، `fixed_costs`، `salaries`، `salary_payments`، `salary_cash_receipts`، `cash_movements`، `abrechnung_handovers`، `abrechnung_deliveries` |
| الشريك | `partner_connections`، `partner_driver_links`، `partner_receipt_submissions`، `uber_pull_runs`، `uber_pull_schedules` |

**Buckets:** 5 مستخدمة في الكود (`fahrtenbuch-files`، `company-logos`، `stundennachweise-pdfs`، `salary-receipts`، `documents`)، و1 غير مذكورة في الكود (`document-templates`).

### الوحدات والدوال والمحركات المحددة

| العنصر | العدد |
|---|---|
| مسارات تطبيق الشركة | 24 (منها 2 EXPERIMENTAL) |
| صفحات لوحة المنصة | 11 |
| وحدات الموجز الـ 14 | ربطها الجدول في 1.7: 9 تقابلها وحدة فعلية، و5 لا تقابلها وحدة باسمها (Firmenverwaltung، Lohnabrechnung، Buchhaltung، Integrationen، Arbeitsstunden كوحدة مستقلة) |
| دوال طرفية | 18، وموجّه واحد، و74 وحدة `_shared`. 2 منها بلا مستدعٍ في `src` |
| أوضاع تخطيط في `CompanyPlannerPage` | 3 (`new_month`، `historical_reconciliation`، `hist_working_hours`) |
| أوضاع في `/monatsplan` | 3 (`standard`، `schichten`، `simuliert`) |
| السياقات | 9 |
| خدمات compose | 13 (4 منها خلف profiles: `osrm` و`osrm-gateway` و`geocoder-gateway` و`mailpit`) |
| خدمات Kong | 7، ومنها `auth-v1-closed` |
| ملفات workflows | 3، فيها 10 jobs |
| مهام مجدولة | 7 معرّفة، و1 غير مثبتة عن قصد (ممسحتا الاشتراك) |

### القضايا (Issues)

```
ISSUE 01-01 | P2 | لا Content-Security-Policy على الويب ولا في Caddy، وجلسة GoTrue في localStorage (أثر XSS أكبر) | deploy/nginx-spa.conf:20-44; deploy/caddy/elprofessor.caddy:109-120; src/lib/supabase.ts:68-78 | verified
ISSUE 01-02 | P3 | CLAUDE.md يُسقط LanguageProvider وEnvironmentBanner وExportFailureBridge وExportPickerProvider من شجرة المزوّدات | src/main.tsx:16-27 | verified
ISSUE 01-03 | P3 | سلسلة البوابات في CLAUDE.md ناقصة (design preview، legal، profileLoaded، tenantAccessGate، PlatformAccountGuard، ModuleGate، CompanyAdminRoute) | src/App.tsx:516-682 | verified
ISSUE 01-04 | P3 | تعليقات compose متناقضة مع الإعداد: «NO host ports» مقابل 127.0.0.1:8025، و«delivers none» مقابل ترحيل Mailpit | deploy/docker-compose.yml:34; :995; :1020-1026; :1045-1046 | verified
ISSUE 01-05 | P3 | CLAUDE.md قديم بشأن extract-receipt (يقول بلا تحقق ولا مستدعٍ؛ الكود يتحقق عبر receipt_ocr_allow)، والمستدعي الخارجي غير مؤكد والمفتاح ما زال موجَّهًا | supabase/functions/extract-receipt/index.ts:10-35,150; supabase/functions/main/index.ts:164 | verified
ISSUE 01-06 | P2 | الدوال العامة (company-signup، otp-request، otp-verify) محمية بمفتاح anon العام فقط، والمفتاح نفسه JWT صالح يعبر بوابة الدوال غير العامة؛ لا captcha | supabase/functions/main/index.ts:81,126-131,215-225 | verified
ISSUE 01-07 | P3 | عميل Supabase يطبع حالة الإعداد في console في كل بناء، الإنتاج ضمنًا | src/lib/supabase.ts:48-53,83 | verified
ISSUE 01-08 | P3 | canEdit/canDelete يتجاهلان وسيطهما الأول ويرجعان «هل هو admin» بلا page key، وcanDelete يسأل صلاحية edit | src/contexts/AuthContext.tsx:869-873 | verified
ISSUE 01-09 | P3 | تسمية الواجهة «Kassenbuch» تخالف Bargeldbestand في الكود والوثائق | src/i18n/de.ts:20 | verified
ISSUE 01-10 | P3 | update-income-weeks دالة قديمة بلا مستدعٍ، وCORS ثابت '*'، وما زالت موجَّهة | supabase/functions/update-income-weeks/index.ts:5-8 | verified
ISSUE 01-11 | P3 | corsFor يرجع Access-Control-Allow-Origin: * عند غياب APP_URL وEXTRA_CORS_ORIGINS | supabase/functions/_shared/http.ts:70-72 | verified
ISSUE 01-12 | P3 | CLAUDE.md يقول لا شيء يقرأ علمًا، والكود يقرأ travel_estimator | src/hooks/useAppAddressLocator.ts:20 | verified
ISSUE 01-13 | P2 | استيراد Fahrtenbuch غير ذرّي: رفع ثم صف استيراد ثم دفعات رحلات، مع تراجع تعويضي من المتصفح قد يفشل | src/hooks/useFahrtenbuch.ts:373-533 | verified
ISSUE 01-14 | P3 | ModuleGate يفشل مفتوحًا عن قصد؛ الحاجز الفعلي هو RLS وrole_permissions | src/App.tsx:146-169 | verified
ISSUE 01-15 | P3 | .env.production متتبَّع في git (لم يُفتح؛ يُرجَّح أنه قيم VITE_ عامة) | .env.production (git ls-files) | unverified
ISSUE 01-16 | P2 | نسخة سكربت النسخ الاحتياطي في المستودع تفرّغ public/auth/storage فقط (بلا app_private وapp_meta) وتخالف وصف نسخة المضيف | deploy/backup-<PROJECT_NAME>.sh:30-31,36; HANDOFF.md:1904; Docs/operating-rules.md:55-62 | verified
ISSUE 01-17 | P1 | محتوى ملفات storage (volume storage-data: نسخ Gehaltsquittung الموقّعة، ملفات الاستيراد، صور إيصالات الشريك) لا ينسخه شيء وفق HANDOFF | HANDOFF.md:1904; deploy/docker-compose.yml:467-468 | inferred
```

### ما لم يُفحص

- **قاعدة البيانات الحية والمكدّسان الحيّان:** لا وصول. كل ادعاء عن الجداول والسياسات والدوال «غير مؤكد ضد قاعدة البيانات الحية».
- **`deploy/deploy.sh`:** لم يُقرأ كاملًا (1369 سطرًا)؛ اعتُمد وصف `CLAUDE.md`، ورؤوسه لأجزاء أخرى. ولم يُقرأ `deploy/ci-release.sh` إلا لأفعاله.
- **ما على المضيف وحده:** ملفات cron الفعلية، ونسخة سكربت النسخ الاحتياطي على المضيف، وتثبيت حارس Caddy.
- **المستدعي الخارجي لـ `extract-receipt` و`partner-intake`:** مستودع تطبيق الشريك لم يُفحص.
- **`.env.production` وكل ملف `.env*`:** عدا الأمثلة، عن قصد.
- **تفاصيل خارج نطاق هذا الجزء:** `AppLayout` و`AdminLayout` وصفحات اللوحة بالتفصيل، وكل RPC بمفرده، وسياسات RLS، ومحركات التخطيط والرواتب. هذه لأجزاء أخرى.
- **الفرق بين `2018fe6` و`e93cbfe`** (#446).
- **موقع `openpyxl.elprofessor.eu`:** مشروع آخر.
- **سلوك استيراد ملف CSV فعلي.**
