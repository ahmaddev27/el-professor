import { describe, expect, it } from 'vitest';
import { checkRealTrips, generateFullMonth, validateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { readRealTrips, type RealTripRow } from './realTrips';
import { bookRows } from './monthWorkbook';
import { DEFAULT_OPTIONS } from './generator';
import { addressKey } from './fixedPlaces';
import { pickupDriveSeconds } from './repositioning';
import { ESTIMATE_TRAVEL_MODEL } from './travelModel';
import { localHour } from './time';
import { isNoteRide, type GeoPoint, type PoolAddress, type SimRide, type SimShift } from './types';
import type { NoteRide } from './noteRides';
import { shiftsIntoRealTripRest } from '../../test-utils/realTripRest';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * 28.12.2026: a real (imported) trip whose two addresses were located is built INTO its driver's duty. The driver gets
 * generated rides before it, that bring the car to its pickup in time, and after it, that start from its drop-off, all in
 * one duty; the trip is never a ride of the month (`shift.embedded`). A driver-day's trips are embedded all or nothing,
 * and a trip the duty cannot take goes back to the guard (the rule of #613). Invented data throughout.
 */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const CAR1 = '11111111-1111-4111-8111-111111111111';
const CAR2 = '22222222-2222-4222-8222-222222222222';
const VEHICLES = [{ id: CAR1, plate: 'XX-TB1', type: 'Mietwagen' }, { id: CAR2, plate: 'XX-TB2', type: 'Mietwagen' }];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FULL_TIME = { planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] } as const;
const DRIVERS = [{ id: ID_A, name: 'Fahrer Alpha', ...FULL_TIME }, { id: ID_B, name: 'Fahrer Beta', ...FULL_TIME }];

const FROM = 'Teststraße 5, 42651 Teststadt';
const TO = 'Probeweg 12, 42697 Teststadt';
const NOWHERE = 'Nirgendwo 1, 00000 Testdorf';
const FROM_POINT: GeoPoint = { lat: 51.1905, lon: 7.0312 };
const TO_POINT: GeoPoint = { lat: 51.1452, lon: 7.1013 };
const POINTS = new Map<string, GeoPoint>([[addressKey(FROM), FROM_POINT], [addressKey(TO), TO_POINT]]);
const DAYS = ['2026-09-08', '2026-09-09', '2026-09-10', '2026-09-15', '2026-09-16', '2026-09-17'];

let seq = 0;
/** A real trip row on `day` (September 2026 is summer time: 10:00Z is 12:00 in Berlin). */
function row(day: string, over: Partial<RealTripRow> = {}): RealTripRow {
  seq += 1;
  return {
    id: `real-${seq}`, import_id: 'imp', trip_date: day, start_at: `${day}T10:00:00Z`, end_at: `${day}T10:25:00Z`,
    start_time: '12:00:00', end_time: '12:25:00', original_driver_id: ID_A, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-TB1',
    route_start: FROM, route_end: TO, price_amount: '8.70', tip_amount: '0.00', cash_amount: '0.00', online_amount: '8.70', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: `uber:${seq}`, is_simulated: false, ...over,
  };
}

const readTrips = (rows: RealTripRow[]) => readRealTrips({
  year: 2026, month: 9, rows, drivers: [{ id: ID_A, name: 'Fahrer Alpha' }, { id: ID_B, name: 'Fahrer Beta' }],
  timeZone: 'Europe/Berlin', operatingDayStartHour: 4,
});

function run(rows: RealTripRow[], over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: new Map(),
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: readTrips(rows), ...over,
  });
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const dutyOf = (r: FullMonthResult, s: SimShift): SimShift[] => r.month.shifts.filter(x => (x.dutyId ?? x.id) === (s.dutyId ?? s.id));
const ridesOf = (r: FullMonthResult, shifts: SimShift[]): SimRide[] => r.month.rides
  .filter(x => shifts.some(s => s.id === x.shiftId) && x.status === 'completed').sort((a, b) => (a.startMs as number) - (b.startMs as number));
