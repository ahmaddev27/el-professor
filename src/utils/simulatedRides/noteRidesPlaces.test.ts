import { describe, expect, it } from 'vitest';
import { generateFullMonth, validateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noRealTrips } from './realTrips';
import { bookRows } from './monthWorkbook';
import { DEFAULT_OPTIONS, validateRides } from './generator';
import { addressKey } from './fixedPlaces';
import { emptyDriveSeconds, pickupDriveSeconds } from './repositioning';
import { ESTIMATE_TRAVEL_MODEL, pointKey } from './travelModel';
import { localHour } from './time';
import { layoutDuty } from './noteRides';
import { isNoteRide, type GeoPoint, type PoolAddress, type SimRide, type SimShift } from './types';
import type { NoteRide } from './noteRides';
import { syntheticPool } from '../../test-utils/syntheticPool';

/**
 * 28.12.2026: a ride typed on a note whose two addresses were located is driven to and from. The ride
 * before it ends where the car reaches the typed pickup in time; the ride after it starts from the typed
 * drop-off. A ride whose addresses were not located stands at the base anchor, as before. Invented data
 * throughout (test streets, invented points near an invented base).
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
const TO = 'Probeweg 12,  42697 Teststadt';
const FROM_POINT: GeoPoint = { lat: 51.1905, lon: 7.0312 };
const TO_POINT: GeoPoint = { lat: 51.1452, lon: 7.1013 };
const POINTS = new Map<string, GeoPoint>([[addressKey(FROM), FROM_POINT], [addressKey(TO), TO_POINT]]);

let seq = 0;
function typed(over: Partial<NoteRide> = {}): NoteRide {
  seq += 1;
  return {
    id: `nr-${seq}`, noteId: `note-${seq}`, driverId: ID_A, carId: CAR2, fromAddress: FROM, toAddress: TO, km: 7.35,
    startMs: Date.parse('2026-09-08T08:00:00Z'), endMs: Date.parse('2026-09-08T08:40:00Z'), ...over,
  };
}

function run(noteRides: NoteRide[], over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth({
    year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: new Map(),
    seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), noteRides, ...over,
  });
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

const sameKey = (a: GeoPoint, b: GeoPoint): boolean => pointKey(a) === pointKey(b);

/** The completed rides of the typed ride's shift, in time order, and where the typed ride stands among them. */
function around(r: FullMonthResult, ride: SimRide): { list: SimRide[]; at: number; shift: SimShift } {
  const list = r.month.rides.filter(x => x.shiftId === ride.shiftId && x.status === 'completed')
    .sort((a, b) => (a.startMs as number) - (b.startMs as number));
  return { list, at: list.indexOf(ride), shift: r.month.shifts.find(s => s.id === ride.shiftId)! };
}

const typedIn = (r: FullMonthResult): SimRide[] => r.month.rides.filter(isNoteRide);

