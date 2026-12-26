---
paths:
  - "Docs/**"
  - "HANDOFF.md"
  - "PROGRESS.md"
  - "README.md"
  - "CONTRIBUTING.md"
  - "el-professor-plan.html"
  - "reidey-integration-plan.html"
  - "index.html"
---

# Documents, dead code and repository hazards

- `index.html` builds its share-image URL from `%VITE_APP_URL%` (Vite fills it at build time); a build without that variable leaves the placeholder. Favicons, app icons and the 1200×630 share image live in `public/brand/`. Its `lang` attribute is kept in step with the chosen language at runtime.

## Dead code

No dead **files**: every file under `src/` is reachable from `src/main.tsx` (20 unreachable modules, 18,063 lines, and the dead `backend/` PHP directory were removed).

**That claim is per file, and it hides things.** A component inside a live file can be dead and pass a file-level walk — `AutoShiftPlanView` in `HistoricalWorkingHoursWizard.tsx` (~2,100 lines, two algorithms) was never rendered and was deleted. Check at both granularities. To re-check reachability, rebuild the walk in a scratch file: start at `src/main.tsx`, follow every static and dynamic import transitively; anything under `src/` not visited cannot execute. Grepping for a filename is not equivalent (a module imported only by another dead module still looks used). Within a file, ask whether a component is ever a JSX tag and whether the state feeding it is ever read. Deleting dead code does not shrink the bundle (Rollup tree-shakes it); it removes the far more expensive cost of several thousand lines the docs describe as live.

## Repository hazards

- **The docs contradict the code. The code wins.** `Docs/TECHNICAL_REFERENCE.md` predates the self-hosted stack in places: its §5 still lists a `creator` role and its §6 still lists `/super-admin` as the panel. Confirm every constant, table and RPC name in source before relying on a doc.
- **`Docs/EL_PROFESSOR_TECHNICAL_HANDOFF.md` and its nineteen `_PART_NN` files are a dated snapshot** (an Arabic read-only audit of `staging` at `2018fe6`, ~1.8 MB), not a reference. It changed no code and was never re-run, so every table, function, finding and line number is as of that commit, and its `ISSUE NN-NNN` lists were not triaged into `Docs/audit/`. The code wins. A later correction belongs in this file or in `Docs/audit/`, not in one of its parts.
- **`Docs/RLS_FIX_EXPLANATION.md` is right about production.** `user_profiles.id` is a `bigint` beside a `uuid` `user_id`: the first migration creates `id uuid`, but production's own `--schema-only` dump (`tests/fixtures/schema.sql`) has `id bigint NOT NULL` — the chain and production disagree. Compare a profile with `auth.uid()` through `user_id`, never through `id`.
- **Status documents travel with every change.** `PROGRESS.md` (progress log, Arabic), `HANDOFF.md` (where things stand), and the progress table in `el-professor-plan.html` are updated in the same PR as each fix or feature. The `README.md` status is a short snapshot, rewritten and never appended to: a change adds no paragraph to it, and it is touched only when what is open or waiting changes (per-change detail belongs to `HANDOFF.md` and `PROGRESS.md`). The developer reference lives in `Docs/TECHNICAL_REFERENCE.md`, which predates the self-hosted stack in places — the code wins.
- **One copy of each document.** No file under `Docs/` is identical to a root file. A second copy goes stale the day the first is edited.
- **Only `supabase/migrations/` is schema history** (with the bootstrap caveat above). Root-level `*.sql` fix scripts were never part of the chain and were deleted; they remain in git history.
- Large files to grep rather than read whole: `HistoricalWorkingHoursWizard.tsx` (8.8k), `MonatsplanungStundennachweisPreview.tsx` (4.4k), `StundennachweisPage.tsx` (4.0k), `historicalWorkingHoursCleanEngine.ts` (1.6k).
- **A committed hook never runs a script from outside the checkout.** A former `PostToolUse` hook ran `python3 /tmp/…/.claude/strip-prose.py` — a path that existed on no machine (so it never ran), but on the shared VPS `/tmp` is world-writable, so whoever created that file would have had code run as the working user on every Write. It and `.claude/settings.json` were removed. A hook added later names a script inside the repository, never one in `/tmp` or another shared directory.
- `vite.config.ts.timestamp-*.mjs` files are Vite temp artifacts and are gitignored.

## Audit and remediation

`Docs/audit/` holds the output of a 259-agent review: `FINDINGS.md` (71 findings that survived adversarial verification, with evidence and file:line) and `REMEDIATION-PLAN.md` (phased plan). Read the plan before starting security or payroll work — it explains why the payroll fixes are blocked on establishing what §3b EStG actually requires, since the app carries competing premium tables.

`Docs/operating-rules.md` holds the fifteen rules that existed only in a per-machine memory directory: promotion and host authority, the Fahrtenbuch boundary, the host-only scripts and the backup trap, the kit's abort-at-first-failure behaviour, the measuring discipline, and what was deliberately left out and why.

`CONTRIBUTING.md` records the branch model and the rules that must not be traded away: every PR targets `staging`, promoting to `main` is the owner's act alone, the real gate is the two ratchets plus the full test run plus the RLS kit, and Reidey's two halves are named. A newcomer or a fresh machine reads that file first.
