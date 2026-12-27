import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import type { BindingNote } from './simulationConstraints';
import type { NoteObligation } from './noteObligations';
import { noRealTrips, readRealTrips, type RealTripRow } from './realTrips';
import { resolveSettings } from './tenantSettings';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * 27.12.2026, brief `note-window`: a must-include note of type `other` with one date, a start and an end time and no
 * `ride_start_at` names a WINDOW. The simulated duty of its driver covers the whole window (cut where the operating day
 * ends, 04:00), and the line says `simulated` only when it does; a duty that touches the window without covering it is
 * `partly` with the cause `time_partly_met`. A note without an end, or with start = end, stays an instant. Invented data.
 *
 * "Covers" is read here from the month's shifts, as the brief defines it: the driver's duties of the operating day, first
 * begin to last end (a break inside counts), compared on the whole minute. Placement is random, so no test pins a start
 * minute: each pins the rule.
 *
 * Mutation controls (each to be run against the one source file named and seen to fail here):
 * - the window end ignored in `buildRequiredDays` / `noteTimeAnchors`: the 15:00-18:00 and 04:00-05:00 tests fail.
 * - the line read from the start only (timeMet = start inside the duty): "03:00-06:00" and the two-notes test fail.
 * - minutes not raised for the window day: the 15:00-18:00 and the cap test fail.
 * - the month's total changed by the raise (a donor loop that adds): the "no spare minutes" test fails on the total.
 * - the line judged on the window cut at 04:00 (`noteObligationBuild.ts`): "03:00-06:00" fails.
 * - `windowReserve` (`driverMonthPlan.ts`) giving 0: "a driver with few hours" fails.
 * - `startEndingAtLatest` (`fullMonth.ts`) answering null: "03:00-06:00" and "03:00-04:00" fail.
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
/** Every weekday of the month worked to its 480 minutes: 22 weekdays x 8 h x 13 = 2288. No other day has a spare minute. */
const FULL_CAP = { planning_min_salary: 2280, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const driversOf = (terms: object) => [{ id: ID_A, name: 'Fahrer Alpha', ...terms }, { id: ID_B, name: 'Fahrer Beta', ...FULL_TIME }];
const SETTINGS = (() => { const r = resolveSettings(undefined); if (!r.ok) throw new Error('settings'); return r.settings; })();

/** September 2026 is summer time: Berlin is UTC+2. */
const at = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+02:00`);
const minuteOf = (ms: number) => Math.floor(ms / 60_000);
const addDay = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const DAYS = ['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-14', '2026-09-15'];
const CUT_HOUR = SETTINGS.operatingDayStartHour;

let seq = 0;
/**
 * A window note of type `other`: one date, a start and an end clock, no `ride_start_at`. `date` is the calendar date the
 * note is dated on; a start before 04:00 belongs to the operating day before it.
 */
function windowNote(date: string, from: string, to: string | null, over: Partial<BindingNote> = {}): BindingNote {
  seq += 1;
  return {
    id: `nw-${seq}`, driver_id: ID_A, note_type: 'other', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
    is_full_day: false, start_date: date, end_date: date, note_date: null, start_time: from, end_time: to,
    car_id: null, ride_start_at: null, ...over,
  };
}
const notesOf = (...list: BindingNote[]) => new Map([[ID_A, list]]);

function run(notes: Map<string, BindingNote[]> = new Map(), over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: driversOf(FULL_TIME), driverNotesMap: notes,
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...over,
  });
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const shiftsOn = (r: FullMonthResult, driver: string, day: string) => r.month.shifts.filter(s => s.driver.id === driver && s.operatingDay === day);
/** The duty as the brief reads it: first begin to last end of the day's shifts (a break inside counts). */
function dutyOf(r: FullMonthResult, day: string, driver = ID_A): { from: number; to: number } | null {
  const shifts = shiftsOn(r, driver, day);
  if (shifts.length === 0) return null;
  return { from: minuteOf(Math.min(...shifts.map(s => s.startMs))), to: minuteOf(Math.max(...shifts.map(s => s.plannedEndMs ?? s.endMs))) };
}
/** Minutes of [fromMs, toMs] that the day's duty covers. */
function coveredMinutes(r: FullMonthResult, day: string, fromMs: number, toMs: number): number {
  const duty = dutyOf(r, day);
  if (!duty) return 0;
  return Math.max(0, Math.min(duty.to, minuteOf(toMs)) - Math.max(duty.from, minuteOf(fromMs)));
}
const covers = (r: FullMonthResult, day: string, fromMs: number, toMs: number) => coveredMinutes(r, day, fromMs, toMs) === minuteOf(toMs) - minuteOf(fromMs);
const lineOf = (r: FullMonthResult, note: BindingNote): NoteObligation => {
  const o = r.noteObligations.find(x => x.noteId === note.id);
  if (!o) throw new Error(`no line for ${note.id}`);
  return o;
};
const totalMinutes = (r: FullMonthResult, driver = ID_A) =>
  r.month.shifts.filter(s => s.driver.id === driver).reduce((sum, s) => sum + minuteOf(s.plannedEndMs ?? s.endMs) - minuteOf(s.startMs), 0);
const dutyLength = (r: FullMonthResult, day: string) => { const d = dutyOf(r, day); return d ? d.to - d.from : 0; };

/** One run with one note per day; every day's duty must cover that day's window, and the line says simulated. */
function expectCovered(from: string, to: string) {
  const notes = DAYS.map(day => windowNote(day, from, to));
  const r = run(notesOf(...notes));
  DAYS.forEach((day, i) => {
    expect(covers(r, day, at(day, from), at(day, to)), `${day} covers ${from}-${to}`).toBe(true);
    expect(lineOf(r, notes[i]), day).toMatchObject({ outcome: 'simulated', cause: null });
  });
}

describe('a window note: the duty covers the whole time the note names', () => {
  it('16:00-17:00 is covered and the line is simulated', () => expectCovered('16:00', '17:00'));

  it('15:00-18:00 (longer than the 60 minutes a free duty gives it) is covered and the line is simulated', () => expectCovered('15:00', '18:00'));

  it('04:00-05:00 (the minute the operating day begins) is covered and the line is simulated', () => expectCovered('04:00', '05:00'));

  it('23:00-01:30 over midnight is covered to 01:30 of the next calendar day', () => {
    const notes = DAYS.map(day => windowNote(day, '23:00', '01:30'));
    const r = run(notesOf(...notes));
    DAYS.forEach((day, i) => {
      expect(covers(r, day, at(day, '23:00'), at(addDay(day, 1), '01:30')), day).toBe(true);
      expect(lineOf(r, notes[i]), day).toMatchObject({ outcome: 'simulated', cause: null });
    });
  });
});

describe('a window that reaches past the cut of the operating day', () => {
  it('03:00-06:00 is covered to 04:00 and the line is partly / time_partly_met', () => {
    // Dated the 8th at 03:00: operating day the 7th, which ends at 04:00 of the 8th.
    const notes = DAYS.map(day => windowNote(addDay(day, 1), '03:00', '06:00'));
    const r = run(notesOf(...notes));
    DAYS.forEach((day, i) => {
      const cut = at(addDay(day, 1), `0${CUT_HOUR}:00`);
      expect(covers(r, day, at(addDay(day, 1), '03:00'), cut), `${day} covers 03:00 to the cut`).toBe(true);
      expect(minuteOf(Math.max(...shiftsOn(r, ID_A, day).map(s => s.plannedEndMs ?? s.endMs))), `${day} stops at the cut`).toBe(minuteOf(cut));
      expect(lineOf(r, notes[i]), day).toMatchObject({ outcome: 'partly', cause: 'time_partly_met' });
      expect(lineOf(r, notes[i]).covered, `${day} names 03:00 to the cut`).toEqual({ startMs: at(addDay(day, 1), '03:00'), endMs: cut });
    });
  });
});

describe('a window that ends where the operating day ends', () => {
  it('03:00-04:00 is covered whole, the duty ending at 04:00, and the line is simulated', () => {
    // No quarter hour counted from the duty's earliest start ends at 04:00 unless the duty's length fits them.
    const notes = DAYS.map(day => windowNote(addDay(day, 1), '03:00', '04:00'));
    const r = run(notesOf(...notes));
    DAYS.forEach((day, i) => {
      expect(covers(r, day, at(addDay(day, 1), '03:00'), at(addDay(day, 1), '04:00')), `${day} covers 03:00-04:00`).toBe(true);
      expect(lineOf(r, notes[i]), day).toMatchObject({ outcome: 'simulated', cause: null });
    });
  });
});

describe('a note that names an instant keeps being read as one', () => {
  const instant = (day: string, from: string, to: string | null) => windowNote(day, from, to);

  it('start = end gives the same month as the note with no end at all', () => {
    const days = DAYS.slice(0, 3);
    const same = run(notesOf(...days.map(d => instant(d, '14:20', '14:20'))));
    const bare = run(notesOf(...days.map(d => instant(d, '14:20', null))));
    expect(JSON.stringify(same.month.shifts)).toBe(JSON.stringify(bare.month.shifts));
    expect(JSON.stringify(same.month.rides)).toBe(JSON.stringify(bare.month.rides));
    expect(same.noteObligations.map(o => [o.outcome, o.cause, o.duty])).toEqual(bare.noteObligations.map(o => [o.outcome, o.cause, o.duty]));
  });

  it('05:25-05:40 reads as the same line as the instant 05:25 on every day', () => {
    // The 15 minutes the window adds are within the 15 minutes of duty an anchor wants before its time.
    const days = DAYS.slice(0, 4);
    const windowed = days.map(d => instant(d, '05:25', '05:40'));
    const asInstant = days.map(d => instant(d, '05:25', null));
    const w = run(notesOf(...windowed));
    const i = run(notesOf(...asInstant));
    days.forEach((day, k) => {
      expect([lineOf(w, windowed[k]).outcome, lineOf(w, windowed[k]).cause], day).toEqual([lineOf(i, asInstant[k]).outcome, lineOf(i, asInstant[k]).cause]);
    });
  });
});

describe('a driver with no spare minutes and a window longer than his day cap', () => {
  // 09:00-18:30 is 570 minutes; a day holds 480 minutes of work, plus the 30-minute break inside the duty.
  const DAY = '2026-09-09';
  const input = { drivers: driversOf(FULL_CAP) };
  const baseline = run(new Map(), input);
  const note = windowNote(DAY, '09:00', '18:30');
  const r = run(notesOf(note), input);

  it('the best part is covered: at least the 480 minutes of the cap, not the whole window', () => {
    const got = coveredMinutes(r, DAY, at(DAY, '09:00'), at(DAY, '18:30'));
    expect(got).toBeGreaterThanOrEqual(480);
    expect(got).toBeLessThan(570);
  });

  it('the line is partly / time_partly_met', () => {
    expect(lineOf(r, note)).toMatchObject({ outcome: 'partly', cause: 'time_partly_met' });
  });

  it('the month\'s total minutes of the driver are those of the month without the note', () => {
    expect(totalMinutes(baseline)).toBeGreaterThan(0);
    expect(totalMinutes(r)).toBe(totalMinutes(baseline));
  });

  it('no limit is broken: no duty is longer than 480 worked minutes plus its break, and the run reports what it reported', () => {
    for (const day of DAYS) expect(dutyLength(r, day), day).toBeLessThanOrEqual(510);
    expect(dutyLength(r, DAY)).toBeLessThanOrEqual(510);
    expect(r.violations).toEqual(baseline.violations);
  });
});

describe('a driver with few hours: fewer, longer days, so the window fits', () => {
  // 150 EUR at 13 EUR/h is about 11.5 hours: days of one hour each, none of which can spare minutes for a window.
  const FEW_HOURS = { planning_min_salary: 150, planning_max_salary: 150, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
  const DAY = '2026-09-09';
  const input = { drivers: driversOf(FEW_HOURS) };
  const baseline = run(new Map(), input);
  const note = windowNote(DAY, '15:00', '18:00');
  const r = run(notesOf(note), input);

  it('15:00-18:00 is covered and the line is simulated', () => {
    expect(covers(r, DAY, at(DAY, '15:00'), at(DAY, '18:00'))).toBe(true);
    expect(lineOf(r, note)).toMatchObject({ outcome: 'simulated', cause: null });
  });

  it('the month keeps its minutes, and no worked day is under 60 minutes', () => {
    expect(totalMinutes(baseline)).toBeGreaterThan(0);
    expect(totalMinutes(r)).toBe(totalMinutes(baseline));
    const worked = [...new Set(r.month.shifts.filter(s => s.driver.id === ID_A).map(s => s.operatingDay))];
    for (const day of worked) expect(dutyLength(r, day), day).toBeGreaterThanOrEqual(60);
  });
});

describe('two window notes on one day, far apart', () => {
  const DAY = '2026-09-08';
  const early = windowNote(DAY, '05:00', '06:30');
  const late = windowNote(DAY, '20:00', '21:30');
  const r = run(notesOf(early, late));
  const lines = [lineOf(r, early), lineOf(r, late)];

  it('exactly one of them is covered, and the line of that one is simulated', () => {
    const coveredNow = [covers(r, DAY, at(DAY, '05:00'), at(DAY, '06:30')), covers(r, DAY, at(DAY, '20:00'), at(DAY, '21:30'))];
    expect(coveredNow.filter(Boolean)).toHaveLength(1);
    expect(lines.filter(l => l.outcome === 'simulated')).toHaveLength(1);
    expect(lines[coveredNow[0] ? 0 : 1].outcome).toBe('simulated');
  });

  it('the other one says what it got: partly, with time_partly_met or time_not_met', () => {
    const other = lines.find(l => l.outcome !== 'simulated');
    expect(other?.outcome).toBe('partly');
    expect(['time_partly_met', 'time_not_met']).toContain(other?.cause);
  });

  it('the day is not stretched over the cap to cover both', () => {
    expect(dutyLength(r, DAY)).toBeLessThanOrEqual(510);
  });
});

describe('a stop note, and a real ride on the day', () => {
  const DAY = '2026-09-08';
  const realRow = (): RealTripRow => ({
    id: 'real-1', import_id: 'imp', trip_date: DAY, start_at: '2026-09-08T10:00:00Z', end_at: '2026-09-08T10:25:00Z',
    start_time: '12:00:00', end_time: '12:25:00', original_driver_id: ID_A, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-TB1',
    route_start: 'A', route_end: 'B', price_amount: '8.70', tip_amount: '0.00', cash_amount: '0.00', online_amount: '8.70', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: 'uber:z', is_simulated: false,
  });
  const withReal = readRealTrips({ year: 2026, month: 9, rows: [realRow()], drivers: [{ id: ID_A, name: 'Fahrer Alpha' }], timeZone: 'Europe/Berlin', operatingDayStartHour: 4 });

  it('a window note on a day of his real ride: nothing is simulated for him that day, and no duty is placed around the ride', () => {
    const note = windowNote(DAY, '16:00', '17:00');
    const r = run(notesOf(note), { realTrips: withReal });
    expect(shiftsOn(r, ID_A, DAY)).toEqual([]);
    expect(lineOf(r, note).outcome).not.toBe('simulated');
  });

  it('a stop note (kontrolle 10:00-13:00) is a window-less block as before: its own duty is not stretched over it', () => {
    const stop = windowNote(DAY, '10:00', '13:00', { note_type: 'kontrolle' });
    const r = run(notesOf(stop));
    // A stop blocks its driver in its time: no ride and no duty minute of his runs inside it.
    const inside = r.month.rides.filter(x => x.driver.id === ID_A && x.startMs !== null && x.endMs !== null && x.startMs < at(DAY, '13:00') && at(DAY, '10:00') < x.endMs);
    expect(inside).toEqual([]);
  });

  it('a stop note on the day of a real ride: nothing is simulated for him that day', () => {
    const stop = windowNote(DAY, '10:00', '13:00', { note_type: 'kontrolle' });
    const r = run(notesOf(stop), { realTrips: withReal });
    expect(shiftsOn(r, ID_A, DAY)).toEqual([]);
  });
});
