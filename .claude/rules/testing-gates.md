---
paths:
  - "src/utils/*.golden.test.ts"
  - "src/utils/premiumRates.parity.test.ts"
  - "vitest.config.ts"
  - "scripts/typecheck-ratchet.mjs"
  - "typecheck-baseline.json"
  - "src/utils/weekCalculations.ts"
  - "src/utils/germanHolidays.ts"
---

# Golden masters and the typecheck ratchet

### Golden-master tests

`src/utils/*.golden.test.ts` characterizes the money and calendar paths — `computeLohnartSeconds`, both German holiday tables, the business-week rule, and `germanAmountInWords`. They run in the build gate.

These are **characterization tests, not specifications.** They assert what the code does today so Phase 3 changes become visible. Do not "fix" a failing snapshot by regenerating it without reading the diff.

Two things they pin:

- The two holiday tables disagree every year on Easter Sunday: `getGermanNationalHolidays` (clean engine) counts Ostersonntag as nationwide, `getHolidaysForYear` does not. Ostersonntag is not a statutory holiday in Germany outside Brandenburg, so the clean engine grants a Feiertagszuschlag not owed. Since the premium table of 09.12.2026 a holiday replaces Sunday in `computeLohnartSeconds`; the unowed Feiertag itself stays until the owner decides on Ostersonntag.
- **`weekCalculations` is 0-indexed throughout.** January is `0`; `getBusinessMonthRange(4, 2026)` returns **May**. Its SQL twin is the opposite: `get_business_month()` (`20260402065740`) returns `EXTRACT(month …)` of the week's Monday, so April is `4` there and `3` here; a month handed from one to the other needs the `± 1`.

`vitest.config.ts` pins `TZ=Europe/Berlin`. Night, Sunday and holiday classification is timezone-dependent and the snapshots only mean anything in the product's own zone.

The same run tests the edge functions' pure modules (`vitest.config.ts` includes `supabase/functions/_shared/**/*.test.ts`): `otp-core.ts`, `smtp-core.ts`, `email-layout.mjs`, `otp-mail.ts`, `mail-template.ts`, `platform-access.ts`, `manage-users-routes.ts`, `notification-core.ts`, `notification-mail.ts` import nothing from Deno, `npm:` or `jsr:` — keep it that way, or Node cannot load them. Their Deno halves (`activation-code-delivery.ts`, `notification-delivery.ts`) do, and have no test file; the Deno glue is checked with `deno check` in a throwaway `denoland/deno` container.

Component-embedded premium arithmetic is covered: the four money modules (`computeFinalSalaryCents` in the working-hours wizard, `computeGrossBreakdown` in the reconciliation wizard, `salaryInCents` on `StundennachweisPage`, `calcExpectedBrutto` in `MonatsplanungStundennachweisPreview`) are exported pure functions, and `src/utils/premiumRates.parity.test.ts` holds each to `premiumPayFor` on the classifier's buckets. The printed columns follow the money: the reconciliation wizard, the monthly plan's Stundennachweis and the finalized one (`FinalizePlanningModal`, rows in `src/utils/finalizePdfRows.ts`) print, per row, the engine's buckets of the spans they price, each span classified with its block's start and a holiday set including the day before it; `MonatsplanungStundennachweisPreview.printedPaid.test.ts` and `finalizePdfRows.test.ts` fail a printed column that parts from the money. `StundennachweisPage`'s printed columns still come from its own generator, an open question for the owner.

### The typecheck ratchet

Vite strips types without checking them, so the project accumulated 376 TypeScript errors that nothing surfaced (undefined identifiers that threw at render, permission checks always true, four `ConfirmationModal` call sites with invented prop names, 71 `showToast` calls with arguments reversed). `scripts/typecheck-ratchet.mjs` runs before every build and compares the error count against `typecheck-baseline.json`: **more** → build fails listing the worst files and then every error line (the baseline holds only a count, so a CI log can name the new errors only by printing all of them); **fewer** → build fails asking you to run `npm run typecheck:update` and commit the lowered baseline; **equal** → proceeds. Failing on improvement keeps the baseline honest. Use `npm run build:novalidate` to skip the gate. The baseline stood at 124 errors on 26.12.2026. An unused local (`TS6133`) is the harmless kind; `TS2304` (undefined name), `TS2774` (condition always true) and `TS2367` (impossible comparison) are almost always genuine defects.

Env (`.env`, see `.env.example`): `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are required; `VITE_APP_URL` is the origin baked into auth email redirect links (`/auth/callback`) and must be the real domain in production, or reset emails point at localhost.
