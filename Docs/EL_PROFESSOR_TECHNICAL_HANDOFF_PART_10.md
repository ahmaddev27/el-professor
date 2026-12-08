# الجزء 10 — استيراد وتصدير Excel (القسم 10 من البريف)
> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الملخّص التنفيذي

- **القرار نُفِّذ نصفه.** قرار المالك بأن يكتب openpyxl كلّ ملف تشغيلي يغطّي الجداول وتقرير Fahrtenanalyse وملفات المحاكي. لكن كلّ ملف **Fahrtenbuch قانوني** ما زال يكتبه SheetJS في المتصفح، ويحمل `Application=SheetJS`. وملفات ExcelJS تحمل `creator=ExcelJS` و`Application=Microsoft Excel` (ISSUE 10-01، 10-02).
- **لا يفقد أيّ مسار اليوم التاريخ الكامل.**
  - ✅ القيمة الأصلية محفوظة في `raw_data_json`، والبايتات الأصلية محفوظة في `fahrtenbuch-files`.
  - ✅ الصيغة تُعاد إلى الأرقام التسلسلية في أعمدة التاريخ الستة عند التصدير.
  - ✅ ما يضيع: كسور الثانية والثواني في الأعمدة المحسوبة. وفي معالج Arbeitsstunden يضيع التوقيت الصحيح، لأن الصفوف المرقّعة تُكتب بتوقيت المتصفح (§10.6).
- **أخطر ما وُجد:** يُسمّى التصدير القديم باسم ملف الاستيراد، و`writeFile` يأخذ الصيغة من الامتداد. فاستيراد `.csv` يُصدَّر CSV، بورقة واحدة، وبلا هروب من `=` (ISSUE 10-15).
- **تحقق شكلي:** فحص العناوين في تصدير التشغيلة المطبَّقة تكراري لا يفشل أبداً، ومستدعيان من ثلاثة يتجاهلان نتيجة التحقق (ISSUE 10-05).
- **ربط الصفوف:** معالج Arbeitsstunden يحدّد صفّ الورقة برقم لا يعدّ الصفوف الفارغة، فقد تُنسخ خلايا صفّ آخر (ISSUE 10-06).
- **الاستيراد:** ملف CSV بترميز UTF-8 بلا BOM يُقرأ Latin-1، والتاريخ `D/M/YYYY` يُقرأ بالترتيب الأمريكي (ISSUE 10-03، 10-04).
- **الخدمة نفسها سليمة:** عقد صارم، ونصّ لا يصبح صيغة أبداً، وحدود واضحة. العيب الوحيد أن انتهاء المهلة لا يحرّر خانة البناء (ISSUE 10-08).
- **المجموع:** 20 مسألة، لا P0 ولا P1، و7 P2، و13 P3.


## 10.1 المكتبات وإصداراتها، ومن يكتب كلّ ملف

✅ تحققتُ منه في الكود: يعمل في المنتج اليوم **ثلاثة كُتّاب** لملفات XLSX، ويقرأ الملفات قارئ واحد فقط.

| الدور | المكتبة والإصدار | مكان التثبيت | الحالة |
|---|---|---|---|
| القراءة (الاستيراد، وإعادة قراءة الملف الأصلي في معالج Arbeitsstunden) | SheetJS `xlsx` 0.20.3، من CDN SheetJS على شكل tarball | `package.json:55` | IMPLEMENTED |
| بنية بيانات وسيطة، وكاتب قديم عبر `XLSX.writeFile` | SheetJS 0.20.3 | `package.json:55` | LEGACY (مسارات Fahrtenbuch والخطة) |
| كاتب مُنسَّق (أنماط ودمج وتجميد) | ExcelJS 4.4.0، يُحمَّل كسولاً | `package.json:44`، `src/utils/styledWorkbookDownload.ts:400-424` | LEGACY |
| الكاتب الرسمي للقوائم التشغيلية | Python: `openpyxl==3.1.5`، `starlette==1.9.0`، `uvicorn==0.54.0`، مثبّتة بالـhash | `deploy/export-service/requirements.txt:16-22` | IMPLEMENTED |
| صورة الخدمة | `python:3.12-slim` مثبّتة بالـdigest، المستخدم 10001، عامل واحد، `--limit-concurrency 64` | `deploy/export-service/Dockerfile:8,27,35` | IMPLEMENTED |

✅ **يستورد `xlsx` خمسةَ عشر ملفاً من غير ملفات الاختبار.** وهي:
- `excelExport.ts`، `workbookPayload.ts`، `serviceWorkbookDownload.ts`، `tripAnalysisReport.ts`: مسار الخدمة.
- `fahrtenbuchExport.ts`، `monatsplanungXlsxExport.ts`، `monthlyPlanFahrtenbuchExport.ts`، `simulatedRides/marker.ts`، `fahreruebersichtExport.ts`: كتّاب قدامى.
- `styledWorkbookDownload.ts`: يحوّل كائن SheetJS إلى ExcelJS.
- `FahrtenbuchImportModal.tsx`، `fahrtenbuchImportParser.ts`: الاستيراد.
- `HistoricalWorkingHoursWizard.tsx`، `MonatsplanungStundennachweisPreview.tsx`، `MonatsplanungAssignmentPreview.tsx`: مكوّنات تكتب ملفات بنفسها.

✅ **خريطة كلّ استدعاء يسلّم ملفاً للمستخدم** (`grep` على `writeFile` و`deliverWorkbook` و`styledWorkbookBlob`):

| # | المُخرَج | الكاتب الفعلي | الموضع |
|---|---|---|---|
| W1 | القوائم التشغيلية (Fahrzeuge، Belege، Umsätze، Gehälter، Notizen، Werkstatt، Bargeldbestand، Benutzer، اللوحة…) | openpyxl عبر الخدمة | `src/utils/excelExport.ts:825-838` → `deliverWorkbook` |
| W2 | تقرير Fahrtenanalyse | openpyxl عبر الخدمة | `src/utils/tripAnalysisReport.ts:378` |
| W3 | ملفات المحاكي (تقرير Fahrtenbuch، Betriebsbericht، الإقفال) | openpyxl عبر الخدمة، بحمولة جاهزة | `src/pages/SimulatedRidesPage.tsx:339` → `deliverWorkbookPayload` |
| W4 | Fahrtenbuch من شاشة الرحلات، ومن معالج Brutto | SheetJS `XLSX.writeFile` | `src/utils/fahrtenbuchExport.ts:410` |
| W5 | ملف تدقيق Fahrtenbuch | SheetJS | `src/utils/fahrtenbuchExport.ts:582` |
| W6 | Fahrtenbuch لتشغيلة مُطبَّقة (`original`/`audit`) | SheetJS | `src/utils/monatsplanungXlsxExport.ts:442` |
| W7 | Fahrtenbuch الخطة الشهرية (PLANUNG) | SheetJS | `src/utils/monthlyPlanFahrtenbuchExport.ts:866` |
| W8 | Fahrtenbuch المعدَّل من معالج Arbeitsstunden، بنسختين: حيّة وإعادة تصدير من خطة محفوظة | SheetJS عبر `writeMarkedWorkbook` | `src/components/HistoricalWorkingHoursWizard.tsx:4282,4327,6528,6561` |
| W9 | Fahrerübersicht بصيغة الاستيراد | SheetJS عبر `writeMarkedWorkbook` | `src/utils/fahreruebersichtExport.ts:337` |
| W10 | Fahrerübersicht المنسّقة (ملخص الرواتب) | ExcelJS | `src/utils/fahreruebersichtExport.ts:247` |
| W11 | وثائق الخطة الشهرية (Lohn-Stundenübersicht وغيرها) | ExcelJS (`styledWorkbookBlob`) | `src/utils/monthlyPlanDocumentBuilders.ts:678` |
| W12 | Stundennachweis Prüfexport | SheetJS | `src/components/MonatsplanungStundennachweisPreview.tsx:1194` |
| W13 | Planqualität Prüfexport | SheetJS | `src/components/MonatsplanungAssignmentPreview.tsx:1246` |

🔎 مستنتج: قرار المالك في 19.10.2026، «كلّ ملف Excel تشغيلي يكتبه openpyxl» (CLAUDE.md، قسم *The Excel export service*)، **منفَّذ جزئياً**. يشمل W1 إلى W3 فقط. أمّا W4 إلى W13، وهي الملفات القانونية (Fahrtenbuch وملخص الرواتب)، فما زالت على SheetJS أو ExcelJS. ويعدّد CLAUDE.md هذا الاستثناء صراحةً على أنه «follow-up behind committed goldens». الحالة: **PARTIALLY IMPLEMENTED**.

✅ تعليق في `src/pages/StundennachweisPage.tsx:3595-3600` يقول إن W10 لم يعد يصل إليه أيّ عنصر في الواجهة، أي إنه شيفرة ميتة داخل ملف حيّ. وبحسب هذا التعليق يبقى W11 المستدعي الحيّ الوحيد لـExcelJS. ❓ لم أتحقّق بنفسي من انعدام كلّ مسار إلى W10، واعتمدتُ على التعليق.

## 10.2 مسار الاستيراد على مستوى Excel

> معنى أعمدة Fahrtenbuch، وقواعد الرفض، و`source_row_key`، ورفض الملف المكرّر كلّها في **الجزء 06** (§6.2.2، §6.3.3، §6.6.2). هذا القسم يقتصر على طبقة الملف نفسها: كيف يُقرأ الملف، وما الذي يصل إلى `raw_data_json`.

### 10.2.1 قراءة الملف

✅ تحققتُ منه في الكود (`src/components/FahrtenbuchImportModal.tsx`):

1. **الأنواع المقبولة:** `accept=".xlsx,.xls,.csv"` (`:826`). هذا تلميح لمتصفّح الملفات فقط وليس قيداً. لا يوجد في المودال أيّ حدّ لحجم الملف؛ بحثتُ بـ`grep` عن `size` و`maxSize` ولم أجد حدّاً. ISSUE 10-14.
2. **القراءة** (`:471`): `XLSX.read(data, { type: 'array', raw: true, cellDates: false })`.
   - خلية التاريخ في XLSX تصل **رقماً تسلسلياً** (serial)، ولا تصل كائن `Date` أبداً.
   - الخلية النصية تبقى نصاً.
   - صيغة الخلية `z` لا تُحفظ في أيّ مكان (`src/utils/fahrtenbuchExport.ts:99-103`).
