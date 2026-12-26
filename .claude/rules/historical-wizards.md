---
paths:
  - "src/components/Historical*.tsx"
  - "src/utils/historical*.ts"
  - "src/utils/shiftBlockEngine*.ts"
---

# The two historical wizards and the block engine

### Historical Arbeitsstunden mode — the block engine

`HistoricalWorkingHoursWizard.tsx` (~8.9k lines) drives a deterministic block pipeline. **The engine lives in `utils/historicalWorkingHoursCleanEngine.ts`** (~1.6k lines) — `buildVehicleBlocksForHistoricalWorkingHours`, `assignRegularDriversToVehicleBlocks`, `computeLohnartSeconds`, `getGermanNationalHolidays`.

> **Do not trust `Docs/TECHNICAL_REFERENCE.md` here.** It attributes the block engine to `ManualTimeCorrectionPanel.tsx` and to `historicalReconstructionSolver.ts`. Both were dead code and have been deleted. The `Clean Engine` module above is the live implementation.

Rules that still hold:

- **Overlap checks are ride-level and absolute.** Build intervals from `date-midnight-ms + secondOfDay * 1000`, never from a bare `HH:MM:SS` string (which parses to `0`). Cross-midnight rides depend on this.
- **What runs, and the one source its outputs share.** The live path is `buildVehicleBlocksForHistoricalWorkingHours` and `assignRegularDriversToVehicleBlocks` from the clean engine, then the wizard's own Inhaber steps (`runInhaberNonConflictStep`, `runInhaberLongestConflictStep`, `runInhaberFreeWindowSearch`) and `InhaberFreeWindowSearchView`, which builds two maps: `shiftMap` (rides moved into the owner's free time) and `noteReassignments` (rides handed to another driver because of a note). The Fahrtenbuch XLSX is the imported file with exactly those two maps' rows patched (section F's export; `reExportFahrtenbuchFromSavedPlan` replays a saved plan's maps), the hours and Lohnart per driver are `buildDriverHourSummary` over the same two maps, and the export gate is section F's `canExport`. **Those two maps are the one source the live outputs share; do not add a second.**
- **What wizard A produces, and the hour summary's duty rule** (owner, 09.12.2026; addendum 2 to the premium-rates brief, #492). Wizard A writes no Stundennachweis PDF and no one-page summary. Its outputs are the Fahrtenbuch XLSX, `boundary_rows_json`, `driver_hour_summary_json` (built by `buildDriverHourSummary`, saved with the plan, drawn by `DriverHourSummaryTable`) and the salary-range gate priced from that summary through `premiumPayFor`. The summary lives in `src/utils/historicalDriverHourSummary.ts` and applies § 3b Abs. 3 by the driver's **duty**, never by the ride:
  - `resolveFinalRides` gives each non-cancelled ride the driver and times the export writes: a protected ride keeps its imported driver (`original_driver_name`) and times, a shifted ride takes the owner and its new times, a note renames only a ride that is neither;
  - per driver, a ride joins the duty while it starts at most `maxGapInsideBlockMinutes` after the duty's latest end (the block engine's resolved option, `phase1Result.options`, never a third gap constant), across vehicles;
  - every ride is classified with `begunAtMs` at the duty's first start;
  - seconds stay per ride, so the idle gap inside a duty is not counted and `totalSec`/`baseSec` per driver are the per-ride sums. Whether that idle time is paid is the owner's open question.
  
  A summary saved before 09.12.2026 was classified per ride and is not recomputed.

Overlaps that already exist in the raw imported data are tracked separately and surface as amber "Originaldaten-Warnung" that does **not** block export. Only overlaps the app itself created are blocking errors.

The Brutto-Gehälter mode (`HistoricalReconciliationWizard.tsx`) is a different pipeline — it uses `utils/shiftBlockEngine.ts`, not the clean engine.

**Both historical wizards carry a protected trip and plan nothing around it** (PR 2 of 3, owner 06.12.2026). Rules that are easy to undo:

- **Stamped once, at the loader.** Every paged trip load of both wizards ends in `stampProtectedTrips(trips, await loadProtectedTripIndex(supabase, companyId))`, PR 1's reader; there is no second one. A trip carries `protectedOriginalDriverId` only when protected, and the key's **presence** is the mark (null means no known driver). `src/utils/historicalProtectedTrips.ts` holds the shared predicates (`isProtectedRide`, `blockHoldsProtectedTrip`, `withoutProtectedBlocks`, `assertPlanSparesProtectedTrips`, `protectedCellUnchanged`).
- **The clean engine.** `buildVehicleBlocksForHistoricalWorkingHours` cuts a chain where protected rides of two original drivers meet (`splitRidesByProtectedDriver`) and never merges two such pieces; a block holding one carries `protected`. `assignRegularDriversToVehicleBlocks` takes an optional fifth argument (`{ ownerDriverId }`, optional). A protected block whose original driver is a selected target is assigned to that driver before the greedy pass (`protectedTrip: true`), charged to their targets even past them, with an amber `overTarget` warning, never an error. Any other protected block goes to `protectedCarried` under its original driver (role `protected_original`), neither assigned nor surplus, with a `notSelected` or `noOriginalDriver` warning. Each warning is German text beside a `messageKey` under `engine.hwh.protected.*`.
- **The wizard's own movers skip it.** The three Inhaber steps take `withoutProtectedBlocks`, the free-window search counts a carried block as busy time for its driver and vehicle, steps 3 and 4 count the owner's own carried blocks as the Inhaber's occupancy (`ownerProtectedBlocks`, a **required** argument of `runInhaberNonConflictStep` and `runInhaberLongestConflictStep`, so a call that forgets it does not compile), and `autoSelectionResult`, `handleApplyPlan`, `driverNoteAlternatives` and both note loops skip a protected trip id. A protected trip inside its own driver's note exclusion window stays, is listed amber (`protectedInExclusionWindow`) and does not block the export.
- **An export refuses rather than change one.** `assertPlanSparesProtectedTrips` throws `ProtectedTripPlanError` when `shiftMap` or `noteReassignments` names a protected trip, in the live export and in `reExportFahrtenbuchFromSavedPlan`: no file, and a German message naming the way out. The XLSX writer keeps a protected row's cells as read and counts any that changed; a count above zero refuses the file (`hwh.protected.exportRefused`).
- **The unused engines are gone** (PR #463, 07.12.2026): a row-level engine, a final XLSX builder, a Stundennachweis preview and four clean-engine functions the wizard imported and never called. The live export's guards are the bullet above.
- **Brutto.** The owner repair treats a day block holding a protected trip as immovable, and both export maps return a protected trip as stored (`if (isProtectedRide(trip)) return trip;`). The writer's Fahrername is `assigned_driver_name` (`tripDriverName`); PR 1 links only a trip whose assigned driver id is the original one (both names compared when neither has an id) and freezes both columns. The over-target gate is not relaxed: a driver a protected day keeps over target stays blocked, with an amber `engine.brutto.protected.overTarget`.
- **The screens.** The Arbeitsstunden wizard draws PR 1's "Geschützt" badge on a protected block in every block list, calendar and block dialog, a count in each summary, and the warnings above as amber Originaldaten-Warnungen, never export blockers. The Brutto wizard carries the same badge with the driver's protected-trip count, the result step an amber list of the days kept, and the documents step's check a count of protected rows. A month without a protected trip draws exactly what it drew before, in both.
- Tests: a `*.protected*.test.ts` beside each module, the two wizards rendered on scripted data. Both live export call sites are tested where they run (`HistoricalWorkingHoursWizard.protected.export.render.test.ts`). The golden masters are untouched.
