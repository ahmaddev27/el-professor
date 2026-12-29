import { describe, expect, it } from 'vitest';
import { buildNoteObligations, noteDaysIn } from './noteObligationBuild';
import { obligationNeedsAction, realRidesMissWindow } from './noteObligations';
import type { NoteStop } from './simulationConstraints';
import type { RealTrip } from './realTrips';

/**
 * Test 16 of the brief (26.12.2026): the day of a must-include note. A note at 03:00 is the operating day
 * before it (the 04:00 cut); a live link to a real ride at 05:11 of the same date puts it on that ride's day.
 * Invented data.
 *
 * Mutation control (run by hand, seen to fail): `noteDaysIn` ignoring `linkedTrips` makes "a live link decides the day" fail.
 */
const SETTINGS = { timeZone: 'Europe/Berlin', operatingDayStartHour: 4 };
const PERIOD = { firstDay: '2026-09-01', lastDay: '2026-09-30' };
const note = {
  id: 'n-1', driver_id: 'd-1', note_type: 'blitzer', note_text: 'x', note_planning_behavior: 'must_include_in_plan',
  is_full_day: false, start_date: '2026-09-09', end_date: '2026-09-09', note_date: null, start_time: null, end_time: null,
  car_id: null, ride_start_at: '2026-09-09T03:00:00+02:00',
} as never;
const trip = { tripId: 't-1', operatingDay: '2026-09-09', driverId: 'd-1' } as unknown as RealTrip;

describe('the day of a note', () => {
  it('a note at 03:00 falls on the operating day before its date', () => {
    expect(noteDaysIn(note, PERIOD, SETTINGS, []).days).toEqual(['2026-09-08']);
  });
  it('a live link to a ride at 05:11 of the same date decides the day', () => {
    expect(noteDaysIn(note, PERIOD, SETTINGS, [trip]).days).toEqual(['2026-09-09']);
  });
});

/**
 * Review of 26.12.2026, cause 2: a driver whose plan is not made for lack of an eligible day is told by his
 * note's own day ("no income in the range"), and "no open day" only when no day says more.
 * Mutation control (seen to fail): dropping `dayStatusCause` from `noDutyCause` makes the first test read `no_open_day`.
 */
describe('the cause of a note whose driver has no plan', () => {
  const env = (status: string | null) => ({
    notes: new Map([['d-1', [note]]]), period: PERIOD, settings: SETTINGS, stops: new Map(), typedNoteIds: new Set<string>(),
    realTrips: [], drivers: [{ id: 'd-1', name: 'Driver One' }], vehicles: [], poolIds: new Set(['d-1']),
    plans: new Map([['d-1', { planned: false, notPlannedReason: 'no_eligible_day', days: status ? [{ date: '2026-09-08', status }] : [] }]]),
    shifts: [], rides: [], typedRides: { rows: [] }, missed: new Map(), boundReviews: [], carConflicts: [],
  }) as never;
  it('reads the status of the note day first', () => {
    expect(buildNoteObligations(env('no_range_income'))[0].cause).toBe('no_income_in_range');
  });
  it('falls back to no open day when no day has a status of its own', () => {
    expect(buildNoteObligations(env(null))[0].cause).toBe('no_open_day');
  });
});

/**
 * Review of 26.12.2026, engine round 3, points 13 to 15. Invented data.
 *
 * Mutation controls, each seen to fail here:
 * - 13: `noDutyCause` reading the capacity record before the bound-car review: "a note whose own car is out says so".
 * - 14: the `taken` term left out of `cause`: "another driver holds the note's car at its time".
 * - 14b: `taken` asked with the whole time the note names, or with its first minute only, not with the part planned for:
 *   "14b" fails.
 * - 15: `chosen` used for the duty instead of one operating day (the range note's three days): "a range note's duty is one day".
 */