3. **الورقة الأولى فقط** (`:474`). المشكلة مسجّلة في ISSUE 06-23. تُطبع أسماء الأوراق في console (`:473`، ISSUE 06-20).
4. **علامة المحاكاة:** تُفحص `findSimulationMarker` قبل حفظ البايتات (`:477-480`)، فيُرفض ملف `SIMULIERT`. التفصيل في §10.5.
5. **صفّ العناوين:** `detectHeaderRow` (`:272-285`) يمسح الصفوف 0 إلى 20، ويختار أول صفّ فيه **ثلاث خلايا على الأقل** يتضمّن نصُّ كلٍّ منها إحدى كلمات `HEADER_KEYWORDS` (`:108-111`). إن لم يجد، يعود إلى الصفّ 0.
6. **التحويل إلى صفوف** (`:493-497`): `sheet_to_json(ws, { defval: null, raw: true, range: headerRowIdx })`. أسماء الأعمدة تُؤخذ من `Object.keys(json[0])` (`:502`).
7. **بصمة الملف:** `checkFileFingerprint` (`:394-412`) يحسب SHA-256 على البايتات الخام (`sha256HexOfBytes`، `src/utils/fahrtenbuchImportParser.ts:798-801`)، ثم يسأل `findImportByFileHash`. وتفرض قاعدة البيانات `fahrtenbuch_imports_company_file_sha256_key` (`src/hooks/useFahrtenbuch.ts:185`).
8. **حفظ الملف الأصلي:** تُرفع البايتات كما هي إلى الدلو `fahrtenbuch-files` **قبل** كتابة صفّ الاستيراد (`src/hooks/useFahrtenbuch.ts:377-399`). إن فشل الرفع رُفض الاستيراد كلّه. ✅ هذا هو المصدر الوحيد للقيم غير المعدَّلة بأنواعها الأصلية، ويُعاد قراءته في W8.
   - 🔎 المسار المحفوظ يضيف `.xlsx` لكلّ اسم لا ينتهي به، ونوع المحتوى ثابت على xlsx (`:365-381`). لذلك يُحفظ ملف CSV باسم ونوع غير صحيحين. لا يكسر ذلك القراءة، لأن SheetJS يتعرّف على الصيغة من المحتوى. ISSUE 10-19.
9. **ما يُحفظ على صفّ الاستيراد:** `source_sheet_name`، و`source_columns_json` (الترتيب الأصلي للعناوين)، و`storage_path`، و`file_sha256` (`src/hooks/useFahrtenbuch.ts:416-419`).

### 10.2.2 سلوك SheetJS 0.20.3 الذي يحكم النتيجة

✅ تحققتُ منه في `node_modules/xlsx/xlsx.mjs`:

| السلوك | الأثر على الاستيراد | الموضع |
|---|---|---|
| مع `raw: true` يبقى كلّ حقل CSV نصاً | لا يتحوّل في CSV أيّ رقم أو تاريخ إلى رقم، فكلّ القيم تصل نصوصاً | `:9026` |
| يُخمَّن فاصل CSV من أول 1024 حرفاً، أو يُؤخذ من سطر `sep=` | ملف CSV ألماني مفصول بـ`;` يُقرأ صحيحاً إن كان الفاصل غالباً في البداية | `:8972` |
| يُفكّ ترميز UTF-8 **فقط عند وجود BOM**، وبدونه يصبح كلّ بايت حرفاً (Latin-1)، ولا يُمرَّر `codepage` | ملف CSV بترميز UTF-8 بلا BOM يحوّل ü وä وß إلى رموز مشوّهة في الأسماء والعناوين، فتفشل مطابقة السائق والسيارة وأسماء الأعمدة (ISSUE 10-03) | `:9095` |
| `sheet_to_json` يتخطّى الصفوف الفارغة (`blankrows` افتراضياً false) | رقم الصفّ المحفوظ لا يساوي رقم الصفّ في الورقة إذا وُجد صفّ فارغ (ISSUE 10-07) | `:27579` |
| لا يتخطّى الصفوف المخفية (`skipHidden` غير مضبوط) | صفّ مخفي في الملف يُستورد رحلةً (ISSUE 10-18) | `:27555-27556` |
| العنوان المكرّر يأخذ لاحقة `_1`، والعنوان الفارغ يصبح `__EMPTY` | عمودان باسم واحد يصلان إلى `raw_data_json` باسمين مختلفين، فلا يعود التصدير «بايت ببايت» (ISSUE 10-18) | `:27566`، `:27571` |

### 10.2.3 ما يصل إلى `raw_data_json` وإلى الأعمدة المحسوبة

✅ تحققتُ منه في `src/utils/fahrtenbuchImportParser.ts`:

- **`raw_data_json`** (`:1086`) هو كائن الصفّ كما أخرجه `sheet_to_json`، مع تحويل `undefined` إلى `null`. تبقى الأرقام أرقاماً (والتواريخ التسلسلية منها)، ويبقى النص نصاً كما هو، بما في ذلك `.SSS`. لا يدخله كائن `Date` في أيّ حال.
- **`source_row_index`** (`:1090`) يساوي `rowIdx + 1`، أي ترتيب الصفّ داخل مصفوفة `sheet_to_json` بعد صفّ العناوين وبعد حذف الصفوف الفارغة. ليس رقم الصفّ في Excel، ولا يُحفظ معه رقم صفّ العناوين.
- **الأعمدة المحسوبة** (`trip_date`، `start_time`، `end_time`، `start_at`، `end_at`، `duration_minutes`) تُشتقّ بالمحلّلات المفصّلة في §10.6. الجدول هناك يجيب على أسئلة البريف عن الصيغ الستّ.
- **حذف المكرّر قبل الحفظ:** الصفوف المرفوضة لتكرار المفتاح تُحذف قبل الإدراج (`src/hooks/useFahrtenbuch.ts:360-363`)، فعدد الرحلات المحفوظة قد يقلّ عن عدد صفوف الملف. التفصيل في الجزء 06 §6.6.2.

## 10.3 مسار التصدير عبر الخدمة (openpyxl)، الكُتّاب W1 إلى W3

الحالة: **IMPLEMENTED** للقوائم التشغيلية، ولتقرير Fahrtenanalyse، ولملفات المحاكي.

### 10.3.1 في المتصفح

✅ تحققتُ منه في الكود:

1. **بناء الورقة.**
   - `exportTableToExcel` و`exportSheetsToExcel` (`src/utils/excelExport.ts:825-838`) تبنيان كائن SheetJS عبر `buildPlainWorkbook` (`:798-823`) و`buildPlainSheet` (`:772-796`).
   - شكل الورقة: العناوين في A1 والبيانات من A2، بلا شريط عنوان، ولا سطر فلاتر، ولا مجاميع، ولا تذييل. هذا قرار المالك في 19.10.2026.
   - اسم الورقة هو `moduleName.slice(0, 31)` **بلا تنقية من المحارف المحظورة**. الأسماء المكرّرة تأخذ لاحقة ` (n)`. الخدمة ترفض الاسم غير الصالح بـ422 `invalid_sheet_name` (`deploy/export-service/export_service/contract.py:151-164`)، فالنتيجة رسالة خطأ ولا ملف، لا ملفاً تالفاً. ❓ لم أتحقّق من كلّ قيمة `moduleName` يمرّرها المستدعون. ISSUE 10-09.
2. **الأرقام والنِسب.**
   - تُكتب الأرقام بلا أيّ صيغة.
   - عمود النسبة يُضرب في 100 عبر `fractionToPercent` (`:768-770`)، ويحمل عنوانه `(%)`.
   - الأرقام غير المنتهية تمرّ عبر `asFiniteNumber` و`numericCell` (`:246-268`).
3. **التحويل إلى حمولة.** `workbookToPayload` (`src/utils/workbookPayload.ts`):
   - يمشي على `!ref` (`:33-58`) ويقصّ الخلايا الفارغة في الذيل (`:60-64`).
   - الخلية النصية الفارغة تصبح `null` (`:68`).
   - خلية من نوع `b` أو `d` أو `e` **ترمي خطأ** (`:72`)، فالقيمة المنطقية والتاريخ والخطأ لا تُرسل أبداً.
   - الرقم غير المنتهي يصبح `null` (`:77`).
   - الصيغة `z` تُبقى فقط إن كانت من القائمة المعروفة (`:78`).
4. **الإرسال.**
   - `deliverWorkbook` (`src/utils/serviceWorkbookDownload.ts:32-42`) أو `deliverWorkbookPayload` (`:50-62`) يرسلان إلى `src/lib/exportService.ts`.
   - المسار `POST /export/v1/workbook` عبر Kong، والمهلة 60 ثانية، ومع محاولة تحديث واحدة للتوكن وإعادة الإرسال عند 401.
   - `failureKind` (`:165-174`) يصنّف الفشل، و`acceptedWorkbook` (`:176-184`) يتحقّق من نوع الاستجابة.
   - **لا فحص للحجم قبل الإرسال**، وحدّ الخدمة (413) هو الحارس الوحيد.
5. **لا كاتب بديل.** عند الفشل تُعرض رسالة (`ExportFailureBridge`)، ولا يُنشأ أيّ ملف (CLAUDE.md، قسم الخدمة).

### 10.3.2 العقد v1

✅ تحققتُ منه في `deploy/export-service/export_service/contract.json` و`contract.py`، ونسخته في المتصفح `src/lib/workbookContract.ts`:

| البند | القيمة | الموضع |
|---|---|---|
| حجم الجسم | 8 MiB | `contract.json` |
| الأوراق | حتى 20، والأسماء فريدة دون اعتبار حالة الأحرف، وحتى 31 حرفاً، بلا محارف محظورة | `contract.py:41,130-136,151-164` |
| الصفوف، الأعمدة، الخلايا | 100000، 256، 400000 | `contract.py:167-173` |
| النص | حتى 32767 حرفاً، محسوبة بحروف Python | `contract.py:213` |
| الأرقام | منتهية وليست منطقية، ويُرفض NaN وInf | `contract.py:106-113,218-225` |
| التاريخ | `YYYY-MM-DD[THH:MM[:SS]]` فقط، **بلا كسور ثانية وبلا منطقة زمنية** | `contract.py:42-43,228-236` |
| الصيغ | تسع صيغ معروفة، ومسار القوائم لا يرسل أيّاً منها | `contract.json` |

