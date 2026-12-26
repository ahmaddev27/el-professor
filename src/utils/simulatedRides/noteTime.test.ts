import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noteTimeAnchors, type BindingNote } from './simulationConstraints';
import { noRealTrips } from './realTrips';
import { resolveSettings } from './tenantSettings';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * 18.12.2026, owner ("the notes time must be noted too"): a time a driver's note names is a minute a
 * simulated ride runs over. The duty is placed so it holds the time, and the shift steers its orders so a
 * completed ride runs at it; a time no ride runs over is reported on sheet H, and no ride is made up for it.
 * Kontrolle, Unfall and Panne keep the 14.12 rule: a timed one blocks the driver, it is no anchor.
 * Invented data throughout.
 *
 * Mutation controls, each run by hand against the source and seen to fail here:
 * - `anchoredSlots` answering [] (the duty drawn as before): "the duty moves to hold a note's time" fails.
 * - `rideAtMs` not passed to the part (the duty holds the time, the orders are not steered): the same test fails
 *   on most of the days.
 * - the `rideRunsAt` read-back skipped (every anchor counted as met): "a time no duty can hold" finds no row.
 * - `blocksInSimulation` dropped from `noteTimeAnchors`: "a timed Kontrolle is a block" reads an anchor.
 */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const CAR1 = '11111111-1111-4111-8111-111111111111';
const CAR2 = '22222222-2222-4222-8222-222222222222';
const VEHICLES = [
  { id: CAR1, plate: 'XX-TB1', type: 'Mietwagen' },
  { id: CAR2, plate: 'XX-TB2', type: 'Mietwagen' },
];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FULL_TIME = { planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const DRIVERS = [{ id: ID_A, name: 'Fahrer Alpha', ...FULL_TIME }, { id: ID_B, name: 'Fahrer Beta', ...FULL_TIME }];
const SETTINGS = (() => { const r = resolveSettings(undefined); if (!r.ok) throw new Error('settings'); return r.settings; })();
const PERIOD = { firstDay: '2026-09-01', lastDay: '2026-09-30' };

let seq = 0;
/** A Blitzer at one minute of one day: `must_include_in_plan`, no car unless given. */
function blitzer(day: string, berlinClock: string, over: Partial<BindingNote> = {}): BindingNote {
  seq += 1;
  return {
    id: `nt-${seq}`, driver_id: ID_A, note_type: 'blitzer', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
    is_full_day: false, start_date: day, end_date: day, note_date: null, start_time: null, end_time: null,
    car_id: null, ride_start_at: berlin(day, berlinClock), ...over,
  };
}
/** September 2026 is summer time: Berlin is UTC+2. */
const berlin = (day: string, clock: string) => new Date(`${day}T${clock}:00+02:00`).toISOString();
const notesOf = (...list: BindingNote[]) => new Map([[ID_A, list]]);
const anchorsOf = (...list: BindingNote[]) => noteTimeAnchors(notesOf(...list), VEHICLES, PERIOD, SETTINGS);

function run(notes: Map<string, BindingNote[]> = new Map(), over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: notes,
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...over,
  });
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}
const rowsOf = (r: FullMonthResult, event: string) => r.constraints.filter(c => c.event === event);
const runsAt = (r: FullMonthResult, driver: string, atIso: string) => {
  const at = Date.parse(atIso);
  return r.month.rides.filter(x => x.driver.id === driver && x.status === 'completed' && x.startMs !== null && x.endMs !== null
    && x.startMs <= at && at <= x.endMs);
};
const shiftsOn = (r: FullMonthResult, driver: string, day: string) => r.month.shifts.filter(s => s.driver.id === driver && s.operatingDay === day);
const WEEKDAYS = ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-14', '2026-09-15', '2026-09-16'];