const embeddedShifts = (r: FullMonthResult): SimShift[] => r.month.shifts.filter(s => s.embedded && s.embedded.length > 0);

describe('a located real trip is built into its driver\'s duty', () => {
  const rows = DAYS.map(d => row(d));
  const r = run(rows, { addressPoints: POINTS });
  const shifts = embeddedShifts(r);

  it('every trip is embedded: in its shift, with its stored times and texts, and never a ride of the month', () => {
    expect(shifts).toHaveLength(rows.length);
    for (const s of shifts) {
      const e = s.embedded![0];
      const stored = r.realTrips!.trips.find(t => t.tripId === e.tripId)!;
      expect([e.startMs, e.endMs, e.pickup.label, e.dropoff.label]).toEqual([stored.startMs, stored.endMs, FROM, TO]);
      expect(typeof e.routeKm).toBe('number');
      expect(s.startMs).toBeLessThanOrEqual(e.startMs);
      expect(e.endMs).toBeLessThanOrEqual(s.plannedEndMs ?? s.endMs);
    }
    expect(r.month.rides.filter(x => x.tripId && rows.some(w => w.id === x.tripId))).toEqual([]);
    expect(r.embeddedTrips).toMatchObject({ seen: rows.length, placed: rows.length, notPlaced: 0 });
    expect(r.provenance.embeddedTrips).toBe(rows.length);
  });

  it('the driver gets generated rides before it and after it, in ONE duty', () => {
    const withBefore = shifts.filter(s => ridesOf(r, dutyOf(r, s)).some(x => (x.endMs as number) <= s.embedded![0].startMs));
    const withAfter = shifts.filter(s => ridesOf(r, dutyOf(r, s)).some(x => (x.startMs as number) >= s.embedded![0].endMs));
    expect(withBefore.length).toBeGreaterThan(0);
    expect(withAfter.length).toBeGreaterThan(0);
    for (const s of shifts) {
      const day = r.month.shifts.filter(x => x.driver.id === ID_A && x.operatingDay === s.operatingDay);
      expect(new Set(day.map(x => x.dutyId ?? x.id)).size).toBe(1);
    }
  });

  it('the ride before it ends where the car reaches the trip\'s pickup, with a pickup\'s margin', () => {
    const befores = shifts.map(s => ({ e: s.embedded![0], list: ridesOf(r, dutyOf(r, s)) }))
      .map(x => ({ ...x, prev: x.list.filter(y => (y.endMs as number) <= x.e.startMs).pop() })).filter(x => x.prev);
    expect(befores.length).toBeGreaterThan(0);
    for (const { e, prev } of befores) {
      const leg = ESTIMATE_TRAVEL_MODEL.drive(prev!.dropoff, e.pickup, localHour(prev!.endMs as number))!;
      expect(e.startMs - (prev!.endMs as number)).toBeGreaterThanOrEqual(pickupDriveSeconds(leg.seconds, DEFAULT_OPTIONS) * 1000);
    }
  });

  it('the first ride after it starts from the trip\'s drop-off, never from the base', () => {
    const afters = shifts.map(s => ({ e: s.embedded![0], list: ridesOf(r, dutyOf(r, s)) }))
      .map(x => ({ ...x, next: x.list.find(y => (y.startMs as number) >= x.e.endMs) })).filter(x => x.next);
    expect(afters.length).toBeGreaterThan(0);
    for (const { e, next } of afters) {
      const leg = ESTIMATE_TRAVEL_MODEL.drive(e.dropoff, next!.pickup, localHour(e.endMs))!;
      expect((next!.startMs as number) - e.endMs).toBeGreaterThanOrEqual(pickupDriveSeconds(leg.seconds, DEFAULT_OPTIONS) * 1000);
    }
    const fromBase = r.repositioning.filter(l => l.purpose === 'from_base' && l.departMs > shifts[0].embedded![0].endMs && l.shiftId === shifts[0].id);
    expect(fromBase).toEqual([]);
  });

  it('keeps every rule: the month has no violation and the read-back finds nothing', () => {
    expect(r.violations).toEqual([]);
    expect(validateFullMonth(r.month, r.period, new Map(), r.provenance.settings)).toEqual([]);
    expect(shiftsIntoRealTripRest(r, ID_A).filter(s => !s.embedded?.length && !shifts.some(x => (x.dutyId ?? x.id) === (s.dutyId ?? s.id)))).toEqual([]);
  });

  it('a shift of another duty that stands on an embedded trip is still caught', () => {
    const first = shifts[0];
    const stray: SimShift = { ...first, id: 'stray', dutyId: undefined, part: undefined, embedded: undefined, driver: { ...first.driver } };
    const month = { ...r.month, shifts: [...r.month.shifts, stray] };
    const found = checkRealTrips(month, r.realTrips, r.provenance.options);
    expect(found.some(l => l.startsWith('stray:'))).toBe(true);
  });
});