🔎 مستنتج: مسار القوائم يرسل التواريخ **نصاً منسّقاً** مثل `13.10.2026`، ولا يرسل خلية تاريخ أبداً. لذلك لا يمرّ أيّ تاريخ عبر هذا المسار بقيمة قابلة للحساب في Excel. هذا مقصود (CLAUDE.md: «Dates are unchanged … a separate owner decision»).

### 10.3.3 في الخادم

✅ تحققتُ منه في `deploy/export-service/export_service/`:

- **المسارات:** `/healthz` و`/workbook` (`main.py:80-82`).
- **الترتيب:** المصادقة، ثم الحدّ من المعدّل، ثم قراءة الجسم، ثم البناء (`main.py:55-78`).
- **المصادقة:** `auth.py` يسأل GoTrue `/auth/v1/user` بتوكن المستدعي، ويرفض مفتاح anon، ويخزّن النتيجة 30 ثانية لحدّ أقصى 1024 مدخلاً.
- **الحدود:** 30 طلباً للمستخدم في الدقيقة (`limits.py`). بناءان متزامنان على الأكثر، وإلا 503 `busy`. مهلة 30 ثانية، وإلا 504 (`main.py:31-32,123-136`). الجسم 413 أو 415 (`main.py:106-120`)، والعقد 422 (`main.py:139-141`). الخطأ الداخلي 500 `internal` بلا أيّ محتوى خلية في السجلّ (`main.py:66-68`).
- **الكتابة:** `build_xlsx` (`writer.py:18-31`).
  - `creator` يُضبط صراحةً من `CREATOR` في العقد (`writer.py:22`، `contract.py:37`).
  - صفّ العناوين يأخذ نمط Uber الواحد: خطّ عريض، وإطار رفيع، وتوسيط (`writer.py:34-45`).
  - المحارف غير القانونية في XML تُرفض برمز `illegal_character` (`writer.py:56-72`).
  - **كلّ نصّ يُكتب `data_type = "s"`** (`writer.py:74-80`)، فلا يصبح نصّ يبدأ بـ`=` صيغةً أبداً.
- **اسم الملف** في الاستجابة دائماً `export.xlsx` (`main.py:74`). الاسم الحقيقي يضعه المتصفح.
- **انتهاء المهلة:** بعد 504 يستمرّ خيط البناء في العمل، لأن `asyncio.wait_for` لا يوقف خيطاً، ويبقى ممسكاً بخانة من الخانتين حتى ينتهي (`main.py:123-136`). 🔎 طلبان ضخمان متتاليان يمكن أن يجعلا الخدمة تردّ `busy` على الجميع طوال مدة بنائهما (ISSUE 10-08).

## 10.4 المسارات القديمة: SheetJS وExcelJS (W4 إلى W13)

الحالة: **LEGACY**. كلّ ملف Fahrtenbuch قانوني يُكتب اليوم في المتصفح.

### 10.4.1 قاعدة مشتركة: الامتداد يحدّد الصيغة

✅ `XLSX.writeFile(wb, name)` يستنتج الصيغة من **امتداد الاسم** (`resolve_book_type`، `node_modules/xlsx/xlsx.mjs:27444-27456`):
- `.csv` يُكتب CSV؛
- `.xls` يُكتب BIFF8؛
- غير ذلك يُكتب XLSX.

ثلاثة مسارات تُسمّي الملف **باسم ملف الاستيراد الأصلي**:
- W4، من شاشة الرحلات: `importFileName: imp?.file_name` (`src/components/FahrtenbuchTripsView.tsx:447-454`)؛
- W6: `run.file_name` (`src/utils/monatsplanungXlsxExport.ts:395-397`)، ومصدره `fahrtenbuch_imports.file_name` (`:136-150`)؛
- W8: `originalFileName`.

واسم الاستيراد هو `file.name` كما اختاره المستخدم (`src/components/FahrtenbuchImportModal.tsx:460`).

🔎 مستنتج: إذا كان الاستيراد ملف `.csv` أو `.xls`، يُكتب «Fahrtenbuch» المصدَّر بالصيغة نفسها، لا بصيغة XLSX. صيغة CSV تكتب الورقة الأولى فقط:
- في W6 بوضع `audit` تضيع ورقة `Planung_Audit`.
- في ملف محاكاة تكون الورقة الأولى ورقة إشعار `SIMULIERT` (`addSimulatedNotice(wb,'first')`)، فيخرج ملف CSV فيه جملة الإشعار وحدها **وبلا أيّ رحلة**.

❓ لم أتحقّق إن كان أيّ عميل يستورد ملف CSV فعلاً. ISSUE 10-15.

### 10.4.2 W4: `exportFahrtenbuch`

✅ تحققتُ منه في `src/utils/fahrtenbuchExport.ts:310-411`:

- **الرفض:** ثلاث حالات ترمي `FahrtenbuchExportBlockedError` (`:252-285`):
  - `no_trips`؛
  - `no_raw_data` (الرحلة الأولى بلا `raw_data_json`)؛
  - `no_columns`، وهي ممكنة لأن `raw_data_json` قيمته الافتراضية `'{}'`.
- **الأعمدة** (`:347-355`): `source_columns_json` إن وُجد. وإلا `FAHRTENBUCH_ORIGINAL_COLUMNS` (18 عموداً، `:67-86`) إن احتوى أول صفّ عليها كلّها. وإلا مفاتيح **أول صفّ فقط**. 🔎 في الحالة الأخيرة يسقط بصمت كلّ عمود غائب عن الصفّ الأول.
- **القيم** (`:373-383`):
  - كلّ خلية تُنسخ من `raw_data_json` كما هي، و`null` يصبح `''`.
  - عمود السائق يُستبدل بالسائق المعيَّن (ISSUE 06-03).
- **الترتيب** (`:320-337`): نصّ `Uhrzeit der Auftragsuebermittlung` عبر `localeCompare` إن وُجد العمود، وإلا `source_row_index`. السبب موثّق في ISSUE 06-25. معالج Brutto يمرّر `skipSort: true` (`src/components/HistoricalReconciliationWizard.tsx:1224,1310`).
- **التواريخ التسلسلية:** `applySourceCellFormats` (`:177-195`) يعيد صيغة العرض للأرقام التسلسلية في الأعمدة الستة المعروفة (`:129-139`)، بشرط أن يقع الرقم في نافذة 36526 إلى 73051 (`:151-152`):
  - أقلّ من 1: `hh:mm:ss`؛
  - عدد صحيح: `dd.mm.yyyy`؛
  - غير ذلك: `dd.mm.yyyy hh:mm:ss` (`:141-175`).
  - ✅ **هذا هو إصلاح مشكلة «فقدان التاريخ الكامل»:** كان التاريخ يصل إلى المحاسب بصيغة `46265` بدل `31.08.2026` (`:88-97`). والتعليق نفسه يقول إن 13959 صفاً على الإنتاج والاختبار تحمل الأعمدة الستة **نصاً**، فلا تتغيّر أيّ خلية اليوم (`:111-117`).
- **اسم الورقة:** `safeSheetName` (`:232-250`). **العناوين** تُكتب كما هي. **العرض** `!cols` يُحسب من أول 50 صفاً.

### 10.4.3 W5: `exportFahrtenbuchAudit`

✅ `:448-582` تضبط `Props.Author = 'Company Planner'` (`:450-453`). 🔎 لم أجد لها أيّ مستدعٍ خارج ملفها. الحالة: **DEPRECATED** (شيفرة غير قابلة للوصول). ISSUE 10-20.

### 10.4.4 W6: Fahrtenbuch لتشغيلة مطبَّقة

✅ تحققتُ منه في `src/utils/monatsplanungXlsxExport.ts`:

- **القراءة:** `fetchAllTrips` (`:88-115`) يرتّب حسب `source_row_index` ثم `trip_date` و`start_time` و`id`، ويقرأ صفحات من 1000 صفّ. ✅ هذا المسار **يحفظ ترتيب الملف الأصلي**، على خلاف W4.
- **التحقق** `prepareExport` (`:204-288`) يجمع `mismatches` في خمس حالات:
  - عدد الرحلات المرتبطة بالتشغيلة لا يساوي `apply_summary_json.updated_trips`؛
  - عدد الاستثناءات لا يساوي `manual_exceptions_saved`؛
  - رحلة ملغاة مرتبطة بالتشغيلة؛
  - عمود السائق غير موجود؛
  - رحلة مكتملة مرتبطة بلا اسم سائق.
  
  و`ok` يساوي `mismatches.length === 0` (`:285`). لكن `headers_match: true` و`exported_header_count = headers.length` **مكتوبتان ثابتتين** (`:279-280`).
- **«الحارس الصارم» للعناوين** (`:399-411`) يقارن `originalRows[0]` بـ`prep.headers`. لكن `buildOriginalSheet` (`:290-305`) يكتب `prep.headers` نفسها في الصفّ الأول، فالمقارنة **تكرارية لا تفشل أبداً**، وفرع `blocked` غير قابل للوصول.
- **الكتابة:**
  - `buildOriginalSheet` يستبدل خلية السائق فقط، ولرحلة غير ملغاة ومرتبطة وفيها اسم سائق.
  - `cellValue` (`:189-193`) يحوّل أيّ قيمة غير بدائية إلى `String(v)`.
  - اسم الورقة يُنقّى بـ`replace(/[:\\/?*[\]]/g,'_').slice(0,31)` (`:419`)، ثم `applySourceCellFormats`.
  - في وضع `audit` تُضاف ورقة `Planung_Audit`.
- **من يحترم التحقق** (✅ تحققتُ من المستدعين الثلاثة):
  - `MonatsplanungAppliedRuns` يقيّد الزر بـ`canExport = validation.ok` (`src/components/MonatsplanungAppliedRuns.tsx:663`) ويعرض الانحرافات.
  - `FinalizePlanningModal.tsx:1028` يتجاهل نتيجة التحقق.
  - `MonatsplanungStundennachweisPreview.tsx:1876` يتجاهلها أيضاً.
  
  والوثيقة الداخلية في `src/utils/monthlyPlanFahrtenbuchExport.ts:72-77` تسجّل ذلك بنفسها: «two of its three call sites discard the return value entirely». ISSUE 10-05.

