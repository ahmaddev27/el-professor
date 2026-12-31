import { describe, expect, it, vi } from 'vitest';

const stopsNow = vi.hoisted(() => ({ value: null as null | Map<string, Map<string, { startMs: number; endMs: number; noteId: string; carId: string | null }[]>> }));
vi.mock('./simulationConstraints', async importOriginal => {
  const real = await importOriginal<typeof import('./simulationConstraints')>();
  return { ...real, noteStops: (...args: Parameters<typeof real.noteStops>) => stopsNow.value ?? real.noteStops(...args) };
});

import { generateFullMonth, validateFullMonth, type FullMonthInput } from './fullMonth';
import { noRealTrips, readRealTrips, type RealTripRow } from './realTrips';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * Review of 26.12.2026 (engine, round 2), points 1, 2 and 5. Invented data throughout.
 *
 * Mutation controls, each run against the one source file named and seen to fail here:
 * - generator.ts, `runShift`: `hourMs` left off the stop-crossing `standing` copies (the hour of an empty drive
 *   after a stop becomes the stop's end): "stops that end in another traffic hour" (the month is refused).
 * - fullMonth.ts, the `stops:` filter by car restored (`x.carId === null || x.carId === binding?.carId`):
 *   "two must-include notes with different cars on one day keep the stop".
 * - fullMonth.ts, `hasRealTripsOn` returning false: "a day holding real rides is no failure".
 */
const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const CAR1 = '11111111-1111-4111-8111-111111111111';
const CAR2 = '22222222-2222-4222-8222-222222222222';
const VEHICLES = [{ id: CAR1, plate: 'XX-E21', type: 'Mietwagen' }, { id: CAR2, plate: 'XX-E22', type: 'Mietwagen' }];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRIVERS = [{ id: ID_A, name: 'Fahrer Alpha', planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] }];
const DAYS = ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-14', '2026-09-15', '2026-09-16'];
const at = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+02:00`);
const stop = (day: string, from: string, to: string, id: string, carId: string | null = null) => ({ startMs: at(day, from), endMs: at(day, to), noteId: id, carId });

function input(over: Partial<FullMonthInput> & { seed: number }): FullMonthInput {
  return { year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: new Map(), shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...over } as FullMonthInput;
}

describe('point 1: a stop that ends in another traffic hour', () => {
  // 10, 45 and 119 minutes; each ends in a later clock hour than it began or than the ride before it ended.
  const SPECS: [string, string][] = [['10:50', '11:00'], ['13:30', '14:15'], ['15:00', '16:59'], ['18:40', '19:25']];
  const SEEDS = Array.from({ length: 16 }, (_, i) => 100 + i);
  const stopsForDays = () => new Map([[ID_A, new Map(DAYS.slice(0, 4).map((d, i) => [d, [stop(d, SPECS[i][0], SPECS[i][1], `n-${i}`)]]))]]);

  for (const returnToBase of [false, true]) {
    it(`no month is refused for a violation, returnToBase ${returnToBase}`, () => {
      stopsNow.value = stopsForDays();
      const refused: string[] = [];
      for (const seed of SEEDS) {
        const out = generateFullMonth(input({ seed, returnToBase }));
        if (!out.ok) refused.push(`${seed}: ${JSON.stringify(out.failure).slice(0, 200)}`);
        else expect(validateFullMonth(out.result.month, out.result.period, new Map(), out.result.provenance.settings, VEHICLES, stopsNow.value!)).toEqual([]);
      }
      stopsNow.value = null;
      expect(refused).toEqual([]);
    }, 240_000);
  }
});

describe('point 1b: a stop after which the drive is faster (rush hour into normal, normal into night)', () => {
  // geo.ts bands: 7-9 and 16-19 at 21 km/h, 22-5 at 36, else 28. A ride ending in rush hour and a stop ending after it
  // leave a drive that the read-back prices at the ride's hour; a generator pricing it at the stop's end is too fast.
  const SPECS: [string, string][] = [['08:25', '09:20'], ['18:30', '19:20'], ['21:40', '22:20']];
  const SEEDS = Array.from({ length: 12 }, (_, i) => 200 + i);
  it('no month is refused for a violation', () => {
    const stops = new Map([[ID_A, new Map(DAYS.map(d => [d, SPECS.map((x, i) => stop(d, x[0], x[1], `n-${d}-${i}`))]))]]);
    stopsNow.value = stops;
    const refused: string[] = [];
    for (const seed of SEEDS) {
      const out = generateFullMonth(input({ seed }));
      if (!out.ok) refused.push(`${seed}: ${JSON.stringify(out.failure).slice(0, 160)}`);
    }
    stopsNow.value = null;
    expect(refused).toEqual([]);
  }, 480_000);
});

describe('point 2: two must-include notes, two cars, one day', () => {
  it('the stop stays the driver\'s whichever car the notes name', () => {
    const day = DAYS[1];
    const note = (id: string, car: string, from: string, to: string) => ({ id, driver_id: ID_A, note_type: 'kontrolle', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
      is_full_day: false, start_date: day, end_date: day, note_date: null, start_time: from, end_time: to, car_id: car });
    const notes = new Map([[ID_A, [note('n-1', CAR1, '10:00', '10:30'), note('n-2', CAR2, '15:00', '15:30')]]]);
    stopsNow.value = null;
    for (const seed of [11, 12, 13, 14]) {
      const out = generateFullMonth(input({ seed, driverNotesMap: notes as never }));
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      const ids = new Set(out.result.month.shifts.filter(s => s.driver.id === ID_A && s.operatingDay === day).map(s => s.id));
      for (const r of out.result.month.rides.filter(x => ids.has(x.shiftId) && x.startMs !== null)) {
        for (const [a, b] of [['10:00', '10:30'], ['15:00', '15:30']]) {
          const from = Math.min(r.orderTransmittedMs, r.startMs as number);
          expect(from < at(day, b) && (r.endMs as number) > at(day, a)).toBe(false);
        }
      }
    }
  }, 240_000);
});

const mustNote = (id: string, day: string, from: string, to: string, extra: Record<string, unknown> = {}) => ({
  id, driver_id: ID_A, note_type: 'kontrolle', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
  is_full_day: false, start_date: day, end_date: day, note_date: null, start_time: from, end_time: to, ...extra,
});
const OVER = (day: string) => `${day}`;
void OVER;
const shiftsOf = (r: { month: { shifts: readonly { driver: { id?: unknown }; operatingDay: string; startMs: number; plannedEndMs?: number; endMs: number }[] } }, day: string) =>
  r.month.shifts.filter(s => s.driver.id === ID_A && s.operatingDay === day);

describe('point 2b: the stops of two different cars are both kept clear', () => {
  it('a stop that names a car the day is not bound to is still the driver\'s', () => {
    const day = DAYS[1];
    stopsNow.value = new Map([[ID_A, new Map([[day, [stop(day, '10:00', '10:30', 'n-1', CAR1), stop(day, '15:00', '15:30', 'n-2', CAR2)]]])]]);
    for (const seed of [11, 12, 13]) {
      const out = generateFullMonth(input({ seed }));
      expect(out.ok, `seed ${seed}`).toBe(true);
      if (!out.ok) continue;
      // Held, not only kept clear: a shift of the day covers each stop (a duty is placed to hold what it must).
      const mine = out.result.month.shifts.filter(x => x.driver.id === ID_A && x.operatingDay === day);
      for (const [a, b] of [['10:00', '10:30'], ['15:00', '15:30']]) {
        expect(mine.some(x => x.startMs <= at(day, a) && at(day, b) <= (x.plannedEndMs ?? x.endMs)), `seed ${seed} ${a}`).toBe(true);
      }
    }
    stopsNow.value = null;
  }, 240_000);
});

describe('point 5: a day holding real rides is no failure of the bound car or the time', () => {
  const trip: RealTripRow = {
    id: 'trip-e2', import_id: 'import-invented', trip_date: '2026-09-08', start_at: '2026-09-08T02:41:00Z', end_at: '2026-09-08T03:01:00Z',
    start_time: '04:41', end_time: '05:01', original_driver_id: ID_A, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-E21',
    route_start: 'Teststrasse 1, 40210 Demostadt', route_end: 'Teststrasse 5, 40210 Demostadt', price_amount: '21.50', tip_amount: null,
    cash_amount: '21.50', online_amount: '0.00', action_amount: '0.00', is_canceled: false, trip_status: 'completed', declined_fee_cents: null,
    source_row_key: 'invented:e2', is_simulated: false, raw_data_json: {}, order_transmitted_at: '2026-09-08T02:35:00Z',
  } as RealTripRow;
  it('writes no "keine Schicht" row for a driver-day that holds real rides', () => {
    stopsNow.value = null;
    const realTrips = readRealTrips({ year: 2026, month: 9, rows: [trip], timeZone: 'Europe/Berlin', operatingDayStartHour: 4, drivers: [{ id: ID_A, name: 'Fahrer Alpha' }] });
    const bound = { ...mustNote('n-bound', '2026-09-08', '', '', { note_type: 'fahrzeug', is_full_day: true, start_time: null, end_time: null }), car_id: CAR2 };
    const timed = { ...mustNote('n-timed', '2026-09-08', '', '', { note_type: 'blitzer', start_time: null, end_time: null }), car_id: null, ride_start_at: '2026-09-08T14:00:00+02:00' };
    const out = generateFullMonth(input({ seed: 7, realTrips, driverNotesMap: new Map([[ID_A, [bound, timed]]]) as never }));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const rows = out.result.constraints.filter(c => c.subjectId === ID_A && /keine (simulierte )?Schicht/.test(c.reason ?? ''));
    expect(rows).toEqual([]);
  }, 120_000);
});

describe('point 12: a stop at the very first minute of the day window is chosen', () => {
  it('the duty opens with the control, and the read-back finds nothing', () => {
    stopsNow.value = null;
    // The first day of the month: no duty before it, so no rest rule keeps the window from opening at 04:00.
    const day = '2026-09-01';
    const notes = new Map([[ID_A, [mustNote('n-first', day, '04:00', '04:10')]]]);
    for (const seed of [21, 22, 23]) {
      const out = generateFullMonth(input({ seed, driverNotesMap: notes as never }));
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      expect(out.result.violations).toEqual([]);
      const first = Math.min(...shiftsOf(out.result, day).map(s => s.startMs));
      expect(first).toBeLessThanOrEqual(at(day, '04:00'));
    }
  }, 240_000);
});

describe('point 11: the evening before a required time never loses its duty through the pull', () => {
  it('the only car is out until 17:00 on the 15th, a control on the 16th at 05:00: the 15th still has its duty', () => {
    stopsNow.value = null;
    const out0 = new Date('2026-09-14T22:00:00Z').getTime();
    const out1 = at('2026-09-15', '17:00');
    const unavailability = [{ id: 'w', carId: CAR1, startMs: out0, endMs: out1, reason: 'Werkstatt', widened: false, unreadable: false }];
    const driver = { ...DRIVERS[0], planning_min_salary: 1300, planning_max_salary: 1400 };
    const notes = new Map([[ID_A, [mustNote('n-eve', '2026-09-16', '05:00', '05:10')]]]);
    for (const seed of [31, 32]) {
      const out = generateFullMonth(input({ seed, vehicles: [VEHICLES[0]], drivers: [driver], driverNotesMap: notes as never, vehicleUnavailability: unavailability as never }));
      expect(out.ok).toBe(true);
      if (!out.ok) continue;
      const plain = generateFullMonth(input({ seed, vehicles: [VEHICLES[0]], drivers: [driver], vehicleUnavailability: unavailability as never }));
      const planned = plain.ok && shiftsOf(plain.result, '2026-09-15').length > 0;
      expect(planned).toBe(true);
      expect(shiftsOf(out.result, '2026-09-15').length).toBeGreaterThan(0);
    }
  }, 240_000);
});


/**
 * Point 16 (review of 26.12.2026, part 4): whatever a stop touches is kept free on every operating day; only the day on
 * which it begins has to hold it. Control: `stopsTouching` returning only the stops filed under the day (the next day's
 * keep-clear list loses the stop that reaches over 04:00): "03:00 to 06:00" finds rides inside or violations.
 */
describe('point 16: a stop that reaches over 04:00 is kept free on the next operating day', () => {
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
  const checked = (spans: [string, string], days: string[], seed: number, extra: Partial<FullMonthInput> = {}, more: unknown[] = []) => {
    const notes = days.map((d, k) => mustNote(`n16-${k}`, d, spans[0], spans[1]));
    // Short, daily duties with no weekday closed: a duty is likely to want the early hours the stop reaches into.
    const LOOSE = [{ ...DRIVERS[0], planning_min_salary: 900, planning_max_salary: 1200, allowed_weekdays: undefined }];
    const out = generateFullMonth(input({ seed, drivers: LOOSE, driverNotesMap: new Map([[ID_A, [...notes, ...more]]]) as never, ...extra }));
    expect(out.ok, `${spans} seed ${seed}`).toBe(true);
    if (!out.ok) return;
    expect(out.result.violations).toEqual([]);
    for (const [k, d] of days.entries()) {
      const from = at(d, spans[0]);
      const to = at(d, spans[1]) > from ? at(d, spans[1]) : at(d, spans[1]) + 864e5;
      const inside = out.result.month.rides.filter(q => q.driver.id === ID_A && q.startMs !== null && Math.min(q.orderTransmittedMs, q.startMs) < to && (q.endMs as number) > from);
      expect(inside.length, `${spans} ${notes[k].id} seed ${seed}`).toBe(0);
    }
    return out.result;
  };
  const CASES: [string, string][] = [['03:00', '06:00'], ['02:00', '08:00'], ['03:30', '04:30'], ['22:00', '09:00'], ['00:05', '23:55']];
  for (const spans of CASES) {
    it(`${spans[0]} to ${spans[1]}: no violation, no ride inside, 8 seeds`, () => {
      stopsNow.value = null;
      for (const seed of SEEDS) checked(spans, ['2026-09-08', '2026-09-10', '2026-09-15', '2026-09-17', '2026-09-22', '2026-09-24'], seed);
    }, 480_000);
  }
  it('22:00 to 09:00 on the day before a range that starts mid-month, and a second note at midday of the next day is still held', () => {
    stopsNow.value = null;
    const midday = mustNote('n16-mid', '2026-09-15', '12:00', '12:20');
    for (const seed of SEEDS) {
      const r = checked(['22:00', '09:00'], ['2026-09-14'], seed, { range: { from: '2026-09-15', to: '2026-09-25' } }, [midday]);
      if (!r) continue;
      const held = r.month.shifts.filter(s => s.driver.id === ID_A && s.operatingDay === '2026-09-15');
      expect(held.some(s => s.startMs <= at('2026-09-15', '12:00') && at('2026-09-15', '12:20') <= (s.plannedEndMs ?? s.endMs))).toBe(true);
    }
  }, 240_000);
});

/**
 * Point 18 (review of 26.12.2026, part 5): a long stop of a range note that begins on this day is cut out of the
 * day's window, as a long stop of a one-day note is. Control: `reaching` back to the stops of other days only
 * (driverMonthPlan.ts): the duty holds the four hours of the control inside it.
 */
describe('point 18: a long stop of a range note is cut out of the window', () => {
  it('three days, a control 12:00 to 16:00: every part of a duty lies before or after it, 8 seeds', () => {
    stopsNow.value = null;
    const days = ['2026-09-08', '2026-09-09', '2026-09-10'];
    const range = mustNote('n18', days[0], '12:00', '16:00', { end_date: days[2] });
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const out = generateFullMonth(input({ seed, driverNotesMap: new Map([[ID_A, [range]]]) as never }));
      expect(out.ok, `seed ${seed}`).toBe(true);
      if (!out.ok) continue;
      expect(out.result.violations).toEqual([]);
      for (const d of days) {
        const from = at(d, '12:00');
        const to = at(d, '16:00');
        const across = shiftsOf(out.result, d).filter(s => s.startMs < to && (s.plannedEndMs ?? s.endMs) > from);
        expect(across.map(s => `${d} ${new Date(s.startMs).toISOString()}`), `seed ${seed}`).toEqual([]);
        const inside = out.result.month.rides.filter(q => q.driver.id === ID_A && q.startMs !== null && Math.min(q.orderTransmittedMs, q.startMs) < to && (q.endMs as number) > from);
        expect(inside.length, `${d} seed ${seed}`).toBe(0);
      }
    }
  }, 240_000);
});
