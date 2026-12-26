# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

> Keep this file at the repository root — Claude Code only auto-loads `CLAUDE.md` from the project root or `.claude/`. A copy under `Docs/` is not loaded and silently drifts; do not make another.

## How these instructions are split

This file holds what every change needs. The detail of each area is in `.claude/rules/<topic>.md`.

- **Before the first edit, read the topic files that the table names for the files you will touch.** Claude Code loads a topic file by itself when it opens a matching file, but only in the checkout where the session started. In a sibling worktree nothing loads by itself, and an edit made with `sed` or a script loads nothing anywhere.
- **A change writes its detail into its topic file, never into this one.** This file grows only when a rule binds every change. When a change makes an old sentence wrong, correct that sentence; do not add a second version beside it.
- `src/claudeMd.test.ts` fails the build when this file passes 200 lines or 20,000 characters, when a topic file passes 40,000 characters or has a `paths:` list Claude Code cannot read, when a pattern matches no file or one file would load more than 80,000 characters, and when this table and the folder disagree.

| When you touch | Read in `.claude/rules/` |
|---|---|
| visible text, `src/i18n/`, layout classes, right-to-left | `i18n-rtl.md` |
| `src/components/ui/`, colours, the shell, the harness, the style ratchet | `design-system.md` |
| golden masters, week and holiday helpers, the typecheck ratchet | `testing-gates.md` |
| any migration: the kit and the permission matrix | `rls-kit.md` |
| any migration: company ids, policies, roles, storage, writes from the browser | `multi-tenancy.md` |
| any migration: `app_private`, SQL functions and their grants | `database-functions.md` |
| `deploy/`, workflows, `.env` keys, Caddy, Kong, a release, a rollback | `deployment.md` |
| an edge function, the notification job, a cron line | `edge-functions-notifications.md` |
| sign-in, the gates in `App.tsx`, the browser session, Google, passkeys | `auth-session.md` |
| signup, one-time codes, outgoing mail and its templates | `signup-codes-mail.md` |
| platform staff, capabilities, support sessions, the audit log | `platform-authority-audit.md` |
| `/admin` screens, read models, platform writes, `manage-users` | `platform-panel.md` |
| subscriptions, plans, prices, platform settings, legal pages | `subscriptions-plans-settings.md` |
| any Excel file, `deploy/export-service/` | `excel-exports.md` |
| `fahrtenbuch_trips`, the import, the Fahrtenanalyse | `fahrtenbuch-trips.md` |
| trips exported from Reidey, the doorbell, `partner-intake` | `reidey-trips.md` |
| drivers, cars, Reidey links, the driver delete guard | `drivers-cars-links.md` |
| Uber earnings, the history rebuild, `income` | `uber-earnings.md` |
| the Uber income export for the accountant (Umsatzübersicht, formerly the numbered Umsatzrechnung) | `revenue-invoices.md` |
| the Abrechnung, handovers, Belege, the 04:00 rule | `abrechnung-receipts.md` |
| salaries, the Gehaltsquittung, the Kassenbuch | `salary-cash-receipts.md` |
| driver notes, protected trips, rides typed on a note | `driver-notes.md` |
| the monthly plan, apply, finalization | `planning.md` |
| the two historical wizards and their engines | `historical-wizards.md` |
| the shift recommendation, `vehicle_day_*` | `shift-recommendation.md` |
| premiums, Lohnart, the Stundennachweis, the hours summary | `payroll-stundennachweis.md` |
| the simulator's month, tips, reports | `simulator.md` |
| notes and duty lengths inside the simulator | `simulator-notes.md` |
| the simulator's fares, gross-up and addresses | `simulator-fares-addresses.md` |
| routing, geocoding, the shared route cache, the pre-warmer | `simulator-routing.md` |
| `Docs/`, status documents, dead code, repository hazards, the audit | `repository-docs.md` |

## Project

**El-Professor** — a multi-tenant, German-language SaaS for German taxi & Mietwagen fleet operators. A React SPA talking directly to Supabase (PostgreSQL + Auth + Storage + Edge Functions). There is no application server of our own, except a stateless Python service that writes Excel files (`deploy/export-service`). It holds no database connection and no credential.

Y&A Mobility is one customer company, not the product. Text that names the product says El-Professor. The `ya-mobility` in compose project, volume, container and backup names stays, because production's data lives in those volumes (see `PROJECT_NAME`). The `@yamobility.de` addresses in code and SQL are real accounts and stay.