### 10.4.5 W7: Fahrtenbuch الخطة الشهرية (PLANUNG)

✅ تحققتُ منه في `src/utils/monthlyPlanFahrtenbuchExport.ts`. الحالة: **IMPLEMENTED**، وهو أنظف المسارات القديمة:

- **الصفّ 1 شعار** `PLANUNG / VORSCHAU — kein Arbeitszeitnachweis` (`:128,553`)، والعناوين في الصفّ 2. الشعار يجعل الملف **غير قابل للاستيراد** (`:46-55`).
- **التسمية:** اسم الملف `Fahrtenbuch_PLANUNG_YYYY-MM.xlsx` (`:574`)، و`Props.Title` يحمل الشعار (`:841`)، وورقة `PLANUNG` ثانية.
- **الترتيب** `orderTrips` (`:381-397`): `source_row_index` ثم التاريخ والوقت والمعرّف.
- **الرفض** برمي خطأ بدل إرجاع نتيجة (`:407-480`): `no_columns`، `no_trips`، `no_driver_column`، `unknown_block`، `trip_in_two_blocks`.
- **اسم الورقة:** `safeSheetName` ثم `distinctSheetName` (`:360-370,557-558`)، لأن `book_append_sheet` يرمي على الاسم المكرّر.
- **الإزاحة:** `applySourceCellFormats` يُعطى الصفوف دون الشعار، فتُصحَّح إزاحة الصفّ (`:850-857`).

### 10.4.6 W8: معالج Arbeitsstunden (يعدّل الأوقات)

✅ تحققتُ منه في `src/components/HistoricalWorkingHoursWizard.tsx:4071-4330`، والنسخة الثانية في `:6371-6561`، وهي «إعادة التصدير من خطة محفوظة». معنى نقل الكتل وتغيير الأوقات في الجزء 06 والجزء 08. على مستوى الملف:

- **المصدر:** يقرأ **الملف الأصلي من التخزين** (`:4090-4099`) بـ`raw: true`، وينسخ كلّ خلية بنوعها وصيغتها (`:4236-4237`). هذا المسار الوحيد الذي يحفظ نوع الخلية الأصلي.
  - 🔎 إن فشل التنزيل، تبتلع `catch {}` الخطأ، ويسقط التصدير بصمت إلى `json_to_sheet` من `raw_data_json` (`:4286-4327`). هذا البديل لا يعيد صيغ التواريخ التسلسلية، ويُبنى بلا أيّ إشعار للمستخدم. ISSUE 10-16.
- **صفّ العناوين** يُكشف مرة ثانية بنسخة منسوخة من الكلمات المفتاحية (`:4148-4160`، مطابقة لـ`FahrtenbuchImportModal.tsx:108-111`). القيمة الافتراضية هنا `range.s.r`، وفي الاستيراد `0`.
- **العثور على الصفّ:** `wsRow = wsHeaderRow + source_row_index` (`:4183`، ونسختها `:6465`). 🔎 لكن `source_row_index` لا يحسب الصفوف الفارغة (§10.2.2). فإذا كان في الملف الأصلي صفّ فارغ قبل رحلة، **تُنسخ خلايا صفّ آخر** تحت رحلة، ثم تُرقَّع فيها أوقات تلك الرحلة وسائقها. ISSUE 10-06.
- **الترتيب:** يُعاد ترتيب الصفوف حسب وقت البدء الجديد (`:4201-4204`). الصفوف التي لم تصبح رحلات، كالمكرّرة المرفوضة، لا تظهر في الناتج.
- **الخلايا المرقّعة** (السائق، البدء، الانتهاء، التاريخ، وأوقات الطلب) تُكتب **نصاً** `t:'s'` بالشكل `YYYY-MM-DD HH:MM:SS.000` (`:2800-2803`):
  - الكسور تُقصّ إلى الثانية، و`.000` ثابتة؛
  - التحويل بـ`getHours()` و`getDate()`، أي **بتوقيت متصفح المستخدم** لا `Europe/Berlin`. 🔎 ISSUE 10-17.
- **التحقق:**
  - يُرفض التصدير إن بقيت رحلات بسائق مستبعَد (`:4077-4085`).
  - يُرفض إن تغيّرت أيّ قيمة في `Fahrpreis` أو `Kilometer` عن الخلية الأصلية (`:4264-4277`).
  - الرسالتان عبر `alert`.

### 10.4.7 W9 إلى W13

✅ تحققتُ منه في الكود:

- **W9** `exportFahreruebersichtImportFormat` (`src/utils/fahreruebersichtExport.ts:278-337`):
  - **اسم الملف يحمل معرّف الشركة (UUID)** إن مُرِّر: `${dateFrom}_${dateTo}_Fahrerübersicht_${companyId}.xlsx` (`:291-293`). والمستدعي يمرّره دائماً (`src/components/MonatsplanungStundennachweisPreview.tsx:1835-1841`). ISSUE 10-10.
  - الخطّ العريض للعناوين (`ws[addr].s`، `:325-331`) لا أثر له، لأن SheetJS 0.20.3 يقرأ `cell.z` فقط، والتعليق في `:243-245` يقول ذلك.
- **W10** `exportFahreruebersichtToExcel` (`:132-250`) عبر ExcelJS:
  - الفشل يُسجَّل في console فقط ولا يُخبَر المستخدم (`:247-250`). ISSUE 10-11.
  - لا يحمل علامة `SIMULIERT`؛ لا يوجد معامل `simulated` في `:132-137`.
  - لا يصل إليه شيء من الواجهة (§10.1).
- **W11** `monthlyPlanDocumentBuilders.ts:678` يبني بـ`buildTableWorkbook` ثم `styledWorkbookBlob` (ExcelJS).
  - `applyStyledWorkbook` (`src/utils/styledWorkbookDownload.ts:289-315`) يحوّل الأنماط والدمج والتجميد من SheetJS إلى ExcelJS.
  - `applyStyledSheet` (`:317-375`) ينسخ `cell.v` وسلسلة الصيغة.
  - مشكلة التوقيع في §10.7.
- **W12 وW13** ملفّا «Prüfexport» داخليان (`MonatsplanungStundennachweisPreview.tsx:1194` و`MonatsplanungAssignmentPreview.tsx:1246`): أوراق تدقيق، وليسا وثيقتين قانونيتين. 🔎 لم أفحص أعمدتهما خلية خلية.

## 10.5 ملفات المحاكي (`Fahrten simulieren`)

✅ تحققتُ منه في الكود. الحالة: **IMPLEMENTED** (معنى المحاكاة وقيودها في الجزء 06 والجزء 08):

- **ثلاثة ملفات** تُبنى حمولاتُها مباشرةً بصيغة العقد v1، لا ككائن SheetJS، وتُسلَّم عبر `deliverWorkbookPayload` (`src/pages/SimulatedRidesPage.tsx:335-343`):
  - `buildMonthReport`، تقرير Fahrtenbuch من ورقة واحدة (`src/utils/simulatedRides/monthWorkbook.ts:737`)؛
  - `buildOperationalReport`، الـBetriebsbericht (`src/utils/simulatedRides/operationalReport.ts:115`)؛
  - `buildMonthClosing`، الإقفال (`src/utils/simulatedRides/monthClosing.ts:833`).
  
  يكتبها كلّها openpyxl.
- **العلامة** (`src/utils/simulatedRides/marker.ts`):
  - اسم ورقة `SIMULIERT`، وبادئة الملف `SIMULIERT_` (`:15-16,35-37`).
  - عمود `Kennzeichnung` بقيمة `SIMULIERT` أو `IMPORTIERT` أو `ABGELEITET` (`:77-80`).
  - جملة الإشعار (`:17-19`)، وجملة «STUDIENMODUS» (`:22`).
  - `addSimulatedNotice` تضع ورقة الإشعار **أولاً** وتكتب الجملة في `Props.Title` (`:52-59`).
  - `writeMarkedWorkbook` (`:66-69`) نقطة المرور لـW8 وW9 وW12.
- **حارس الاستيراد** `findSimulationMarker` (`:105-123`) يرفض الملف بأيٍّ من ثلاث علامات مستقلة: ورقة اسمها `SIMULIERT`، أو عمود `Kennzeichnung` تحته إحدى الكلمات الثلاث، أو خلية تساوي جملة الإشعار حرفياً. وفوق ذلك ترفض قاعدة البيانات أيّ استيراد مُحاكى جديد منذ `20261201130000` (CLAUDE.md).
- 🔎 **حدود الحارس:**
  - يفحص الورقة التي ستُقرأ فقط، ويمرّ على **خلايا موجودة** في كائن الورقة.
  - ملف CSV مُصدَّر من W6 (§10.4.1) يحمل الجملة وحدها، فيُرفض بعلامة `notice_text`.
  - ❓ لم أختبر ملفاً أُعيد حفظه بعد حذف ورقة الإشعار وعمود التسمية والجملة معاً. البريف لا يطلب ذلك، والعلامات الثلاث مصمّمة لهذا الاحتمال بالضبط.
- **اختبارات Python** تتحقّق من أن الخدمة تكتب هذه الحمولات: `deploy/export-service/tests/test_simulation_report.py` (293 سطراً) و`test_month_closing.py` (148 سطراً)، على fixtures مولَّدة بـ`scripts/audit-round4-fixture.mts`.

## 10.6 الصيغ: كيف يُعامَل كلّ شكل من أشكال التاريخ والوقت اليوم

### 10.6.1 الأشكال الستّة التي يسمّيها البريف

✅ تحققتُ منه في `src/utils/fahrtenbuchImportParser.ts`، وفي مسارات التصدير المذكورة أعلاه:

| الشكل في الملف | عند القراءة | في `raw_data_json` | الأعمدة المحسوبة | عند التصدير (W4، W6، W7) | في W8 | في الخدمة |
|---|---|---|---|---|---|---|
| `YYYY-MM-DD HH:mm:ss.SSS` نصاً (شكل Uber المقيس، `src/utils/fahrtenbuchExport.ts:105-108`) | نصّ كما هو | النصّ حرفياً، والـ`.SSS` محفوظة | `trip_date` من بادئة ISO (`:213-214`). `start_time` = `HH:MM` والثواني مقصوصة (`:265-266`). `start_at` من `DATETIME_RE` (`:507`) مع الثواني، و**الكسر يُقبل ويُرمى**، ويُفسَّر وقتاً محلياً في `Europe/Berlin` عبر `wallTimeToInstant` (`:630-644`) | النصّ نفسه، بلا تغيير | الخلية المرقّعة تُكتب `YYYY-MM-DD HH:MM:SS.000` بتوقيت المتصفح، وغير المرقّعة تُنسخ كما هي | — |
| `HH:mm` نصاً | نصّ | حرفياً | `start_time` = `HH:MM`. التصنيف `time` (`:511,570`)، فيُشتقّ `start_at` من `trip_date` (`fallback_trip_date`)، ونهاية أصغر من البداية تُرحَّل يوماً (`:716-726`) | كما هو | نسخ أو ترقيع كما في السطر السابق | — |
| `HH:mm:ss` نصاً | نصّ | حرفياً | `start_time` يُقصّ إلى الدقيقة (`:268-269`). في المسار البديل `start_at` بثوانٍ = 0، لأن `timeOfDayWall` يُبنى من `HH:MM` | كما هو | كما سبق | — |
| رقم Excel تسلسلي (خلية تاريخ) | **رقم** (`raw: true, cellDates: false`، `FahrtenbuchImportModal.tsx:471`) | الرقم، كعدد JSON | `trip_date`: عدد صحيح أكبر من 1000، أو جزؤه الصحيح، عبر `SSF.parse_date_code` إن كانت السنة بين 1981 و2099 (`:184-199`). `start_time`: الكسر **مقرَّب** إلى الدقيقة (`:252-259`)، والقيمة 23:59:30 فما فوق تصبح `00:00` في اليوم نفسه. `start_at`: أقلّ من 1 = `time`؛ كسر في [61, 10⁶) = `datetime` مقرَّب إلى الثانية؛ **عدد صحيح = `other`**، فيصير `start_at` فارغاً حتى لرحلة بدأت عند 00:00:00 تماماً (`:539-549`) | الرقم + صيغة `dd.mm.yyyy[ hh:mm:ss]` أو `hh:mm:ss` عبر `applySourceCellFormats`، في الأعمدة الستة فقط وداخل النافذة (`:158-195`) | الخلية تُنسخ بنوعها وصيغتها، والمرقّعة تصبح نصاً | — |
| كائن JavaScript `Date` | **لا يُنتَج أبداً** (`cellDates: false`) | — | — | لا تُمرَّر كائنات `Date` إلى أيّ صفّ. `cellValue` يحوّل غير البدائي إلى `String(v)` (`src/utils/monatsplanungXlsxExport.ts:189-193`) | `new Date(ms)` يُستعمل **للتنسيق فقط** (`HistoricalWorkingHoursWizard.tsx:2800-2803`) | خلية `d` **ترمي خطأ** (`src/utils/workbookPayload.ts:72`) |
| `raw_data_json` نفسه | — | كائن الصفّ كما هو (`:1086`) | المصدر الوحيد لكلّ خلية في W4 وW6 وW7 | يُعاد كما هو، والعمود الوحيد المستبدَل هو السائق | المصدر في المسار البديل فقط | — |

🔎 **أشكال أخرى يقبلها `parseDate`:**
- `DD.MM.YY` بمحور 50 سنة (`:206-211`). ISSUE 10-13.
- `D/M/YYYY`، ويُقرأ **بالترتيب الأمريكي، الشهر أولاً**، كلما كان الرقم الأول ≤ 12 (`:216-221`). هذا يخالف قاعدة المشروع «Never use US MM/DD/YYYY». مثال مخترَع: `03/04/2026` يُقرأ 4 مارس لا 3 أبريل. ISSUE 10-04.
- نصّ من خمسة أرقام يُعامَل كرقم تسلسلي (`:223-228`).

### 10.6.2 قائمة الحفظ التي يطلبها البريف

| ما يجب حفظه | الاستيراد → قاعدة البيانات | W4 Fahrtenbuch | W6 تشغيلة مطبَّقة | W7 PLANUNG | W8 معالج Arbeitsstunden | الحكم |
|---|---|---|---|---|---|---|
| **التاريخ** | ✅ النصّ والرقم محفوظان في `raw_data_json`. `start_at` هو التاريخ الحقيقي، و`trip_date` تاريخ Uber (الجزء 06) | ✅ يُعاد كما هو، والرقم التسلسلي يأخذ صيغة تاريخ | ✅ | ✅ | ⚠️ الصفوف المرقّعة تُكتب بتوقيت المتصفح | محفوظ، إلا في W8 خارج `Europe/Berlin` |
| **الثواني** | ✅ في `raw_data_json` و`start_at`. ❌ في `start_time` (بالتصميم) | ✅ | ✅ | ✅ | ✅ تُقصّ إلى الثانية | محفوظة |
| **كسور الثانية** | ✅ في `raw_data_json` فقط. ❌ تُرمى في `start_at`، والرقم التسلسلي يُقرَّب إلى الثانية | ✅ النصّ | ✅ | ✅ | ❌ تصبح `.000` في الصفوف المرقّعة | محفوظة في الأصل فقط. العقد v1 لا يحملها أصلاً |
| **مدة الرحلة** | `duration_minutes` = فرق **الدقائق المقصوصة** لـ`start_at` و`end_at` (`:401-412`)، وإلا فرق `HH:MM` مع التفاف 24 ساعة (`:354-360`). دقة دقيقة واحدة | لا تُصدَّر قيمة محسوبة، فأعمدة المصدر كما هي | ✅ | ✅ | تُعاد كتابة البداية والنهاية معاً | محفوظة في المصدر. المحسوبة بدقة دقيقة |
| **رحلات ما بعد منتصف الليل** | ✅ من التاريخ الكامل. في المسار البديل نهاية < بداية = +1 يوم (`:716-718`) | ✅ النصّ كما هو | ✅ | ✅ | ✅ الترتيب بالميلي ثانية | محفوظة. خطأ تأريخ Uber المبكّر يوماً للرحلة بعد منتصف الليل يعالجه الجزء 06 |
| **ترتيب الصفوف** | `source_row_index` = ترتيب الصفوف غير الفارغة | ❌ يُعاد الترتيب بنصّ وقت الإرسال (ISSUE 06-25) | ✅ `source_row_index` | ✅ `source_row_index` | يُعاد الترتيب بالبدء الجديد (مقصود) | ❌ في W4 فقط |
| **عدد الصفوف** | ❌ الصفوف الفارغة والمكرّرة تُسقط، و`row_count` = المحفوظ | لا فحص | ✅ يُقارَن بـ`updated_trips`، لكنه لا يمنع الكتابة في مستدعيَين من ثلاثة | لا مقارنة بعدد الملف | الرحلات فقط | لا يوجد في أيّ مسار فحص «عدد صفوف الملف = عدد صفوف الناتج» |
| **الأعمدة الأصلية وترتيبها** | ✅ `source_columns_json` بترتيب الملف. ⚠️ العنوان المكرّر يصبح `_1` والفارغ `__EMPTY` | ✅ إن وُجد `source_columns_json`، وإلا مفاتيح أول صفّ | ✅ | ✅ | ✅ من الورقة الأصلية، ويُضاف كلّ مفتاح غريب في المسار البديل | محفوظة، ما لم تتكرّر العناوين أو تفرغ |
| **القيم غير المعدَّلة** | ✅ `raw_data_json`، والملف الأصلي في `fahrtenbuch-files` | ✅ باستثناء عمود السائق، و`null` يصبح `''` | ✅ باستثناء السائق | ✅ باستثناء السائق | ✅ باستثناء الأعمدة المرقّعة، و`Fahrpreis` و`Kilometer` يتحقَّق منهما | محفوظة |

✅ **الخلاصة حول «فقدان التاريخ الكامل»:**
- لا مسار اليوم يحوّل التاريخ الكامل إلى وقت فقط أو العكس.
- القيمة الأصلية تبقى في `raw_data_json` وفي الملف المخزَّن.
- الإصلاح الذي أعاد صيغة التاريخ للأرقام التسلسلية في W4 وW6 وW7 موجود وموثّق (`src/utils/fahrtenbuchExport.ts:88-117`).
- ما يضيع فعلاً ثلاثة أشياء: كسور الثانية في الأعمدة المحسوبة، والثواني في `start_time`، والتوقيت الصحيح في صفوف W8 المرقّعة على متصفح خارج ألمانيا.

## 10.7 البيانات الوصفية والتوقيعات (metadata)

قرار المالك: **«لا يحمل أيّ ملف مولَّد اسمَنا»**، و«الملف يجب أن يبدو مكتوباً بـopenpyxl». المرجعان: تعليق `src/utils/styledWorkbookDownload.ts:299-301` وCLAUDE.md §The Excel export service.

