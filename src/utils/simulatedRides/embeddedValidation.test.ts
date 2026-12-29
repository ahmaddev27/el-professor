import { describe, expect, it } from 'vitest';
import { DEFAULT_OPTIONS, validateRides } from './generator';
import { pickupDriveSeconds, emptyDriveSeconds } from './repositioning';
import type { TravelModel } from './travelModel';
import type { EmbeddedTrip, GeneratedMonth, GeoPoint, PoolAddress, SimRide, SimShift } from './types';

/**
 * 28.12.2026: the read-back of a shift that carries real trips (`SimShift.embedded`). Hand-built months on a
 * travel model that drives every leg in DRIVE seconds, so each gap can be set to the second. Invented data only.
 */

const BASE: GeoPoint = { lat: 51.0, lon: 7.0 };
const LIMITS = { minMinutes: 0, maxMinutes: 100000, maxPerVehicleDay: 3 } as const;
const DRIVE = 600;
const NEEDED_PICKUP = pickupDriveSeconds(DRIVE, DEFAULT_OPTIONS);
const NEEDED_HOME = emptyDriveSeconds(DRIVE, DEFAULT_OPTIONS);
const T0 = Date.parse('2026-09-08T06:00:00Z');
const MIN = 60_000;

const place = (label: string, lat: number): PoolAddress => ({ label, lat, lon: 7.1 });
const P1 = place('Teststraße 1, 42651 Teststadt', 51.01);
const D1 = place('Teststraße 2, 42651 Teststadt', 51.02);
const TP = place('Probeweg 3, 42651 Teststadt', 51.03);
const TD = place('Probeweg 4, 42651 Teststadt', 51.04);
const P2 = place('Musterweg 5, 42651 Teststadt', 51.05);
const D2 = place('Musterweg 6, 42651 Teststadt', 51.06);

const key = (p: GeoPoint): string => `${p.lat}|${p.lon}`;

function model(missing: readonly GeoPoint[] = []): TravelModel {
  const blocked = new Set(missing.map(key));
  return {
    source: 'test', measured: false,
    drive: (from, to) => (blocked.has(key(from)) || blocked.has(key(to)) ? null : { seconds: key(from) === key(to) ? 0 : DRIVE, km: 5 }),
    ride: () => ({ seconds: 300, km: 5 }),
  };
}

function ride(id: string, pickup: PoolAddress, dropoff: PoolAddress, startMs: number, endMs: number): SimRide {
  return {
    tripId: id, shiftId: 'S1', vehicle: { plate: 'XX-TEST-1', type: 'Mietwagen' }, driver: { name: 'Fahrer Test' }, status: 'completed',
    orderReceivedMs: startMs - 2 * MIN, orderTransmittedMs: startMs - 1 * MIN, plannedPickupMs: null, startMs, endMs,
    vehiclePosition: BASE, pickup, dropoff, fare: 10, tip: 0, km: 5, payment: 'App', prebooked: false,
  };
}

function trip(startMs: number, endMs: number, pickup = TP, dropoff = TD): EmbeddedTrip {
  return { tripId: 'trip-1', pickup, dropoff, startMs, endMs, routeKm: null };
}

function month(rides: SimRide[], embedded: EmbeddedTrip[], over: Partial<SimShift> = {}): GeneratedMonth {
  const shift: SimShift = {
    id: 'S1', vehicle: { plate: 'XX-TEST-1', type: 'Mietwagen' }, driver: { name: 'Fahrer Test' }, operatingDay: '2026-09-08',
    startMs: T0, endMs: T0 + 300 * MIN, plannedEndMs: T0 + 300 * MIN, ...over,
    ...(embedded.length > 0 ? { embedded } : {}),
  };
  return { shifts: [shift], rides, droppedShifts: 0 };
}

const check = (m: GeneratedMonth, travel = model(), returnToBase = false): string[] =>
  validateRides(m, BASE, travel, DEFAULT_OPTIONS, LIMITS, returnToBase);

/** r1 (+20..+40 min), the trip, r2: every gap as asked, in seconds beyond what the drive needs. */
function middle(slackBefore = 0, slackAfter = 0): GeneratedMonth {
  const r1End = T0 + 40 * MIN;
  const tripStart = r1End + (NEEDED_PICKUP + slackBefore) * 1000;
  const tripEnd = tripStart + 30 * MIN;
  const r2Start = tripEnd + (NEEDED_PICKUP + slackAfter) * 1000;
  return month([
    ride('r1', P1, D1, T0 + 20 * MIN, r1End),
    ride('r2', P2, D2, r2Start, r2Start + 20 * MIN),
  ], [trip(tripStart, tripEnd)]);
}

