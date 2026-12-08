# الجزء 18 — القسم التاسع عشر: مرجع الكود الأساسي (Core Code Reference Appendix)
> جزء من: EL_PROFESSOR_TECHNICAL_HANDOFF — تاريخ التدقيق 03.12.2026 — الشجرة: staging @ 2018fe6

## الخلاصة التنفيذية

1. ✅ يجمع هذا الملحق التعريفات الفعلية لأربعة عشر مفهوماً كما هي في الكود عند `2018fe6`، مع التحليل في الأجزاء 02 و03 و06–10 بالإحالة.
2. ✅ أغلب المفاهيم معرَّفة أكثر من مرة بعقود مختلفة:
   - الكتلة خمسة أنواع بخمس قواعد فجوة: 60 يعدّلها المستخدم، 90 ثابتة، 60 ثابتة، `>=` بقيمة المستخدم، وإعداد الشركة.
   - `parseFullDatetimeMs` اثنتان (0 مقابل `null`، ومعالجة مختلفة لـ`Z`).
   - `FinalAssignmentType` و`TripTimeSource` و`TripStatus` اثنان لكل منها.
   - المجموع 43 اسماً مصدَّراً مكرراً، خلافاً لـCLAUDE.md (ISSUE 18-03).
3. ✅ «اللقطة النهائية» التي يسمّيها CLAUDE.md المصدر الوحيد لا تُستدعى، ولا مدققها. ومدققا التداخل الصفّيان يعيشان داخل دالة تصدير مستوردة غير مستدعاة (ISSUE 18-14). اللقطة الفعلية هي `historical_wh_saved_plans`.
4. ✅ حد Phase 3 اليومي يُقرأ من عمودين غير موجودين، فهو دائماً 8 ساعات (ISSUE 18-01، P2). و`FahrtenbuchTrip` لا يعرف أعمدة الإسناد الخمسة (ISSUE 18-02، P2).
5. ✅ «هدف الرواتب» ستة أشكال لا يقرأ أحدها الآخر، منها جدول `historical_payroll_targets` المهجور ودالة بذرة بلا مستدعٍ.
6. ✅ بوابات التصدير أربع بعقود مختلفة: `CheckId` بثلاثة عشر فحصاً في المسار A، و`PlanViolation`/`PlanWarning` في المسار B، ونوعان موثّقان غير مستدعيين في Arbeitsstunden، وعمود `export_blocked` في Brutto.
7. السجل: 17 قضية (2 بأولوية P2، و15 بأولوية P3)، ولا P0 ولا P1. كل أشكال الجداول غير مؤكدة ضد قاعدة البيانات الحية.

## فهرس المحتويات