describe('a located typed ride is driven to and from', () => {
  // Several weekdays, so a duty with neighbours on both sides is there to look at whatever one day draws.
  const days = ['2026-09-08', '2026-09-09', '2026-09-10', '2026-09-15', '2026-09-16', '2026-09-17'];
  const rides = days.map(d => typed({ startMs: Date.parse(`${d}T08:00:00Z`), endMs: Date.parse(`${d}T08:40:00Z`) }));
  const r = run(rides, { addressPoints: POINTS });
  const found = typedIn(r);

  it('keeps its typed times, km and addresses, and stands at the located points', () => {
    expect(r.noteRides.placed).toBe(rides.length);
    expect(r.noteRides.located).toBe(rides.length);
    for (const ride of found) {
      const n = rides.find(x => x.id === ride.note!.noteRideId)!;
      expect([ride.startMs, ride.endMs, ride.km, ride.pickup.label, ride.dropoff.label]).toEqual([n.startMs, n.endMs, n.km, FROM, TO]);
      expect(sameKey(ride.pickup, FROM_POINT) && sameKey(ride.dropoff, TO_POINT)).toBe(true);
    }
  });

  it('the ride before it ends where the drive to the typed pickup, with its margin, fits before the typed start', () => {
    const befores = found.map(ride => ({ ride, ...around(r, ride) })).filter(x => x.at > 0);
    expect(befores.length).toBeGreaterThan(0);
    for (const { ride, list, at } of befores) {
      const prev = list[at - 1];
      const leg = ESTIMATE_TRAVEL_MODEL.drive(prev.dropoff, ride.pickup, localHour(prev.endMs as number))!;
      expect((ride.startMs as number) - (prev.endMs as number)).toBeGreaterThanOrEqual(pickupDriveSeconds(leg.seconds, DEFAULT_OPTIONS) * 1000);
    }
  });

  it('the ride before it does not end by driving to the base: the car is never sent home before a located typed ride', () => {
    const toBase = r.repositioning.filter(l => l.purpose === 'to_base' && found.some(x => x.tripId === l.nextTripId));
    expect(toBase).toEqual([]);
    const toTyped = r.repositioning.filter(l => found.some(x => x.tripId === l.nextTripId) && l.previousTripId !== null);
    expect(toTyped.length).toBeGreaterThan(0);
    for (const leg of toTyped) expect(leg.purpose).toBe('to_pickup');
  });

  it('the ride after it starts from the typed drop-off, never from the base', () => {
    const afters = found.map(ride => ({ ride, ...around(r, ride) })).filter(x => x.at >= 0 && x.at < x.list.length - 1);
    expect(afters.length).toBeGreaterThan(0);
    for (const { ride, list, at } of afters) {
      const next = list[at + 1];
      const leg = ESTIMATE_TRAVEL_MODEL.drive(ride.dropoff, next.pickup, localHour(ride.endMs as number))!;
      expect((next.startMs as number) - (ride.endMs as number)).toBeGreaterThanOrEqual(pickupDriveSeconds(leg.seconds, DEFAULT_OPTIONS) * 1000);
    }
    const fromBase = r.repositioning.filter(l => l.purpose === 'from_base' && found.some(x => x.tripId === l.previousTripId));
    expect(fromBase).toEqual([]);
    // The first empty drive after the typed ride leaves its drop-off (a second one may leave a waiting position).
    const firstAfter = new Map<string, (typeof r.repositioning)[number]>();
    for (const leg of r.repositioning.filter(l => found.some(x => x.tripId === l.previousTripId))) {
      const seen = firstAfter.get(leg.previousTripId!);
      if (!seen || seen.departMs > leg.departMs) firstAfter.set(leg.previousTripId!, leg);
    }
    expect(firstAfter.size).toBeGreaterThan(0);
    for (const leg of firstAfter.values()) expect(leg.from.label).toBe(TO);
  });

  it('keeps every rule: the month has no violation', () => {
    expect(r.violations).toEqual([]);
    expect(validateFullMonth(r.month, r.period, new Map(), r.provenance.settings)).toEqual([]);
  });

  it('the read-back catches a ride before it that leaves too little time to reach the typed pickup', () => {
    const { ride, list, at } = found.map(x => ({ ride: x, ...around(r, x) })).find(x => x.at > 0)!;
    const prev = list[at - 1];
    // The previous ride now ends one minute before the typed start: no drive of a few km fits that.
    const late = { ...prev, endMs: (ride.startMs as number) - 60_000 };
    const month = { ...r.month, rides: r.month.rides.map(x => (x === prev ? late : x)) };
    const found2 = validateRides(month, BASE, ESTIMATE_TRAVEL_MODEL, DEFAULT_OPTIONS, undefined, false)
      .filter(v => v.includes('pickup of the typed ride'));
    expect(found2).toHaveLength(1);
  });
});