describe('reading the times notes name', () => {
  it('a Blitzer on one day gives the minute it names, on no car or on the run car it names', () => {
    const carless = blitzer('2026-09-08', '14:20');
    const onCar = blitzer('2026-09-09', '09:05', { car_id: CAR2 });
    const got = anchorsOf(carless, onCar).get(ID_A)!;
    expect(got.get('2026-09-08')).toEqual([{ at: Date.parse(berlin('2026-09-08', '14:20')), noteId: carless.id, carId: null, plate: null }]);
    expect(got.get('2026-09-09')).toEqual([{ at: Date.parse(berlin('2026-09-09', '09:05')), noteId: onCar.id, carId: CAR2, plate: 'XX-TB2' }]);
  });
  it('names nothing for a range, an exclusion, a rejected note, a car outside the run or a note with no time', () => {
    expect(anchorsOf(blitzer('2026-09-08', '14:20', { end_date: '2026-09-09' })).size).toBe(0);
    expect(anchorsOf(blitzer('2026-09-08', '14:20', { note_planning_behavior: 'exclude_from_plan' })).size).toBe(0);
    expect(anchorsOf(blitzer('2026-09-08', '14:20', { verification_status: 'rejected' } as Partial<BindingNote>)).size).toBe(0);
    expect(anchorsOf(blitzer('2026-09-08', '14:20', { car_id: '99999999-9999-4999-8999-999999999999' })).size).toBe(0);
    expect(anchorsOf(blitzer('2026-09-08', '14:20', { is_full_day: true, ride_start_at: null })).size).toBe(0);
  });
  it('a timed Kontrolle is a block (14.12.2026), not a time a ride runs over', () => {
    const k = blitzer('2026-09-08', '14:20', { note_type: 'kontrolle', start_time: '14:00', end_time: '14:40' });
    expect(anchorsOf(k).size).toBe(0);
  });
  it('a time after midnight belongs to the operating day before it (the 04:00 cut)', () => {
    const late = blitzer('2026-09-09', '01:30');
    expect([...anchorsOf(late).get(ID_A)!.keys()]).toEqual(['2026-09-08']);
  });
});

describe('placing a duty around a note\'s time', () => {
  it('the duty moves to hold a note\'s time, and a ride runs at that minute', () => {
    const free = run();
    let moved = 0;
    for (const day of WEEKDAYS) {
      const shifts = shiftsOn(free, ID_A, day);
      expect(shifts.length).toBeGreaterThan(0);
      // An hour after the free duty's planned end: the duty as drawn without the note cannot hold it.
      // Since 4.16.0 a duty can run its full 480 minutes and sit at the end of the work window (measured: 19:00-03:30), so
      // end + 1 h may fall past the 04:00 cut and name the NEXT operating day, or past the window the duty cannot leave
      // (a note at 03:59 is then correctly reported on sheet H, nothing invented). The hour is taken on the other side of
      // the duty then, before its start, where the window leaves room. Either way: a minute the free duty cannot hold.
      const freeStartMs = Math.min(...shifts.map(s => s.startMs));
      const freeEndMs = Math.max(...shifts.map(s => s.plannedEndMs ?? s.endMs));
      const dayCutMs = Date.parse(`${day}T04:00:00+02:00`) + 86_400_000;
      const lateMs = freeEndMs + 3_600_000 < dayCutMs - 3_600_000 ? freeEndMs + 3_600_000 : freeStartMs - 3_600_000;
      expect(lateMs > freeEndMs || lateMs < freeStartMs, day).toBe(true);
      const note = blitzer(day, '00:00', { ride_start_at: new Date(lateMs).toISOString() });
      const r = run(notesOf(note));
      const duty = shiftsOn(r, ID_A, day);
      if (Math.min(...duty.map(s => s.startMs)) <= lateMs && lateMs <= Math.max(...duty.map(s => s.plannedEndMs ?? s.endMs))) moved += 1;
      expect(runsAt(r, ID_A, note.ride_start_at as string), day).not.toHaveLength(0);
      expect(rowsOf(r, 'note_time_not_covered'), day).toEqual([]);
    }
    expect(moved).toBe(WEEKDAYS.length);
  });

  it('a time on a car the note names is run over on that car', () => {
    const free = run();
    for (const day of WEEKDAYS.slice(0, 4)) {
      const freeCar = shiftsOn(free, ID_A, day)[0].vehicle.plate;
      const other = freeCar === 'XX-TB1' ? CAR2 : CAR1;
      const note = blitzer(day, '19:40', { car_id: other });
      const r = run(notesOf(note));
      const rides = runsAt(r, ID_A, note.ride_start_at as string);
      expect(rides, day).not.toHaveLength(0);
      expect(rides[0].vehicle.plate, day).toBe(other === CAR1 ? 'XX-TB1' : 'XX-TB2');
      expect(rowsOf(r, 'vehicle_bound_time_outside_duty'), day).toEqual([]);
    }
  });

  it('a time no duty can hold is reported on sheet H with the duty, and nothing is invented for it', () => {
    // Twelve hours apart: no duty of at most 480 minutes holds both.
    const morning = blitzer('2026-09-08', '07:30');
    const evening = blitzer('2026-09-08', '19:30');
    const r = run(notesOf(morning, evening));
    const rows = rowsOf(r, 'note_time_not_covered');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ effect: 'human_review' });
    expect([morning.id, evening.id]).toContain(rows[0].noteId);
    expect(rows[0].reason).toContain('nichts erfunden');
    expect(rows[0].reason).toMatch(/Schicht \d\d:\d\d-\d\d:\d\d/);
    const missed = rows[0].noteId === morning.id ? morning : evening;
    expect(runsAt(r, ID_A, missed.ride_start_at as string)).toEqual([]);
  });

  it('a time on a day the driver has no duty is reported, and no duty is made up', () => {
    // A driver's sick note closes the day for good; a must-include note opens a closed weekday, never an absence.
    const day = '2026-09-14';
    const sick = blitzer(day, '12:00', { note_type: 'sick', note_planning_behavior: 'exclude_from_plan', is_full_day: true, ride_start_at: null });
    const timed = blitzer(day, '12:00');
    const r = run(notesOf(sick, timed));
    expect(shiftsOn(r, ID_A, day)).toEqual([]);
    const rows = rowsOf(r, 'note_time_not_covered');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ noteId: timed.id, effect: 'human_review' });
    expect(rows[0].reason).toContain('keine simulierte Schicht');
  });

  it('a one-day note on a closed weekday opens it, and its time is held (brief 26.12.2026)', () => {
    const saturday = blitzer('2026-09-05', '12:00');
    const r = run(notesOf(saturday));
    expect(shiftsOn(r, ID_A, '2026-09-05').length).toBeGreaterThan(0);
    expect(runsAt(r, ID_A, saturday.ride_start_at as string)).not.toHaveLength(0);
    expect(rowsOf(r, 'note_time_not_covered')).toEqual([]);
  });
});