The domain is German payroll & compliance paperwork: import the monthly Fahrtenbuch (XLSX ride log), assign drivers to vehicle blocks, produce Stundennachweise (statutory time records) and a corrected Fahrtenbuch that reconcile with the Steuerberater's payroll figures.

Numbers use German formatting (decimal comma: `41,47`), dates `DD.MM.YYYY` in the UI and `YYYY-MM-DD` in storage. **Never use US `MM/DD/YYYY`.**

### Where things are

- `src/main.tsx` mounts the providers; `src/App.tsx` is the authoritative map of who may see which screen.
- `src/pages/` holds the screens, `src/components/ui/` the primitives, `src/utils/` the pure engines with their tests beside them, `src/lib/` the clients and rules, `src/contexts/` and `src/hooks/` the shared state. There is no repository layer: components call `supabase.from(...)` directly.
- `supabase/migrations/` is the only schema history, and it cannot build a database from nothing: production's own dump is `tests/fixtures/schema.sql`. `supabase/functions/` holds the edge functions, their pure halves in `_shared/`.
- `tests/rls/` is the database kit, `tests/deploy/` tests the release scripts, `e2e/` runs against staging, `design-harness/` draws screens on invented data, `deploy/` holds compose, Kong, Caddy and the release scripts.

## Commands

```bash
npm install
npm run dev              # Vite dev server
npm run build            # typecheck and style ratchets, tests, then vite build -> dist/
npm run test             # vitest run
npm run test:watch       # vitest
npm run typecheck        # raw tsc --noEmit, full error list
npm run typecheck:update # lower the ratchet baseline after fixing errors
npm run styles           # the style ratchet on its own (inline styles, hard-coded colours)
npm run styles:update    # lower its per-file baseline after converting a screen
npm run harness          # a production screen on invented data (phase 5), see design-harness/
npm run harness:capture  # before/after screenshots into Docs/design/phase5/
npm run harness:flows    # click a converted batch through in the harness
npm run harness:batch4   # batch 4's own harness: sign-in, account, Benutzer, Rollen, Einstellungen, Abonnement
npm run lint             # ESLint (flat config, typescript-eslint + react-hooks)
npm run preview          # serve the production build
```

The RLS kit (`npm run test:rls`) needs Docker. Run it on the VPS in a throwaway copy, never against a running stack's database; `rls-kit.md` has the command.

The Excel export service has its own Python tests: `cd deploy/export-service && pip install --require-hashes --only-binary=:all: --no-deps -r requirements.txt && pip install -r requirements-dev.txt && python -m pytest tests`. CI runs them (job `export-service` in `pr-checks.yml`) and builds the image, because `npm run build` never touches Python.

End-to-end tests against staging live in `e2e/`, a separate npm package (Playwright with installed Chrome): `cd e2e && npm install && npm run setup && npm test`. `setup-staging.sh` creates the test company, the `e2e` staging login and the `e2e` Mailpit login, keeping every password in gitignored `e2e/.env.local`. The config refuses any host but staging.

## Environments

Two full, separate stacks run on one VPS, behind ridy's Caddy. `deployment.md` has the rest.

| | production | staging |
|---|---|---|
| web | `https://elprofessor.eu` | `https://app.elprofessor.eu` |
| API | `https://api.elprofessor.eu` | `https://api-staging.elprofessor.eu` |
| branch | `main` | `staging` |
| host dir | `/srv/PRO` | `/srv/PRO-staging` |
| compose project | `ya-mobility` | `ya-mobility-staging` |
| deploys | **Actions → Deploy → Run workflow** on `main`, confirm `production` | every push to `staging` |

## Rules for every change

Each rule has its reason and its exceptions in the topic file.

**The owner's acts and the shared host**

- Every PR targets `staging`. Promoting `staging` to `main` and pressing Deploy are the owner's acts alone; merging to `main` deploys nothing by itself.
- **ridy's SERVER is off limits; its REPOSITORY is open on a branch.** Touch no container, host file or deploy of ridy, and never push to its `main`: a push there is a zero-touch production deploy with `php artisan migrate --force`.
- **Never change production's `PROJECT_NAME`.** It prefixes the volumes that hold production's data.
- Staging runs on a copy of production data, and its mail reaches real people. Test with `@example.com`.
- A rollback restores code, never the database. A migration therefore stays compatible with the previous release; one that cannot (a drop, a rename, a changed meaning) bumps `deploy/SCHEMA_EPOCH` in the same commit.
- No secret and no customer's name, plate, address or e-mail goes into code, a fixture, a commit or a PR.

**Money, hours and dates**