describe('a month without located trips is the month it was', () => {
  const rows = DAYS.slice(0, 3).map(d => row(d));
  const plain = run(rows);

  it('an empty map, or a map without the trips\' addresses: byte for byte the same book, the same run id', () => {
    for (const points of [new Map<string, GeoPoint>(), new Map([[addressKey(FROM), FROM_POINT]])]) {
      const r = run(rows, { addressPoints: points });
      expect(bookRows(r)).toEqual(bookRows(plain));
      expect(r.provenance.runId).toBe(plain.provenance.runId);
      expect(r.provenance.embeddedTrips).toBeUndefined();
      expect(embeddedShifts(r)).toEqual([]);
    }
  });

  it('sheet H says why: not located, and the locator switched off', () => {
    const r = run(rows, { addressPoints: new Map() });
    expect(r.embeddedTrips!.rows.map(x => x.reason)).toEqual(['not_located', 'not_located', 'not_located']);
    const off = run(rows, { fixedPlacesStop: 'locator_off' });
    expect(off.embeddedTrips!.rows.every(x => x.reason === 'locator_off')).toBe(true);
    expect(off.constraints.filter(c => c.event === 'real_trip_not_embedded')).toHaveLength(3);
  });

  it('mutation control: located trips change the month and its run id', () => {
    const r = run(rows, { addressPoints: POINTS });
    expect(r.provenance.runId).not.toBe(plain.provenance.runId);
    expect(embeddedShifts(r)).toHaveLength(3);
  });
});

describe('a driver-day is embedded all or nothing', () => {
  const day = '2026-09-08';
  const second = (to: string) => row(day, { start_at: `${day}T13:00:00Z`, end_at: `${day}T13:25:00Z`, start_time: '15:00:00', end_time: '15:25:00', route_end: to });

  it('one trip of the day with an address nobody located: no trip of that day is embedded, the day keeps the #613 rule', () => {
    const r = run([row(day), second(NOWHERE)], { addressPoints: POINTS });
    expect(embeddedShifts(r)).toEqual([]);
    expect(r.embeddedTrips!.rows.map(x => x.reason)).toEqual(['day_not_embeddable', 'not_located']);
    expect(shiftsIntoRealTripRest(r, ID_A)).toEqual([]);
    expect(r.violations).toEqual([]);
  });

  it('both located: both trips are embedded in one duty', () => {
    const r = run([row(day), second(TO)], { addressPoints: POINTS });
    const s = embeddedShifts(r);
    expect(s.flatMap(x => x.embedded!.map(e => e.startMs))).toHaveLength(2);
    expect(new Set(s.map(x => x.dutyId ?? x.id)).size).toBe(1);
    expect(r.violations).toEqual([]);
  });
});

