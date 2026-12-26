# El-Professor

[![Deploy](https://github.com/ahmaddev27/el-professor/actions/workflows/deploy.yml/badge.svg?branch=staging&event=push)](https://github.com/ahmaddev27/el-professor/actions/workflows/deploy.yml)
[![PR checks](https://github.com/ahmaddev27/el-professor/actions/workflows/pr-checks.yml/badge.svg?event=pull_request)](https://github.com/ahmaddev27/el-professor/actions/workflows/pr-checks.yml)
[![Production](https://img.shields.io/website?url=https%3A%2F%2Felprofessor.eu&label=production&up_message=online&down_message=offline)](https://elprofessor.eu)
[![Staging](https://img.shields.io/website?url=https%3A%2F%2Fapp.elprofessor.eu%2Fversion.txt&label=staging&up_message=online&down_message=offline)](https://app.elprofessor.eu)

## What it is

A multi-tenant SaaS for German taxi and Mietwagen fleets. It imports the monthly Fahrtenbuch (XLSX ride log), assigns drivers to vehicle blocks, and produces the Stundennachweise and a corrected Fahrtenbuch that reconcile with the Steuerberater's figures. It also keeps drivers, vehicles, Belege, salaries, the weekly Abrechnung and the cash till.

It is a React SPA on a self-hosted Supabase stack (PostgreSQL, Auth, Storage, Edge Functions). There is no application server of our own; the one exception is a stateless Python service that writes Excel files. The UI is German, English and Arabic (right-to-left), with German as the fallback. Generated documents, domain terms, money and dates stay German (`41,47`, `DD.MM.YYYY`).

## Status

- Staging deploys on every push to `staging`. Production is `main`, deployed by the owner's button in Actions.
- Open pull requests into `staging`: the [open list](https://github.com/ahmaddev27/el-professor/pulls?q=is%3Apr+is%3Aopen+base%3Astaging) on GitHub, which is always current.
- What changed and why: [HANDOFF.md](HANDOFF.md) (English, where things stand) and [PROGRESS.md](PROGRESS.md) (Arabic, the log for the owner). This section is a snapshot, not a log.

## Waiting on the owner

- Whether the one pulled trip left on production goes too (a ride of 06.12.2026 a driver note protects), and whether the uncalled trip writer is dropped or reused by the list of Reidey's exported trips that replaces the scheduled trips pull, cancelled on 24.12.2026 (details in [HANDOFF.md](HANDOFF.md)).
- The trip exports cron line (hourly at :47), once the load fixes and the ring receiver are live on production. Reidey's ring (ridy PR #648) is already live since 25.12.2026; until then EP answers it `unknown_kind` and nothing is lost (details in [HANDOFF.md](HANDOFF.md), 26.12.2026).
- Two flags on the host's nightly backup, so the simulator's shared cache rows stay out of the dump (PR #541; the exact line is in [HANDOFF.md](HANDOFF.md) under *Waiting on the owner*).
- Switching on the simulator cache pre-warmer on staging: copy the script to the host, set the flag, install the one-line cron (the steps are in [HANDOFF.md](HANDOFF.md) under *Waiting on the owner*).
- The Impressum and the privacy text, filled in `/admin` → settings (both were empty on production when last measured, 04.10.2026).
- Rotating the secrets that were exposed in chat (listed in [HANDOFF.md](HANDOFF.md)).
- Umsatzrechnungen: the title, the correction window and the number format, and the Steuerberater's confirmation of the wording, before any real invoice on production.
- Whether a view-only support context may keep editing a subscription row.
- The other open decisions and questions in [HANDOFF.md](HANDOFF.md), including how overlapping salary rows are merged.

## Environments

| | production | staging |
|---|---|---|
| web | https://elprofessor.eu | https://app.elprofessor.eu (login required) |
| API | https://api.elprofessor.eu | https://api-staging.elprofessor.eu |
| branch | `main`, deployed by a manual button | `staging`, deployed on every push |
| mail | Resend | Mailpit keeps a copy and relays to Resend, except `@example.com` |
| Google sign-in | on | on |
| GoTrue signup | closed; Kong answers 403 on signup, otp and magiclink | the same |

## Run it locally

Needs Node.js from `.nvmrc` and npm.

```bash
npm install
cp .env.example .env   # VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, VITE_APP_URL
npm run dev            # Vite dev server
npm run build          # ratchets, tests, vite build
npm run test           # vitest run
```

Point the two Supabase variables at staging for day-to-day work; `VITE_APP_URL` may stay blank locally. End-to-end tests run against staging: `cd e2e && npm install && npm run setup && npm test` ([e2e/README.md](e2e/README.md)).

## Where to read more

- [CLAUDE.md](CLAUDE.md): architecture, deployment, domain rules and sharp edges. Authoritative; read it before changing code.
- [HANDOFF.md](HANDOFF.md): where things stand and the open questions.
- [PROGRESS.md](PROGRESS.md): the progress log (Arabic).
- [CONTRIBUTING.md](CONTRIBUTING.md): branch model and the rules that must not be traded away.
- [Docs/operating-rules.md](Docs/operating-rules.md): who may promote and touch the host, the Fahrtenbuch boundary, how to measure before reporting a defect.
- [Docs/audit/](Docs/audit/): the code audit, with findings and the remediation plan.
- [el-professor-plan.html](el-professor-plan.html): the plan and its progress (Arabic).
- [Docs/TECHNICAL_REFERENCE.md](Docs/TECHNICAL_REFERENCE.md): the older developer reference; the code wins where they differ.