describe('a duty whose only ride is a located typed one', () => {
  // A driver whose planning is off: the plan gives the day no minutes to grow to (since 28.12.2026 every fixed ride asks
  // its day of the plan, so a driver with hours would get rides around it, see realTripsInDuty.test.ts), so the duty is
  // the ride and the drives around it, nothing else.
  const idle = { drivers: DRIVERS.map(d => ({ ...d, planning_enabled: false })) };
  const sat = typed({ startMs: Date.parse('2026-09-12T08:00:00Z'), endMs: Date.parse('2026-09-12T08:30:00Z') });
  const r = run([sat], { addressPoints: POINTS, ...idle });
  const ride = typedIn(r)[0];
  const shift = r.month.shifts.find(s => s.id === ride.shiftId)!;

  it('opens early enough for the drive from the base to the typed pickup, with its margin', () => {
    const leg = ESTIMATE_TRAVEL_MODEL.drive(BASE, FROM_POINT, localHour(sat.startMs))!;
    expect(sat.startMs - shift.startMs).toBe(pickupDriveSeconds(leg.seconds, DEFAULT_OPTIONS) * 1000);
    expect(r.violations).toEqual([]);
  });

  it('with return to base the duty lasts until the car is home from the typed drop-off', () => {
    const r2 = run([sat], { addressPoints: POINTS, returnToBase: true, ...idle });
    const ride2 = typedIn(r2)[0];
    const shift2 = r2.month.shifts.find(s => s.id === ride2.shiftId)!;
    const home = ESTIMATE_TRAVEL_MODEL.drive(TO_POINT, BASE, localHour(sat.endMs))!;
    expect(shift2.plannedEndMs).toBe(sat.endMs + emptyDriveSeconds(home.seconds, DEFAULT_OPTIONS) * 1000);
    expect(r2.violations).toEqual([]);
  });
});

describe('the break after a located typed ride starts when the car is home', () => {
  const lead = pickupDriveSeconds(0, DEFAULT_OPTIONS) * 1000;
  const a = typed({ startMs: Date.parse('2026-09-08T05:00:00Z'), endMs: Date.parse('2026-09-08T08:00:00Z') });
  const b = typed({ startMs: Date.parse('2026-09-08T11:00:00Z'), endMs: Date.parse('2026-09-08T12:30:00Z') });
  const drives = { leadMs: 25 * 60_000, homeMs: 20 * 60_000 };

  it('in the layout: the break opens after the drive home, and the next part opens the drive from the base before its ride', () => {
    const out = layoutDuty([a, b], lead, () => drives);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.layout.startMs).toBe(a.startMs - drives.leadMs);
    expect(out.layout.breakAt).toEqual({ startMs: a.endMs + drives.homeMs, endMs: a.endMs + drives.homeMs + 30 * 60_000 });
  });

  it('without located places the layout is the one it always was', () => {
    const out = layoutDuty([a, b], lead);
    expect(out).toEqual(layoutDuty([a, b], lead, () => null));
    if (!out.ok) return;
    expect(out.layout.breakAt).toEqual({ startMs: a.endMs, endMs: a.endMs + 30 * 60_000 });
  });

  it('a gap that holds the break but not the drives around it refuses the duty', () => {
    const tight = typed({ startMs: a.endMs + 50 * 60_000, endMs: a.endMs + 200 * 60_000 });
    expect(layoutDuty([a, tight], lead).ok).toBe(true);
    expect(layoutDuty([a, tight], lead, () => drives)).toEqual({ ok: false, reason: 'break_impossible' });
  });

  it('in the month: part 1 lasts until the car is home and the read-back holds the way home', () => {
    const r = run([a, b], { addressPoints: POINTS });
    const parts = r.month.shifts.filter(s => s.fromNote && s.part !== undefined).sort((x, y) => x.startMs - y.startMs);
    expect(parts).toHaveLength(2);
    const home = ESTIMATE_TRAVEL_MODEL.drive(TO_POINT, BASE, localHour(a.endMs))!;
    expect(parts[0].breakAfter!.startMs).toBeGreaterThanOrEqual(a.endMs + emptyDriveSeconds(home.seconds, DEFAULT_OPTIONS) * 1000);
    expect(r.violations).toEqual([]);
  });
});

describe('a typed ride without located places is the ride it was', () => {
  const rides = [typed(), typed({ startMs: Date.parse('2026-09-08T09:30:00Z'), endMs: Date.parse('2026-09-08T10:10:00Z') })];
  const plain = run(rides);

  it('a map without its addresses, or with only one of them, gives the month it always gave, byte for byte', () => {
    const onlyOne = new Map([[addressKey(FROM), FROM_POINT]]);
    for (const points of [new Map<string, GeoPoint>(), onlyOne]) {
      const r = run(rides, { addressPoints: points });
      expect(bookRows(r)).toEqual(bookRows(plain));
      expect(r.provenance.runId).toBe(plain.provenance.runId);
      expect(r.noteRides.located).toBeUndefined();
    }
  });

  it('mutation control: located places change the month and its run id', () => {
    const r = run(rides, { addressPoints: POINTS });
    expect(r.provenance.runId).not.toBe(plain.provenance.runId);
    expect(typedIn(r).every(x => sameKey(x.pickup, FROM_POINT))).toBe(true);
    expect(typedIn(plain).every(x => sameKey(x.pickup, BASE) && sameKey(x.dropoff, BASE))).toBe(true);
  });
});

