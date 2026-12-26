---
paths:
  - "src/utils/fahrtenbuch*.ts"
  - "src/hooks/useFahrtenbuch.ts*"
  - "src/components/Fahrtenbuch*.tsx"
  - "src/pages/{FahrtenbuchPage,DataImportPage,TripAnalysisPage}.tsx"
  - "src/utils/{returnCheck,tripAnalysis}/**"
  - "src/components/tripAnalysis/**"
  - "src/lib/tripAnalysis*.ts"
  - "src/utils/importColumnMapping*.ts"
  - "supabase/migrations/*fahrtenbuch*.sql"
  - "tests/rls/{fahrtenbuch-import,trip-analysis-settings,import-column-mapping}.sql"
---

# The Fahrtenbuch trips table, the import and the Fahrtenanalyse

### `fahrtenbuch_trips` is append-only by design

A DB trigger (`protect_fahrtenbuch_immutable_fields`) raises an exception on any UPDATE to `trip_date`, `start_time`, `end_time`, `duration_minutes`, `car_id`, `car_identifier`, route/description, all amount columns, `raw_data_json`, `original_driver_*`, `import_id`, `company_id`. Only the `assigned_driver_*` / `assignment_*` columns, `confirmed_by`, `confirmed_at`, `plausibility_status` and `updated_at` are mutable, and **there is no UPDATE RLS policy at all** — every write must go through an RPC. Trips with `is_canceled = true` must never be reassigned or counted. Since `20261206140000` the two `assigned_driver_*` columns of a **protected** trip are refused too, by any path.

This constraint shapes the whole planning system: it is why planning is computed entirely in memory and committed in one apply step, and why time corrections in the historical wizard are stored as separate `historical_time_adjustments` rows rather than edits.

**Import facts (`20260922100000`, Fahrtenanalyse slice A).** The trigger also protects `source_status`, `is_canceled` (both already did) and eleven columns written once at import: `start_at`/`end_at`/`time_zone`/`time_source` (the ride's instants, read from the source's start and end in Europe/Berlin, NULL with `time_source` `missing`/`unparsed`/`ambiguous` when they cannot be read — never guessed, never trip_date plus 24 hours), `trip_status` (`completed`/`cancelled`/`unknown`/`declined`, tied by a check to `is_canceled`, which only `cancelled` sets), `needs_review`/`review_reasons`, `currency`/`currency_source` (EUR, `assumed`) and `source_row_key`/`source_row_key_basis`. `trip_date`, `start_time`, `end_time` keep their old meaning: `trip_date` is the file's "Datum der Fahrt", which the Uber export dates a day early for a ride starting just after midnight — **`start_at` is the ride's real start; read it for anything new.** The browser half is `src/utils/fahrtenbuchImportParser.ts`, the SQL half the `app_private.fahrtenbuch_*` helpers; the parser's test reads the migration and fails when the two part. The same file is refused per company (`fahrtenbuch_imports.file_sha256`), and so is the same ride (`source_row_key`, unique per company where set). A row the file left incomplete is stored and flagged, not dropped, and no date is invented.

### The Rückkehrpflicht tab reads and reports, and calls nothing a violation

A fourth Fahrtenanalyse tab (`src/utils/returnCheck/`, `components/tripAnalysis/returnCheck/`) places the order of every completed ride:
- `during_previous`: the order reached the vehicle before its previous ride ended, which §49 Abs. 4 PBefG allows.
- `at_base` or `away_from_base`: the order came after the previous ride ended, and the vehicle was inside or outside a radius around the Betriebssitz.
- A block start at or away from the base.
- `unverifiable`, with the reason.

The tab also lists rides whose own data does not add up: the same address twice, the same street with another number, a speed no car drives, 0 km, an unusable position, or an order transmitted after the ride began.

Four things that are easy to undo:
- **"Away" is not a finding of fact.** The export holds the vehicle's position when an order was transmitted, never when a ride ended. Every label says "zu prüfen" or "nicht belegt", and the render test fails on "Verstoß". Distances are straight lines and say so.
- **The four export fields are read by column name** through the importer's own rules: `findOrderTransmissionColumn`, `classifyTimestampCell` and `wallTimeToInstant` in Europe/Berlin. A wall time the clocks skip is unreadable, not guessed. A bare comma in a position is a German decimal.
- **The Betriebssitz is the operator's entry, held by the page** (Radix unmounts an inactive tab). The proposal (`suggestBase`) is the densest kilometre of block-start positions and is weak on real data, which is why it is only a proposal. **The base an administrator saves lives in `trip_analysis_settings`** (`base_latitude`, `base_longitude`, `base_radius_km`, added by `20261008200000`); the table's policies are unchanged, so writing it still needs an administrator or a support session. CHECK constraints keep the point inside Germany (the bounding box `geo.ts` uses) and refuse half a coordinate pair. `saveBaseLocation` upserts those three columns only. A saved base opens the form as the operator's own entry (`edited`). On a company change the page clears the form.
- **A completed ride the sequence cannot hold** (no vehicle, no times, an end before its start) is counted `unverifiable`/`no_ride_times`. It is never dropped.
