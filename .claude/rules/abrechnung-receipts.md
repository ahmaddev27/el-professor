---
paths:
  - "src/pages/{AbrechnungPage,BelegePage}.tsx"
  - "src/components/{AbrechnungScheduleCard,ReceiptModal,ReceiptList}.tsx"
  - "src/utils/{abrechnung,receipt,weekCalculations}*.ts"
  - "supabase/functions/_shared/{abrechnung,receipt-ocr-core}*"
  - "supabase/functions/extract-receipt/**"
  - "supabase/migrations/*{abrechnung,receipt}*.sql"
  - "tests/rls/{abrechnung,receipt}-*.sql"
---

# Business weeks, the Abrechnung, handovers and Belege

- **Business week ownership** (`utils/weekCalculations.ts`): a week belongs to the month containing its **Monday**. April 1st falling on a Tuesday belongs to March. Every monthly aggregation depends on this.
- **Salary**: `(Umsatz + Aktionen) × driver.salary_ratio + Trinkgeld × 100%`. Bargeld and Trinkgeld are pass-through and never count toward company profit.
- **Abrechnung**: weekly balance = cash collected − cash expenses; positive means the driver owes the company.
- **A Beleg printed before 04:00 counts on the previous calendar day, everywhere a receipt is counted** (owner, 09.11.2026; old receipts with a time included; `20261109100000`). business date = `receipts.date - 1` when `receipt_time` is not NULL and strictly before `04:00:00` (03:59:59 moves, 04:00:00 stays), else `date`; no time-zone conversion. SQL: `public.receipt_business_date(date, time)` and the stored generated column `receipts.business_date`, which `abrechnung_weekly`, `abrechnung_week_figures` and `abrechnung_reminder_facts` group by. TypeScript: `receiptBusinessDate()` / `receiptCountsOn()` in `src/utils/receiptBusinessDate.ts`, whose `RECEIPT_DAY_START` a test compares with the migration's literal. The screen still shows the printed date and time (the Belege list adds `Zählt zum …` when they differ). A generated column cannot be written: a restore path written later must strip `business_date`; `record_receipt_edit` skips it. **Only `abrechnung_deliveries` is frozen** (a sent mail stays as sent). `abrechnung_handovers` stores an amount per week, its status derived in the browser against the live `bar_zuruck`, so a week already settled can re-derive as overpaid or partial when a Monday 00:00–03:59 Beleg moves into it (the cost of applying the rule to old receipts, which the owner chose).
- **The monthly Abrechnung has the weekly view's two actions** (owner, 07.12.2026; `AbrechnungPage.tsx`, `allocateMonthlyHandover` in `utils/abrechnungHandover.ts`; no migration). A handover recorded on a monthly row is **split over the driver's business weeks of that month**, oldest week first, each week up to its own owed amount (`max(bar_zuruck, 0)`), and **any excess goes onto the last week that owes something (the last week when none does)**, so the month's recorded sum is exactly what was typed. **The month's default is the net `bar_zuruck`, negative weeks included, while a week owed to the driver takes nothing** (`abr.handover.monthlyNote` says so; the dialog warns that existing weekly amounts are replaced when any weekly row carries one, `hasWeeklyHandoverAmount`). Written as ONE bulk `upsert` on `abrechnung_handovers` with a row for every week (0 where nothing is allocated). The table stays per week and the status stays derived, so the kit and the schedule job are untouched. The monthly load reads the weekly rows with the weekly view's call, clears them first, and a failed read sets `loadFailed`, which hides the button. The Total row's envelope mails the month to every driver the same way the week does (`kind: 'abrechnung'`, the label and range `periodOf` gives for `weekNumber === 0`), figures from `buildMonthDetail`. A manual mail writes **no** `abrechnung_deliveries` row; only the schedule job does.

- **Tankenquote** uses only receipts with Kategorie `Tanken` for that driver and period, and only the resulting percentage is displayed.

- **Belegnummer is always system-generated** (`BEL-{timestamp}-{random}`, collision-checked). OCR output must never overwrite it.

- **`extract-receipt` spends `ANTHROPIC_API_KEY` only after `public.receipt_ocr_allow()` says yes** (`20261005110000`): a real subject, a company `get_active_company_id()` admits, the `receipts` page and an hourly budget per account, every call recorded. Nothing in `src/` calls it.

- **Two OCR implementations, one live.** The UI uses client-side Tesseract (`utils/receiptOcr.ts` → `ReceiptModal.tsx`). The `extract-receipt` edge function (Claude vision) is called by nothing.