| # | المفهوم | المحتوى الأساسي |
|---|---|---|
| 0 | [المنهج وكيفية القراءة](#0-المنهج-وكيفية-القراءة) | الرموز، الإصدار، الأجزاء التي يُحال إليها |
| 1 | [Trip — الرحلة](#1-trip--الرحلة) | `FahrtenbuchTrip`، `TripImportFacts`، جدول `fahrtenbuch_trips`، القيود، trigger عدم التعديل، تمثيلات الرحلة في كل محرك |
| 2 | [Fahrtenbuch Row — صف دفتر الرحلات](#2-fahrtenbuch-row--صف-دفتر-الرحلات) | `RawRow`/`ColMap`/`BuiltRow`، `FAHRTENBUCH_ORIGINAL_COLUMNS`، `fahrtenbuch_imports`، صفوف التصدير الأربعة |
| 3 | [Driver — السائق](#3-driver--السائق) | `Driver`، `DriverRow`، `PlanningDriver`، جدول `drivers`، روابط الشريك |
| 4 | [Vehicle — المركبة](#4-vehicle--المركبة) | `Car`، `TuevStatus`، جدول `cars`، هوية المركبة في الرحلة |
| 5 | [Company — الشركة](#5-company--الشركة) | جدول `companies`، `CompanySettings`، `CompanyPlanRow`، الحالات |
| 6 | [Working Hours — ساعات العمل](#6-working-hours--ساعات-العمل) | `LohnartSeconds`، `computeLohnartSeconds`، جداول العطل الأربعة، ثوابت ArbZG |
| 7 | [Planning Configuration — إعدادات التخطيط](#7-planning-configuration--إعدادات-التخطيط) | `Phase1Options`، إعدادات Phase 3، `BuildBlocksOptions`، `company_planning_runs`، `TripAnalysisSettings` |
| 8 | [Driver Assignment — إسناد السائق](#8-driver-assignment--إسناد-السائق) | نتائج Phase 3، أسباب الرفض الصلبة/القابلة للتجاوز، `ChangeRow`، RPCs الكتابة |
| 9 | [Vehicle Assignment — إسناد المركبة](#9-vehicle-assignment--إسناد-المركبة) | `car_driver_assignments`، المركبات المسموحة في التخطيط |
| 10 | [Vehicle Block — كتلة المركبة](#10-vehicle-block--كتلة-المركبة) | خمسة تعريفات للكتلة، ثوابت الفجوة 60/90/المستخدم، تعريفا `parseFullDatetimeMs` |
| 11 | [Historical Reconciliation — المطابقة التاريخية](#11-historical-reconciliation--المطابقة-التاريخية) | جداول `historical_*`، أنواع المعالجين، `shiftBlockEngine` |
| 12 | [Payroll Target — هدف الرواتب](#12-payroll-target--هدف-الرواتب) | `historical_payroll_targets`، أهداف الساعات، نطاق الساعات، صيغة الراتب |
| 13 | [Final Snapshot — اللقطة النهائية](#13-final-snapshot--اللقطة-النهائية) | `FinalBlockAssignmentRow`، `buildFinalBlockAssignmentSnapshot`، `planning_finalizations` |
| 14 | [Export Validation — التحقق عند التصدير](#14-export-validation--التحقق-عند-التصدير) | فحوص التصدير في كل مسار |
| — | [سجل النطاق لهذا الجزء (Scope Ledger)](#سجل-النطاق-لهذا-الجزء-scope-ledger) | |

## 0. المنهج وكيفية القراءة

- هذا الملحق **مرجع تعريفات** وليس تحليلاً. كل مقتطف هو التعريف كما هو في المستودع مع أسطر سياق قليلة، ومعه `path:line` مأخوذ من الشجرة عند `2018fe6`. ✅
- شجرة العمل تقدمت أثناء التدقيق إلى `9ca6e33` (#446 و#447 و#445، كلها مدموجة من المالك). لا يقع أي ملف مقتبس هنا في قائمة الملفات الـ36 المتغيرة (`CHANGED_SINCE_2018fe6.txt`)، فأرقام الأسطر متطابقة في الشجرتين. ✅ (فحصتُ القائمة قبل كل اقتباس.)
- الرموز: ✅ تحققتُ منه في الكود · 🔎 مستنتج · ❓ غير مؤكد · 💡 توصية. «غير مؤكد ضد قاعدة البيانات الحية» حيث يكون الدليل `tests/fixtures/schema.sql` وسلسلة الـmigrations فقط.
- التحليل السلوكي موجود في أجزاء أخرى، ويُحال إليه بدلاً من تكراره:
  - PART_02 §9: المحركات المتنافسة (خمس طرق لبناء الكتل، أربعة جداول عطل، الأسماء المكررة).
  - PART_03: كل الجداول (106 جداول + view) والـERD.
  - PART_06: Fahrtenbuch والاستيراد والقيود.
  - PART_07: المسارات A/B/C للتخطيط الشهري ومراحلها.
  - PART_08: المعالجان التاريخيان (Brutto-Gehälter وArbeitsstunden) ومحرك الكتل.
  - PART_09: حساب الساعات والـLohnart والـPDF.
  - PART_10: Excel (الاستيراد والتصدير والخدمة).
- لا أسماء أشخاص ولا شركات ولا UUIDs في المقتطفات؛ أي قيمة كهذه استُبدلت بـ `…`.

---

## 1. Trip — الرحلة

**الخلاصة:** هناك تعريف قانوني واحد للرحلة المخزنة (`fahrtenbuch_trips` ونظيره في TypeScript `FahrtenbuchTrip`)، وحوله **سبعة تمثيلات مشتقة** يبنيها كل محرك لنفسه من الرحلة المخزنة. لا يقرأ كل محرك الوقت من المصدر نفسه، وهذا هو الاختلاف الجوهري بينها. ✅

### 1.1 الجدول `public.fahrtenbuch_trips` (الشكل في fixture الإنتاج)

يعرض هذا الـfixture الأعمدة كما كانت في لحظة أخذ النسخة؛ الأعمدة الأحدث تأتي من migrations لاحقة (1.2). «غير مؤكد ضد قاعدة البيانات الحية».

`tests/fixtures/schema.sql:2871-2911` ✅
```sql
CREATE TABLE public.fahrtenbuch_trips (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    import_id uuid NOT NULL,
    trip_date date NOT NULL,
    start_time time without time zone,
    end_time time without time zone,
    duration_minutes integer,
    original_driver_id uuid,
    original_driver_name text NOT NULL,
    assigned_driver_id uuid,
    assigned_driver_name text NOT NULL,
    car_id uuid,
    car_identifier text,
    route_start text,
    route_end text,
    description text,
    price_amount numeric(10,2) DEFAULT 0 NOT NULL,
    cash_amount numeric(10,2) DEFAULT 0 NOT NULL,
    online_amount numeric(10,2) DEFAULT 0 NOT NULL,
    tip_amount numeric(10,2) DEFAULT 0 NOT NULL,
    action_amount numeric(10,2) DEFAULT 0 NOT NULL,
    raw_data_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    plausibility_status text DEFAULT 'pending'::text NOT NULL,
    assignment_reason text,
    assignment_note text,
    confirmed_by uuid,
    confirmed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    source_status text,
    is_canceled boolean DEFAULT false NOT NULL,
    source_row_index integer,
    assignment_source text,
    assignment_block_id text,
    assignment_planning_run_id uuid,
    assignment_applied_at timestamp with time zone,
    assignment_applied_by uuid,
    CONSTRAINT fahrtenbuch_trips_duration_minutes_check CHECK ((duration_minutes >= 0)),
    CONSTRAINT fahrtenbuch_trips_plausibility_status_check CHECK ((plausibility_status = ANY (ARRAY['pending'::text, 'ok'::text, 'uncovered'::text, 'overlap'::text, 'canceled'::text, 'planned_reassignment'::text])))
);
```

### 1.2 الأعمدة والقيود التي أضافتها migrations لاحقة

حقائق الاستيراد الأحد عشر (Fahrtenanalyse slice A) تُكتب مرة واحدة عند الاستيراد ✅:

`supabase/migrations/20260922100000_fahrtenbuch_import_reliability.sql:158-168`
```sql
  ADD COLUMN start_at             timestamptz,
  ADD COLUMN end_at               timestamptz,
  ADD COLUMN time_zone            text,
  ADD COLUMN time_source          text,
  ADD COLUMN trip_status          text,
  ADD COLUMN needs_review         boolean NOT NULL DEFAULT false,
  ADD COLUMN review_reasons       text[]  NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN currency             text    NOT NULL DEFAULT 'EUR',
  ADD COLUMN currency_source      text    NOT NULL DEFAULT 'assumed',
  ADD COLUMN source_row_key       text,
  ADD COLUMN source_row_key_basis text;
```

قيد تماسك الأوقات: إما اللحظتان والمنطقة الزمنية كلها، أو لا شيء منها، ويتبع ذلك `time_source` ✅:

`supabase/migrations/20260922100000_fahrtenbuch_import_reliability.sql:789-797`
```sql
  ADD CONSTRAINT fahrtenbuch_trips_times_consistent
    CHECK (
      (start_at IS NULL AND end_at IS NULL AND time_zone IS NULL
        AND time_source IS DISTINCT FROM 'source_start_end'
        AND time_source IS DISTINCT FROM 'fallback_trip_date')
      OR
      (start_at IS NOT NULL AND end_at IS NOT NULL AND time_zone IS NOT NULL
        AND coalesce(time_source IN ('source_start_end', 'fallback_trip_date'), false))
    ),
```

`trip_status` أُعيد تعريفه ليقبل `declined`، ومعه رسم الرفض بالسنت ✅:

`supabase/migrations/20261027170000_declined_trip_status.sql:88-103`
```sql
  ADD CONSTRAINT fahrtenbuch_trips_trip_status_check
    CHECK (trip_status IS NULL
           OR (trip_status IN ('completed', 'cancelled', 'unknown', 'declined')
               AND (trip_status = 'cancelled') = is_canceled));
...
  ADD CONSTRAINT fahrtenbuch_trips_declined_fee_check
    CHECK (declined_fee_cents IS NULL
           OR (declined_fee_cents >= 0
               AND coalesce(trip_status, '') <> 'completed'));
```

أعمدة أخرى بالـmigrations ✅: `source_status` و`is_canceled` (`20260606035519_add_canceled_trip_support.sql:11-12`)، `source_row_index` (`20260607005838_add_source_metadata_to_fahrtenbuch.sql:11`)، أعمدة التطبيق الخمسة `assignment_source` / `assignment_block_id` / `assignment_planning_run_id` / `assignment_applied_at` / `assignment_applied_by` (`20260612034932_add_phase5_apply_tracking_and_exceptions.sql:7-11`)، `is_simulated` (`20261020110000_simulated_rides.sql:91-93`)، `declined_fee_cents` (`20261027170000_declined_trip_status.sql:73`). مفتاحا التكرار ✅: `fahrtenbuch_trips_company_source_row_key` (فهرس فريد، `20260922100000…:817`) و`fahrtenbuch_imports_company_file_sha256_key` (`:825`).

### 1.3 trigger عدم التعديل (أحدث تعريف)

كل الأعمدة أدناه ممنوعة من التعديل بعد الإدراج؛ المسموح فقط أعمدة `assigned_driver_*` و`assignment_*` و`plausibility_status` و`confirmed_*` و`updated_at`. ✅

`supabase/migrations/20261027170000_declined_trip_status.sql:156-202` (مقتطع)
```sql
CREATE OR REPLACE FUNCTION public.protect_fahrtenbuch_immutable_fields()
...
  IF (
    OLD.trip_date            IS DISTINCT FROM NEW.trip_date            OR
    OLD.start_time           IS DISTINCT FROM NEW.start_time           OR
    ...
    OLD.raw_data_json        IS DISTINCT FROM NEW.raw_data_json        OR
    OLD.original_driver_id   IS DISTINCT FROM NEW.original_driver_id   OR
    OLD.original_driver_name IS DISTINCT FROM NEW.original_driver_name OR
    OLD.import_id            IS DISTINCT FROM NEW.import_id            OR
    OLD.company_id           IS DISTINCT FROM NEW.company_id           OR
    OLD.source_status        IS DISTINCT FROM NEW.source_status        OR
    OLD.is_canceled          IS DISTINCT FROM NEW.is_canceled          OR
    OLD.start_at             IS DISTINCT FROM NEW.start_at             OR
    ...
    OLD.declined_fee_cents   IS DISTINCT FROM NEW.declined_fee_cents
  ) THEN
    RAISE EXCEPTION
      'fahrtenbuch_trips: immutable fields cannot be modified after insert.';
  END IF;
  NEW.updated_at := now();
```
(القائمة الكاملة 33 عموداً في `:162-194`. الـtrigger مسجَّل `BEFORE UPDATE` في `tests/fixtures/schema.sql:5077`.)

### 1.4 النوع القانوني في TypeScript: `TripImportFacts` و`FahrtenbuchTrip` و`TripInsertRow`

الحقائق التي تُكتب مرة واحدة عند الاستيراد، نوعاً منفصلاً يشترك فيه نوع القراءة ونوع الإدراج ✅:

`src/hooks/useFahrtenbuch.ts:69-87`
```ts
export interface TripImportFacts {
  start_at: string | null;
  end_at: string | null;
  time_zone: string | null;
  time_source: TimeSource;
  trip_status: TripStatus;
  needs_review: boolean;
  review_reasons: ReviewReason[];
  currency: string;
  currency_source: 'assumed' | 'source';
  source_row_key: string | null;
  source_row_key_basis: SourceRowKeyBasis | null;
  declined_fee_cents: number | null;
}
```

نوع الرحلة المقروءة؛ `time_source` و`trip_status` يقبلان `null` لأن الجدول يقبلهما لصفوف أقدم ✅:

`src/hooks/useFahrtenbuch.ts:93-131`
```ts
export interface FahrtenbuchTrip extends Omit<TripImportFacts, 'time_source' | 'trip_status'> {
  time_source: TimeSource | null;
  trip_status: TripStatus | null;
  id: string;
  company_id: string;
  import_id: string;
  trip_date: string;
  start_time: string | null;
  end_time: string | null;
  duration_minutes: number | null;
  original_driver_id: string | null;
  original_driver_name: string;
  assigned_driver_id: string | null;
  assigned_driver_name: string;
  car_id: string | null;
  car_identifier: string | null;
  route_start: string | null;
  route_end: string | null;
  description: string | null;
  price_amount: number;
  cash_amount: number;
  online_amount: number;
  tip_amount: number;
  action_amount: number;
  raw_data_json: Record<string, unknown>;
  plausibility_status: 'pending' | 'ok' | 'uncovered' | 'overlap' | 'canceled' | 'planned_reassignment';
  is_canceled: boolean;
  source_status: string | null;
  assignment_reason: string | null;
  assignment_note: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  source_row_index: number | null;
  created_at: string;
  updated_at: string;
  is_simulated?: boolean;
}
```

نوع الإدراج يقيّد `plausibility_status` إلى قيمتين، ويجعل `source_row_index` إلزامياً ✅ (`src/hooks/useFahrtenbuch.ts:133-160`):
```ts
export interface TripInsertRow extends TripImportFacts {
  ...
  plausibility_status: 'pending' | 'canceled';
  is_canceled: boolean;
  source_status: string | null;
  source_row_index: number;
}
```

🔎 **فجوة بين الجدول والنوع:** `FahrtenbuchTrip` لا يذكر أعمدة التطبيق الخمسة (`assignment_source`، `assignment_block_id`، `assignment_planning_run_id`، `assignment_applied_at`، `assignment_applied_by`) الموجودة في الجدول (`tests/fixtures/schema.sql:2904-2908`). من يقرأها يحتاج نوعاً محلياً أو cast. ✅ (الحقول غائبة من `:93-131`.)

### 1.5 نطاقات القيم (string-union domains) للرحلة

`src/utils/fahrtenbuchImportParser.ts:81-128` ✅
```ts
export type TripStatus = 'completed' | 'cancelled' | 'unknown' | 'declined';
export const TRIP_STATUSES: readonly TripStatus[] = ['completed', 'cancelled', 'unknown'];

export type TimeSource =
  | 'source_start_end'
  | 'fallback_trip_date'
  | 'missing'
  | 'unparsed'
  | 'ambiguous';

export type ReviewReason =
  | 'missing_trip_date'
  | 'missing_start'
  | 'unreadable_start'
  | 'missing_end'
  | 'unreadable_end'
  | 'end_before_start'
  | 'missing_driver'
  | 'unknown_status'
  | 'unreadable_order_transmission';

export type SourceRowKeyBasis = 'derived_order_transmission' | 'derived_driver_start_plate';
export const SOURCE_TIME_ZONE = 'Europe/Berlin';
export const ASSUMED_CURRENCY = 'EUR';
```

🔎 ملاحظتان على النطاقات:
- `TripStatus` يضم `declined` منذ `20261027170000`، لكن المصفوفة `TRIP_STATUSES` (`:82`) لا تضمها. ✅ لا يقرؤها أي كود إنتاج؛ قارئها الوحيد اختبار يقارنها بقيد `trip_status` في migration الأولى `20260922100000` (`src/utils/fahrtenbuchImportParser.test.ts:689-694`). فهي تثبّت المجال الأصلي الثلاثي، ولا يقارن أي اختبار هنا المجال الرباعي الحالي مع `20261027170000`. 🔎 الاسم «كل الحالات» مضلل لقارئ جديد.
- هناك **`TripStatus` ثانٍ** باسم مطابق في `src/utils/tripAnalysis/types.ts:43` بثلاث قيم فقط (`'completed' | 'cancelled' | 'unknown'`). ✅ الاسم واحد والمجال مختلف.

قوائم الكلمات التي تحوّل نص «Fahrtstatus» إلى حالة ✅ (`src/utils/fahrtenbuchImportParser.ts:441,446,457`): `COMPLETED_STATUS_WORDS = ['abgeschlossen']`، و`CANCELLED_STATUS_WORDS`، و`DECLINED_STATUS_WORDS = ['abgelehnt', 'declined']`. دالة التحويل `mapTripStatus(raw: CellValue): TripStatus` في `:479`.

### 1.6 التمثيلات المشتقة للرحلة في كل محرك

| التمثيل | الملف:السطر ✅ | من أين يقرأ الوقت | الاستخدام |
|---|---|---|---|
| `Phase1Trip` | `src/utils/monatsplanungPhase1.ts:26-47` | `actual_start_ms`/`actual_end_ms` محلولة من `raw_data_json`، وإلا `trip_date`+`start_time` | التخطيط القياسي القديم (المسار A) |
| `NormalizedTrip` | `src/utils/shiftBlockEngine.ts:38-51` | دقائق اليوم (`startMinutes`/`endMinutes`) مع تقسيم رحلة منتصف الليل إلى مقطعين | Brutto-Gehälter |
| `CleanHistoricalRide` / `VehicleBlockRide` | `src/utils/historicalWorkingHoursCleanEngine.ts:23-44` | `resolveFullDatetime` من مفاتيح `raw_data_json` الألمانية، وإلا `trip_date`+الوقت | Arbeitsstunden |
| `PlanTripInput` / `PlanBlockTrip` | `src/utils/monthlyPlan/blocks.ts:71-122` | `start_at`/`end_at` أولاً (`TripTimeSource = 'instants'`)، وإلا التاريخ والساعة | الخطة الشهرية الجديدة (المسار B) |
| `AnalysisTrip` | `src/utils/tripAnalysis/types.ts:65-90` | `absolute` (timestamptz) أو `raw_local_datetime` أو `trip_date_hhmm` | Fahrtenanalyse |
| `SimRide` | `src/utils/simulatedRides/types.ts:102-128` | لحظات مولّدة (`startMs`/`endMs`، `null` للملغاة) | المحاكي |
| `ChangeRow` | `src/utils/monatsplanungPhase4.ts:13-34` | نصوص `start_datetime`/`end_datetime` من الكتلة | مجموعة التغييرات قبل التطبيق |

مثال: `Phase1Trip` يفضّل اللحظة الفعلية لكنها اختيارية ✅ (`src/utils/monatsplanungPhase1.ts:26-47`):
```ts
export interface Phase1Trip {
  id: string;
  trip_date: string;            // YYYY-MM-DD (audit/billing date)
  start_time: string | null;    // HH:MM (normalized)
  end_time: string | null;      // HH:MM (normalized)
  car_id: string | null;
  car_identifier: string | null;
  is_canceled: boolean;
  source_row_index: number | null;
  actual_start_ms?: number;
  actual_end_ms?: number;
}
```

مثال: `NormalizedTrip` يعمل بدقائق اليوم، ويحمل الرحلة الأصلية كاملة ✅ (`src/utils/shiftBlockEngine.ts:38-51`):
```ts
export interface NormalizedTrip {
  id: string;
  rawDate: string;
  serviceDate: string;
  startMinutes: number;
  endMinutes: number;
  crossesMidnight: boolean;
  crossMidnightActualEndMinutes?: number;
  crossMidnightNextDate?: string;
  reason: string;
  original: FahrtenbuchTrip;
}
```

مثال: `PlanTripInput` هو الوحيد الذي يقرأ `start_at` كمصدر أول، كما يطلب CLAUDE.md لكل كود جديد ✅ (`src/utils/monthlyPlan/blocks.ts:68-89`):
```ts
export type TripTimeSource = 'instants' | 'date_and_clock' | 'unusable';

export interface PlanTripInput {
  id: string;
  vehicleId: string | null;
  vehicleIdentifier: string | null;
  startAt?: string | null;
  endAt?: string | null;
  tripDate?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  isCanceled?: boolean | null;
  originalDriverName?: string | null;
  originalDriverId?: string | null;
}
```

🔎 **الاختلاف الجوهري:** المحركات الثلاثة الأقدم (Phase 1، `shiftBlockEngine`، الـclean engine) لا تقرأ عمود `start_at` إطلاقاً، بل تعيد اشتقاق الوقت من `raw_data_json` أو من `trip_date` و`start_time`. فقط `monthlyPlan/blocks.ts` و`tripAnalysis` يقرآن العمود المخزّن. الأثر على رحلات بعد منتصف الليل التي يؤرخها Uber بيوم مبكر محلَّل في PART_06 وPART_09.

---

## 2. Fahrtenbuch Row — صف دفتر الرحلات

**الخلاصة:** «صف Fahrtenbuch» له ثلاثة أشكال: الصف الخام كما قرأه SheetJS من الملف (`RawRow`)، والصف المبني للإدراج (`BuiltRow` ← `TripInsertRow`)، وصفوف التصدير التي يكتبها كل مسار بشكله (أربعة أنواع على الأقل). العمود الثابت بين الثلاثة هو `raw_data_json`، الذي يحفظ الصف الأصلي بمفاتيح رؤوس الملف. ✅

### 2.1 الصف الخام وخريطة الأعمدة

`src/utils/fahrtenbuchImportParser.ts:55-71` ✅
```ts
export type CellValue = string | number | boolean | null | undefined;
export type RawRow = Record<string, CellValue>;

/** Which uploaded column feeds which system field; '' is unmapped. */
export interface ColMap {
  trip_date: string;
  start_time: string;
  end_time: string;
  driver_name: string;
  car_identifier: string;
  price_amount: string;
  tip_amount: string;
  payment_method: string;
  route_start: string;
  route_end: string;
  description: string;
}
```

سياق البناء ونتيجته ✅ (`src/utils/fahrtenbuchImportParser.ts:897-918`):
```ts
export interface BuildContext {
  rows: readonly RawRow[];
  colMap: ColMap;
  statusCol: string;
  orderTransmissionCol: string;
  driverMatches: ReadonlyMap<string, DriverMatchInfo>;
  carMatches: ReadonlyMap<string, CarMatchInfo>;
  declinedFeeCents?: number | null;
}

export interface BuiltRow {
  row: TripInsertRow;
  /** What source_row_key hashes; null when the row has no key. */
  keyMaterial: string | null;
}
```

نقطة الدخول ✅ (`src/utils/fahrtenbuchImportParser.ts:947`):
```ts
export function buildTripRows(ctx: BuildContext): { built: BuiltRow[]; stats: BuildStats } {
```
`BuildStats` (`:920-938`) يعدّ الصفوف المحجوزة لغياب التاريخ (`heldBackNoDate`) لأن `trip_date` هو `NOT NULL`، والصفوف التي يختلف يوم بدايتها عن «Datum der Fahrt» (`startDateDiffers`)، والصفوف التي لا يُقرأ وقت إرسال الطلب فيها (`unreadableOrderTransmission`).

دوال التحليل الأساسية ✅ (`src/utils/fahrtenbuchImportParser.ts`):

| الدالة | السطر | التوقيع |
|---|---|---|
| `parseDate` | `:169` | `(raw: CellValue): string \| null` |
| `parseTime` | `:241` | `(raw: CellValue): string \| null` |
| `parseMoney` | `:320` | `(raw: CellValue): number` |
| `classifyTimestampCell` | `:536` | `(value: CellValue): TimestampCell` |
| `wallTimeToInstant` | `:630` | `(wall: WallTime, zone: string = SOURCE_TIME_ZONE): InstantResult` |
| `deriveTripTimes` | `:697` | `(input: TripTimeInput): TripTimes` |
| `findOrderTransmissionColumn` | `:742` | `(headers: readonly string[]): string` |
| `matchDriverName` | `:852` | مطابقة اسم السائق بالمرشحين |
| `summariseRows` | `:1159` | `(rows: readonly TripInsertRow[]): ImportSummary` |

### 2.2 الأعمدة الأصلية لملف Uber (الترتيب المرجعي)

هذه القائمة يستوردها المصدّر وتقرير المحاكي، ولا يُنسخ منها نص آخر ✅ (`src/utils/fahrtenbuchExport.ts:67-86`):
```ts
export const FAHRTENBUCH_ORIGINAL_COLUMNS = [
  'Datum/Uhrzeit Auftragseingang',
  'Uhrzeit der Auftragsuebermittlung',
  'Geplante Abholzeit',
  'Datum der Fahrt',
  'Fahrtstatus',
  'Standort des Fahrzeugs bei Auftragsuebermittlung',
  'Uhrzeit des Fahrtbeginns',
  'Uhrzeit des Fahrtendes',
  'Kennzeichen',
  'Fahrzeugtyp',
  'Fahrername',
  'Fahrpreis',
  'Trinkgeld',
  'Kilometer',
  'Zahlungsart',
  'Abholort',
  'Zielort',
  'Vorreservierte Fahrt',
];
```
ثوابت تنسيق Excel ✅ (`src/utils/fahrtenbuchExport.ts:141-143`): `EXCEL_FORMAT_DATE = 'dd.mm.yyyy'`، `EXCEL_FORMAT_TIME = 'hh:mm:ss'`، `EXCEL_FORMAT_DATETIME = 'dd.mm.yyyy hh:mm:ss'`. قاعدة اسم السائق الموحّدة `tripDriverName` (`:63-65`) تأخذ `assigned_driver_name` ثم `original_driver_name`.

### 2.3 جدول الاستيراد `fahrtenbuch_imports` ونوعه

`tests/fixtures/schema.sql:2847-2866` ✅
```sql
CREATE TABLE public.fahrtenbuch_imports (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    month smallint NOT NULL,
    year smallint NOT NULL,
    file_name text NOT NULL,
    imported_by uuid NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    row_count integer DEFAULT 0 NOT NULL,
    notes text,
    source_columns_json jsonb,
    source_sheet_name text,
    storage_path text,
    CONSTRAINT fahrtenbuch_imports_month_check CHECK (((month >= 1) AND (month <= 12))),
    CONSTRAINT fahrtenbuch_imports_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'confirmed'::text, 'archived'::text]))),
    CONSTRAINT fahrtenbuch_imports_year_check CHECK (((year >= 2000) AND (year <= 2100)))
);
```
أُضيف لاحقاً `file_sha256` (`20260922100000…:171`) و`is_simulated` (`20261020110000_simulated_rides.sql`). النوع الموازي `FahrtenbuchImport` في `src/hooks/useFahrtenbuch.ts:43-61` يطابق الأعمدة ويضيف `file_sha256: string | null` و`is_simulated?: boolean`. ✅
🔎 **`month` هنا 1–12** (`CHECK month >= 1 AND month <= 12`)، بخلاف `weekCalculations` الذي يعدّ الأشهر من 0 (CLAUDE.md، وPART_09). أي تمرير بين الاثنين يحتاج `± 1`.

### 2.4 صفوف التصدير: أربعة أنواع بأربعة عقود

| النوع | الملف:السطر ✅ | المسار | الشكل |
|---|---|---|---|
| `FinalExportedRow` | `src/utils/historicalWorkingHoursFahrtenbuchExport.ts:67-86` | Arbeitsstunden (المُرقِّع) | سائق نهائي + لحظات نهائية/أصلية + `timeChanged` |
| `FinalExportRow` | `src/utils/historicalRowLevelEngine.ts:136-166` | المحرك الصفّي (Arbeitsstunden) | أرقام صف Excel + نصوص ولحظات قبل/بعد + `validationStatus` |
| `PlannedFahrtenbuchRow` | `src/utils/monthlyPlanFahrtenbuchExport.ts:209-222` | الخطة الشهرية الجديدة | خلايا الصف المستورد كما هي، مع استبدال «Fahrername» فقط |
| `ChangeRow` | `src/utils/monatsplanungPhase4.ts:13-34` | المسار A قبل التطبيق | سائق قديم/جديد + أعلام الاستثناء الثلاثة |

`FinalExportedRow` — الصف الذي يرقّعه المصدّر، بشهادة تعليقه «مصدر حقيقة واحد» ✅:

`src/utils/historicalWorkingHoursFahrtenbuchExport.ts:67-86`
```ts
export interface FinalExportedRow {
  /** 0-based source row index from the original XLSX (= trip.source_row_index) */
  sourceRowIndex: number;
  tripId: string;
  blockId: string | null;
  /** Kennzeichen */
  vehicle: string;
  finalDriverId: string | null;
  finalDriverName: string;
  finalStartMs: number;
  finalEndMs: number;
  finalStartDatetime: string;
  finalEndDatetime: string;
  originalStartMs: number;
  originalEndMs: number;
  timeChanged: boolean;
  isExportable: boolean;
  assignmentType: string;
  isCanceled: boolean;
}
```
دالة البناء `buildFinalExportedFahrtenbuchRows(allTrips: FahrtenbuchTrip[], snapshotResult: FinalBlockAssignmentSnapshotResult): FinalExportedRow[]` في `:93-96`. 🔎 هي تعتمد على اللقطة النهائية، التي لا يُستدعى بانيها من أي كود إنتاج (القسم 13).

`FinalExportRow` — الصف ذو `validationStatus` النصي (بلا union مُعلَن) ✅:

`src/utils/historicalRowLevelEngine.ts:136-166` (مقتطع)
```ts
export interface FinalExportRow {
  fahrtRowNumber: number;
  excelRowNumber: number;
  sourceRowIndex: number;
  originalTripId: string;
  blockId: string | null;
  fahrtstatus: string;
  originalFahrername: string;
  finalFahrername: string;
  kennzeichen: string;
  ...
  assignmentType: FinalAssignmentType;
  timeChanged: boolean;
  isExportable: boolean;
  /** 'ok' | 'overlap_driver' | 'overlap_vehicle' | 'missing_time' | 'invalid_original' | 'unassigned' | 'canceled' */
  validationStatus: string;
}
```
🔎 المجال السباعي لـ`validationStatus` مكتوب في تعليق فقط، والنوع `string`، فالمترجم لا يحميه.

`PlannedFahrtenbuchRow` — الوحيد الذي يحمل الخلايا الأصلية نفسها ويستبدل السائق فقط ✅:

`src/utils/monthlyPlanFahrtenbuchExport.ts:194-222` (مقتطع)
```ts
export type PlannedDriverSource = 'plan' | 'original';
...
export interface PlannedFahrtenbuchRow {
  tripId: string;
  cells: PlannedFahrtenbuchCell[];
  driverName: string;
  driverSource: PlannedDriverSource;
  originalDriverName: string;
  keptOriginalReason: KeptOriginalReason | null;
  isCanceled: boolean;
  blockKey: string | null;
}
```
ثوابت ورقة الخطة ✅ (`src/utils/monthlyPlanFahrtenbuchExport.ts:125,128`): `PLANUNG_SHEET_NAME = 'PLANUNG'`، `PLANUNG_BANNER = 'PLANUNG / VORSCHAU — kein Arbeitszeitnachweis'`. (أثر هذا الشعار على إعادة الاستيراد في PART_06، ISSUE 06-01.)

`ChangeRow` ونطاق مصدر الإسناد ✅ (`src/utils/monatsplanungPhase4.ts:11-34`):
```ts
export type AssignmentSource = 'auto' | 'repair' | 'manual_exception';

export interface ChangeRow {
  trip_id: string;
  excel_row: number | null;
  service_date: string;
  start_datetime: string;
  end_datetime: string;
  vehicle_identifier: string;
  original_driver_id: string | null;
  original_driver_name: string;
  new_driver_id: string;
  new_driver_name: string;
  block_id: string;
  block_start_datetime: string;
  block_end_datetime: string;
  assignment_source: AssignmentSource;
  dienstzeit_exception: boolean;
  tageslimit_exception: boolean;
  monatslimit_exception: boolean;
  exception_reason: string;
  changed: boolean;
  is_canceled: boolean;
}
```

صف المحاكي: ورقة واحدة بأعمدة Uber الثمانية عشر وعمود `Kennzeichnung` إضافي (`src/utils/simulatedRides/monthWorkbook.ts:5` يستورد `FAHRTENBUCH_ORIGINAL_COLUMNS`، و`export type Row = Cell[]` في `:74`). التفاصيل في PART_10 §10.5. ✅

---

## 3. Driver — السائق

**الخلاصة:** للسائق جدول واحد (`drivers`) وثلاثة أنواع TypeScript بأغراض مختلفة: `DriverRow` يصف صف القراءة كما هو، و`Driver` يصف الشكل الذي تعرضه شاشة «Fahrer» وتصدّره، و`PlanningDriver` يصف ما يقرؤه محرك التخطيط القديم. لكل نوع دالة تحويل خاصة به، اسمها `mapDriverRow` في الحالتين الأوليين. ✅

### 3.1 الجدول `public.drivers`

`tests/fixtures/schema.sql:2743-2782` ✅ (مقتطع إلى الأعمدة والقيود)
```sql
CREATE TABLE public.drivers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    user_id uuid,
    created_by text,
    salary_ratio numeric(5,4) DEFAULT 0.5000 NOT NULL,
    status text DEFAULT 'active'::text,
    company_id uuid,
    personalnummer text,
    gender text,
    driver_usage_type text DEFAULT 'regular'::text NOT NULL,
    target_monthly_hours numeric,
    max_monthly_hours numeric,
    planning_target_salary numeric,
    planning_hourly_rate numeric,
    planning_priority integer DEFAULT 100 NOT NULL,
    planning_enabled boolean DEFAULT true NOT NULL,
    allowed_weekdays integer[],
    work_window_start text,
    work_window_end text,
    can_cover_other_drivers boolean DEFAULT true,
    preferred_shift_start_time text,
    preferred_shift_end_time text,
    ...
    planned_working_days text[] DEFAULT ARRAY['mon'::text, 'tue'::text, 'wed'::text, 'thu'::text, 'fri'::text] NOT NULL,
    allow_outside_shift_exceptions boolean DEFAULT false NOT NULL,
    is_full_day_available boolean DEFAULT false NOT NULL,
    employment_type text DEFAULT 'employee'::text NOT NULL,
    planning_min_salary numeric(10,2),
    planning_max_salary numeric(10,2),
    CONSTRAINT drivers_driver_usage_type_check CHECK ((driver_usage_type = ANY (ARRAY['regular'::text, 'coverage_only'::text]))),
    CONSTRAINT drivers_gender_check CHECK (((gender IS NULL) OR (gender = ANY (ARRAY['male'::text, 'female'::text])))),
    CONSTRAINT drivers_salary_ratio_check CHECK (((salary_ratio >= (0)::numeric) AND (salary_ratio <= (1)::numeric))),
    CONSTRAINT drivers_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text])))
);
```

الإضافات اللاحقة ✅:
- `email` و`phone` في `20261002100000_driver_contact_details.sql:42-43`.
- `preferred_language` في `20261019100000_driver_preferred_language.sql:35`، وقيمتها الافتراضية `'en'`، ثم صارت `'de'` في `20261126100000_driver_defaults.sql:44`. مجالها خمس لغات منذ `20261102110000_driver_language_tr_ru.sql:25`.
- قيد فريد على رقم الموظف داخل الشركة: `drivers_personalnummer_company_unique UNIQUE (company_id, personalnummer)` في `tests/fixtures/schema.sql:3845`.
- الـtrigger `drivers_assign_personalnummer` يعطي السائق الجديد الرقم التالي (`20261126100000`)، والـtrigger `drivers_delete_guard` يمنع حذف سائق له مراجع (`20261127130000`). السلوك موصوف في CLAUDE.md ولا أكرره هنا.

مجال لغة السائق، وهو مكتوب مرتين (TS وSQL) ويقارنهما اختبار ✅ (`src/lib/driverLanguage.ts:18-22`):
```ts
export const DRIVER_LANGUAGES = ['ar', 'en', 'de', 'tr', 'ru'] as const;

export type DriverLanguage = (typeof DRIVER_LANGUAGES)[number];

export const DEFAULT_DRIVER_LANGUAGE: DriverLanguage = 'de';
```

### 3.2 `Driver` — شكل شاشة «Fahrer»

يجمع حقولاً بأسلوبين: `salary_ratio` بأسلوب الجدول و`salaryRatio`/`createdBy`/`createdAt` بأسلوب camelCase. الحقلان الأخيران يبقيان بهذا الشكل عمداً، بحسب تعليق `driverRow.ts`. ✅

`src/types/receipt.ts:113-148` (مقتطع)
```ts
export interface Driver {
  id: string;
  name: string;
  salary_ratio?: number;
  salaryRatio?: number;
  createdBy?: string;
  createdAt?: string;
  status?: 'active' | 'inactive';
  personalnummer?: string;
  gender?: 'male' | 'female' | null;
  email?: string | null;
  phone?: string | null;
  preferred_language?: DriverLanguage;
  // Planning fields
  driver_usage_type?: 'regular' | 'coverage_only';
  target_monthly_hours?: number | null;
  max_monthly_hours?: number | null;
  planning_target_salary?: number | null;
  planning_min_salary?: number | null;
  planning_max_salary?: number | null;
  planning_hourly_rate?: number | null;
  ...
  employment_type?: 'employee' | 'company_owner';
}
```
صف القراءة الخام `DriverRow` موجود في `src/lib/driverRow.ts:27-54`، وكل حقوله قابلة لـ`null`. دالة التحويل `mapDriverRow(d: DriverRow): Driver` في `:56`. تعليق الملف (`:1-22`) يشرح لماذا يجب أن تبقى قائمة المفاتيح صريحة: حقل لا تُخرجه الدالة يظهر فارغاً في التصدير دون أي خطأ. ✅

### 3.3 `PlanningDriver` — ما يقرؤه محرك التخطيط القديم

يبنيه الملف من `select('*')` بدالة `mapDriverRow` ثانية، بالاسم نفسه لكن داخلية في `src/components/MonatsplanungDriverPool.tsx:43`، وتجرّب أسماء أعمدة بديلة. ✅

`src/components/MonatsplanungDriverPool.tsx:9-35` (مقتطع)
```ts
export interface PlanningDriver {
  id: string;
  name: string;
  driver_usage_type: 'regular' | 'coverage_only' | null;
  planning_enabled: boolean;
  status: 'active' | 'inactive' | null;
  work_window_start: string | null;
  work_window_end: string | null;
  allowed_weekdays: number[] | null;
  max_daily_hours: number | null;
  planning_target_salary: number | null;
  target_monthly_hours: number | null;
  max_monthly_hours: number | null;
  planning_min_salary: number | null;
  planning_max_salary: number | null;
  planning_hourly_rate: number | null;
  notes: string | null;
  is_full_day_available: boolean;
  employment_type: 'employee' | 'company_owner';
}
```

الحقل `max_daily_hours` يُقرأ من عمودين لا وجود لهما ✅:

`src/components/MonatsplanungDriverPool.tsx:76-79`
```ts
    max_daily_hours:
      get<number>('max_daily_hours') ??
      get<number>('max_daily_work_hours') ??
      null,
```
- ✅ لا يحمل جدول `drivers` في الـfixture عموداً اسمه `max_daily_hours` ولا `max_daily_work_hours` (`tests/fixtures/schema.sql:2743-2782`).
- ✅ لا تضيف أي migration في `supabase/migrations/` أياً منهما (بحث بـ`grep -rln max_daily_hours supabase/` لم يُرجع شيئاً).
- النتيجة: القيمة `null` دائماً، فيأخذ Phase 3 لكل سائق الحد الاحتياطي ✅ (`src/utils/monatsplanungPhase3.ts:1295-1303`):
```ts
    const maxDailyConfigured = d.max_daily_hours;
    const effectiveMax = maxDailyConfigured != null ? maxDailyConfigured : DEFAULT_MAX_DAILY_HOURS;
    ...
      used_default_max_daily: maxDailyConfigured == null,
```
- `DEFAULT_MAX_DAILY_HOURS = 8` في `:13`. وتعرض الشاشة لكل سائق شارة النقص `mp.pool.missingMaxDaily` (`MonatsplanungDriverPool.tsx:148`)، ولا يملك المشغل حقلاً في أي نموذج ليملأه. 🔎
- الحد اليومي في المسار A إذن 8 ساعات ثابتة لكل سائق، مع لاحقة «[Fallback 8h]» في نص الرفض (`:449-450`). PART_07 §7.5 يذكر الحد الاحتياطي، لكنه لا يذكر أن العمود غائب. «غير مؤكد ضد قاعدة البيانات الحية»: الـfixture هو `--schema-only` من الإنتاج، فالأرجح أن العمود غائب هناك أيضاً.

### 3.4 حقول التخطيط ومَن يقرؤها

| العمود | يقرؤه | ملاحظة |
|---|---|---|
| `planning_min_salary` / `planning_max_salary` / `planning_hourly_rate` | الخطة الشهرية الجديدة (`computeHoursRange`)، Fahrtenanalyse (`BudgetInput`)، المحاكي | الأساس منذ 01.10.2026 ✅ |
| `target_monthly_hours` / `max_monthly_hours` | Phase 3 القديم فقط | «§5 يمنع عرضه»، بحسب تعليق `MonatsplanungDriverPool.tsx:21-27` ✅ |
| `allowed_weekdays` (أرقام ISO 1–7) و`planned_working_days` (`mon`…`sun`) | التخطيط القديم يحوّل الثاني إلى الأول (`WEEKDAY_CODE_TO_ISO`، `:37-39`) | تمثيلان لمعلومة واحدة 🔎 |
| `employment_type = 'company_owner'` | كل المحركات (Inhaber معفى من الحدود) | ✅ |

---

## 4. Vehicle — المركبة

**الخلاصة:** المركبة هي جدول `cars`. لكن الرحلة لا تحتاج سجل مركبة: الرحلة تحمل `car_id` (قد يكون `null`) و`car_identifier` (اللوحة كما في الملف). كل محركات الكتل تجمع الرحلات بهوية المركبة النصية أو بالمعرّف، لا بصف `cars`. ✅

### 4.1 الجدول `public.cars` ونوعه

`tests/fixtures/schema.sql:2341-2352` ✅
```sql
CREATE TABLE public.cars (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kennzeichen text NOT NULL,
    created_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    company_id uuid,
    tuev_gueltig_bis date,
    letzte_hu date,
    status text DEFAULT 'active'::text NOT NULL,
    CONSTRAINT cars_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text])))
);
```

`src/types/car.ts:1-9` ✅
```ts
export interface Car {
  id: string;
  kennzeichen: string;
  tuev_gueltig_bis: string | null;
  letzte_hu: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}
```
🔎 ملاحظتان:
- النوع `Car` لا يذكر `status` ولا `company_id`.
- CLAUDE.md (قسم الإشعارات) يقول إن `cars.status` «domain is unknown» لأن العمود بلا `CREATE TABLE` في السلسلة. لكن الـfixture، وهو نسخة schema الإنتاج، يحمل القيد `cars_status_check` بمجال `active`/`inactive`. الكود يغلب الوثيقة. «غير مؤكد ضد قاعدة البيانات الحية» لما بعد تاريخ الـfixture.

حالة الـTÜV والعتبة ✅ (`src/types/car.ts:34-53`):
```ts
export type TuevStatus = 'gueltig' | 'bald_ablaufend' | 'abgelaufen' | 'unbekannt';
...
  if (daysLeft < 0)  return { status: 'abgelaufen',    daysLeft };
  if (daysLeft <= 60) return { status: 'bald_ablaufend', daysLeft };
  return { status: 'gueltig', daysLeft };
```
العتبة 60 يوماً هي نفسها `TUEV_SOON_DAYS` في وظيفة الإشعارات، بحسب CLAUDE.md. ❓ لم أفتح `notification-core.ts` لأتأكد من الرقم.

### 4.2 هوية المركبة داخل الرحلة وداخل المحركات

| المحرك | مفتاح التجميع ✅ |
|---|---|
| Phase 1 | `car_id`، وإلا `car_identifier` (`Phase1Trip`، `monatsplanungPhase1.ts:26-47`) |
| `shiftBlockEngine` | لا يجمع بالمركبة: الكتلة لكل سائق ويوم |
| الـclean engine | `VehicleBlock.vehicle` (اللوحة) |
| `monthlyPlan/blocks.ts` | `vehicleId` و`vehicleIdentifier` (`PlanBlock`، `:124-143`). رحلة بلا مركبة تُرفض بالسبب `missing_vehicle` (`TripProblem`، `:91-96`) |
| `tripAnalysis` | الكتلة لكل سائق، وتنقسم عند تغيير المركبة (`startReason = 'vehicle_change'`) |

---

## 5. Company — الشركة

**الخلاصة:** الشركة هي جدول `companies`. قيود حالاتها الثلاث تغيرت بعد أخذ الـfixture، فالمجال الحالي يأتي من migrations لاحقة. معلومات المستند القانونية (العنوان التفصيلي، الضرائب، البنك) موجودة في `company_settings`، لا في `companies`. ✅

### 5.1 الجدول `public.companies` (الـfixture) والقيود الأحدث

`tests/fixtures/schema.sql:2379-2427` ✅ (مقتطع)
```sql
CREATE TABLE public.companies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    legal_name text,
    ...
    address text,
    city text,
    postal_code text,
    country text DEFAULT 'Deutschland'::text,
    status text DEFAULT 'active'::text NOT NULL,
    trial_start timestamp with time zone,
    trial_end timestamp with time zone,
    plan text DEFAULT 'basic'::text NOT NULL,
    archived_at timestamp with time zone,
    deleted_at timestamp with time zone,
    subscription_car_limit integer DEFAULT 5 NOT NULL,
    billing_cycle text DEFAULT 'monthly'::text NOT NULL,
    ...
    approval_status text DEFAULT 'approved'::text NOT NULL,
    ...
    subscription_status text DEFAULT 'inactive'::text NOT NULL,
    subscription_started_at timestamp with time zone,
    subscription_expires_at timestamp with time zone,
    subscription_duration_type text,
    last_activation_code_id uuid,
    ...
);
```

المجالات كما هي الآن، أي آخر `ADD CONSTRAINT` لكل قيد ✅:

| العمود | المجال الحالي | المصدر |
|---|---|---|
| `status` | `active`, `suspended`, `inactive`, `archived`, `deleted` (بلا `trial`) | `20261015170000_remove_free_trial.sql:131-132` |
| `approval_status` | `pending`, `approved`, `rejected` (بلا `suspended`) | `20260919150000_subscription_coverage.sql:849-850` |
| `subscription_status` | `inactive`, `active`, `expired` (بلا `suspended`) | `20260919150000_subscription_coverage.sql:853-854` |
| `billing_cycle` | `monthly`, `yearly` | الـfixture |

الأعمدة `subscription_status` و`subscription_expires_at` و`plan` مشتقة من `subscription_coverage`. الأعمدة الخمسة محمية من أي كتابة مباشرة (U1–U3، موصوفة في CLAUDE.md وفي PART_03). ✅

### 5.2 الأنواع في المتصفح

`src/contexts/PlanContext.tsx:13-25` ✅
```ts
export type Plan = 'basic' | 'advanced' | 'premium';
export type SubscriptionStatus = 'active' | 'suspended' | 'inactive' | 'archived' | 'deleted';
...
export interface PlanState {
  plan: Plan;
  status: SubscriptionStatus;
  isActive: boolean;
  carLimit: number;
  billingCycle: BillingCycle;
}
```
🔎 **تعارض أسماء:** النوع المسمى `SubscriptionStatus` يحمل مجال `companies.status` (خمس قيم)، لا مجال `companies.subscription_status` (ثلاث قيم). القارئ الجديد سيظنه الثاني.

الأعمدة التي تُبنى منها حالة الخطة، والدالة الوحيدة التي تكتب شرط الاشتراك في المتصفح ✅ (`src/utils/planState.ts:50-57,84-94`):
```ts
export interface CompanyPlanRow {
  plan?: string | null;
  status?: string | null;
  subscription_status?: string | null;
  subscription_expires_at?: string | null;
  subscription_car_limit?: number | null;
  billing_cycle?: string | null;
}
...
export function subscriptionIsActive(
  status: string | null | undefined,
  expiresAt: string | Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (status !== 'active') return false;
  if (expiresAt === null || expiresAt === undefined || expiresAt === '') return true;
  const end = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(end.getTime())) return false;
  return end.getTime() > now.getTime();
}
```
نقطة الدخول `buildPlanState(raw: CompanyPlanRow | null | undefined, now: Date = new Date())` في `:103`. ✅
🔎 `UNRESOLVED_PLAN_STATE.carLimit = 3` (`:69-75`)، بينما القيمة الافتراضية في الجدول `subscription_car_limit = 5`. الحالة المؤقتة لا تقطع أي شيء بحسب تعليقها، فالأثر تجميلي.

`CompanySettings` (`src/types/settings.ts:1` وما بعده) يصف `company_settings`: اسم الشركة القانوني، والعنوان مفصلاً (`street`، `house_number`)، والضرائب، والبنك، والشعارات، وإعدادات التوقيع. ✅ بحسب CLAUDE.md، قراءة هذا الجدول للمنصة صارت داخل سياق مفتوح فقط منذ `20260923100000`.

---

## 6. Working Hours — ساعات العمل

**الخلاصة:** لا يوجد نوع واحد لـ«ساعات العمل». المفهوم يمر عبر ثلاثة أشياء: تقسيم الثواني إلى سلال Lohnart (`LohnartSeconds`)، وجدول العطل الذي يغذّيه، وحدود قانون ساعات العمل (ArbZG) المكتوبة كثوابت في عدة أماكن بقيم مختلفة. التحليل الكامل في PART_09، وجداول العطل في PART_02 §9.3. ✅

### 6.1 سلال Lohnart ونقطة دخولها

`src/utils/historicalWorkingHoursCleanEngine.ts:59-66,120` ✅
```ts
export interface LohnartSeconds {
  baseSec: number;       // 1000 Std (06:00–20:00, non-night)
  night25Sec: number;    // 1500 N25% (04:00–06:00 and 20:00–00:00)
  night40Sec: number;    // 1501 N40% (00:00–04:00)
  sundaySec: number;     // 1510 Son (any time on Sunday)
  holidaySec: number;    // Feiertag (any time on public holiday)
  totalSec: number;      // raw block duration
}
...
export function computeLohnartSeconds(startMs: number, endMs: number, holidaySet: Set<string>): LohnartSeconds {
```
- الدالة تمشي يوماً بيوم بالتوقيت المحلي (`new Date(y, m, d)`). لذلك تعتمد على `TZ=Europe/Berlin` الذي يثبّته `vitest.config.ts`، بحسب CLAUDE.md. ✅
- `1500` و`1501` متنافيان (`night25Sec` و`night40Sec` سلتان منفصلتان). Sunday وHoliday سلتان إضافيتان تتداخلان مع غيرهما. أثر التراكم موصوف في PART_09.
- مستدعوها في الإنتاج ✅: `monthlyPlanPayrollSummary.ts:340` و`monthlyPlanStundennachweis.ts:523` و`historicalWorkingHoursStundennachweisPreview.ts:125` و`HistoricalWorkingHoursWizard.tsx:5974`.

### 6.2 جداول العطل (إحالة إلى PART_02 §9.3)

| الدالة | الملف:السطر ✅ | Ostersonntag | Bundesland |
|---|---|---|---|
| `getGermanNationalHolidays(year): Set<string>` | `src/utils/historicalWorkingHoursCleanEngine.ts:69` | **نعم، وطنياً** (`easterSunday` في حلقة `:104`) | لا |
| `getHolidaysForYear(year, bundesland?)` | `src/utils/germanHolidays.ts:88` | لا | نعم |
| `getHolidaysForYear(y)` محلية | `src/components/HistoricalReconciliationWizard.tsx:189` | لا (9 عطل ثابتة، `:194-204`) | لا |
| `getHolidaysForYear(year, bundesland?)` محلية | `src/pages/StundennachweisPage.tsx:141` | في BB فقط (`:176`) | نعم |

الفرق بين الأولى والثانية هو Ostersonntag دائماً، وتثبّته الاختبارات الذهبية بحسب CLAUDE.md. جدولان من الأربعة نسختان محليتان باسم مطابق لاسم الدالة العامة. ✅

### 6.3 ثوابت ساعات العمل المتنافسة

| الثابت | القيمة | الملف:السطر ✅ | المسار |
|---|---|---|---|
| `DEFAULT_MAX_DAILY_HOURS` | 8 ساعات (احتياطي يُستخدم دائماً، القسم 3.3) | `monatsplanungPhase3.ts:13` | المسار A |
| `MAX_DAILY_WORK_MINUTES` | 600 | `shiftBlockEngine.ts:34` | Brutto-Gehälter، لكن قارئه الوحيد `extendShiftsForSalary` (`:668`، `:710`) بلا مستدعٍ إنتاجي |
| `LONG_SHIFT_THRESHOLD_MINUTES` / `MIN_BREAK_GAP_MINUTES` | 420 / 30 | `shiftBlockEngine.ts:838-839` | Brutto-Gehälter (دوال بلا مستدعٍ إنتاجي) |
| `MAX_SCHICHTEN_PER_DAY` | 3 | `shiftBlockEngine.ts:942` | ضغط العرض والتصدير فقط |
| `MAX_DAY_WORK_MINUTES` / `MAX_PART_MINUTES` / `BREAK_MINUTES` / `MAX_WEEK_WORK_MINUTES` / `MIN_DAY_MINUTES` | 480 / 360 / 30 / 2880 / 60 | `simulatedRides/driverMonthPlan.ts:72-76` | المحاكي (§3 و§4 ArbZG) |
| `MAX_SHIFT_MINUTES_LIMIT` / `MAX_RIDE_MINUTES` | 360 / 720 | `shiftRecommendation/types.ts:102,144` | توصية الورديات |
| `DEFAULT_MIN_BLOCK_MINUTES` / `DEFAULT_MAX_BLOCK_MINUTES` | 90 / 360 | `monthlyPlan/blocks.ts:57,65` | الخطة الشهرية الجديدة |
| `DEFAULT_MAX_VEHICLE_BLOCK_DURATION_MINUTES` / `MIN_VEHICLE_BLOCK_DURATION_MINUTES` | 270 / 30 | `monatsplanungPhase1.ts:9,11` | المسار A |

🔎 الحد اليومي يختلف بين المسارات: 8 ساعات في المسار A، و480 دقيقة في المحاكي، و600 دقيقة مكتوبة في Brutto-Gehälter لكنها لا تُطبَّق لأن دالتها غير مستدعاة. المحاكي وحده يطبّق §3 ArbZG صراحة.

### 6.4 نطاق الساعات من الراتب (الخطة الشهرية الجديدة)

`src/utils/monthlyPlan/hoursRange.ts:41-49,68-100,109` ✅ (مقتطع)
```ts
export type HoursRangeProblem =
  | 'missing_hourly_rate'
  | 'invalid_hourly_rate'
  | 'missing_min_salary'
  | 'missing_max_salary'
  | 'min_salary_above_max';
...
export interface HoursRange {
  minHours: number | null;
  maxHours: number | null;
  effectiveMaxHours: number | null;
  effectiveMaxSource: 'salary' | 'none';
  problems: HoursRangeProblem[];
  usable: boolean;
}
...
export function computeHoursRange(input: HoursRangeInput): HoursRange {
```
القاعدة: الحد الأدنى = `planning_min_salary ÷ planning_hourly_rate`، والأعلى = `planning_max_salary ÷ planning_hourly_rate`، دون أي Zuschlag. موقع المقارنة `RangePosition` في `:192`. ✅

---

## 7. Planning Configuration — إعدادات التخطيط

**الخلاصة:** لا يوجد كائن إعدادات واحد للتخطيط. كل مسار يأخذ خياراته الخاصة، ومعظمها لا يُخزَّن إلا لقطةً داخل تشغيل مطبَّق. ✅ الاستثناءان:
- الخطة الشهرية الجديدة تخزّن `switch_minutes` في عمود إلزامي.
- Fahrtenanalyse تخزّن إعداداتها في جدول لكل شركة.

### 7.1 المسار A (Monatsplanung الكلاسيكية)

خيارات Phase 1 ✅ (`src/utils/monatsplanungPhase1.ts:15-20`):
```ts
export interface Phase1Options {
  blockSeparatorGapMinutes?: number;
  /** Min Blockdauer in minutes. 0 disables short-block merging. */
  minBlockDurationMinutes?: number;
  /** Max Blockdauer in minutes. Default 270 (4.5h). Range 60–720. */
  maxBlockDurationMinutes?: number;
}
```
الفجوة قيمة يملكها المستخدم، و60 قيمتها الأولى فقط ✅ (`src/pages/CompanyPlannerPage.tsx:113,207`):
```ts
  const [blockSeparatorGap, setBlockSeparatorGap] = useState<number>(VEHICLE_BLOCK_GAP_MINUTES);
...
        blockSeparatorGapMinutes: blockSeparatorGap,
```

خيارات Phase 3 وقيمها الافتراضية ✅ (`src/utils/monatsplanungPhase3.ts:26-46,64-68`، مقتطع):
```ts
export interface Phase3Options {
  oneVehiclePerDriverDay?: boolean;
  /** Minimum gap in minutes required when a driver switches to a different vehicle. Default 30. */
  vehicleSwitchBufferMinutes?: number;
  driverNotesMap?: Map<string, StructuredNote[]>;
  planningRunId?: string;
  /** Target share of total planned working hours for the Inhaber (company_owner) driver. ... Default: 20. */
  inhaberSharePercent?: number;
}
...
export const DEFAULT_PHASE3_OPTIONS: Required<Omit<Phase3Options, 'driverNotesMap' | 'planningRunId'>> = {
  oneVehiclePerDriverDay: true,
  vehicleSwitchBufferMinutes: DEFAULT_VEHICLE_SWITCH_BUFFER_MINUTES,
  inhaberSharePercent: 20,
};
```
- 🔎 `MIN_VEHICLE_SWITCH_BUFFER_MINUTES` و`DEFAULT_VEHICLE_SWITCH_BUFFER_MINUTES` كلاهما 30 (`:14-15`). وفي `FinalizePlanningModal.tsx:53` ثابت ثالث بالقيمة نفسها، `DEFAULT_CAR_SWITCH_GAP_MINUTES = 30`.
- ✅ `planningRunId` الافتراضي هو النص الثابت `'default-run'` (`:77`). لا يقرؤه أي حساب: الدالة التي كان يغذّيها لا مستدعي لها (القسم 12.3، ISSUE 07-04).

ما يُخزَّن من الإعدادات ✅ (`tests/fixtures/schema.sql:2460-2476`):
```sql
CREATE TABLE public.company_planning_runs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    month integer NOT NULL,
    year integer NOT NULL,
    import_id uuid,
    status text DEFAULT 'draft'::text NOT NULL,
    max_shift_minutes integer DEFAULT 480 NOT NULL,
    summary_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    settings_json jsonb,
    created_by uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    applied_at timestamp with time zone,
    applied_by uuid,
    apply_summary_json jsonb
);
```
- 🔎 لا قيد CHECK على `status` ولا فهرس فريد على الشركة والشهر والسنة. الفهرس الوحيد هو `idx_planning_runs_company` (`:4762`).
- قاعدة «تشغيل مطبَّق واحد» تفرضها الـRPC نفسها، في قسم «Idempotency» داخل `apply_monthly_planning_run` (`20260612034932…sql:152-160`). ✅
- `settings_json` يحفظ `block_separator_minutes` الذي أرسله المتصفح (`:193`).
- ✅ القيمة الافتراضية للعمود 480، لكن RPC التطبيق يكتب فيه الثابت `270` (`supabase/migrations/20260612073535_add_monatslimit_exception_to_planning.sql:79`)، أياً كان الحد الأقصى للكتلة الذي اختاره المستخدم. لا شيء في `src/` يقرأ العمود. فالقيمة المخزنة لا تصف إعداد التشغيل. 🔎 لم أتتبع إن كانت إعادات تعريف لاحقة من الـcatalogue غيّرت هذا السطر، فـ`grep` لا يجد `max_shift_minutes` في migrations أحدث لهذه الدالة.

### 7.2 المسار B (الخطة الشهرية الجديدة)

`src/utils/monthlyPlan/blocks.ts:145-150` و`src/utils/monthlyPlan/assign.ts:144-148` ✅ (مقتطع)
```ts
export interface BuildBlocksOptions {
  switchMinutes: number;
  minBlockMinutes?: number;
  maxBlockMinutes?: number;
  splitLongBlocks?: boolean;
}
...
export interface AssignOptions {
  switchMinutes: number;
  seed?: number;
  ownerTakesSurplus?: boolean;
}
```

يُخزَّن `switch_minutes` إلزامياً، ولا تأكيد إلا لخطة واحدة في الشهر بفهرس جزئي ✅ (`supabase/migrations/20260930100000_monthly_plan.sql:250-258,287-289`):
```sql
CREATE TABLE IF NOT EXISTS public.monthly_plans (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id          uuid        NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  year                integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  month               integer     NOT NULL CHECK (month BETWEEN 1 AND 12),
  import_id           uuid        NULL REFERENCES public.fahrtenbuch_imports(id) ON DELETE SET NULL,
  status              text        NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'confirmed', 'superseded')),
  switch_minutes      integer     NOT NULL CHECK (switch_minutes BETWEEN 0 AND 720),
  ...
CREATE UNIQUE INDEX IF NOT EXISTS monthly_plans_one_confirmed_per_month
  ON public.monthly_plans (company_id, year, month)
  WHERE status = 'confirmed';
```
الجداول التابعة ✅ (`20260930100000…sql`): `monthly_plan_drivers` (`:309`)، و`monthly_plan_blocks` (`:388`)، و`monthly_plan_block_trips` (`:445`). التحليل في PART_07 §7.13.

### 7.3 Fahrtenanalyse وتوصية الورديات

`src/utils/tripAnalysis/types.ts:108-113` ✅
```ts
export interface TripAnalysisSettings {
  /** A gap GREATER than this starts a new block; an equal gap stays. Finite, ≥ 0. */
  readonly blockGapMinutes: number;
  /** Operational buffer added to an estimated travel time. Finite, ≥ 0. */
  readonly travelMarginMinutes: number;
}
```
الجدول ✅ (`supabase/migrations/20260922110000_trip_analysis_settings.sql:117-129`): `block_gap_minutes integer NULL CHECK (block_gap_minutes BETWEEN 1 AND 720)` و`travel_margin_minutes integer NULL CHECK (… BETWEEN 0 AND 240)` و`UNIQUE (company_id)`.
- 🔎 النوع يقبل فجوة 0 («≥ 0»)، والجدول يرفضها (`BETWEEN 1 AND 720`).
- لا قيمة افتراضية في المنتج: الصف قد يحمل `NULL`، والمستدعي يجب أن يمرر القيمتين. ✅ (تعليق `:102-106`)
- `trip_analysis_settings` يحمل أيضاً `base_latitude` و`base_longitude` و`base_radius_km` (منذ `20261008200000`، بحسب CLAUDE.md، ❓ لم أفتح الملف).

توصية الورديات (`/monatsplan?art=schichten`) لها إعداداتها، وتخزّن خطتها في `vehicle_day_plans` و`vehicle_day_shifts` (`20261022140000`). ساعة بداية يوم التشغيل وطول الشريحة ونسخة الخوارزمية أعمدة `NOT NULL` بلا قيمة افتراضية، بحسب CLAUDE.md. التحليل في PART_07.

---

## 8. Driver Assignment — إسناد السائق

**الخلاصة:** في الإسناد محركان (المسار A وB). وفي الكتابة مساران: RPC تطبيق الخطة في المسار A، و`reassign_fahrtenbuch_trip` لرحلة واحدة. والمسار B لا يكتب في `fahrtenbuch_trips` إطلاقاً. ✅

### 8.1 المسار A: أسباب الرفض ونتيجة Phase 3

`src/utils/monatsplanungPhase3.ts:17-25` ✅
```ts
export type RejectReason =
  | 'wrong_weekday'
  | 'outside_working_time_window'
  | 'daily_max_exceeded'
  | 'monthly_max_exceeded'
  | 'driver_overlap'
  | 'vehicle_switch_buffer_violation'
  | 'one_vehicle_per_day'
  | 'note_constraint';
```
- التقسيم إلى «صلب» و«قابل للتجاوز» غير موجود في النوع. هو ثلاثة أعلام في خيارات الإسناد اليدوي، تقابل الأسباب الثلاثة القابلة للتجاوز واحداً بواحد ✅ (`:1939-1943`):
```ts
export interface ManualAssignOptions {
  allowDienstzeit: boolean;
  allowDaily: boolean;
  allowMonthly?: boolean;
}
```
- نقطة الدخول `evaluateManualCandidate(result, blockId, driverId, options: ManualAssignOptions, driverNotesMap)` في `:1955-1961`، وتعيد `{ feasible, reason, reasonKey?, blockingChecks: string[] }`.
- `blockingChecks` نصوص ألمانية تُستخدم مميِّزات وليست رسائل، مثل `'Außerhalb Dienstzeit'` و`'Tageslimit überschritten'` و`'Monatslimit überschritten'`. القاعدة في تعليق `:1945-1947`. ✅
- 🔎 القاعدة «الصلب لا يُتجاوز أبداً» ثابتة بالبنية: لا علم لغير الثلاثة. لكن لا شيء في النوع يمنع إضافة علم رابع.

النتيجة ✅ (`src/utils/monatsplanungPhase3.ts:96-114,156-160`، مقتطع):
```ts
export interface AssignedBlock extends Phase1VehicleBlock {
  driver_id: string;
  driver_name: string;
  assignment_reason: string;
  effective_max_daily_hours: number;
  used_default_max_daily: boolean;
  repair_applied?: boolean;
  repair_moved?: boolean;
  manual_exception?: {
    dienstzeit: boolean;
    daily: boolean;
    monthly?: boolean;
    confirmed_by_user: boolean;
    reason: string;
  };
}
...
export interface Phase3Result {
  assigned: AssignedBlock[];
  unassigned: UnassignedBlock[];
  driverStates: DriverPlanState[];
  ...
}
```
نقطة الدخول `assignBlocksPhase3(blocks: Phase1VehicleBlock[], selectedDrivers: PlanningDriver[], options?: Phase3Options): Phase3Result` في `:1289-1293`. باقي الواجهة العامة ✅: `applyManualAssignment` (`:2203`)، و`applyLeaveOpen` (`:2272`)، و`undoManualResolution` (`:2287`)، و`applyDienstzeitException` (`:2350`)، و`unassignBlock` (`:2391`). ممر الإصلاح `repairFinalOverlaps` في `monatsplanungRepairPass.ts` (أنواعه `RepairEntry` في `:63` … `UnrepairableBlock` في `:126`).

### 8.2 المسار A: مجموعة التغييرات والكتابة

`ChangeRow` (القسم 2.4) هو صف الحمولة. مدخل البناء `buildChangeSet(` في `src/utils/monatsplanungPhase4.ts:104`، و`AssignmentSource = 'auto' | 'repair' | 'manual_exception'` في `:11`. ✅

توقيعات RPCs الكتابة، كما تعلّق عليها آخر migration لمستها ✅ (`supabase/migrations/20260923130000_permission_coverage.sql:445-453`):
```sql
COMMENT ON FUNCTION public.apply_monthly_planning_run(jsonb) IS
COMMENT ON FUNCTION public.replace_monthly_planning_run(jsonb, uuid) IS
COMMENT ON FUNCTION public.delete_or_archive_monthly_planning_run(uuid) IS
COMMENT ON FUNCTION public.purge_old_monthly_planning_runs(integer, integer) IS
COMMENT ON FUNCTION public.reassign_fahrtenbuch_trip(uuid, uuid, text, text, text, text) IS
```
- النص الكامل للدوال لا يظهر في آخر migration، لأن الأجسام عُدّلت بالتلصيق من الكتالوج (3.3 وslice C).
- آخر نص كامل لـ`apply_monthly_planning_run` في `20260612073535_add_monatslimit_exception_to_planning.sql:8`، ولـ`replace_monthly_planning_run` في `:204` من الملف نفسه.

مفاتيح الحمولة كما يقرؤها الجسم ✅ (`supabase/migrations/20260612034932_add_phase5_apply_tracking_and_exceptions.sql:118-120,203-231`، مقتطع):
```sql
  v_import_id     uuid := (p_payload->>'import_id')::uuid;
  v_month         int  := (p_payload->>'month')::int;
  v_year          int  := (p_payload->>'year')::int;
...
  FOR v_row IN SELECT * FROM jsonb_array_elements(p_payload->'change_rows')
  ...
    UPDATE fahrtenbuch_trips ft
    SET
      assigned_driver_id        = v_driver_id,
      assigned_driver_name      = v_row->>'driver_name',
      assignment_source         = v_row->>'assignment_source',
      assignment_block_id       = v_row->>'block_id',
      assignment_planning_run_id = v_run_id,
      ...
      plausibility_status       = CASE WHEN ft.plausibility_status = 'canceled'
                                       THEN ft.plausibility_status
                                       ELSE 'planned_reassignment' END,
      ...
    WHERE id          = v_trip_id
      AND company_id  = v_company
      AND is_canceled = false;
```
- الاستثناءات اليدوية تُدرج من `p_payload->'manual_exceptions'` بالمفاتيح `dienstzeit` و`tageslimit` و`monatslimit`. الأخير أضافته `20260612073535…sql:142,155`. ✅
- 🔎 هذا الـUPDATE هو ما يكتب `planned_reassignment` على كل رحلة غير ملغاة. لذلك يغطي اختبار `storedCodeLabels.test.ts` هذه القيمة، بحسب CLAUDE.md.

جدولا السجل ✅ (`tests/fixtures/schema.sql:2823-2840,3164-3185`، مقتطع):
```sql
CREATE TABLE public.fahrtenbuch_assignment_audit (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    trip_id uuid NOT NULL,
    ...
    old_assigned_driver_id uuid,
    old_assigned_driver_name text,
    new_assigned_driver_id uuid,
    new_assigned_driver_name text NOT NULL,
    reason text,
    changed_by uuid NOT NULL,
    changed_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE public.monthly_planning_manual_exceptions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    planning_run_id uuid NOT NULL,
    company_id uuid NOT NULL,
    ...
    block_id text NOT NULL,
    ...
    dienstzeit_exception boolean DEFAULT false NOT NULL,
    tageslimit_exception boolean DEFAULT false NOT NULL,
    reason text,
    confirmed_by uuid,
    confirmed_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    monatslimit_exception boolean DEFAULT false NOT NULL
);
```
`changed_by = auth.uid()` شرط في سياسة الإدراج على السجل، بحسب CLAUDE.md وPART_03.

### 8.3 المسار B: الإسناد في الخطة الشهرية الجديدة

`src/utils/monthlyPlan/assign.ts:68-148` ✅ (مقتطع)
```ts
export interface PlanDriverInput {
  id: string;
  name: string;
  isOwner: boolean;
  minSalary: number | null;
  maxSalary: number | null;
  hourlyRate: number | null;
  planningPriority?: number | null;
  canCoverOtherDrivers?: boolean | null;
}

export type AssignRefusal =
  | 'driver_overlap'          // rule 2
  | 'exceeds_hours_cap'       // rule 3
  | 'excluded_by_note'        // rule 4
  | 'vehicle_switch_gap'      // the derived cross-vehicle check
  | 'no_usable_range';        // §5/§14: rate or salary unusable — a config error, surfaced

export type AssignmentReason =
  | 'mandatory_note'   // rule 5 — pinned
  | 'only_candidate'   // exactly one driver passed the hard rules
  | 'best_fit'         // scored choice
  | 'seeded_tie'       // equal scores, the seed decided (the one flexible choice)
  | 'owner_fallback'   // §8 — no regular driver passed
  | 'owner_surplus';   // `ownerTakesSurplus` — every regular had earned their minimum
```
- نقطتا الدخول ✅:
  - `assignBlocks(blocks: PlanBlock[], drivers: PlanDriverInput[], availability: AvailabilityResult, options: AssignOptions): AssignResult` (`:661-666`).
  - `searchAssignments(` (`:401`)، ومعها `planQuality` (`:273`) و`comparePlanQuality` (`:306`).
- 🔎 **أسماء مكررة بين المسارين:** `UnassignedBlock` و`DriverPlanState` معرّفان في `monatsplanungPhase3.ts:130,145` وفي `monthlyPlan/assign.ts:118,134` بشكلين مختلفين تماماً.
- 🔎 مجال الرفض هنا خمسة أسباب، كلها صلبة، ولا تجاوز يدوي. لا يوجد ما يقابل `outside_working_time_window` ولا `daily_max_exceeded`: الحد الوحيد شهري، من الراتب (`exceeds_hours_cap`).

---

## 9. Vehicle Assignment — إسناد المركبة

**الخلاصة:** لا يوجد في المحركات «إسناد مركبة» مستقل. المركبة تأتي من الرحلة نفسها، والكتلة كتلة مركبة، والسائق يُسند إلى الكتلة (القسم 8). الجدول الوحيد الذي يربط سائقاً بمركبة هو `car_driver_assignments`، وهو جدول إداري لا يقرؤه أي محرك تخطيط. ✅

`tests/fixtures/schema.sql:2325-2333` ✅
```sql
CREATE TABLE public.car_driver_assignments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    car_id uuid NOT NULL,
    driver_id uuid NOT NULL,
    assigned_at timestamp with time zone DEFAULT now(),
    created_by uuid NOT NULL,
    company_id uuid,
    role text DEFAULT 'hauptfahrer_1'::text NOT NULL,
    CONSTRAINT valid_driver_role CHECK ((role = ANY (ARRAY['hauptfahrer_1'::text, 'hauptfahrer_2'::text, 'deckungsfahrer_1'::text, 'deckungsfahrer_2'::text])))
);
```
`src/types/car.ts:11-17` ✅
```ts
export interface CarDriverAssignment {
  id: string;
  car_id: string;
  driver_id: string;
  assigned_at: string;
  created_by: string;
}
```
- ✅ النوع لا يذكر `role` ولا `company_id`.
- ✅ لا يذكر أي ملف تحت `src/` القيم `hauptfahrer_1` أو `deckungsfahrer_*` (بحث `grep`). فالعمود يأخذ قيمته الافتراضية دائماً عند الإدراج من الشاشة، ومجاله الرباعي غير مستخدم. 🔎
- قراء الجدول ✅: `CarModal.tsx`، `CarsManagement.tsx`، `driverStatus.ts`، `driverDelete.ts`، `backup.ts`، `uberImportUndo.ts`، `design-preview/sampleData.ts`. لا أحد منها في `monatsplanung*` أو `monthlyPlan/` أو `historical*`.

قيود الإسناد المتعلقة بالمركبة داخل المحركات ✅:

| القيد | المسار A | المسار B | Arbeitsstunden |
|---|---|---|---|
| سائق واحد في مركبة واحدة باليوم | `one_vehicle_per_day` (صلب، `oneVehiclePerDriverDay: true` افتراضياً، Inhaber معفى) | لا يوجد | — |
| فاصل تبديل المركبة | `vehicle_switch_buffer_violation`، 30 دقيقة | `vehicle_switch_gap`، `switchMinutes` نفسه | `INHABER_MIN_GAP_MS` (`HistoricalWorkingHoursWizard.tsx:1778`) |
| فحص الإنهاء | `Fahrzeugwechsel zu kurz` (`DEFAULT_CAR_SWITCH_GAP_MINUTES = 30`، `FinalizePlanningModal.tsx:53`) | — | — |

---

## 10. Vehicle Block — كتلة المركبة

**الخلاصة:** «الكتلة» خمسة تعريفات في خمسة ملفات. تختلف في مفتاح التجميع، وفي الفجوة، وفي اتجاه المقارنة (`>` أو `>=` أو `<=`)، وفي وحدة الزمن (ms مطلقة أو دقائق اليوم). الجدول الشامل في 10.6. التحليل الأوسع في ISSUE 02-05 وPART_07 وPART_08. ✅

### 10.1 Phase 1 (المسار A): `Phase1VehicleBlock`

الثوابت وأسباب التقسيم ✅ (`src/utils/monatsplanungPhase1.ts:8-13,23`):
```ts
export const VEHICLE_BLOCK_GAP_MINUTES = 60;
export const DEFAULT_MAX_VEHICLE_BLOCK_DURATION_MINUTES = 270; // 4.5h
export const MAX_VEHICLE_BLOCK_DURATION_MINUTES = DEFAULT_MAX_VEHICLE_BLOCK_DURATION_MINUTES; // deprecated alias
export const MIN_VEHICLE_BLOCK_DURATION_MINUTES = 30;  // default Min Blockdauer
export const MAX_BLOCK_DURATION_LOWER_BOUND = 60;
export const MAX_BLOCK_DURATION_UPPER_BOUND = 720;
...
export type SplitReason = 'gap_gt_60' | 'max_duration_4_5h' | 'end_of_vehicle_day';
```
الكتلة ✅ (`:56-84`، مقتطع):
```ts
export interface Phase1VehicleBlock {
  block_id: string;
  vehicle_id: string;
  vehicle_identifier: string;
  /** Actual calendar date of the block start (YYYY-MM-DD). */
  service_date: string;
  /** Actual start ISO (YYYY-MM-DDTHH:MM) derived from actual timestamps. */
  block_start_datetime: string;
  ...
  duration_minutes: number;
  trip_ids: string[];
  ...
  split_reason: SplitReason;
  internal_gaps: number[];
  longest_internal_gap_minutes: number;
  merge_status: MergeStatus;
  /** UTC ms of block actual start (= curStart.getTime()). Always set by Phase 1. */
  actual_start_ms?: number;
  /** UTC ms of block actual end (= curEnd.getTime()). Always set by Phase 1. */
  actual_end_ms?: number;
}
```
قاعدة التقسيم: فجوة **أكبر** من القيمة المختارة تفصل، ثم يُطبَّق حد المدة ✅ (`:345-357`):
```ts
      const gap = minutesBetween(prev.endDt, t.startDt);
      if (gap > gapMinutes) {
        flush('gap_gt_60');
        ...
      if (potentialDuration > maxBlockMinutes) {
        flush('max_duration_4_5h');
```
- نقطة الدخول `buildPhase1VehicleBlocks(` في `:191`، وتأخذ `Phase1Options` (القسم 7.1).
- 60 قيمة أولى يغيّرها المستخدم، والوسم `'gap_gt_60'` يبقى ثابتاً حتى لو أدخل 45 أو 120. هذا موثّق في ISSUE 07-03 ولا أكرره.
- 🔎 التعليقان «Always set by Phase 1» يناقضان `?` في النوع: الحقلان اختياريان في العقد، فكل قارئ يجب أن يتعامل مع `undefined`.

### 10.2 `shiftBlockEngine` (Brutto-Gehälter): `WorkBlock`

`src/utils/shiftBlockEngine.ts:31,53-59,282-287` ✅
```ts
export const BLOCK_SEPARATOR_GAP_MINUTES = 90;
...
export interface WorkBlock {
  startMin: number;
  endMin: number;
  tripIds: string[];
  bufferBefore: number;
  bufferAfter: number;
}
...
export function groupRidesIntoBlocks(
  sortedSegments: NormalizedTrip[],
  driverId: string,
  dateStr: string,
  gapMinutes: number = BLOCK_SEPARATOR_GAP_MINUTES,
): WorkBlock[] {
```
- الكتلة هنا كتلة **سائق في يوم تقويمي**، بدقائق اليوم (`startMin`/`endMin` من 0 إلى 1439)، لا بمركبة ولا بـms مطلقة. ✅
- التقسيم `if (gap > gapMinutes)` (`:299`).
- المستدعي الإنتاجي الوحيد لا يمرر الفجوة، فالقيمة 90 دائماً ✅ (`src/components/HistoricalReconciliationWizard.tsx:385`):
```ts
    const blocks = groupRidesIntoBlocks(segs, driverId, segs[0]?.serviceDate ?? '');
```
- الاستدعاء الثاني في `:454`.
- لهذا الوضع أيضاً `DayBlock` محلي في المعالج (`:129-135`)، وهو يوم تقويمي كامل لسائق بلا فجوة إطلاقاً، يستخدمه `buildDayBlocks` (`:317`) لنقل الأيام إلى Inhaber. فالوضع نفسه يحمل تعريفين للكتلة. 🔎

### 10.3 الـclean engine (Arbeitsstunden): `VehicleBlock`

`src/utils/historicalWorkingHoursCleanEngine.ts:55,180-195,208-213` ✅
```ts
export type VehicleBlockStatus = 'valid' | 'short' | 'long' | 'invalid';
...
export interface VehicleBlock {
  blockId: string;
  vehicle: string;
  blockStartMs: number;
  blockEndMs: number;
  blockDurationSec: number;
  rides: VehicleBlockRide[];
  status: VehicleBlockStatus;
  /** @deprecated use status */
  validity: 'valid' | 'invalid';
  warnings: VehicleBlockWarning[];
  /** Only set when status === 'long' */
  longReason?: string;
  /** Lohnart-split seconds for this block */
  lohnart: LohnartSeconds;
}
...
export interface BuildVehicleBlocksOptions {
  maxGapInsideBlockMinutes?: number;
  minBlockDurationMinutes?: number;
  maxBlockDurationMinutes?: number;
  shortMergeGapMinutes?: number;
}
```
- القيمة الافتراضية 60، مكتوبة حرفياً لا ثابتاً مسمّى ✅ (`:542`):
```ts
  const maxGapMs      = (options.maxGapInsideBlockMinutes ?? 60) * 60_000;
```
- الضم يكون عند `gap <= maxGapMs` (`:644`)، أي أن فجوة 60 بالضبط **تبقى** داخل الكتلة. وهذا هو نفس معنى `gap > 60` في Phase 1.
- المستدعيان في المعالج لا يمرران خيارات (`HistoricalWorkingHoursWizard.tsx:7406,7513`)، فالفجوة 60 دائماً، والمستخدم لا يغيّرها في هذا الوضع. ✅
- كل كتلة تحمل سلال `LohnartSeconds` محسوبة مسبقاً، وهي الوحيدة من الخمس التي تفعل ذلك. 🔎
- نقطة الدخول `buildVehicleBlocksForHistoricalWorkingHours(trips: FahrtenbuchTrip[], options: BuildVehicleBlocksOptions = {}): BuildVehicleBlocksResult` في `:536-539`.

### 10.4 الخطة الشهرية الجديدة (المسار B): `PlanBlock`

`src/utils/monthlyPlan/blocks.ts:124-143` ✅ (مقتطع، والتعليقات محذوفة)
```ts
export interface PlanBlock {
  id: string;
  vehicleId: string;
  vehicleIdentifier: string | null;
  startMs: number;
  endMs: number;
  spanMinutes: number;
  rideMinutes: number;
  trips: PlanBlockTrip[];
  driverId: string | null;
  driverName: string | null;
}
```
القاعدة معكوسة: فجوة **أكبر من أو تساوي** `switchMinutes` تفصل، وتُقاس من أقصى نهاية في الكتلة حتى الآن، لا من نهاية الرحلة السابقة ✅ (`:510-516`):
```ts
      const blockEndMs = current.reduce((max, r) => Math.max(max, r.endMs), current[0].endMs);
      const gapMinutes = minutesBetween(blockEndMs, resolved.startMs);

      if (gapMinutes >= switchMinutes) {
        // A boundary is permitted, and §3 asks for the shortest blocks, so take it.
        flush();
      }
```
- نقطة الدخول `buildBlocks(trips: PlanTripInput[], options: BuildBlocksOptions): BuildBlocksResult` في `:373-376`.
- حدود المدة: `DEFAULT_MIN_BLOCK_MINUTES = 90` و`DEFAULT_MAX_BLOCK_MINUTES = 360` (`:57,65`).
- 🔎 Phase 1 يقيس الفجوة من نهاية **الرحلة السابقة** (`prev.endDt`، `monatsplanungPhase1.ts:345`). فإذا تداخلت رحلتان في كتلة واحدة، يفتح Phase 1 حداً لم تكن المركبة حرة فيه فعلاً، والمسار B لا يفعل. التعليق في `:506-509` يصف هذا الخطأ تحديداً.
- ✅ **عيب ترميز:** تعليقات هذا الملف في 2018fe6 تحمل نصاً مشوَّهاً، مثل `آ§3` بدل `§3` و`â€”` بدل الشرطة الطويلة: البايتات `D8 A2 C2 A7`، أي نص UTF-8 قُرئ بترميز Windows-1256 ثم حُفظ ثانية. هو في 34 سطراً من `monthlyPlan/blocks.ts` و29 من `monthlyPlan/assign.test.ts`، ولا يلمس أي سلسلة تنفيذية. أصلحتُه في المقتطع أعلاه لسهولة القراءة.

### 10.5 Fahrtenanalyse: `TripBlock`

`src/utils/tripAnalysis/types.ts:391,397-410` ✅
```ts
export type BlockStartReason = 'first' | 'gap' | 'vehicle_change';
...
export interface TripBlock {
  readonly id: string;
  readonly driverId: string;
  readonly index: number;
  readonly vehicle: string | null;
  readonly startReason: BlockStartReason;
  readonly gapBeforeMs: number | null;
  readonly tripIds: readonly string[];
  readonly startMs: number;
  readonly endMs: number;
  readonly metrics: TimeMetrics;
  readonly prices: PriceSummary;
  readonly issueIds: readonly string[];
}
```
- الضم عند المركبة نفسها والفجوة **أقل من أو تساوي** الحد ✅ (`src/utils/tripAnalysis/blocks.ts:54-55`):
```ts
      const sameVehicle = trip.vehicleKey === open.vehicleKey;
      if (sameVehicle && gapMs <= gapLimitMs) {
```
- نقطة الدخول `buildBlocks(driverId: string, sortedTrips: readonly ClassifiedTrip[], blockGapMinutes: number): BuiltBlock[]` في `:38`.
- الاسم `buildBlocks` نفسه مصدَّر من `monthlyPlan/blocks.ts` بتوقيع آخر تماماً. 🔎
- لا قيمة افتراضية: الفجوة إعداد الشركة (`trip_analysis_settings.block_gap_minutes`). ونص النوع صريح في أن الكتلة «Not a record of working time».

### 10.6 جدول المقارنة

| | Phase 1 (A) | `shiftBlockEngine` | clean engine | `monthlyPlan` (B) | `tripAnalysis` |
|---|---|---|---|---|---|
| النوع | `Phase1VehicleBlock` | `WorkBlock` (+`DayBlock`) | `VehicleBlock` | `PlanBlock` | `TripBlock` |
| التجميع | مركبة | سائق × يوم تقويمي | مركبة | مركبة | سائق، وتنقسم عند تغيير المركبة |
| الفجوة | 60 أولية، يغيّرها المستخدم | 90 ثابتة (لا مستدعٍ يمرر غيرها) | 60 ثابتة (المعالج لا يمرر خيارات) | `switchMinutes` من المستخدم، إلزامي | إعداد الشركة، بلا قيمة افتراضية |
| يفصل عند | `gap > g` | `gap > g` | `gap > g` (يضم عند `<=`) | `gap >= g` | `gap > g` (يضم عند `<=`) |
| تُقاس الفجوة من | نهاية الرحلة السابقة (`:345`) | أقصى نهاية في الكتلة (`currentEnd = Math.max(…)`، `:314`) | نهاية الرحلة السابقة (`prev.originalEndMs`، `:640-643`) | أقصى نهاية في الكتلة (`:510`) | أقصى نهاية في الكتلة |
| حد المدة | 270 (60–720) | لا | min/max اختياريان | 90 / 360 | لا |
| الزمن | ms مطلقة (`actual_*_ms`) | دقائق اليوم 0–1439 | ms مطلقة | ms مطلقة | ms مطلقة |
| مصدر الوقت | `start_at` ثم الحقول القديمة | الساعات النصية | `raw_data_json` | `start_at`/`end_at` ثم التاريخ والساعة (`TripTimeSource`، 3 قيم) | ثلاث طرق (`TripTimeSource` آخر، 3 قيم مختلفة) |

✅ تحققتُ من أسطر «تُقاس الفجوة من» الأربعة الأولى. لـ`tripAnalysis` أعتمد على تعليق رأس الملف (`blocks.ts:6`، «the block's running maximum end»). 🔎 النتيجة أن محركين من الخمسة (Phase 1 والـclean engine) يقيسان من نهاية الرحلة السابقة، وهي القاعدة التي يصفها تعليق المسار B بأنها تفتح حداً لم تكن المركبة حرة فيه.

مفردات «مصدر الوقت» ثلاث، كلها بأسماء متقاربة ✅:
- عمود `fahrtenbuch_trips.time_source`، بخمس قيم (`20260922100000…sql:783-784`).
- `TripTimeSource` في `monthlyPlan/blocks.ts:68`: `'instants' | 'date_and_clock' | 'unusable'`.
- `TripTimeSource` في `tripAnalysis/types.ts:54`: `'absolute' | 'raw_local_datetime' | 'trip_date_hhmm'`.

### 10.7 `parseFullDatetimeMs` — دالتان بالاسم نفسه

| | الـclean engine ✅ `historicalWorkingHoursCleanEngine.ts:285-292` | `planningQualityChecks.ts:113-119` ✅ |
|---|---|---|
| الإرجاع عند الفشل | `0` | `null` |
| اللاحقة `Z` والكسور | تُترك لـ`Date.parse` (فيُفسَّر `Z` كـUTC) | تُحذف قبل التحليل (فتُفسَّر كوقت محلي) |
| الحد الأدنى | regex `YYYY-MM-DD[T ]HH:MM` | طول ≥ 10 و`YYYY-MM-DDT` |

```ts
// historicalWorkingHoursCleanEngine.ts:285-292
export function parseFullDatetimeMs(dt: string): number {
  if (!dt) return 0;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(dt)) {
    const ms = Date.parse(dt.replace(' ', 'T'));
    return isNaN(ms) ? 0 : ms;
  }
  return 0;
}

// planningQualityChecks.ts:113-119
export function parseFullDatetimeMs(raw: string): number | null {
  if (!raw || raw.length < 10) return null;
  const cleaned = raw.replace(' ', 'T').replace(/(\.\d+)?(Z)?$/, '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T/.test(cleaned)) return null;
  const ms = new Date(cleaned).getTime();
  return isNaN(ms) ? null : ms;
}
```
- النص نفسه بلاحقة `Z` يعطي لحظتين مختلفتين بساعة أو ساعتين في برلين. 🔎
- الحالة موثّقة في ISSUE 02-04. وفي 10.8 أدناه أنها ليست الاسم المكرر الوحيد.

### 10.8 الأسماء المصدَّرة المكررة (عكس ما يقوله CLAUDE.md)

CLAUDE.md يقول: «no exported name is defined twice any more». ✅ عددتُ في 2018fe6 الأسماء المصدَّرة (`export interface|type|const|function|enum|class`) تحت `src/` بلا ملفات الاختبار، كل اسم مرة واحدة لكل ملف: **43 اسماً معرَّفاً في ملفين**. التي تخص مفاهيم هذا الجزء:

| الاسم | الملفان | الاختلاف |
|---|---|---|
| `parseFullDatetimeMs` | clean engine / `planningQualityChecks` | 0 مقابل `null`، و`Z` (10.7) |
| `buildBlocks` | `monthlyPlan/blocks.ts` / `tripAnalysis/blocks.ts` | توقيعان ونتيجتان مختلفتان (10.4، 10.5) |
| `FinalAssignmentType` | clean engine `:1941` / `historicalRowLevelEngine.ts:116` | 5 قيم مقابل 6 قيم مختلفة (القسم 13) |
| `UnassignedBlock`، `DriverPlanState` | `monatsplanungPhase3.ts` / `monthlyPlan/assign.ts` | شكلان مختلفان (8.3) |
| `TripStatus` | `fahrtenbuchImportParser.ts` / `tripAnalysis/types.ts` | 4 قيم مقابل 3 (1.5) |
| `TripTimeSource` | `monthlyPlan/blocks.ts` / `tripAnalysis/types.ts` | مفردات مختلفة تماماً (10.6) |
| `toCents` | `utils/money.ts` / `simulatedRides/figures.ts` | ❓ لم أقارن الجسمين |

باقي الأسماء خارج نطاق الجزء، والقائمة كاملة قابلة لإعادة الحساب بأمر `git grep -o -E "^export (interface|type|const|function|enum|class) …"`. PART_02 (السطر 756) رصد `parseFullDatetimeMs` وحده. 💡 الصواب أن يُحذف ادعاء CLAUDE.md أو يُستبدل بقائمة الاستثناءات المقصودة.

---

## 11. Historical Reconciliation — المطابقة التاريخية

**الخلاصة:** «المطابقة التاريخية» جدول رأس واحد بنمطين (`reconciliation_mode`)، لكل نمط جدول سائقين ومحرك مستقلان. نمط Brutto-Gehälter يعمل بـ`shiftBlockEngine` ومعالج `HistoricalReconciliationWizard`. نمط Arbeitsstunden يعمل بالـclean engine ومعالج `HistoricalWorkingHoursWizard`. التحليل الكامل في PART_08. ✅

### 11.1 جدول الرأس والنمطان

`tests/fixtures/schema.sql:3084-3100` ✅ (مقتطع)
```sql
CREATE TABLE public.historical_reconciliations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    month integer NOT NULL,
    year integer NOT NULL,
    import_id uuid,
    ...
    finalized_at timestamp with time zone,
    notes text,
    use_inhaber boolean DEFAULT true NOT NULL,
    inhaber_driver_id uuid,
    inhaber_generate_pdf boolean DEFAULT true NOT NULL,
    reconciliation_mode text DEFAULT 'brutto_salary'::text NOT NULL,
    CONSTRAINT historical_reconciliations_month_check CHECK (((month >= 1) AND (month <= 12))),
    CONSTRAINT historical_reconciliations_reconciliation_mode_check CHECK ((reconciliation_mode = ANY (ARRAY['brutto_salary'::text, 'working_hours'::text]))),
    ...
);
```
الأشهر هنا من 1 إلى 12. أما `weekCalculations` في المتصفح فيعدّ الأشهر من 0، بحسب CLAUDE.md. كل تمرير بين الطرفين يحتاج `± 1`. 🔎

### 11.2 جداول الأبناء وما يستخدمه الكود فعلاً

| الجدول | الـfixture ✅ | النمط | يكتبه/يقرؤه في `src/` ✅ |
|---|---|---|---|
| `historical_reconciliation_drivers` | `:3013` | Brutto | `HistoricalReconciliationWizard.tsx` |
| `historical_reconciliation_wh_drivers` | `:3052` | Arbeitsstunden | `HistoricalWorkingHoursWizard.tsx` |
| `historical_wh_saved_plans` | `:3134` | Arbeitsstunden | `HistoricalWorkingHoursWizard.tsx` |
| `historical_driver_hour_targets` | `:2968` | Arbeitsstunden | `HistoricalHourTargetsManager.tsx`، المعالج |
| `historical_reconciliation_results` | `:3037` | — | `backup.ts:212` فقط |
| `historical_payroll_targets` | `:2992` | — | `backup.ts:137` فقط (ISSUE 03-22) |
| `historical_time_adjustments` | `:3108` | — | `backup.ts:138` فقط (ISSUE 06-18، 03-21) |
| `historical_block_adjustments` | `:2933` | — | `backup.ts:135` فقط |

أعمدة السائق في نمط Brutto: المبالغ بالسنت، والساعات التعويضية بالألف من الساعة ✅ (`tests/fixtures/schema.sql:3013-3036`، مقتطع):
```sql
CREATE TABLE public.historical_reconciliation_drivers (
    ...
    reconciliation_id uuid NOT NULL,
    driver_id uuid NOT NULL,
    driver_name text NOT NULL,
    personalnummer text,
    hourly_rate_cents integer DEFAULT 0 NOT NULL,
    target_gross_cents integer DEFAULT 0 NOT NULL,
    gross_from_rides_cents integer,
    ausgleich_stunden_milli integer,
    final_gross_cents integer,
    export_blocked boolean DEFAULT false NOT NULL,
    export_block_reason text,
    include_in_reconciliation boolean DEFAULT true NOT NULL,
    is_owner_driver boolean DEFAULT false NOT NULL
);
```

### 11.3 أنواع معالج Brutto-Gehälter

الأنواع داخلية في المكوّن، غير مصدَّرة ✅ (`src/components/HistoricalReconciliationWizard.tsx:116-124,139-162`، مقتطع):
```ts
interface DriverConfig {
  driverId: string;
  driverName: string;
  personalnummer: string | null;
  isOwner: boolean;
  /** Euro-cents per hour */
  hourlyCents: number;
  /** Target gross brutto in euro-cents; 0 means "not set" */
  targetGrossCents: number;
  included: boolean;
}
...
interface DriverResult {
  ...
  hourlyCents: number;
  targetGrossCents: number;
  grossFromRidesCents: number;
  grundlohnCents: number;
  zuschlaegeCents: number;
  nachtarbeitCents: number;
  nacht04Cents: number;
  sonntagCents: number;
  feiertagCents: number;
  ausgleichMinutes: number;
  finalGrossCents: number;
  overTarget: boolean;
  ...
  rows: PdfDayRow[];
  totals: PdfTotals;
  ...
}
```
جدول نسب Zuschlag الخاص بهذا النمط ✅ (`:90-95`):
```ts
const HIST_ZUSCHLAG_RATES = {
  nachtarbeit: 0.25,  // 20:00–06:00 window: +25 %
  nacht04:     0.25,  // 00:00–04:00 additional: +25 % on top of Nachtarbeit
  sonntag:     0.50,  // Sunday: +50 %
  feiertag:    1.00,  // Holiday: +100 %
} as const;
```
- 🔎 النتيجة 50% لساعات 00:00–04:00 (25% + 25%). Lohnart `1501` في الـclean engine سلة واحدة يصفها CLAUDE.md بـ40% steuerfrei.
- هذا أحد الجداول المتنافسة للعلاوات الذي يحلله PART_09، ولا أكرر تحليله.
- نقطة الحساب `computeGrossFromTrips(trips, driverId, hourlyCents): number` (`:372`)، وتستدعي `groupRidesIntoBlocks` (القسم 10.2).
- 🔎 نتائج هذا النمط تبقى في الذاكرة فقط، بحسب PART_08 §3.5، فـ`historical_reconciliation_results` لا كاتب له.

### 11.4 نمط Arbeitsstunden

نقاط الدخول العامة للـclean engine ✅ (`src/utils/historicalWorkingHoursCleanEngine.ts`):

| الدالة | السطر | مستدعاة في الإنتاج؟ |
|---|---|---|
| `buildVehicleBlocksForHistoricalWorkingHours` | `:536` | نعم (`HistoricalWorkingHoursWizard.tsx:7406,7513`) |
| `assignRegularDriversToVehicleBlocks` (+`RegularAssignmentStrategy` `:921`) | `:934` | نعم، لتحديد الفائض فقط (PART_08 §7.2) |
| `assignSurplusBlocksToInhaberWithoutTimeChange` | `:1303` | لا (ISSUE 08-04) |
| `shiftOverlappingInhaberBlocks` | `:1597` | لا (ISSUE 08-04) |
| `buildFinalBlockAssignmentSnapshot` | `:2026` | لا (ISSUE 08-04) |
| `validateHistoricalWorkingHoursExportReadiness` | `:2493` | لا (ISSUE 08-04) |

أعمدة السائق: الأهداف والقيم الفعلية لكل سلة Lohnart ✅ (`tests/fixtures/schema.sql:3052-3083`، مقتطع):
```sql
CREATE TABLE public.historical_reconciliation_wh_drivers (
    ...
    hourly_rate_cents integer DEFAULT 0 NOT NULL,
    is_owner boolean DEFAULT false NOT NULL,
    is_included boolean DEFAULT true NOT NULL,
    hinweis text,
    target_base_hours numeric(10,4) DEFAULT 0 NOT NULL,
    target_night_25_hours numeric(10,4) DEFAULT 0 NOT NULL,
    target_night_40_hours numeric(10,4) DEFAULT 0 NOT NULL,
    target_sunday_50_hours numeric(10,4) DEFAULT 0 NOT NULL,
    target_holiday_hours numeric(10,4) DEFAULT 0 NOT NULL,
    actual_base_hours numeric(10,4),
    ...
    total_amount_cents integer,
    export_blocked boolean DEFAULT false NOT NULL,
    export_block_reason text,
    ...
);
```
الأعمدة الخمسة `target_*` تطابق سلال `LohnartSeconds` الخمس (القسم 6.1) واحداً بواحد، والوحدة ساعات عشرية. ✅

---

## 12. Payroll Target — هدف الرواتب

**الخلاصة:** «هدف الرواتب» ستة أشكال: أربعة أعمدة أو جداول، ومعادلة الراتب نفسها، وبذرة غير مستخدمة. لا أحد منها يقرأ الآخر. ✅

### 12.1 الأشكال الستة

| # | الشكل | التعريف ✅ | يقرؤه |
|---|---|---|---|
| 1 | نطاق راتب السائق (`planning_min_salary`/`planning_max_salary`/`planning_hourly_rate`) | `drivers` (القسم 3.1)، `numeric(10,2)` | المسار B (`computeHoursRange`، 6.4)، وPhase 3 في تقييم المرشح (`monatsplanungPhase3.ts:744-745`) |
| 2 | `planning_target_salary` القديم | `drivers` | Phase 3 احتياطاً حين يغيب الحد الأدنى أو الأعلى (`:744-745`) |
| 3 | هدف Brutto للشهر التاريخي | `DriverConfig.targetGrossCents` ← `historical_reconciliation_drivers.target_gross_cents` | نمط Brutto (11.3) |
| 4 | ساعات Lohnart المستهدفة من كشف المحاسب | `historical_driver_hour_targets` ← `historical_reconciliation_wh_drivers.target_*_hours` | نمط Arbeitsstunden (11.4) |
| 5 | ساعات Lohnart لكل `wage_type_code` | `historical_payroll_targets` | لا أحد (ISSUE 03-22) |
| 6 | هدف راتب «حتمي» من بذرة التشغيل | `deriveRunSalaryTarget` (`monatsplanungPhase3.ts:681`) | لا أحد (12.3) |

### 12.2 جدول الساعات المستهدفة: الشهر نصٌّ ألماني

`tests/fixtures/schema.sql:2968-2991` ✅ (مقتطع)
```sql
CREATE TABLE public.historical_driver_hour_targets (
    ...
    company_id uuid NOT NULL,
    driver_id uuid,
    driver_name text NOT NULL,
    month text NOT NULL,
    year integer NOT NULL,
    base_hours numeric(8,4) DEFAULT 0 NOT NULL,
    night_25_hours numeric(8,4) DEFAULT 0 NOT NULL,
    night_0_4_40_hours numeric(8,4) DEFAULT 0 NOT NULL,
    sunday_50_hours numeric(8,4) DEFAULT 0 NOT NULL,
    holiday_hours numeric(8,4) DEFAULT 0 NOT NULL,
    ...
);
```
- `month` هنا `text` يحمل اسم الشهر بالألمانية. في كل جدول تاريخي آخر هو `integer` من 1 إلى 12.
- الكود يعرف ذلك ويوثّقه: «German month names are the stored value of `historical_driver_hour_targets.month`» (`src/components/HistoricalWorkingHoursWizard.tsx:91`)، والتصفية `.eq('month', monthName)` (`:7082`). LEGACY، ولذلك يبقى `MONTHS_DE` ألمانياً في كل لغة.
- `driver_id` يقبل `NULL`، و`driver_name` إلزامي: الربط بالسائق قد يكون بالاسم وحده. 🔎

جدول `historical_payroll_targets` ✅ (`tests/fixtures/schema.sql:2992-3006`):
```sql
CREATE TABLE public.historical_payroll_targets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    company_id uuid NOT NULL,
    month integer NOT NULL,
    year integer NOT NULL,
    driver_id uuid NOT NULL,
    wage_type_code text NOT NULL,
    wage_type_label text NOT NULL,
    target_hours_decimal numeric(10,4) DEFAULT 0 NOT NULL,
    ...
);
```
هذا التصميم المعياري (صف لكل Lohnart) لم يُستخدم قط. الذي يعمل هو التصميم العريض (عمود لكل سلة) في 12.2 أعلاه. LEGACY. ✅

### 12.3 البذرة «الحتمية» التي لا تُقرأ

`src/utils/monatsplanungPhase3.ts:681-696` ✅
```ts
function deriveRunSalaryTarget(
  planningRunId: string,
  driverId: string,
  min: number,
  max: number,
): number {
  if (max <= min) return min;
  // Very simple deterministic hash: sum char codes of run+driver, shift by month/year
  let h = 0;
  const seed = planningRunId + '|' + driverId;
  for (let i = 0; i < seed.length; i++) {
    h = ((h << 5) - h + seed.charCodeAt(i)) | 0;
  }
  const frac = Math.abs(h) / 0x7fffffff;
  return min + frac * (max - min);
}
```
- ✅ الدالة لا تُستدعى في أي مكان: البحث لا يجد غير تعريفها (مسجّل في ISSUE 07-04).
- `scoreDriver` يأخذ `planningRunId` معاملاً (`:702`) ولا يقرؤه، مع أن المتصفح يبني القيمة بعناية (`MonatsplanungAssignmentPreview.tsx:733`).
- التعليق «shift by month/year» لا يطابق الجسم، فالجسم لا يقرأ الشهر ولا السنة.
- 🔎 الأثر الفعلي صفر: Phase 3 يقيّم المرشح بالنطاق (min/max)، لا بهدف مشتق. لكن تعليق `Phase3Options.planningRunId` (`:37`) يصف وظيفة غير موجودة. DEPRECATED بحكم الواقع.

### 12.4 معادلة الراتب (ليست «هدفاً» لكنها ما يُدفع)

`src/utils/salaryDue.ts:70,195-201` ✅
```ts
export const DEFAULT_SALARY_RATIO = 0.5;
...
export function calcSalaryFromIncome(input: SalaryIncomeInput): SalaryFromIncome {
  const salaryRatio = input.salaryRatio ?? DEFAULT_SALARY_RATIO;
  const revenueShare = input.revenue * salaryRatio;
  const raw = revenueShare + input.tips;
  const unrecovered = raw < -MONEY_EPSILON ? Math.round(-raw * 100) / 100 : 0;
  return { salaryRatio, revenueShare, amountDue: raw > 0 ? raw : 0, unrecovered };
}
```
- هي `(Umsatz + Aktionen) × salary_ratio + Trinkgeld`، و`revenue` يجمع الإيراد والعروض عند المستدعي.
- الراتب لا ينزل تحت الصفر، والنقص يُبلَّغ في `unrecovered`.
- `DEFAULT_SALARY_RATIO = 0.5` يطابق قيمة العمود الافتراضية `0.5000` (القسم 3.1).
- شكل الناتج المعروض `SalaryCalculation` في `src/types/receipt.ts:207-226`.

---

## 13. Final Snapshot — اللقطة النهائية

**الخلاصة:** «اللقطة النهائية» ثلاثة أشياء مختلفة ✅:
- **(أ)** النوع الموثّق في CLAUDE.md، `FinalBlockAssignmentRow`، الذي تنتجه دالة لا تُستدعى.
- **(ب)** ما يحفظه وضع Arbeitsstunden فعلاً في `historical_wh_saved_plans`.
- **(ج)** في المسار A، `planning_finalizations` مع `apply_summary_json`.

والمسار B يحفظ لقطته في `monthly_plan_*` (القسم 7.2).

### 13.1 (أ) `FinalBlockAssignmentRow` (موثّق، غير مستدعى)

`src/utils/historicalWorkingHoursCleanEngine.ts:1940-1972` ✅ (مقتطع)
```ts
export type FinalDriverRole = 'regular' | 'inhaber' | 'unassigned' | 'invalid_original';
export type FinalAssignmentType =
  | 'regular_block_assignment'
  | 'owner_surplus_assignment'
  | 'owner_overflow_time_shift'
  | 'invalid_original_block'
  | 'unassigned';
...
export interface FinalBlockAssignmentRow {
  sourceRowIndex: number | null;
  tripId: string;
  blockId: string | null;
  vehicle: string;
  originalDriverName: string | null;
  originalStartMs: number;
  originalEndMs: number;
  ...
  finalStartMs: number;
  finalEndMs: number;
  ...
  finalDriverId: string | null;
  finalDriverName: string | null;
  finalDriverRole: FinalDriverRole;
  assignmentType: FinalAssignmentType;
  timeChanged: boolean;
  offsetSec: number;
  durationSecOriginal: number;
  durationSecFinal: number;
  durationChanged: boolean;
  isExportable: boolean;
  validationReason: string | null;
  rawTrip: FahrtenbuchTrip;
}
```
- نقطة الدخول تأخذ نتائج المراحل الأربع والشهر (1–12) ✅ (`:2026-2035`):
```ts
export function buildFinalBlockAssignmentSnapshot(
  phase1Result: BuildVehicleBlocksResult,
  regularAssignmentResult: RegularDriverAssignmentResult,
  inhaberAssignmentResult: InhaberAssignmentResult,
  shiftResult: OwnerShiftResult,
  options: FinalSnapshotOptions,
): FinalBlockAssignmentSnapshotResult {
  const { month, year } = options;
  const monthStart     = new Date(year, month - 1, 1, 0, 0, 0, 0).getTime();
```
- نتيجة التحقق `FinalBlockAssignmentSnapshotValidation` (`:1976`) فيها 17 عداداً، منها `duplicateTripCount` و`missingTripCount` و`appCreatedOutsideMonthRowCount`.
- ✅ مستوردة في `HistoricalWorkingHoursWizard.tsx:33` ولا تُستدعى في أي مكان. عبارة CLAUDE.md أنها «the sole source of truth» غير صحيحة، وهي ISSUE 08-04.
- 🔎 اسم ثانٍ بالمعنى نفسه بقيم مختلفة ✅ (`src/utils/historicalRowLevelEngine.ts:116-122`):
```ts
export type FinalAssignmentType =
  | 'regular'
  | 'inhaber_original'
  | 'inhaber_shifted'
  | 'invalid_original'
  | 'unassigned'
  | 'canceled';
```
النسختان لا تشتركان إلا في `'unassigned'`. والثانية تعرف `'canceled'`، والأولى لا تعرفه.

### 13.2 (ب) ما يُحفظ فعلاً في وضع Arbeitsstunden

`tests/fixtures/schema.sql:3134-3159` ✅ (مقتطع)
```sql
CREATE TABLE public.historical_wh_saved_plans (
    ...
    company_id uuid NOT NULL,
    month integer NOT NULL,
    year integer NOT NULL,
    import_id uuid,
    ...
    export_ready boolean DEFAULT true NOT NULL,
    export_block_reason text,
    boundary_rows_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    shift_map_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    note_reassignments_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    driver_configs_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    validation_summary_json jsonb DEFAULT '{}'::jsonb NOT NULL,
    mode text DEFAULT 'historical_working_hours'::text NOT NULL,
    driver_hour_summary_json jsonb DEFAULT '[]'::jsonb NOT NULL,
    ...
);
```
- اللقطة الحقيقية هي الثلاثي `shift_map_json` و`note_reassignments_json` والسائق الأصلي للرحلات غير المُزاحة. التصدير يعيد بناء النتيجة منها (PART_08 §7.2، البند 1). ✅
- لا نوع TypeScript مشترك يصف هذه الأعمدة. ❓ لم أتتبع شكل كل عمود JSON داخل المعالج.
- `export_ready` قيمته الافتراضية `true`. 🔎

### 13.3 (ج) المسار A: `planning_finalizations`

`tests/fixtures/schema.sql:3207-3221` ✅
```sql
CREATE TABLE public.planning_finalizations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    planning_run_id uuid NOT NULL,
    company_id uuid NOT NULL,
    finalized_at timestamp with time zone DEFAULT now() NOT NULL,
    finalized_by uuid,
    trip_count integer DEFAULT 0 NOT NULL,
    driver_count integer DEFAULT 0 NOT NULL,
    driver_summary_json jsonb,
    is_stale boolean DEFAULT false NOT NULL,
    stale_reason text,
    stale_at timestamp with time zone,
    document_status text DEFAULT 'ready'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
```
- `is_stale` يُرفع عند تطبيق transfer بعد الإنهاء، بحسب CLAUDE.md. ✅
- ❓ لا قيد على `document_status`، ولم أتحقق من مجاله في الكود.
- التسويات اليدوية بعد الإنهاء في `planning_run_adjustments` (`:3222`)، و`adjustment_type DEFAULT 'gehaltsausgleich'`.
- عدد الرحلات المطبَّقة الذي يعيد الإنهاء التحقق منه هو `company_planning_runs.apply_summary_json.updated_trips` (القسم 7.1).

---

## 14. Export Validation — التحقق عند التصدير

**الخلاصة:** لكل مسار بوابة تصدير بعقد مختلف. لا يوجد نوع مشترك لـ«مشكلة تحقق». الجدول في 14.5 يجمعها. ✅

### 14.1 المسار A: فحوص `FinalizePlanningModal`

`src/components/FinalizePlanningModal.tsx:73-92` ✅
```ts
type CheckId =
  | 'runPresent'
  | 'runStatus'
  | 'tripCount'
  | 'noDuplicateTrips'
  | 'driverAssigned'
  | 'blockIdPresent'
  | 'timesPresent'
  | 'shiftCompression'
  | 'vehicleSwitchGap'
  | 'driverOverlap'
  | 'vehicleOverlap'
  | 'stundennachweisCoverage'
  | 'stundennachweisPreview';

interface CheckResult {
  id: CheckId;
  ok: boolean;
  detail: string;
}
```
- 13 فحصاً، بلا أي شدة: كل فحص يمر أو يمنع. لا تجاوز. ✅
- CLAUDE.md يقول «~10 blocking pre-flight checks»، والعدد الفعلي 13. 🔎
- الفحوص تفصيلاً، مع `vehicleSwitchGap` بالـms المطلقة، في PART_07.

### 14.2 المسار B: `validatePlan`

`src/utils/monthlyPlan/validate.ts:37-50,79-102` ✅ (مقتطع)
```ts
export interface PlanViolation {
  rule:
    | 'block_assigned_twice'        // §7 rule 1
    | 'unknown_block'               // an assignment names a block not in the month
    | 'driver_not_in_pool'          // §7 rule 8
    | 'driver_overlap'              // §7 rule 2
    | 'exceeds_hours_cap'           // §7 rule 3
    | 'assigned_inside_exclusion'   // §7 rule 4
    | 'vehicle_switch_gap'          // the derived cross-vehicle check
    | 'pin_ignored';                // §7 rule 5: pinned block went to someone else
  ...
}
...
export interface PlanWarning {
  kind:
    | 'unassigned_block'            // §8
    | 'unmet_mandatory_note'        // §6
    | 'note_conflict'               // §6: exclusion overlaps inclusion
    | 'contested_block'             // §14: two drivers' mandatory claims
    | 'pin_conflict'                // §7 rule 5: pin vs another hard rule
    | 'rejected_trip'               // §14: a ride that could not be blocked
    | 'source_overlap'              // §14: overlapping rides in the source data
    | 'driver_without_range'        // §5/§14: a selected driver the plan could not use
    | 'driver_without_work';        // §14: a selected driver who received no block
  ...
}
...
export interface ValidationResult {
  violations: PlanViolation[];
  warnings: PlanWarning[];
  confirmable: boolean;
}
```
- نقطة الدخول `validatePlan(input: ValidateInput): ValidationResult` في `:124`.
- المخالفات (8) تمنع التأكيد، والتحذيرات (9) لا تمنعه.
- `source_overlap`، أي تداخل في البيانات الأصلية، تحذير لا مخالفة. وهي نفس قاعدة «Originaldaten-Warnung» في وضع Arbeitsstunden. ✅

### 14.3 وضع Arbeitsstunden: ثلاث طبقات تحقق، والعاملة أقلها توثيقاً

النوع الموثّق، والدالة غير مستدعاة ✅ (`src/utils/historicalWorkingHoursCleanEngine.ts:2275-2316`، مقتطع):
```ts
export interface HistoricalWorkingHoursExportValidationIssue {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  messageKey?: EngineMessageKey;
  messageVars?: EngineMessageVars;
  ...
}
export interface HistoricalWorkingHoursExportValidationResult {
  isExportReady: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  issues: HistoricalWorkingHoursExportValidationIssue[];
  checks: {
    snapshotComplete: boolean;
    noUnassignedRows: boolean;
    noDuplicateTrips: boolean;
    ...
    noAppCreatedDriverOverlaps: boolean;
    noAppCreatedVehicleOverlaps: boolean;
    ...
    lohnartBucketsRespected: boolean;
    unshiftedTimesConsistent: boolean;
    noRegularDriverTimeChanged: boolean;
  };
  finalExportOverlaps: FinalExportOverlapResult;
}
```
- `code: string` بلا مجال مغلق. 🔎
- التمييز بين تداخل «أنشأه التطبيق» وتداخل «في الأصل» موجود في أسماء الفحوص (`noAppCreated*`).
- المدخل `validateHistoricalWorkingHoursExportReadiness(snapshotResult, allowedDriverIds, driverSummaries?, precomputedFinalExportOverlaps?)` في `:2493`، وهو غير مستدعى (ISSUE 08-04).

الوحدتان الشقيقتان ✅:
- `validateRowLevelOverlapsForExport(finalRows: FinalExportRow[]): RowLevelOverlapValidation` (`src/utils/historicalRowLevelEngine.ts:787`).
- `validateFinalExportedFahrtenbuchOverlaps(` (`src/utils/historicalWorkingHoursFahrtenbuchExport.ts:147`).
- لا تُستدعيان إلا من داخل `exportHistoricalWorkingHoursFahrtenbuch` (`:1182`، `:1198`، `:1212`). وهذه الدالة مستوردة في `HistoricalWorkingHoursWizard.tsx:63` ولا تُستدعى.

النتيجة: الطبقات الثلاث الموثّقة لا تعمل. البوابة الفعلية منطق داخل المعالج نفسه (E8 وفحوص التصدير)، يصفه PART_08 وPART_09. 🔎 الحالة LEGACY للثلاث.

### 14.4 صف التصدير الصفّي: `validationStatus` نص حر

`FinalExportRow.validationStatus: string` (`src/utils/historicalRowLevelEngine.ts:165`) مجاله السبعي موجود في تعليق فقط. التفصيل في القسم 2.4، والملف بلا اختبارات (ISSUE 02-08). ✅

### 14.5 جدول المقارنة

| المسار | الدالة/المكوّن | شكل المشكلة | شدة | يمنع؟ | مستدعى؟ ✅ |
|---|---|---|---|---|---|
| A | `FinalizePlanningModal` | `CheckResult {id: CheckId, ok, detail}` | لا | نعم، كل فشل، بلا تجاوز | نعم |
| B | `validatePlan` | `PlanViolation.rule` (8) / `PlanWarning.kind` (9) | مخالفة/تحذير | المخالفات فقط (`confirmable`) | نعم |
| Arbeitsstunden (موثّق) | `validateHistoricalWorkingHoursExportReadiness` | `{code: string, severity}` + 18 علماً | error/warning/info | `isExportReady` | **لا** |
| Arbeitsstunden (صفّي) | `validateRowLevelOverlapsForExport` | `RowLevelOverlapValidation` | — | — | **لا** (عبر دالة تصدير غير مستدعاة) |
| Brutto-Gehälter | `export_blocked` + `export_block_reason` لكل سائق | عمود منطقي ونص | لا | نعم | ❓ لم أتتبع من يملأه |
| المحاكي | حكم التصدير والوضع المالي (`RECONCILED`/`INCOMPLETE`) | — | — | `rides_generated` يمنع | نعم (CLAUDE.md، PART_10) |

---

## سجل النطاق لهذا الجزء (Scope Ledger)

**الشجرة:** كل الاستشهادات من `2018fe6`. تقدمت `staging` أثناء العمل إلى `e93cbfe` (#446). ثم قُدِّمت شجرة العمل إلى `9ca6e33` (#446 `e93cbfe`، #447 `fd24da2`، #445 `9ca6e33`)، وكلها دمجها المالك. لا ملف مقتبس هنا بين الملفات المتغيرة منذ `2018fe6`. ✅

**الملفات المفحوصة:** 46 ملفاً مستشهَداً بها، غير قراءات التحقق. أهمها:
- **المحركات:**
  - `src/utils/monatsplanungPhase1.ts`، `monatsplanungPhase3.ts`، `monatsplanungPhase4.ts`
  - `shiftBlockEngine.ts`، `historicalWorkingHoursCleanEngine.ts`، `historicalRowLevelEngine.ts`، `historicalWorkingHoursFahrtenbuchExport.ts`
  - `monthlyPlan/{blocks,assign,validate,hoursRange}.ts`، `tripAnalysis/{types,blocks}.ts`
  - `fahrtenbuchImportParser.ts`، `planningQualityChecks.ts`، `salaryDue.ts`، `planState.ts`، `germanHolidays.ts`
- **المكوّنات والسياقات:**
  - `FinalizePlanningModal.tsx`، `HistoricalReconciliationWizard.tsx`، `HistoricalWorkingHoursWizard.tsx` (بـ`grep`/`sed` فقط)
  - `MonatsplanungDriverPool.tsx`، `MonatsplanungAssignmentPreview.tsx`، `CompanyPlannerPage.tsx`
  - `PlanContext.tsx`، `useFahrtenbuch.ts`
  - `types/{car,receipt,settings}.ts`، `lib/{driverRow,driverLanguage}.ts`
- **قاعدة البيانات:** `tests/fixtures/schema.sql`، و9 migrations (`20260606101343`، `20260612034932`، `20260612073535`، `20260922100000`، `20260922110000`، `20260923130000`، `20260930100000`، `20261022140000`، `20261027170000`).

**الجداول:** 26. منها:
- 16 بمقتطف `CREATE TABLE`؛
- 18 موجودة في الـfixture؛
- 8 من migrations: `historical_reconciliations`، `fahrtenbuch_assignment_audit`، `monthly_planning_manual_exceptions`، `monthly_plans` وأبناؤها، `trip_analysis_settings`.

**الوحدات والدوال والمحركات:**
- 5 محركات كتل؛
- 4 بوابات تصدير (A، B، Arbeitsstunden الموثّقة، Brutto)؛
- 65 نوعاً أو واجهة مصدَّرة مقتبسة؛
- 15 ثابتاً مصدَّراً؛
- نحو 35 توقيع نقطة دخول؛
- 43 اسماً مصدَّراً مكرراً (عُدّت آلياً).

### القضايا

ISSUE 18-01 | P2 | `PlanningDriver.max_daily_hours` يُقرأ من عمودين (`max_daily_hours`، `max_daily_work_hours`) لا يعرّفهما الـfixture ولا أي migration. فحد Phase 3 اليومي دائماً 8 ساعات، وشارة «missing max daily» تظهر لكل سائق | src/components/MonatsplanungDriverPool.tsx:76 | verified (غير مؤكد ضد قاعدة البيانات الحية)
ISSUE 18-02 | P2 | `FahrtenbuchTrip` لا يذكر أعمدة الإسناد الخمسة (`assignment_source`، `assignment_block_id`، `assignment_planning_run_id`…) التي يكتبها RPC التطبيق، فقرّاؤها يعملون بلا أنواع | src/hooks/useFahrtenbuch.ts:93 | verified
ISSUE 18-03 | P3 | CLAUDE.md يقول «no exported name is defined twice any more»، والواقع 43 اسماً مصدَّراً في ملفين، منها `parseFullDatetimeMs` و`buildBlocks` و`FinalAssignmentType` و`TripStatus` و`TripTimeSource` و`UnassignedBlock` و`DriverPlanState` بعقود مختلفة | src/utils/historicalRowLevelEngine.ts:116 | verified
ISSUE 18-04 | P3 | ثلاث مفردات لـ«مصدر الوقت» بأسماء متقاربة: العمود (5 قيم) ونوعان باسم `TripTimeSource` (3 قيم مختلفة لكل منهما) | src/utils/monthlyPlan/blocks.ts:68 | verified
ISSUE 18-05 | P3 | `TRIP_STATUSES` تحذف `declined` الموجودة في `TripStatus` منذ `20261027170000`، وقارئها الوحيد اختبار | src/utils/fahrtenbuchImportParser.ts:82 | verified
ISSUE 18-06 | P3 | `PlanContext.SubscriptionStatus` يسمّي مجال `companies.status` لا `subscription_status`. و`UNRESOLVED_PLAN_STATE.carLimit` يساوي 3 مقابل 5 قيمة افتراضية في قاعدة البيانات | src/contexts/PlanContext.tsx:14 | verified
ISSUE 18-07 | P3 | مجال `car_driver_assignments.role` لا يستعمله شيء في `src/`، ولا محرك تخطيط يقرأ إسناد المركبات. `Car` و`CarDriverAssignment` بلا `status`/`role`/`company_id`. وCLAUDE.md يقول إن مجال `cars.status` مجهول، والـfixture يعرّفه | src/types/car.ts:1 | verified
ISSUE 18-08 | P3 | `TripAnalysisSettings` يقبل فجوة 0، والجدول يفرض 1..720 | src/utils/tripAnalysis/types.ts:108 | verified
ISSUE 18-09 | P3 | تعليقات مشوّهة الترميز (UTF-8 قُرئ بـWindows-1256): 34 سطراً في `blocks.ts` و29 في `assign.test.ts` | src/utils/monthlyPlan/blocks.ts:1 | verified
ISSUE 18-10 | P3 | `historical_driver_hour_targets.month` نص ألماني، وكل عمود شهر آخر `integer` 1..12 (LEGACY مقصود ومعلَّق عليه) | tests/fixtures/schema.sql:2968 | verified
ISSUE 18-11 | P3 | RPC التطبيق يكتب `max_shift_minutes = 270` ثابتاً أياً كان الحد الذي اختاره المستخدم، ولا قارئ له. و`company_planning_runs` بلا CHECK على `status` | supabase/migrations/20260612073535_add_monatslimit_exception_to_planning.sql:79 | verified
ISSUE 18-12 | P3 | `FinalExportRow.validationStatus` نوعه `string`، ومجاله السبعي في تعليق فقط | src/utils/historicalRowLevelEngine.ts:165 | verified
ISSUE 18-13 | P3 | `MAX_DAILY_WORK_MINUTES = 600` لا يُطبَّق: الدالة التي تقرؤه (`extendShiftsForSalary`) بلا مستدعٍ إنتاجي | src/utils/shiftBlockEngine.ts:34 | verified
ISSUE 18-14 | P3 | `exportHistoricalWorkingHoursFahrtenbuch` مستوردة في المعالج ولا تُستدعى. فالمدققان الصفّيان اللذان لا يُستدعيان إلا منها (`validateRowLevelOverlapsForExport`، `validateFinalExportedFahrtenbuchOverlaps`) لا يعملان أيضاً، وتعليقاتهما تصفهما بوابة | src/utils/historicalWorkingHoursFahrtenbuchExport.ts:1182 | verified
ISSUE 18-15 | P3 | محركا Phase 1 والـclean engine يقيسان فجوة الكتلة من نهاية الرحلة السابقة لا من أقصى نهاية في الكتلة، فرحلتان متداخلتان قد تفتحان حداً لم تكن المركبة حرة فيه (القاعدة التي يصححها المسار B صراحة) | src/utils/monatsplanungPhase1.ts:345 | inferred
ISSUE 18-16 | P3 | الوسم `SplitReason 'gap_gt_60'` ثابت والفجوة قابلة للتعديل. مسجّل سابقاً | src/utils/monatsplanungPhase1.ts:23 | verified (= ISSUE 07-03)
ISSUE 18-17 | P3 | CLAUDE.md يقول «~10 blocking pre-flight checks»، و`CheckId` فيه 13 | src/components/FinalizePlanningModal.tsx:73 | verified

**إحالات بدل التكرار:**
- ISSUE 08-04: اللقطة النهائية والمدقق الموثّق لا يُستدعيان.
- ISSUE 02-04: `parseFullDatetimeMs`.
- ISSUE 02-05: خمس طرق للكتل.
- ISSUE 07-04: `deriveRunSalaryTarget`.
- ISSUE 03-21 و03-22 و06-18: جداول تاريخية بلا كاتب.
- PART_02 §9.3: جداول العطل.
- PART_09: جداول العلاوات.

### ما لم أفحصه

- قاعدة البيانات الحية. كل شكل جدول هنا من الـfixture وسلسلة الـmigrations، فهو «غير مؤكد ضد قاعدة البيانات الحية».
- منطق Phase 3 الداخلي بعد الأنواع والتقييم.
- منطق المعالجين التاريخيين الداخلي، ومنه أي بوابة تصدير يطبّقها معالج Arbeitsstunden فعلاً (أحلت إلى PART_08/PART_09).
- من يملأ `export_blocked` في نمط Brutto.
- شكل أعمدة JSON في `historical_wh_saved_plans`.
- مجال `planning_finalizations.document_status`.
- تفاصيل فحوص `FinalizePlanningModal` الـ13.
- جسم `toCents` في نسختيه.
- إعادات تعريف RPC التطبيق من الـcatalogue بعد `20260612073535`.
- `notification-core` و`20261008200000` (خارج المفاهيم).