describe('the cause and the duty of a note (engine round 3)', () => {
  const car = { id: 'c-1', plate: 'XX-1' };
  const carNote = (over: Record<string, unknown> = {}) => ({ ...(note as object), car_id: 'c-1', ride_start_at: null, start_time: '10:00', end_time: '10:10', ...over }) as never;
  const at = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+02:00`);
  const shift = (id: string, driver: string, day: string, from: string, to: string, plate = 'XX-1') => ({
    id, driver: { id: driver }, vehicle: { plate }, operatingDay: day, startMs: at(day, from), endMs: at(day, to), plannedEndMs: at(day, to),
  });
  const env = (over: Record<string, unknown>) => ({
    notes: new Map([['d-1', [carNote()]]]), period: PERIOD, settings: SETTINGS, stops: new Map(), typedNoteIds: new Set<string>(),
    realTrips: [], drivers: [{ id: 'd-1', name: 'Driver One' }, { id: 'd-2', name: 'Driver Two' }], vehicles: [car], poolIds: new Set(['d-1', 'd-2']),
    plans: new Map([['d-1', { planned: true, days: [{ date: '2026-09-09', status: 'planned' }] }]]),
    shifts: [], rides: [], typedRides: { rows: [] }, missed: new Map(), boundReviews: [], carConflicts: [], ...over,
  }) as never;

  it('13: a note whose own car is out says so, not "no car free"', () => {
    const out = buildNoteObligations(env({
      missed: new Map([['d-1', [{ date: '2026-09-09', reason: 'no_vehicle_free' }]]]),
      boundReviews: [{ driverId: 'd-1', day: '2026-09-09', cause: 'unavailable' }],
    }));
    expect(out[0].cause).toBe('car_out');
  });

  it('14: another driver holds the note\'s car at its time: car_taken, not time_not_met', () => {
    const out = buildNoteObligations(env({
      shifts: [shift('s1', 'd-1', '2026-09-09', '14:00', '18:00', 'XX-1'), shift('s2', 'd-2', '2026-09-09', '08:00', '12:00', 'XX-1')],
    }));
    expect(out[0]).toMatchObject({ outcome: 'partly', cause: 'car_taken' });
    const free = buildNoteObligations(env({ shifts: [shift('s1', 'd-1', '2026-09-09', '14:00', '18:00', 'XX-1')] }));
    expect(free[0].cause).toBe('time_not_met');
  });

  it('14b: a time across 04:00: only a shift in the planned part takes the car, the night before does not', () => {
    const notes = new Map([['d-1', [carNote({ start_time: '03:00', end_time: '06:00' })]]]);
    const nightBefore = { ...shift('s-2', 'd-2', '2026-09-08', '20:00', '23:00'), endMs: at('2026-09-09', '03:30'), plannedEndMs: at('2026-09-09', '03:30') };
    const covered = buildNoteObligations(env({ notes, shifts: [nightBefore, shift('s-1', 'd-1', '2026-09-09', '04:30', '07:00')] }));
    expect(covered[0]).toMatchObject({ outcome: 'partly', cause: 'time_partly_met', covered: { startMs: at('2026-09-09', '04:30'), endMs: at('2026-09-09', '06:00') } });
    const taken = buildNoteObligations(env({ notes, shifts: [shift('s-2', 'd-2', '2026-09-09', '04:30', '05:00'), shift('s-1', 'd-1', '2026-09-09', '05:30', '08:00')] }));
    expect(taken[0]).toMatchObject({ outcome: 'partly', cause: 'car_taken' });
  });

  it('15: a range note\'s duty is one operating day (the first with a shift), and both parts of that day stay joined', () => {
    const range = carNote({ start_date: '2026-09-09', end_date: '2026-09-11', start_time: null, end_time: null });
    const shifts = [
      shift('a', 'd-1', '2026-09-09', '08:00', '12:00'),
      shift('b.1', 'd-1', '2026-09-10', '08:00', '11:00'), shift('b.2', 'd-1', '2026-09-10', '11:30', '14:00'),
      shift('c', 'd-1', '2026-09-11', '08:00', '12:00'),
    ];
    const out = buildNoteObligations(env({ notes: new Map([['d-1', [range]]]), shifts }));
    expect(out[0].duty).toEqual({ plate: 'XX-1', startMs: at('2026-09-09', '08:00'), endMs: at('2026-09-09', '12:00') });
    const later = buildNoteObligations(env({ notes: new Map([['d-1', [range]]]), shifts: shifts.slice(1, 3) }));
    expect(later[0].duty).toEqual({ plate: 'XX-1', startMs: at('2026-09-10', '08:00'), endMs: at('2026-09-10', '14:00') });
  });
});

/**
 * Brief 27.12.2026, part 3 and review 3, point 1: a note that names a window, on a day of real rides, is covered by
 * what the time record counts (the blocks of `realTripBlocks`), not by the day's first begin and last end.
 * September 2026 is summer time (UTC + 2). Invented data.
 *
 * Mutation controls (seen to fail, run on a copy): the first-begin/last-end comparison back in `realWindowCovered`
 * kills "06:00-07:00 and 13:00-14:00"; a stop read as "one block holds it" kills the stop tests; leaving out the days
 * the window touches kills "the ride before it on the operating day before"; counting a cancelled ride as a block
 * kills "only a cancelled ride".
 */
describe('the blocks of the time record against the note\'s window', () => {
  const at = (day: string, clock: string) => Date.parse(`${day}T${clock}+02:00`);
  const windowNote = (over: Record<string, unknown> = {}) => ({
    ...(note as object), ride_start_at: null, start_time: '10:00', end_time: '12:00', ...over,
  }) as never;
  const real = (id: string, from: string | null, to: string | null, over: Record<string, unknown> = {}) => ({
    tripId: id, operatingDay: '2026-09-09', driverId: 'd-1', status: 'completed', canceled: false,
    startMs: from === null ? null : at('2026-09-09', from), endMs: to === null ? null : at('2026-09-09', to), ...over,
  }) as unknown as RealTrip;
  const stopsOf = (id: string, startDay: string, from: string, to: string) =>
    new Map([['d-1', new Map<string, NoteStop[]>([[startDay, [{ noteId: id, carId: null, startMs: at('2026-09-09', from), endMs: at('2026-09-09', to) }]]])]]);
  const run = (realTrips: RealTrip[], n: unknown = windowNote(), over: Record<string, unknown> = {}) => buildNoteObligations({
    notes: new Map([['d-1', [n]]]), period: PERIOD, settings: SETTINGS, stops: new Map(), typedNoteIds: new Set<string>(),
    realTrips, drivers: [{ id: 'd-1', name: 'Driver One' }], vehicles: [], poolIds: new Set(['d-1']),
    plans: new Map([['d-1', { planned: true, days: [{ date: '2026-09-09', status: 'real_trips' }] }]]),
    shifts: [], rides: [], typedRides: { rows: [] }, missed: new Map(), boundReviews: [], carConflicts: [], ...over,
  } as never)[0];
  const open = (o: { outcome: string }) => obligationNeedsAction(o as never);

  it('06:00-07:00 and 13:00-14:00 do not cover 10:00-12:00: two blocks, open, with their spans and the ride count', () => {
    const o = run([real('t-1', '06:00:00', '07:00:00'), real('t-2', '13:00:00', '14:00:00')]);
    expect(o.outcome).toBe('real_rides');
    expect(o.realWindow).toEqual({
      count: 2, stop: false,
      blocks: [{ startMs: at('2026-09-09', '06:00:00'), endMs: at('2026-09-09', '07:00:00') }, { startMs: at('2026-09-09', '13:00:00'), endMs: at('2026-09-09', '14:00:00') }],
      noteStartMs: at('2026-09-09', '10:00:00'), noteEndMs: at('2026-09-09', '12:00:00'),
    });
    expect(realRidesMissWindow(o)).toBe(true);
    expect(open(o)).toBe(true);
  });

  it('one block with a 60-minute gap inside the window covers it', () => {
    const o = run([real('t-1', '09:00:00', '10:30:00'), real('t-2', '11:30:00', '13:00:00')]);
    expect(o.realWindow).toMatchObject({ count: 2, blocks: [{ startMs: at('2026-09-09', '09:00:00'), endMs: at('2026-09-09', '13:00:00') }] });
    expect(open(o)).toBe(false);
  });

  it('a block that begins late or ends early leaves the window open', () => {
    expect(open(run([real('t-1', '10:30:00', '12:30:00')]))).toBe(true);
    expect(open(run([real('t-1', '09:00:00', '11:00:00')]))).toBe(true);
  });

  it('compared on the minute the screen prints: 10:00:45 begins at 10:00, 12:00:30 ends at 12:00, 11:59:59 ends before', () => {
    expect(open(run([real('t-1', '10:00:45', '12:00:30')]))).toBe(false);
    expect(open(run([real('t-1', '10:00:45', '11:59:59')]))).toBe(true);
  });

  it('a declined order and a ride of another driver are no block', () => {
    const o = run([real('t-9', '09:00:00', '13:00:00', { status: 'declined' }), real('t-8', '09:00:00', '13:00:00', { driverId: 'd-2' }), real('t-1', '10:30:00', '11:00:00')]);
    expect(o.realWindow).toMatchObject({ count: 1, blocks: [{ startMs: at('2026-09-09', '10:30:00'), endMs: at('2026-09-09', '11:00:00') }] });
    expect(open(o)).toBe(true);
  });

  it('only a cancelled ride: no block, open', () => {
    const o = run([real('t-1', '09:00:00', '13:00:00', { canceled: true })]);
    expect(o.outcome).toBe('real_rides');
    expect(o.realWindow).toMatchObject({ count: 0, blocks: [] });
    expect(realRidesMissWindow(o)).toBe(true);
    expect(open(o)).toBe(true);
  });

  it('rides without times: no block, open', () => {
    const o = run([real('t-1', null, '11:00:00'), real('t-2', '10:30:00', null)]);
    expect(o.realWindow).toMatchObject({ count: 0, blocks: [] });
    expect(open(o)).toBe(true);
  });

  it('no window, no line: a note without times, a note of one moment, a note over two days', () => {
    const trips = [real('t-1', '10:30:00', '11:00:00')];
    for (const [label, o] of [
      ['no times', run(trips, windowNote({ start_time: null, end_time: null }))],
      ['one moment', run(trips, windowNote({ end_time: '10:00' }))],
      ['two days', run([...trips, real('t-2', '10:30:00', '11:00:00', { operatingDay: '2026-09-10' })], windowNote({ end_date: '2026-09-10' }))],
    ] as const) {
      expect(o.outcome, label).toBe('real_rides');
      expect(o.realWindow, label).toBeNull();
      expect(open(o), label).toBe(false);
    }
  });

  describe('a stop (kontrolle, accident, breakdown) of 180 minutes', () => {
    const stopNote = (over: Record<string, unknown> = {}) => windowNote({ id: 'n-s', note_type: 'kontrolle', start_time: '10:00', end_time: '13:00', ...over });
    const stopRun = (trips: RealTrip[], n: unknown = stopNote(), day = '2026-09-09', from = '10:00:00', to = '13:00:00') =>
      run(trips, n, { stops: stopsOf('n-s', day, from, to) });

    it('rides on both sides: done, although the day has a gap at the stop', () => {
      const o = stopRun([real('t-1', '08:00:00', '09:30:00'), real('t-2', '13:30:00', '15:00:00')]);
      expect(o.realWindow).toMatchObject({ stop: true, count: 2 });
      expect(open(o)).toBe(false);
    });

    it('rides on one side only: open', () => {
      expect(open(stopRun([real('t-1', '08:00:00', '09:30:00')]))).toBe(true);
      expect(open(stopRun([real('t-2', '13:30:00', '15:00:00')]))).toBe(true);
    });

    // `noteStops` gives a stop with typed rides no stop, so `env.stops` is empty here, as in a run.
    // Mutation control (run by hand, seen to fail): the old `stop !== null` makes "done" fail.
    describe('a kontrolle 10:00-12:00 that carries a typed ride', () => {
      const typedRun = (trips: RealTrip[]) => run(trips, stopNote({ start_time: '10:00', end_time: '12:00' }), {
        typedNoteIds: new Set(['n-s']),
        typedRides: { rows: [{ ride: { noteId: 'n-s' }, placed: true }] },
      });

      it('real rides 06:00-07:00 and 13:00-14:00: the driver stood between two duties, done', () => {
        const o = typedRun([real('t-1', '06:00:00', '07:00:00'), real('t-2', '13:00:00', '14:00:00')]);
        expect(o.realWindow).toMatchObject({ stop: true, count: 2 });
        expect(open(o)).toBe(false);
      });

      it('rides on one side only: open', () => {
        expect(open(typedRun([real('t-1', '06:00:00', '07:00:00')]))).toBe(true);
        expect(open(typedRun([real('t-2', '13:00:00', '14:00:00')]))).toBe(true);
      });
    });

    it('rides only inside the stop: open (05:11-05:22 in 03:00-06:00)', () => {
      const trips = [real('t-1', '05:11:00', '05:22:00')];
      const n = stopNote({ start_time: '03:00', end_time: '06:00' });
      const o = run(trips, n, { stops: stopsOf('n-s', '2026-09-08', '03:00:00', '06:00:00'), links: new Map([['n-s', ['t-1']]]) });
      expect(o.realWindow).toMatchObject({ stop: true, count: 1 });
      expect(open(o)).toBe(false);
    });

    it('the ride before it on the operating day before still counts: 03:00-06:00 touches two operating days', () => {
      const trips = [
        real('t-1', '21:00:00', '23:30:00', { operatingDay: '2026-09-08', startMs: at('2026-09-08', '21:00:00'), endMs: at('2026-09-08', '23:30:00') }),
        real('t-2', '06:30:00', '08:00:00'),
      ];
      const n = stopNote({ start_time: '03:00', end_time: '06:00' });
      const o = run(trips, n, { stops: stopsOf('n-s', '2026-09-08', '03:00:00', '06:00:00'), links: new Map([['n-s', ['t-2']]]) });
      expect(o.realWindow).toMatchObject({ stop: true, count: 2 });
      expect(open(o)).toBe(false);
    });
  });

  it('the note\'s own clock decides the window, not the day a live link files it under', () => {
    // Dated the 9th from 03:00 to 06:00 (operating day 8 by its clock), linked to a ride at 05:11 on the 9th.
    const o = run([real('t-1', '05:11:00', '05:30:00')], windowNote({ id: 'n-1', start_time: '03:00', end_time: '06:00' }), {
      links: new Map([['n-1', ['t-1']]]),
    });
    expect(o.days).toEqual(['2026-09-09']);
    expect(o.realWindow).toMatchObject({ count: 1, noteStartMs: at('2026-09-09', '03:00:00'), noteEndMs: at('2026-09-09', '06:00:00') });
    expect(open(o)).toBe(true);
  });
});