describe('a shift with a real trip in the middle', () => {
  it('passes when both drives fit exactly', () => {
    expect(check(middle())).toEqual([]);
  });

  it('gives exactly one message when the ride before ends 1 minute too late', () => {
    const late = middle(-60);
    expect(check(late)).toEqual([`S1: the car reaches the pickup of the real trip trip-1 60s late`]);
  });

  it('gives exactly one message when the ride after starts 1 minute too soon', () => {
    expect(check(middle(0, -60))).toEqual([`S1: the ride after the real trip starts ${NEEDED_PICKUP - 60}s after it, short of the ${NEEDED_PICKUP}s from its drop-off`]);
  });

  it('reports a missing route to the pickup', () => {
    expect(check(middle(), model([TP]))).toEqual([`S1: no test route from the drop-off to the pickup of the real trip trip-1`]);
  });

  it('reports a missing route from the drop-off', () => {
    expect(check(middle(), model([TD]))).toEqual([`S1: no test route from the drop-off of the real trip trip-1 to the next pickup`]);
  });

  it('does not fire "the first ride does not start from the base" on the ride after an opening trip', () => {
    const start = T0 + NEEDED_PICKUP * 1000;
    const end = start + 30 * MIN;
    const r = ride('r2', P2, D2, end + NEEDED_PICKUP * 1000, end + NEEDED_PICKUP * 1000 + 20 * MIN);
    r.vehiclePosition = TD;
    expect(check(month([r], [trip(start, end)]))).toEqual([]);
  });
});

describe('a real trip that opens or closes the shift', () => {
  it('opening: the drive from the base must fit from the shift start', () => {
    const start = T0 + (NEEDED_PICKUP - 60) * 1000;
    const end = start + 30 * MIN;
    const m = month([], [trip(start, end)]);
    expect(check(m)).toEqual([`S1: the real trip trip-1 starts ${NEEDED_PICKUP - 60}s after the shift, short of the ${NEEDED_PICKUP}s the drive from the base and its margin need`]);
  });

  it('closing with return to base: the drive home must end by the planned end', () => {
    const start = T0 + 30 * MIN;
    const end = start + 30 * MIN;
    const fits = month([], [trip(start, end)], { endMs: end + NEEDED_HOME * 1000, plannedEndMs: end + NEEDED_HOME * 1000 });
    expect(check(fits, model(), true)).toEqual([]);
    const tight = month([], [trip(start, end)], { endMs: end + NEEDED_HOME * 1000, plannedEndMs: end + (NEEDED_HOME - 60) * 1000 });
    expect(check(tight, model(), true)).toEqual([
      `S1: the drive back to the base and its margin need ${NEEDED_HOME}s, more than the ${NEEDED_HOME - 60}s left of the shift after the real trip trip-1`,
    ]);
  });

  it('closing is not asked when the shift does not return to base', () => {
    const start = T0 + 30 * MIN;
    const m = month([], [trip(start, start + 30 * MIN)], { endMs: start + 31 * MIN, plannedEndMs: start + 31 * MIN });
    expect(check(m, model(), false)).toEqual([]);
  });
});

describe('a real trip that does not fit the shift', () => {
  it('outside the shift span is reported', () => {
    const m = month([], [trip(T0 + 290 * MIN, T0 + 310 * MIN)]);
    expect(check(m)).toEqual(['S1: the real trip trip-1 lies outside the shift']);
  });

  it('overlapping a ride is reported', () => {
    const r1 = ride('r1', P1, D1, T0 + 20 * MIN, T0 + 60 * MIN);
    const m = month([r1], [trip(T0 + 50 * MIN, T0 + 80 * MIN)]);
    expect(check(m)).toEqual(['S1: a ride and the real trip trip-1 overlap']);
  });
});

describe('a month without embedded trips', () => {
  it('gives the list it gave before: a ride that starts too soon after the previous one', () => {
    const r1 = ride('r1', P1, D1, T0 + 20 * MIN, T0 + 40 * MIN);
    const r2 = ride('r2', P2, D2, T0 + 41 * MIN, T0 + 61 * MIN);
    const found = check(month([r1, r2], []));
    expect(found).toEqual([
      'S1: gap of 60s before ride 2 is shorter than the 795s the distance and its margin need',
      'S1: gap of 60s before ride 2 is shorter than the 1545s its two legs and their margins need',
      'S1: the order for ride 2 reached the car 0s after the last ride, before the 750s drive to its position',
      'S1: ride 2 starts 60s after its order, short of the 795s drive to the Abholort and its margin',
    ]);
  });
});
