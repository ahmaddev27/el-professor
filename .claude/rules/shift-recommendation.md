---
paths:
  - "src/utils/shiftRecommendation/**"
  - "src/utils/{shiftRecommendation,vehicleDayPlan}*.ts"
  - "src/components/shiftRecommendation/**"
  - "src/pages/{ShiftRecommendationPage,MonthlyPlanEntryPage}.tsx"
  - "tests/rls/vehicle-day*.sql"
  - "supabase/migrations/*vehicle_day_plans*.sql"
---

# The shift recommendation

### `/monatsplan` opens on a choice: the standard plan, or a shift recommendation

`MonthlyPlanEntryPage` reads `?art=`: absent shows two cards, `standard` renders `MonthlyPlanPage` **untouched** (its engine is `utils/monthlyPlan/`), and `schichten` renders `ShiftRecommendationPage`. The choice lives in the address so a reload keeps it (and so the e2e specs open `/monatsplan?art=standard`). Leaving the standard plan asks first (its plan lives in memory until confirmed).

**The shift recommendation (`utils/shiftRecommendation/`) recommends when each vehicle should be on the road, and produces no rides.** It reads the imported months, learns revenue per vehicle-hour per weekday and slot, and proposes shifts (vehicle, operating day, from–to) with an expected figure labelled as an estimate. It writes nothing and assigns no driver. The owner's brief of 08.10.2026 asked for a planner that *generated* rides calibrated to a target revenue, and that part was declined: a Mietwagen cannot know next month's rides. **Never extend this module towards a ride, an address, a fare or a tip**; `boundary.test.ts` reads its source and fails on a database name or an import outside its allow-list, and `recommend.test.ts` pins the exact keys of a shift.

Rules that are easy to undo:
- **An operating day starts at `operatingDayStartHour` (04:00)**, so a Friday shift from 01:00 to 04:00 is Friday's. The screen shows the operating day with its weekday and marks a time on the next calendar day `(+1)`.
- **Slots are cut in UTC and named in local time.** Berlin is a whole number of hours off UTC and every slot length divides an hour, so the boundaries agree on the DST nights too.
- **A slot already holding as many planned vehicles as the history ever had out at once is a wall**, not merely a slot that earns nothing.
- **A ride of no length or of more than twelve hours (`MAX_RIDE_MINUTES`) teaches nothing**.
- **A shift is at most six hours** (`MAX_SHIFT_MINUTES_LIMIT`), because longer work needs a break inside it (§4 ArbZG) that this planner does not place. The default is 3:00–4:45.
- **Type 2 plans towards a revenue target (14.10.2026), reached by searching the threshold, never by bending a figure.** `planForTarget` (`utils/shiftRecommendation/target.ts`) binary-searches whole cents per hour for the smallest threshold whose plan does not exceed the target; the plan it returns is byte-identical to `recommendShifts` at that threshold. Revenue moves in steps, so the plan under the target can be far from it, even empty; the search keeps the next plan up (`alternative`), the screen shows both with their distance and lets the operator pick (`swapToAlternative`), and an empty plan is never labelled "close". A target the maximum plan cannot reach is `unreachable`, says by how many euros, and names the bound: `history_ceiling`, `fleet_size` or `shift_rules` (the last with what each shift rule costs when relaxed alone; the 360-minute ceiling is never widened). The reference-period panel is `utils/shiftRecommendationReference.ts`, computed **outside** the module (it must not take cash, online or tip columns).
- **The threshold has no product default**; the screen proposes the history's own average rate.
- **A plan can be kept, and the module that keeps it is not this one.** `vehicle_day_plans` / `vehicle_day_shifts` (`20261022140000`) hold a month's shifts, written by `vehicle_day_plan_save` / `vehicle_day_plan_confirm` through `src/utils/vehicleDayPlanPersistence.ts`, page `documents`. Three structural rules the kit pins: **the operating day's start hour, the slot length and the algorithm version are NOT NULL columns with no default** and the shift guard recomputes each shift's wall-clock moments from the stored hour; **no column, payload key or value names a driver, a ride, an address or a fare** (`summary` is a closed object of fourteen numeric keys via `app_private.vehicle_day_plan_summary_problem`; every shift field arrives as its stored JSON type via `jsonb_to_recordset`; `algorithm_version` is a token by a CHECK; `vehicle` is the one free-text field); and **the moments are `timestamp` without time zone** (a wall time the clocks skip or repeat is not an instant to guess). `tests/rls/vehicle-day-plans.sql` pins the exact column list and carries fourteen mutation controls. Two review-found rules invisible to a one-session kit: **confirmation checks overlap in one pass over the shifts, never by joining the table with itself** (12,400 shifts did not finish inside the API roles' 8 s statement timeout), and **the shift guard reads its plan `FOR KEY SHARE`**; `tests/rls/vehicle-day-two-sessions.sql` runs those orders with two dblink sessions. The kit's probe reports a missing GRANT as `privilege table <name>`, read out of PostgreSQL's message not the hint. The freeze guards stand aside once the company row is gone. No screen calls the client yet.