describe('an order that never ran is never built into a duty', () => {
  // The blocks and the book leave a declined or a status-cancelled order out; the guard still holds its window
  // (it skips only is_canceled), so its driver-day keeps the #613 rule rather than a duty over that order.
  const day = '2026-09-08';
  const later = { start_at: `${day}T13:00:00Z`, end_at: `${day}T13:25:00Z`, start_time: '15:00:00', end_time: '15:25:00' };
  for (const status of ['declined', 'cancelled'] as const) {
    it(`a ${status} order with is_canceled false is not embedded, and its driver-day is not either`, () => {
      const r = run([row(day), row(day, { ...later, trip_status: status })], { addressPoints: POINTS });
      expect(embeddedShifts(r)).toEqual([]);
      expect(r.embeddedTrips!.rows.map(x => x.reason)).toEqual(['day_not_embeddable', 'trip_not_driven']);
      expect(r.violations).toEqual([]);
    });
  }
});

describe('a refused embedding goes back to the guard', () => {
  const day = '2026-09-08';
  const window = (carId: string) => ({
    id: 'u1', carId, startMs: Date.parse(`${day}T00:00:00Z`), endMs: Date.parse(`${day}T23:59:00Z`), reason: 'Werkstatt', widened: false, unreadable: false,
  });
  const r = run([row(day)], { addressPoints: POINTS, vehicleUnavailability: [window(CAR1)] });

  it('the trip is not embedded and says why', () => {
    expect(embeddedShifts(r)).toEqual([]);
    expect(r.embeddedTrips!.rows[0]).toMatchObject({ placed: false, reason: 'vehicle_unavailable' });
  });

  it('no other shift stands on the car or in the driver\'s rest around it', () => {
    const t = r.realTrips!.trips[0];
    const gap = r.provenance.options.minVehicleGapMinutes * 60_000;
    expect(r.month.shifts.filter(s => s.vehicle.plate === 'XX-TB1' && s.startMs < t.endMs! + gap && (s.plannedEndMs ?? s.endMs) > t.startMs! - gap)).toEqual([]);
    expect(shiftsIntoRealTripRest(r, ID_A)).toEqual([]);
    expect(r.violations).toEqual([]);
  });

  it('its day is then planned as if the trip had never been located: the #613 cut, the same month', () => {
    // The trip was chosen before the plan and refused after it; the month is built again without it, so its day is cut
    // around the trip and the driver's rest instead of planned whole and kept clear only by the guard.
    const rows = [row(day)];
    const refused = run(rows, { addressPoints: POINTS, vehicleUnavailability: [window(CAR1)] });
    const unlocated = run(rows, { addressPoints: new Map([[addressKey(FROM), FROM_POINT]]), vehicleUnavailability: [window(CAR1)] });
    expect(refused.embeddedTrips!.rows[0]).toMatchObject({ placed: false, reason: 'vehicle_unavailable' });
    expect(refused.month).toEqual(unlocated.month);
    expect(refused.violations).toEqual([]);
  });
});

describe('a typed ride and a real trip of one driver-day', () => {
  const day = '2026-09-08';
  const typed: NoteRide = {
    id: 'nr-1', noteId: 'note-1', driverId: ID_A, carId: CAR1, fromAddress: TO, toAddress: FROM, km: 6.1,
    startMs: Date.parse(`${day}T06:00:00Z`), endMs: Date.parse(`${day}T06:30:00Z`),
  };
  const r = run([row(day)], { addressPoints: POINTS, noteRides: [typed] });

  it('stand in one duty: the typed ride is a ride, the real trip is embedded', () => {
    expect(r.noteRides.placed).toBe(1);
    const s = embeddedShifts(r)[0];
    const duty = dutyOf(r, s);
    const rides = ridesOf(r, duty);
    expect(rides.filter(isNoteRide).map(x => x.note!.noteRideId)).toEqual(['nr-1']);
    expect(r.month.shifts.filter(x => x.driver.id === ID_A && x.operatingDay === day).every(x => (x.dutyId ?? x.id) === (s.dutyId ?? s.id))).toBe(true);
    expect(r.violations).toEqual([]);
  });

  it('a typed ride on a day whose real trips cannot be embedded keeps imported_trip_on_day', () => {
    const plain = run([row(day)], { noteRides: [typed] });
    expect(plain.noteRides.rows[0]).toMatchObject({ placed: false, reason: 'imported_trip_on_day' });
  });
});

