import { describe, expect, it, vi } from 'vitest';

const stopsNow = vi.hoisted(() => ({ value: null as null | Map<string, Map<string, { startMs: number; endMs: number; noteId: string; carId: string | null }[]>> }));
vi.mock('./simulationConstraints', async importOriginal => {
  const real = await importOriginal<typeof import('./simulationConstraints')>();
  return { ...real, noteStops: (...args: Parameters<typeof real.noteStops>) => stopsNow.value ?? real.noteStops(...args) };
});

import { generateFullMonth, type FullMonthInput } from './fullMonth';
import { noRealTrips } from './realTrips';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * Follow-up to #598, point 3. Invented data throughout.
 *
 * A must-include stop of a note over several days: the first chosen day of its days that holds a short stop of its
 * own inside its window gets a duty long enough for the stop (stop + 60 minutes), as a one-day note's day does. Before,
 * that day came out with about 60 minutes and the note read "partly / time_not_met" although its time lay inside the
 * window. The comparison run is the same seed with the note's stops taken away (`noteStops` answering nothing): a
 * short stop beginning on its own day shapes no window, so only the raise can tell the two plans apart.
 *
 * Mutation controls, each run against driverMonthPlan.ts and seen to fail here:
 * - the range branch of `raiseStopDays` skipped (`continue` for every row): "a control 15:00 to 16:00 over three days
 *   is simulated on the 16th" fails with `partly / time_not_met`.
 * - the window condition dropped from `shortStopsInWindow` in `planDriverMonth`: "a stop outside the work window"
 *   fails (the 16th is raised although the stop lies outside its window).
 * - `out[d.i] -= take` dropped in `raiseStopDays` (the raise taken from nowhere): "the month total stays" fails.
 */
const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const CAR = '33333333-3333-4333-8333-333333333333';
const VEHICLES = [{ id: CAR, plate: 'XX-R31', type: 'Mietwagen' }];
const ID_R = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SEEDS = [4711, 4712, 4713];
const RANGE = ['2026-09-14', '2026-09-15', '2026-09-16'];
const driver = (over: Record<string, unknown> = {}) => ({
  id: ID_R, name: 'Fahrer Bravo', planning_min_salary: 100, planning_max_salary: 150, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5], ...over,
});
const at = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+02:00`);
const rangeNote = (from: string, to: string) => ({
  id: 'n-range', driver_id: ID_R, note_type: 'kontrolle', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
  is_full_day: false, start_date: RANGE[0], end_date: RANGE[2], note_date: null, start_time: from, end_time: to,
});

function run(seed: number, d: unknown, from: string, to: string, withoutStops = false) {
  stopsNow.value = withoutStops ? new Map() : null;
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: [d], shiftsPerVehicleDay: 3, realTrips: noRealTrips(),
    driverNotesMap: new Map([[ID_R, [rangeNote(from, to)]]]), seed,
  } as unknown as FullMonthInput);
  stopsNow.value = null;
  if (!out.ok) throw new Error(`seed ${seed}: ${JSON.stringify(out.failure).slice(0, 200)}`);
  return out.result;
}
const minutesByDay = (r: ReturnType<typeof run>) => Object.fromEntries(r.driverPlans[0].days.map(x => [x.date, x.plannedMinutes]));

describe('follow-up point 3: a range note\'s short stop gets a duty that holds it', () => {
  it('a control 15:00 to 16:00 over three days is simulated on the 16th, seeds 4711 to 4713', () => {
    for (const seed of SEEDS) {
      const r = run(seed, driver(), '15:00', '16:00');
      const o = r.noteObligations.find(x => x.noteId === 'n-range')!;
      expect({ seed, outcome: o.outcome, cause: o.cause }).toEqual({ seed, outcome: 'simulated', cause: null });
      const day = RANGE.find(d => o.duty!.startMs <= at(d, '15:00') && o.duty!.endMs >= at(d, '16:00'));
      expect({ seed, day }).toEqual({ seed, day: '2026-09-16' });
    }
  }, 240_000);

  it('the month total stays to the minute, and only the stop\'s day and its donors move', () => {
    for (const seed of SEEDS) {
      const raised = run(seed, driver(), '15:00', '16:00');
      const plain = run(seed, driver(), '15:00', '16:00', true);
      expect({ seed, total: raised.driverPlans[0].plannedMinutes }).toEqual({ seed, total: plain.driverPlans[0].plannedMinutes });
      expect(minutesByDay(raised)['2026-09-16']).toBeGreaterThan(minutesByDay(plain)['2026-09-16']);
    }
  }, 240_000);

  it('a stop outside the work window raises no day and stays partly / time_not_met', () => {
    for (const seed of SEEDS) {
      const d = driver({ work_window_start: '06:00', work_window_end: '12:00' });
      const r = run(seed, d, '15:00', '16:00');
      const o = r.noteObligations.find(x => x.noteId === 'n-range')!;
      expect({ seed, outcome: o.outcome, cause: o.cause }).toEqual({ seed, outcome: 'partly', cause: 'time_not_met' });
      expect({ seed, days: minutesByDay(r) }).toEqual({ seed, days: minutesByDay(run(seed, d, '15:00', '16:00', true)) });
    }
  }, 240_000);
});