| الكاتب | `dc:creator` | `lastModifiedBy` | `Application` في `docProps/app.xml` | العنوان (`Title`) | الحكم |
|---|---|---|---|---|---|
| openpyxl، W1 إلى W3 | ✅ القيمة `CREATOR` من العقد (`deploy/export-service/export_service/writer.py:22`، `contract.py:37`)، أي «openpyxl» كما يشترط الاختبار | ✅ غير موجود (`tests/test_signature.py:44-49`) | ✅ قيمة openpyxl الافتراضية. ❓ لم أقرأ القيمة نفسها لأن openpyxl غير مثبَّت على هذا الجهاز؛ الاختبار يثبّت ترتيب الأجزاء فقط (`:17-29`) | لا يُمرَّر | **IMPLEMENTED** |
| SheetJS، W4 وW6 إلى W9 وW12 وW13 | فارغ: `workbookProps` لا يضع Author (`src/utils/excelExport.ts:671-682`)، والمسارات القديمة لا تضعه | فارغ | ✅ **`SheetJS` دائماً**، وتكتبه المكتبة نفسها ولا يمكن تجاوزه من الخارج (`node_modules/xlsx/xlsx.mjs:5998-6001`) | `Title` = جملة الإشعار في ملفات المحاكاة (`marker.ts:58`)، والشعار في PLANUNG (`monthlyPlanFahrtenbuchExport.ts:841`) | **PARTIALLY IMPLEMENTED**: لا اسم للمنتج، لكن الكاتب مكشوف. ISSUE 10-02 |
| SheetJS، W5 (ميّت) | `Author: 'Company Planner'` (`src/utils/fahrtenbuchExport.ts:450-453`) | — | `SheetJS` | `Fahrtenbuch Audit <Monat> <Jahr>` | شيفرة غير قابلة للوصول. ISSUE 10-20 |
| ExcelJS، W10 وW11 | ❌ **`ExcelJS`**: الشيفرة تضع `creator = props.Author ?? ''` (`styledWorkbookDownload.ts:302-303`)، ثم تستبدل ExcelJS النصَّ الفارغ بـ`'ExcelJS'` عند الكتابة (`node_modules/exceljs/lib/xlsx/xlsx.js:597-598`) | ❌ `ExcelJS` | ❌ **`Microsoft Excel`**، قيمة ثابتة في المكتبة (`node_modules/exceljs/lib/xlsx/xform/core/app-xform.js:25`) | `props.Title` | ❌ يخالف تعليقه «No fallback signature». الملف يعلن أنه من Microsoft Excel، وفي الوقت نفسه يحمل `creator=ExcelJS`. ISSUE 10-01 |

✅ **لماذا لا يلتقط الاختبار 10-01:**
- `src/utils/fahreruebersichtDrawing.test.ts:149-154` يقرأ `book.creator` من الكائن في الذاكرة. القيمة هناك `''`، والاستبدال لا يحدث إلا داخل `writeBuffer`.
- الاختبار يبحث عن `/professor/i` فقط، فلا يرى `ExcelJS` ولا `Microsoft Excel`.

💡 توصية:
- أي اختبار للتوقيع يجب أن يقرأ `docProps/core.xml` و`docProps/app.xml` من **الملف المكتوب**، كما يفعل `test_signature.py`.
- قرار المالك (19.10.2026) يجعل الحلّ الصحيح لـW4 وW6 وW7 وW10 وW11 هو نقلها إلى الخدمة. CLAUDE.md يسجّل ذلك «follow-up behind committed goldens»، وليس تعديل توقيع SheetJS.

## 10.8 جرد فحوص التحقق عند التصدير

✅ تحققتُ من كلّ سطر في الكود. «يمنع؟» تعني: هل يمنع الفحص كتابة الملف إن فشل.

| # | الفحص | أين | يمنع؟ | ملاحظة |
|---|---|---|---|---|
| V1 | العقد: المفاتيح، والإصدار، وعدد الأوراق (1 إلى 20)، والصفوف، والأعمدة، والخلايا، وطول النصّ، وصيغ الأرقام التسع، والأرقام المنتهية، وشكل التاريخ | `deploy/export-service/export_service/contract.py:103-236` | ✅ 422 برمز ثابت | W1 إلى W3 فقط |
| V2 | اسم الورقة: طوله، والمحارف المحظورة، والفاصلة العليا، و`History` | `contract.py:151-164` | ✅ 422 `invalid_sheet_name` | W1 إلى W3 |
| V3 | المحارف غير القانونية في XML | `writer.py:56-72` | ✅ 422 `illegal_character` | |
| V4 | حجم الجسم ≤ 8 MiB، ونوعه JSON | `main.py:106-120` | ✅ 413 / 415 | لا فحص مسبق في المتصفح. ISSUE 10-14 |
| V5 | خلية من نوع لا يحمله العقد (`d` أو `e` أو غيرهما) | `src/utils/workbookPayload.ts:72` | ✅ يرمي خطأ قبل الإرسال | |
| V6 | `totals` على العمود الأول | `src/utils/excelExport.ts:284-293` | ✅ يرمي خطأ | خطأ مبرمج، لا خطأ بيانات |
| V7 | مصنف بلا ورقة | `excelExport.ts:707,800` | ✅ يرمي خطأ | |
| V8 | `no_trips` و`no_raw_data` و`no_columns` | `src/utils/fahrtenbuchExport.ts:252-285` (النوع والصنف)، وتُرمى في `:316,342,362` | ✅ | W4 |
| V9 | `mismatches` في التشغيلة المطبَّقة: العدد، والاستثناءات، والملغاة، وعمود السائق، والسائق الناقص | `src/utils/monatsplanungXlsxExport.ts:204-288` | ⚠️ يمنع في مستدعٍ واحد من ثلاثة | ISSUE 10-05 |
| V10 | «الحارس الصارم» لتطابق العناوين | `monatsplanungXlsxExport.ts:399-411` | ❌ تكراري، لا يفشل أبداً | ISSUE 10-05 |
| V11 | رفض PLANUNG: `no_columns`، `no_trips`، `no_driver_column`، `unknown_block`، `trip_in_two_blocks` | `src/utils/monthlyPlanFahrtenbuchExport.ts:407-480` | ✅ يرمي خطأ | W7 |
| V12 | سائق مستبعَد لم يُحلّ | `src/components/HistoricalWorkingHoursWizard.tsx:4077-4085` | ✅ `alert` | W8 |
| V13 | `Fahrpreis` و`Kilometer` يساويان الخلية الأصلية | `HistoricalWorkingHoursWizard.tsx:4264-4277` (ونسخته عند `:6519`) | ✅ `alert` | في مسار نسخ الخلايا فقط، لا في البديل |
| V14 | `fbValidation` في معالج Brutto | `src/components/HistoricalReconciliationWizard.tsx:1201-1209` | ❌ `ok: true` ثابتة | ✅ يوجد فحص بصمة لترتيب الصفوف بجانبه. معنى المعالج في الجزء 06 |
| V15 | علامة المحاكاة عند **الاستيراد** | `src/utils/simulatedRides/marker.ts:105-123` | ✅ يُرفض الملف | فحص على الاستيراد لا التصدير، مذكور للتمام |

**فحوص غائبة في كلّ مسار** (🔎 مستنتج من غيابها في الكود):
- لا يوجد فحص «عدد صفوف الناتج = عدد صفوف الملف الأصلي».
- لا يوجد فحص «كلّ خلية غير مستبدَلة تساوي `raw_data_json`» بعد الكتابة، ولا قراءة للملف المكتوب للتحقق منه، إلا في اختبارات Python للخدمة.
- لا يوجد فحص للصيغة الناتجة: XLSX أم CSV أم BIFF8 (ISSUE 10-15).
- لا يوجد فحص لترتيب الأعمدة مقابل `source_columns_json` بعد الكتابة.

## 10.9 الاختبارات لكلّ مسار، والاختبارات الغائبة

✅ تحققتُ من وجود الملفات وعدد أسطرها بـ`wc -l`. لم أشغّل أيّ اختبار، لأن القواعد تمنع ذلك.

| المسار | ملفات الاختبار (عدد الأسطر) | ما تغطيه، باختصار |
|---|---|---|
| الخدمة، Python | `deploy/export-service/tests/test_signature.py` (217)، `test_contract.py` (135)، `test_api.py` (194)، `test_auth.py` (128)، `test_limits.py` (19)، `test_simulation_report.py` (293)، `test_month_closing.py` (148) | التوقيع من الملف المكتوب، والعقد، والحدود، والمصادقة، وأن النصّ لا يصبح صيغة (`test_signature.py:180`)، وحمولات المحاكي |
| حارس compose للخدمة | `tests/deploy/export-service.test.ts` | لا مفاتيح، ولا volume، ولا منفذ مضيف (CLAUDE.md) |
| المتصفح ← الخدمة | `src/lib/exportService.test.ts` (132)، `exportService.live.test.ts` (55)، `exportFailureMessage.test.ts` (66)، `src/lib/workbookContract.test.ts` (40)، `src/utils/workbookPayload.test.ts` (106)، `serviceWorkbookDownload.test.ts` (162) | الشبكة، ورسائل الفشل، وتطابق العقد بين TypeScript وJSON، وتحويل الخلايا |
| W1، الجداول | `excelExportCore.test.ts` (355)، `excelExportNumeric.test.ts` (216)، `excelExportPlain.test.ts` (147)، `exportDrawing.test.ts` (143)، `tableExportRows.test.ts` (477)، `exportColumnSelection.test.ts` (164)، `exportColumnPickerBoundary.test.ts` (112)، `exportWithheldOnFailedRead.test.ts` (231)، `belegeExport*.test.ts`، `src/lib/panelExports.test.ts` (765) | الشكل البسيط، والأرقام العارية، والنسب ×100، وحجب التصدير عند فشل القراءة |
| الاستيراد | `src/utils/fahrtenbuchImportParser.test.ts` (976)، `importColumnMapping.test.ts` (371) | المحلّلات، و`classifyTimestampCell`، والتواريخ غير الصالحة |
| W4 وW6 | `src/utils/fahrtenbuchExport.test.ts` (306)، `fahrtenbuchExportGuards.test.ts` (180)، `fahrtenbuchExportOriginalMode.test.ts` (45)، `src/components/FahrtenbuchTripsView.render.test.ts` (147) | قاعدة `applySourceCellFormats` المشتركة، وحالات الرفض. ✅ رأس `fahrtenbuchExport.test.ts:42-46` يقول صراحةً إن `exportFahrtenbuch` و`exportAppliedRunXlsx` **لا يُختبران مباشرة**، وإن الملف كُتب في worktree بلا `node_modules` فلم يُشغَّل وقت كتابته. ❓ لا أعرف إن كان CI يشغّله اليوم بنجاح |
| W7 | `src/utils/monthlyPlanFahrtenbuchExport.test.ts` (919) | الشعار، والترتيب، والرفض، والصيغ. ويوثّق في `:557` أن مستدعيَين يتجاهلان التحقق |
| W10 وW11 | `fahreruebersichtDrawing.test.ts` (169)، `styledWorkbookDownload.test.ts` (300) | الرسم والأنماط. فحص الاسم بـ`/professor/i` على الكائن قبل الكتابة (§10.7) |
| المحاكي | `simulatedRides/marker.test.ts` (76)، `importGuard.test.ts` (86)، `fahrtenbuchSheet.test.ts` (239)، `monthWorkbook.test.ts` (314)، `monthClosing.test.ts` (624)، `exportTimestamps.test.ts` (187) | العلامات الثلاث، وحارس الاستيراد، والورقة الواحدة |

