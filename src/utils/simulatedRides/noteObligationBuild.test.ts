import { describe, expect, it } from 'vitest';
import { buildNoteObligations, noteDaysIn } from './noteObligationBuild';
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