describe('a month whose notes name no time is the month it was', () => {
  it('a neutral note with a time, and a note with no time, move no ride', () => {
    const plain = run();
    const neutral = run(notesOf(blitzer('2026-09-08', '14:20', { note_planning_behavior: 'neutral' })));
    const untimed = run(notesOf(blitzer('2026-09-08', '14:20', { is_full_day: true, ride_start_at: null })));
    expect(JSON.stringify(neutral.month.rides)).toBe(JSON.stringify(plain.month.rides));
    expect(JSON.stringify(untimed.month.rides)).toBe(JSON.stringify(plain.month.rides));
    expect(rowsOf(plain, 'note_time_not_covered')).toEqual([]);
  });
  it('another driver\'s days are untouched by the time on one driver\'s note', () => {
    const plain = run();
    const anchored = run(notesOf(blitzer('2026-09-30', '20:00')));
    // Read by the shift's operating day, never by a ride's clock: a cancelled ride has no start, and a
    // pre-booked order of the 30th is received on the 29th.
    const dayOf = (r: FullMonthResult) => new Map(r.month.shifts.map(s => [s.id, s.operatingDay] as const));
    const ridesWhere = (r: FullMonthResult, keep: (day: string, driver: string) => boolean) => {
      const days = dayOf(r);
      return r.month.rides.filter(x => keep(days.get(x.shiftId ?? '') ?? '', x.driver.id ?? ''));
    };
    // The last day of the month: every day before it is drawn as it was, for both drivers.
    const earlier = (day: string) => day < '2026-09-30';
    expect(JSON.stringify(ridesWhere(anchored, earlier))).toBe(JSON.stringify(ridesWhere(plain, earlier)));
    expect(ridesWhere(plain, earlier).length).toBeGreaterThan(600);
    // And the other driver's duty on that day keeps its vehicle and its lengths. Its START may move: both drivers draw
    // their slot from the one shared random stream, and the anchored driver draws from his note's slots instead of the
    // whole day, so who is placed after him gets other draws (measured at 4.16.0: only 30.09 moves, every earlier day is
    // byte-identical above). What the plan fixes, and must not move, is the duty's length and car.
    const otherOnTheDay = (r: FullMonthResult) => JSON.stringify(shiftsOn(r, ID_B, '2026-09-30').map(s => [(s.plannedEndMs ?? s.endMs) - s.startMs, s.vehicle.id]));
    expect(otherOnTheDay(anchored)).toBe(otherOnTheDay(plain));
    expect(shiftsOn(plain, ID_B, '2026-09-30').length).toBeGreaterThan(0);
  });
});