**اختبارات غائبة** (✅ تحققتُ بـ`grep` على ملفات `*.test.ts` و`test_*.py` فقط):
1. **CSV:** لا يوجد اختبار يستورد ملف CSV. لم يطابق النمط `csv` أيّ ملف اختبار، ولا شيء يختبر UTF-8 بلا BOM (ISSUE 10-03)، ولا `;` كفاصل.
2. **امتداد الاسم ← الصيغة:** لا اختبار يتحقّق أن W4 وW6 يكتبان XLSX عندما يكون اسم الاستيراد `.csv` أو `.xls` (ISSUE 10-15).
3. **`prepareExport` والحارس:** لا يُذكر `prepareExport` في أيّ اختبار. لا اختبار يثبت أن `headers_match` يمكن أن يكون `false`، أو أن الحارس يمكن أن يمنع (ISSUE 10-05).
4. **معالج Arbeitsstunden (W8):** لا اختبار لـ`formatExportDateTime`، ولا لربط `wsRow` بالصفّ في ملف فيه صفّ فارغ، ولا لمسار البديل (ISSUE 10-06، 10-16، 10-17). منطق التصدير مضمَّن في المكوّن، وهو الحالة التي يصفها CLAUDE.md «Component-embedded logic … is not covered».
5. **كشف صفّ العناوين:** `detectHeaderRow` ونسختاه في المعالج بلا اختبار، ولا شيء يقارن النسخ الثلاث.
6. **سلوك SheetJS عند القراءة:** لا اختبار للعناوين المكرّرة (`_1`) أو الفارغة (`__EMPTY`)، ولا للصفوف المخفية (ISSUE 10-18).
7. **التواريخ بالشرطة المائلة:** `parseDate` يُختبر بـISO والصيغة الألمانية (`fahrtenbuchImportParser.test.ts:580-586`)، وليس بـ`D/M/YYYY` الملتبسة (ISSUE 10-04).
8. **ذهاب وإياب `.SSS`:** لا اختبار يستورد `…:SS.123` ثم يصدّره ويقارن الخلية نصاً حرفياً عبر W4 وW6 وW7. اختبارات W7 تغطّي صيغ الأرقام، لا هذا النصّ.
9. **توقيع ExcelJS:** لا اختبار يقرأ `docProps` من ملف كتبته ExcelJS أو SheetJS (ISSUE 10-01، 10-02).
10. **عدد الصفوف:** لا يوجد ولا اختبار واحد «صفوف الملف = صفوف الناتج» لأيّ مسار قديم.

## 10.10 أنماط الفشل والأمان

### 10.10.1 أنماط الفشل

| ما يحدث | المسار | ما يراه المستخدم | الموضع |
|---|---|---|---|
| الخدمة غير متاحة، أو 5xx، أو انتهاء المهلة | W1 إلى W3 | رسالة مترجَمة، ومحاولة إعادة حيث تفيد. **لا ملف، ولا كاتب بديل** (قرار المالك) | `src/lib/exportService.ts:165-184`، `exportFailureMessage.ts` |
| 401 | W1 إلى W3 | تجديد الجلسة ومحاولة واحدة ثانية | `exportService.ts` |
| 413، أو 422 (العقد) | W1 إلى W3 | رسالة خطأ. **لا فحص للحجم قبل الإرسال**، فيُرفع الجسم كاملاً أولاً | `main.py:106-120` |
| 503 `busy` | W1 إلى W3 | «أعد المحاولة». اثنان فقط يبنيان في وقت واحد **على مستوى الخدمة كلّها**، لكلّ المستخدمين | `main.py:32,123-125` |
| 504 | W1 إلى W3 | رسالة انتهاء المهلة، لكن **خيط البناء يستمرّ ويحتفظ بخانته** حتى ينتهي. 🔎 بناءان بطيئان يكفيان لإرجاع 503 لكلّ الآخرين حتى ينتهيا (ISSUE 10-08) | `main.py:123-136` |
| فشل تنزيل الأصل من التخزين | W8 | لا شيء: انتقال صامت إلى `json_to_sheet` (ISSUE 10-16) | `HistoricalWorkingHoursWizard.tsx:4099` |
| فشل ExcelJS | W10 | لا شيء: `console.error` فقط (ISSUE 10-11) | `fahreruebersichtExport.ts:247-250` |
| انحرافات في التشغيلة المطبَّقة | W6 | ملف يُكتب على أيّ حال من نافذة الإنهاء والمعاينة (ISSUE 10-05) | §10.4.4 |
| ملف ضخم عند الاستيراد | الاستيراد | المتصفح يقرأ الملف كلّه في الذاكرة. لا حدّ (ISSUE 10-14) | `FahrtenbuchImportModal.tsx:463-537` |

### 10.10.2 الأمان

- **حقن الصيغ (formula injection):**
  - ✅ **مسار الخدمة آمن:** كلّ نصّ `data_type = "s"` (`writer.py:74-80`)، ويثبت ذلك الاختبار `test_a_string_is_never_a_formula` (`tests/test_signature.py:180`).
  - 🔎 **SheetJS إلى XLSX:** `aoa_to_sheet` و`json_to_sheet` يكتبان النصّ `t: 's'`. الصيغة لا تُكتب إلا إذا وُجد `cell.f`، ولا مسار في الكود يضعه. أما W8 فينسخ خلايا الملف الأصلي كما هي (`:4237`)، فإذا كانت فيه خلية صيغة **حقيقية** نُسخت صيغةً. هذا حفظ للأصل، لا حقن.
  - 🔎 **ExcelJS:** `applyStyledSheet` ينسخ `cell.v` إلى `destination.value` فقط (`styledWorkbookDownload.ts:349`)، ولا ينسخ `cell.f`. النصّ لا يصبح صيغة.
  - ✅ **الحالة الوحيدة غير المحمية هي CSV:** عندما يكتب W4 أو W6 ملف CSV (ISSUE 10-15)، يكتب `make_csv_row` في SheetJS النصّ كما هو، بلا هروب للبادئات `=` و`+` و`-` و`@` (`node_modules/xlsx/xlsx.mjs:27587-27609`). فإذا احتوت قيمة في `raw_data_json`، كعنوان أو اسم، على `=…`، فسيقرؤها Excel صيغةً عند فتح الملف. المصدر هو ملف العميل نفسه، أو تصدير Uber، فالخطر محدود. لكنه قائم في ملف يُرسَل إلى المحاسب.
- **حدود الحجم:** في الخدمة 8 MiB للجسم، و100000 صفّ، و400000 خلية، و20 ورقة، و256 عموداً (`deploy/export-service/export_service/contract.json`). لا حدّ في الاستيراد، ولا في W4 إلى W13 غير ذاكرة المتصفح.
- **المصادقة:** الخدمة تسأل GoTrue عن هوية المتصل وترفض مفتاح anon، وتحدّ كلّ مستخدم بـ30 طلباً في الدقيقة. الحمولة نفسها لا يُتحقَّق من ملكيتها، لأن الخدمة بلا اتصال بقاعدة البيانات، كما شرح §10.3.3 وCLAUDE.md.
- **معرّفات في أسماء الملفات:** W9 يكتب UUID الشركة في اسم الملف (ISSUE 10-10). أسماء الملفات تُحفظ في مجلّدات التنزيل وتُرفق برسائل البريد، والمعرّف الداخلي لا ضرورة له هناك.
- **أسماء ملفات الاستيراد:** W4 وW6 وW8 تعيد استخدام `file.name` كما أدخله المستخدم. المتصفح ينقّي اسم التنزيل، فلا مسار ولا حقن. 🔎 الأثر الوحيد هو الصيغة (ISSUE 10-15).

## 10.11 المخطّطات

### 10.11.1 مسار الاستيراد

```mermaid
flowchart TD
    F["ملف المستخدم .xlsx / .xls / .csv<br/>(لا حدّ للحجم)"] --> R["XLSX.read raw:true, cellDates:false<br/>FahrtenbuchImportModal.tsx:471"]
    R --> M{"findSimulationMarker<br/>marker.ts:105"}
    M -- "علامة موجودة" --> X["رفض الملف"]
    M -- "لا علامة" --> S1["الورقة الأولى فقط"]
    S1 --> H["detectHeaderRow: صفوف 0 إلى 20،<br/>3 كلمات مفتاحية، وإلا 0"]
    H --> J["sheet_to_json defval:null raw:true<br/>(تخطّي الفارغ، _1، __EMPTY)"]
    R --> SHA["SHA-256 للبايتات الخام<br/>رفض الملف المكرّر"]
    J --> P["buildTripRows<br/>fahrtenbuchImportParser.ts:947"]
    P --> RAW["raw_data_json = الصفّ كما هو<br/>source_row_index = rowIdx+1"]
    P --> CALC["trip_date / start_time / end_time (دقائق)<br/>start_at / end_at (ثوانٍ، Europe/Berlin)<br/>duration_minutes"]
    F --> ST["رفع البايتات الأصلية إلى fahrtenbuch-files<br/>قبل صفّ الاستيراد (useFahrtenbuch.ts:377)"]
    RAW --> DB[("fahrtenbuch_trips")]
    CALC --> DB
    ST --> IMP[("fahrtenbuch_imports<br/>source_columns_json, storage_path, file_sha256")]
```

### 10.11.2 توجيه الكُتّاب عند التصدير

