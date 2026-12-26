import { describe, expect, it, vi } from 'vitest';

const stopsNow = vi.hoisted(() => ({ value: new Map<string, Map<string, { startMs: number; endMs: number; noteId: string; carId: string | null }[]>>() }));
vi.mock('./simulationConstraints', async importOriginal => {
  const real = await importOriginal<typeof import('./simulationConstraints')>();
  return { ...real, noteStops: () => stopsNow.value };
});

import { generateFullMonth, validateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noRealTrips } from './realTrips';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * 26.12.2026, notes in the simulated book, engine half. The stops come from a mocked `noteStops`
 * (A-plan owns the real one), so this file measures only what the engine does around a stop.
 * Invented data throughout.
 *
 * Mutation controls, each run by hand against the one source file named and seen to fail here:
 * - generator.ts, `runShift`: `ahead` forced to undefined (no segment ends at a stop): "no ride and no empty drive runs inside a stop".
 * - fullMonth.ts, `stopSlots` returning []: "the duty holds the stop with a ride before and after" (the duty is no longer drawn to hold it).
 * - fullMonth.ts, `stopOverlaps` returning []: "the read-back names a ride that runs into a stop".
 * - fullMonth.ts, `pulledEnd` ignored (latestEnd = baseLatestEnd): "the evening before a stop ends early enough".
 */
const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const CAR1 = '11111111-1111-4111-8111-111111111111';
const VEHICLES = [{ id: CAR1, plate: 'XX-ST1', type: 'Mietwagen' }];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRIVERS = [{ id: ID_A, name: 'Fahrer Alpha', planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] }];
const DAYS = ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-14', '2026-09-15', '2026-09-16'];
/** September 2026 is summer time: Berlin is UTC+2. */
const at = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+02:00`);

function stopsFor(days: string[], from: string, to: string) {
  return new Map([[ID_A, new Map(days.map((d, i) => [d, [{ startMs: at(d, from), endMs: at(d, to), noteId: `n-${i}`, carId: null }]]))]]);
}
function run(stops: ReturnType<typeof stopsFor> = new Map(), notes = new Map()): FullMonthResult {
  stopsNow.value = stops;
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: notes,
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(),
  } as FullMonthInput);
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}
const ridesOf = (r: FullMonthResult, day: string) => {
  const ids = new Set(r.month.shifts.filter(s => s.driver.id === ID_A && s.operatingDay === day).map(s => s.id));
  return r.month.rides.filter(x => ids.has(x.shiftId) && x.status === 'completed' && x.startMs !== null && x.endMs !== null);
};

describe('a must-include stop inside the duty', () => {
  const stops = stopsFor(DAYS, '13:40', '13:50');
  const month = run(stops);

  it('the duty holds the stop with a ride before and after it', () => {
    let held = 0;
    for (const day of DAYS) {
      const [s, e] = [at(day, '13:40'), at(day, '13:50')];
      const rides = ridesOf(month, day);
      const before = rides.some(x => (x.endMs as number) <= s);
      const after = rides.some(x => (x.startMs as number) >= e);
      if (before && after) held++;
    }
    expect(held).toBeGreaterThanOrEqual(5);
  });

  it('no ride and no empty drive runs inside a stop, and the car waits it out', () => {
    for (const day of DAYS) {
      const [s, e] = [at(day, '13:40'), at(day, '13:50')];
      for (const x of ridesOf(month, day)) {
        const from = Math.min(x.orderTransmittedMs, x.startMs as number);
        expect(from < e && (x.endMs as number) > s).toBe(false);
      }
    }
  });

  it('the read-back names a ride that runs into a stop', () => {
    const ride = ridesOf(month, DAYS[0])[0];
    const inside = new Map([[ID_A, new Map([[DAYS[0], [{ startMs: (ride.startMs as number) + 60_000, endMs: (ride.endMs as number) - 60_000, noteId: 'n-x', carId: null }]]])]]);
    const settings = month.provenance.settings;
    const hit = validateFullMonth(month.month, month.period, new Map(), settings, VEHICLES, inside);
    expect(hit.some(m => m.includes('overlaps the stop of note n-x'))).toBe(true);
    expect(validateFullMonth(month.month, month.period, new Map(), settings, VEHICLES).some(m => m.includes('overlaps the stop'))).toBe(false);
  });
});

describe('the evening before a required instant', () => {
  it('ends early enough that the rest leaves the note its time', () => {
    const rest = 11 * 3_600_000;
    const pairs = [[0, 1], [1, 2], [2, 3], [3, 4], [5, 6], [6, 7]];
    const days = pairs.map(([, n]) => DAYS[n]);
    const next = stopsFor(days, '08:00', '08:10');
    const notes = new Map([[ID_A, days.map((d, i) => ({ id: `n-${i}`, driver_id: ID_A, note_type: 'kontrolle', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
      is_full_day: false, start_date: d, end_date: d, note_date: null, start_time: '08:00', end_time: '08:10', car_id: null }))]]);
    const month = run(next, notes as never);
    for (const [eve] of pairs) {
      const shifts = month.month.shifts.filter(s => s.driver.id === ID_A && s.operatingDay === DAYS[eve]);
      for (const s of shifts) expect(s.plannedEndMs ?? s.endMs).toBeLessThanOrEqual(at(DAYS[eve + 1], '08:00') - 30 * 60_000 - rest);
    }
    expect(month.month.shifts.filter(s => s.driver.id === ID_A && pairs.some(([e]) => DAYS[e] === s.operatingDay)).length).toBeGreaterThan(3);
  });
});