describe('another driver\'s real trip cuts nobody else\'s day', () => {
  const day = '2026-09-08';
  const driverA = (r: FullMonthResult) => r.driverPlans.find(p => p.driverId === ID_A)!.days;
  const alone = run([]);
  const withB = run([row(day, { original_driver_id: ID_B, original_driver_name: 'Fahrer Beta', car_identifier: 'XX-TB2' })]);

  it('driver A\'s plan is the plan of a month without that trip', () => {
    expect(driverA(withB)).toEqual(driverA(alone));
  });
});

describe('a typed ride on a day the plan had not chosen', () => {
  // Saturdays are not among his weekdays: the ride asks its day of the plan, so the duty grows around it and does not stand alone.
  const saturdays = ['2026-09-12', '2026-09-19'];
  const typedOn = (d: string, n: number): NoteRide => ({
    id: `nr-s${n}`, noteId: `note-s${n}`, driverId: ID_A, carId: CAR1, fromAddress: FROM, toAddress: TO, km: 6.1,
    startMs: Date.parse(`${d}T08:00:00Z`), endMs: Date.parse(`${d}T08:30:00Z`),
  });
  const r = run([], { addressPoints: POINTS, noteRides: saturdays.map(typedOn) });

  it('the duty holds generated rides beside the typed one', () => {
    expect(r.noteRides.placed).toBe(2);
    const typedRides = r.month.rides.filter(isNoteRide);
    const around = typedRides.map(t => r.month.rides.filter(x => x.shiftId === t.shiftId && !isNoteRide(x) && x.status === 'completed'));
    expect(around.some(list => list.length > 0)).toBe(true);
    expect(r.violations).toEqual([]);
  });
});

describe('a typed ride asks its day of the plan only when it can be driven to', () => {
  // Saturday is not among the drivers' weekdays, so a day asked of the plan shows as a planned Saturday.
  const sat = '2026-09-12';
  const typedSat = (n: number): NoteRide => ({
    id: `nr-q${n}`, noteId: `note-q${n}`, driverId: ID_A, carId: CAR1, fromAddress: FROM, toAddress: TO, km: 6.1,
    startMs: Date.parse(`${sat}T08:00:00Z`), endMs: Date.parse(`${sat}T08:30:00Z`),
  });
  const planOfA = (r: FullMonthResult) => r.driverPlans.find(p => p.driverId === ID_A)!.days;
  const workshop = { id: 'u-sat', carId: CAR1, startMs: Date.parse(`${sat}T00:00:00Z`), endMs: Date.parse(`${sat}T23:59:00Z`), reason: 'Werkstatt', widened: false, unreadable: false };

  it('one whose places are not located leaves the plan as it was, and its duty is the typed ride alone (answer 4)', () => {
    const r = run([], { noteRides: [typedSat(1)] });
    expect(planOfA(r)).toEqual(planOfA(run([])));
    const typedRides = r.month.rides.filter(isNoteRide);
    expect(typedRides).toHaveLength(1);
    expect(r.month.rides.filter(x => x.shiftId === typedRides[0].shiftId && !isNoteRide(x))).toEqual([]);
  });

  it('one located but not placed stops asking: the month is planned as if it had never been located', () => {
    const located = run([], { addressPoints: POINTS, noteRides: [typedSat(2)], vehicleUnavailability: [workshop] });
    const unlocated = run([], { noteRides: [typedSat(2)], vehicleUnavailability: [workshop] });
    expect(located.noteRides).toMatchObject({ placed: 0, notPlaced: 1 });
    expect(planOfA(located)).toEqual(planOfA(unlocated));
    expect(located.month).toEqual(unlocated.month);
  });

  it('mutation control: one located and placed does ask its day, so the plan differs', () => {
    const r = run([], { addressPoints: POINTS, noteRides: [typedSat(3)] });
    expect(r.noteRides.placed).toBe(1);
    expect(planOfA(r)).not.toEqual(planOfA(run([])));
  });
});