```mermaid
flowchart LR
    subgraph SVC["الخدمة: openpyxl 3.1.5"]
        W1["W1 جداول القوائم"]
        W2["W2 تقرير Fahrtenanalyse"]
        W3["W3 ملفات المحاكي الثلاثة"]
    end
    subgraph SJS["SheetJS 0.20.3 writeFile<br/>Application=SheetJS، الصيغة من الامتداد"]
        W4["W4 Fahrtenbuch من الرحلات<br/>اسم = اسم الاستيراد"]
        W6["W6 تشغيلة مطبَّقة<br/>اسم = اسم الاستيراد"]
        W7["W7 PLANUNG"]
        W8["W8 معالج Arbeitsstunden<br/>نسخ خلايا الأصل"]
        W9["W9 Fahrerübersicht (UUID في الاسم)"]
        W12["W12 / W13 Prüfexport"]
    end
    subgraph EJS["ExcelJS 4.4.0<br/>creator=ExcelJS، Application=Microsoft Excel"]
        W10["W10 Fahrerübersicht المنسّق (غير قابل للوصول)"]
        W11["W11 وثائق الخطة الشهرية"]
    end
    W1 & W2 & W3 --> PAY["workbookToPayload / حمولة v1"] --> KONG["Kong /export/v1/workbook"] --> OUT1["XLSX موقَّع openpyxl"]
    W4 & W6 --> EXT{"امتداد اسم الاستيراد"}
    EXT -- ".xlsx" --> OUT2["XLSX"]
    EXT -- ".csv" --> OUT3["CSV: الورقة الأولى فقط، بلا هروب من ="]
    EXT -- ".xls" --> OUT4["BIFF8"]
    W7 & W8 & W9 & W12 --> OUT2
    W10 & W11 --> OUT5["XLSX عبر ExcelJS"]
```

## سجل النطاق لهذا الجزء (Scope Ledger)

**HEAD:** الاستشهادات `path:line` مكتوبة على 2018fe6، كما طلب البريف. أثناء العمل تقدّمت شجرة العمل إلى `9ca6e33`، بدمج المالك #446 (e93cbfe) و#447 (fd24da2) و#445 (9ca6e33). لا يظهر أيّ ملف Excel أساسي في قائمة `CHANGED_SINCE_2018fe6.txt`: لا المستورد، ولا المحلّل، ولا الكتّاب W1 إلى W13، ولا الخدمة. لذلك الأرقام صالحة على الرأسين. ✅

**الملفات المفحوصة:**
- `src/components/FahrtenbuchImportModal.tsx`، `src/hooks/useFahrtenbuch.ts`، `src/utils/fahrtenbuchImportParser.ts`
- `src/utils/fahrtenbuchExport.ts`، `src/utils/monatsplanungXlsxExport.ts`، `src/utils/monthlyPlanFahrtenbuchExport.ts`
- `src/utils/excelExport.ts`، `src/utils/workbookPayload.ts`، `src/utils/serviceWorkbookDownload.ts`، `src/lib/exportService.ts`، `src/lib/workbookContract.ts`
- `src/utils/styledWorkbookDownload.ts`، `src/utils/fahreruebersichtExport.ts`، `src/utils/simulatedRides/marker.ts`
- `src/components/HistoricalWorkingHoursWizard.tsx`: أجزاء التصدير فقط، `:2795-2805` و`:4071-4330` و`:6371-6561`
- `src/components/HistoricalReconciliationWizard.tsx`: `:1195-1310`
- المستدعون: `src/components/MonatsplanungAppliedRuns.tsx`، `FinalizePlanningModal.tsx`، `MonatsplanungStundennachweisPreview.tsx`، `FahrtenbuchTripsView.tsx`، `src/pages/SimulatedRidesPage.tsx`، `src/pages/StundennachweisPage.tsx`، الأسطر المذكورة فقط
- `deploy/export-service/`: `export_service/main.py`، `contract.py`، `contract.json`، `writer.py`، `auth.py`، `limits.py`، و`Dockerfile`، و`requirements.txt`، ورؤوس الاختبارات وأسماؤها
- المكتبات: `node_modules/xlsx/xlsx.mjs` (القراءة، و`sheet_to_json`، و`resolve_book_type`، و`write_ext_props`، و`make_csv_row`)، و`node_modules/exceljs/lib/xlsx/xlsx.js`، و`app-xform.js`
- ملفات الاختبار: الأسماء وعدد الأسطر، ورؤوس `fahrtenbuchExport.test.ts` و`fahreruebersichtDrawing.test.ts`، و`fahrtenbuchImportParser.test.ts:580-586`

**الجداول والتخزين:** `fahrtenbuch_imports`، `fahrtenbuch_trips`، الدلو `fahrtenbuch-files`، `company_planning_runs`. ❓ جداول الخطة الشهرية التي يقرأ منها W7 لم أفحص مخططها، وفحصتُ دالة التصدير فقط.

**الوحدات:** الاستيراد، وخدمة التصدير، والكتّاب W1 إلى W13، وعلامة المحاكاة.

**المسائل:**
- ISSUE 10-01 | P2 | ملفات ExcelJS تحمل `creator`/`lastModifiedBy` = ExcelJS و`Application` = Microsoft Excel، خلافاً لتعليق «No fallback signature»، والاختبار لا يراها | `src/utils/styledWorkbookDownload.ts:302-303` | verified
- ISSUE 10-02 | P2 | كلّ ملف يكتبه SheetJS، ومنه Fahrtenbuch القانوني، يحمل `Application=SheetJS`، خلافاً لقرار «openpyxl لكلّ ملف تشغيلي» | `node_modules/xlsx/xlsx.mjs:6001` | verified
- ISSUE 10-03 | P2 | ملف CSV بترميز UTF-8 بلا BOM يُفكّ Latin-1، فتتشوّه الأحرف الألمانية | `src/components/FahrtenbuchImportModal.tsx:471` | verified
- ISSUE 10-04 | P2 | التاريخ الملتبس `D/M/YYYY` يُقرأ بالترتيب الأمريكي، الشهر أولاً | `src/utils/fahrtenbuchImportParser.ts:216-221` | verified
- ISSUE 10-05 | P2 | تصدير التشغيلة المطبَّقة: حارس العناوين تكراري، و`headers_match` ثابتة، ومستدعيان من ثلاثة يكتبان الملف رغم الانحرافات | `src/utils/monatsplanungXlsxExport.ts:280` | verified
- ISSUE 10-06 | P2 | معالج Arbeitsstunden يحسب صفّ الورقة = العناوين + `source_row_index`، فيخطئ إذا وُجد صفّ فارغ، وتُنسخ خلايا صفّ آخر | `src/components/HistoricalWorkingHoursWizard.tsx:4183` | inferred
- ISSUE 10-07 | P3 | `source_row_index` يعدّ الصفوف غير الفارغة، ولا يُحفظ معه موضع العناوين ولا الصفوف الفارغة | `src/utils/fahrtenbuchImportParser.ts:1090` | verified
- ISSUE 10-08 | P3 | بعد 504 يستمرّ خيط البناء ويحتفظ بخانة من خانتين | `deploy/export-service/export_service/main.py:123-136` | verified
- ISSUE 10-09 | P3 | اسم ورقة W1 غير منقّى. الخدمة ترفضه بـ422، فلا ملف | `src/utils/excelExport.ts:772-796` | unverified
- ISSUE 10-10 | P3 | اسم ملف Fahrerübersicht للاستيراد يحمل UUID الشركة | `src/utils/fahreruebersichtExport.ts:291-293` | verified
- ISSUE 10-11 | P3 | فشل Fahrerübersicht المنسّق يُسجَّل في console فقط، ولا علامة `SIMULIERT` (المسار غير قابل للوصول) | `src/utils/fahreruebersichtExport.ts:247-250` | verified
- ISSUE 10-12 | P3 | كسور الثانية تُرمى من `start_at`/`end_at`، والمدة مقصوصة إلى الدقيقة | `src/utils/fahrtenbuchImportParser.ts:507` | verified
- ISSUE 10-13 | P3 | السنة برقمين مقبولة بمحور 50 | `src/utils/fahrtenbuchImportParser.ts:209` | verified
- ISSUE 10-14 | P3 | لا حدّ لحجم الاستيراد، ولا فحص للحجم قبل إرسال التصدير | `src/components/FahrtenbuchImportModal.tsx:826` | verified
- ISSUE 10-15 | P2 | `writeFile` يأخذ الصيغة من امتداد اسم الاستيراد: استيراد `.csv`/`.xls` يُصدَّر CSV/BIFF8. ملف CSV المُحاكى فيه الإشعار فقط، وورقة التدقيق تضيع، والـCSV بلا هروب من `=` | `src/utils/fahrtenbuchExport.ts:410` | verified
- ISSUE 10-16 | P3 | المعالج يسقط بصمت إلى `json_to_sheet` إن فشل تنزيل الأصل، فتضيع الأنواع والصيغ | `src/components/HistoricalWorkingHoursWizard.tsx:4099` | verified
- ISSUE 10-17 | P3 | المعالج يكتب الأوقات المرقّعة نصاً بتوقيت المتصفح مع `.000` ثابتة | `src/components/HistoricalWorkingHoursWizard.tsx:2800-2803` | inferred
- ISSUE 10-18 | P3 | الصفوف المخفية تُستورد، والعناوين المكرّرة والفارغة يُعاد تسميتها (`_1`، `__EMPTY`) | `node_modules/xlsx/xlsx.mjs:27555-27571` | verified
- ISSUE 10-19 | P3 | مسار الملف المحفوظ يضيف `.xlsx` ونوع محتوى xlsx ثابتاً لملف CSV | `src/hooks/useFahrtenbuch.ts:365-381` | verified
- ISSUE 10-20 | P3 | `exportFahrtenbuchAudit` بلا مستدعٍ، ويحمل `Author 'Company Planner'` | `src/utils/fahrtenbuchExport.ts:448-453` | verified

**المجموع:** 20 مسألة، لا P0 ولا P1، و7 P2، و13 P3. حالة التحقق: 17 verified، و2 inferred، و1 unverified. **أحيل إلى الجزء 06 ولا أكرّر:** ISSUE 06-03 (عمود السائق)، و06-20 و06-23 (الورقة الأولى، وطباعة console)، و06-25 (ترتيب W4).

**ما لم يُفحص:**
- `monthWorkbook.ts` و`monthClosing.ts` و`operationalReport.ts` خليةً خلية. فحصتُ نقاط دخولها فقط.
- أعمدة W12 وW13.
- مخطط جداول الخطة الشهرية.
- قيمة `Application` التي يكتبها openpyxl (المكتبة غير مثبّتة هنا).
- هل يستورد عميل فعلاً CSV أو XLS (يحتاج استعلاماً للقراءة فقط على `fahrtenbuch_imports.file_name`، يشغّله المالك).
- محتوى أيّ ملف عميل حقيقي، عملاً بالقواعد.
- تشغيل أيّ اختبار، عملاً بالقواعد.