- Compute money in integer cents and draw it through `src/utils/money.ts`.
- Premium rates exist once, in `src/utils/premiumRates.ts`. Prices exist once, in the database: the price per car in `public.plans`, the discounts and the first month in the `price_book` setting. `src/lib/appConfigSeed.ts` is only what the browser shows until that answer arrives.
- A business week belongs to the month that holds its Monday. `weekCalculations` counts months from 0, the database's `get_business_month()` from 1.
- A golden master pins what the code does today, not what is right. Never regenerate one without reading its diff.

**Languages**

- German (`src/i18n/de.ts`) is the source and the fallback; English and Arabic stand beside it. A new key goes into all three through `node scripts/i18n-merge.mjs <file>`.
- Numbers, money and dates keep the German format and Latin digits in every language.
- Write layout classes logically (`ms-`, `pe-`, `start-`, `text-start`), because Arabic runs right to left. `src/rtlClasses.test.ts` fails a physical one.
- The pure engines under `src/utils/` never call `t(...)`: a message keeps its German text and carries a `messageKey` beside it.
- Statutory documents stay German, and their strings live in the export modules.

**Tenancy and the database**

- Every tenant query uses `effectiveCompanyId` from `SuperAdminContext`, never the membership in `AuthContext.companyId`.
- A business table has one policy per command. SELECT asks `company_id = (SELECT get_active_company_id()) OR (SELECT platform_reads_company_data())`. Every write asks for the caller's active company in `USING` and again in `WITH CHECK`, plus its page (`current_role_permits('<page>', true)`) or `is_company_admin()`. The table also carries the two context triggers, `refuse_read_only_context_write` and `record_support_write`.
- A new function revokes EXECUTE from `PUBLIC, anon, authenticated` before it grants, and pins its `search_path`. No guard and no CHECK may let NULL pass: write `IS DISTINCT FROM`, or wrap the whole subquery in `COALESCE((SELECT …), false)`.
- A SECURITY INVOKER function and a policy never name `app_private`; their caller cannot use that schema.
- A new table, view or RPC gets its lines in `tests/rls/matrix.sql` and a kit file in the same commit. The kit is the only gate that runs SQL.
- Compare a profile with `auth.uid()` through `user_id`, never through `id`.
- An UPDATE or DELETE that a policy hides reports success with zero rows. On a gated table go through `updateChecked` and `deleteChecked` in `src/lib/writeOutcome.ts`.
- PostgREST cuts an answer at 1000 rows without an error. Keep the `.range()` paging loops.

**Edge functions**

- A new function, or a new variable for one, needs its line in `FUNCTION_ENV` in `supabase/functions/main/index.ts` and in `deploy/docker-compose.yml`. `PUBLIC_FUNCTIONS` names the functions reachable without a session, each with its reason.
- A pure module under `supabase/functions/_shared/` imports nothing from Deno, `npm:` or `jsr:`, or vitest cannot load it.

**Trips, plans and documents**

- `fahrtenbuch_trips` is append-only: only the `assigned_driver_*` and `assignment_*` columns change, only through an RPC, and the table has no UPDATE policy. A cancelled trip is never reassigned or counted, and a protected trip is never moved.
- Every file the simulator writes says SIMULIERT inside, and nothing it produces is booked or imported.
- The shift recommendation never produces a ride, an address or a fare.
- Operational Excel files are written by the Python service. There is no JavaScript fallback.
- The finalization checks have no override.

**Before you open the PR**

- `npm run build` is the gate. Both ratchets fail on an improvement too: run `npm run typecheck:update` or `npm run styles:update` and commit the lower baseline.
- The status documents travel in the same PR: `HANDOFF.md`, `PROGRESS.md`, the progress table in `el-professor-plan.html`, and `README.md` only when what is open changes.
- **The code wins over every document, this one included.** Confirm a constant, table or RPC name in source before you rely on it.
- Grep the largest files instead of reading them whole: `HistoricalWorkingHoursWizard.tsx`, `MonatsplanungStundennachweisPreview.tsx`, `StundennachweisPage.tsx`, `historicalWorkingHoursCleanEngine.ts`, `HANDOFF.md`, `PROGRESS.md`.

## Working style for this codebase

Prefer small, targeted, reversible changes. The planning, salary and reconciliation code encodes statutory German payroll rules far more intricate than the code shape suggests, its tests pin what it does today rather than what the law requires, and it produces documents that go to an accountant — a plausible-looking refactor can silently corrupt someone's payroll. When a change touches Phase 1/3/4, the clean engine, Lohnart computation, or the finalization checks, state the rule you believe you are preserving before editing.