/**
 * 28.12.2026, from the mutation controls of b96ec0c4: three rules no test above pinned. Two located typed rides in one part
 * (every test above has one per part), and the read-back's opening and closing legs of a located typed ride, which the tests
 * above only meet through "no violation", a result a weaker check never breaks.
 */
describe('between two located typed rides in one part', () => {
  const days = ['2026-09-08', '2026-09-09', '2026-09-10'];
  const rides = days.flatMap(d => [
    typed({ startMs: Date.parse(`${d}T07:00:00Z`), endMs: Date.parse(`${d}T07:30:00Z`) }),
    typed({ startMs: Date.parse(`${d}T09:00:00Z`), endMs: Date.parse(`${d}T09:30:00Z`) }),
  ]);
  const r = run(rides, { addressPoints: POINTS });

  it('the ride after the first one leaves from its drop-off, never from the base', () => {
    const between = typedIn(r).map(x => ({ x, ...around(r, x) }))
      .filter(({ list, at }) => at >= 0 && at < list.length - 1 && !isNoteRide(list[at + 1]) && list.slice(at + 1).some(isNoteRide));
    expect(between.length).toBeGreaterThan(0);
    for (const { x, list, at } of between) {
      const next = list[at + 1];
      expect(sameKey(next.vehiclePosition, BASE)).toBe(false);
      const leg = ESTIMATE_TRAVEL_MODEL.drive(x.dropoff, next.pickup, localHour(x.endMs as number))!;
      expect((next.startMs as number) - (x.endMs as number)).toBeGreaterThanOrEqual(pickupDriveSeconds(leg.seconds, DEFAULT_OPTIONS) * 1000);
    }
    expect(r.violations).toEqual([]);
  });
});

describe('the read-back of a duty whose only ride is a located typed one', () => {
  // Planning off, so the duty is the typed ride alone and that ride both opens and closes its shift.
  const IDLE = { drivers: DRIVERS.map(d => ({ ...d, planning_enabled: false })) };
  const sat = typed({ startMs: Date.parse('2026-09-12T08:00:00Z'), endMs: Date.parse('2026-09-12T08:30:00Z') });

  it('catches a duty that opens too late for the drive from the base to the typed pickup', () => {
    const r = run([sat], { addressPoints: POINTS, ...IDLE });
    const shift = r.month.shifts.find(s => s.id === typedIn(r)[0].shiftId)!;
    const late = { ...shift, startMs: sat.startMs - 60_000 };
    const month = { ...r.month, shifts: r.month.shifts.map(s => (s === shift ? late : s)) };
    const found = validateRides(month, BASE, ESTIMATE_TRAVEL_MODEL, DEFAULT_OPTIONS, undefined, false)
      .filter(v => v.startsWith(`${shift.id}: the first ride starts`));
    expect(found).toHaveLength(1);
  });

  it('with return to base, catches a duty that ends before the car is home from the typed drop-off', () => {
    const r = run([sat], { addressPoints: POINTS, returnToBase: true, ...IDLE });
    const shift = r.month.shifts.find(s => s.id === typedIn(r)[0].shiftId)!;
    const early = { ...shift, endMs: sat.endMs, plannedEndMs: sat.endMs };
    const month = { ...r.month, shifts: r.month.shifts.map(s => (s === shift ? early : s)) };
    const found = validateRides(month, BASE, ESTIMATE_TRAVEL_MODEL, DEFAULT_OPTIONS, undefined, true)
      .filter(v => v.startsWith(`${shift.id}: `) && /back at the base|drive back to the base/.test(v));
    expect(found).toHaveLength(2);
  });
});
