---
paths:
  - "supabase/functions/**"
  - "src/pages/NotificationsPage.tsx"
  - "src/components/Notification*.tsx"
  - "src/utils/notificationSelection.parity.test.ts"
  - "tests/rls/notifications.sql"
  - "tests/rls/monthly-document-requests.sql"
  - "src/components/monthlyDocuments/**"
  - "src/lib/monthlyDocuments*.ts"
  - "supabase/migrations/*monthly_document*.sql"
  - "supabase/migrations/*notification*.sql"
---

# Edge functions and the notification job

- **Who may call an edge function is decided in `supabase/functions/main/index.ts`, and nowhere else.** The router verifies every bearer token against `JWT_SECRET`; `PUBLIC_FUNCTIONS` names the exceptions, each with its reason. A function reachable without a session must be listed there, in a commit. That check proves only that the caller holds a token this stack signed — it is not authorization (each function still checks role and tenancy itself, the `assertSameCompany()` pattern) and not rate limiting (the anon key that admits `company-signup` ships in the browser bundle). The router also decides **what each worker can see**: `FUNCTION_ENV` lists the environment variables each worker receives; a function without an entry answers 404 and never starts. `JWT_SECRET` stays with the router, `SUPABASE_DB_URL` is unset. A new function, or a new variable for one, needs its line there as well as in `deploy/docker-compose.yml`. `otp-request`/`otp-verify` are public (signup, reset, invitations precede a session); their `email_change`/`platform_login` purposes verify the token inside the function. `platform-staff` is not public (which is why the codeless email change is a route on it). `oauth-account` is deliberately not public: it asks GoTrue whether the caller's session exists, and every `oauth_*` RPC it calls as `service_role` receives that caller's user id, never one from the body.

- **Requests to one function share one worker, and its life counts from its boot** (edge-runtime v1.76.2, policy `per_worker`, measured 26.12.2026). A worker takes new requests for its first 30 s and is ended 60 s after it booted (`workerTimeoutMs` in the router), whatever request is running; its 256 MB are shared by all of them. So a long job measures its time from a module-scope `Date.now()`, never from the request's start, and a new `notify-expiries` cron line takes a minute no other one uses. Read a large upstream answer as a stream: one whole Overpass answer in memory ended the pre-warmer's worker.
- **Notifications are live on both stacks.** The two types `NotificationsPage.tsx` writes to `notification_settings` — `tuev_bald_ablaufend` and `tuev_abgelaufen` — are read by `notify-expiries` (the two trial types went with the trial, `20261015170000`). There is no scheduler in the stack: the job is a host cron line installed by hand (HANDOFF.md carries the line and the dry run). With no line nothing is sent; a call with no body, or a body that does not parse, is a dry run.
  - **The decision lives in one pure module**, `supabase/functions/_shared/notification-core.ts` (no Deno/`npm:`/`jsr:` import). `notification_candidates(…)` narrows in SQL — `approval_status='approved'` and `status = 'active'` — and the module does the arithmetic. The window is the product's own number, `TUEV_SOON_DAYS` 60, defined once and passed into the query so mail and screen agree (`src/utils/notificationSelection.parity.test.ts`).
  - **The subscription terms are deliberately not in the SQL boundary**, and the migration's self-check fails a `notification_candidates` that acquires one.
  - **The dedupe key is the occurrence, never the run day.** `notification_deliveries` is `UNIQUE (company_id, notification_type, target_id, period_key)`, `period_key` the date the notification is about (the car's `tuev_gueltig_bis`). The job claims before it sends and never retries: a crash loses the notification (`mail_sent IS NULL`) rather than repeating it, which makes two overlapping runs safe.
  - **`notification_deliveries` is written by no client** (SELECT-only tenant policy, no INSERT/UPDATE/DELETE policy or grant; two SECURITY DEFINER writers granted to `service_role`) **but carries both context triggers anyway** (`refuse_read_only_context_write` and `record_support_write`), because the rule is keyed on the policies, not on who writes today. For the job the pair costs one `current_setting` per statement: `service_role`'s JWT carries no `sub`, so the refusal trigger returns on `v_uid IS NULL` without arming the flag (pinned by `tests/rls/notifications.sql` section 4b).
  - **Recipients are `selectActivationCodeRecipients`' company branch**: the company's active `admin` profiles that are not platform staff, with a confirmed, undeleted, unbanned account.
  - **The wording is fixed German in `_shared/notification-mail.ts`.** Editing it from the panel means a `mail.template.*` key (a slice of its own). The five templates `email-layout.test.ts` pins are untouched.
  - **`notify-expiries` is not in `PUBLIC_FUNCTIONS`** and compares the bearer against `SUPABASE_SERVICE_ROLE_KEY` in constant time itself (its caller is a cron line with no `auth.uid()`).
  - Still open: nothing reads `notification_deliveries`; `cars.status` is not filtered on (no `CREATE TABLE`, unknown domain) and the dedupe bounds an out-of-service car to one mail per expiry date.

## A month's accountant documents by mail (31.12.2026)

`send-document`, kind `monthly_documents` (`send-document/monthly-documents.ts`, pure half `_shared/monthly-documents-core.ts`): the Umsatzübersicht and the Kassenübersicht of one completed month, as two PDFs, at once and with no staff step (the owner's decision).

- **The one kind that takes the recipient's address from the request**, because the customer says where its accountant documents go. The caller also chooses the PDFs' contents and the company name, so keep what limits it: one bare address, a fixed covering text, the name on one line and cut at 80 characters, exactly two attachments checked for `%PDF-`, server-built file names, 3 MiB for both files together (`exceedsMonthlyTotal`), and the database's limits (one running request per company and month, five an hour and twenty a day per company, ten a day per recipient across all companies).
- **The browser draws the files** with the code of the two downloads; there is no second drawing path. The customer declares that every note of the month is entered; the declaration's version is `CONFIRMATION_VERSION`, and a changed sentence gets a new one.
- **Who may ask:** an active profile with a company, `get_active_company_id()` naming it (so a view context asks for nothing), `documents` with edit, `income` with view and `cash-balance` with view.
- **`public.monthly_document_requests` is written before the mail leaves**, by three `service_role` functions only; the company reads its own rows. A `sending` row older than five minutes reads as **unknown**, never as sent, and blocks no retry. `failed` is not proof that nothing arrived: a send that times out can have been delivered. The covering mail is rendered before the claim, so a wrong `APP_URL` takes no slot.
- **The owner's notification** goes to the platform setting `documents.request_notify_email`, `{}` until somebody fills it in (the address is never in the repository). No attachment; it runs after the response (`run-after-response.ts`), and its outcome is recorded in `notify_outcome`.
- The panel reads the requests through `platform_monthly_document_requests_list` (`business.read`, one audited row per call). `tests/rls/monthly-document-requests.sql` is the kit file.
