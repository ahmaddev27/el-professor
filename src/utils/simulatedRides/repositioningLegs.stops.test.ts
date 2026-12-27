import { describe, expect, it } from 'vitest';
import { buildRepositioningLegs, type LegContext } from './repositioningLegs';
import { legStopOverlaps } from './fullMonth';
import { ESTIMATE_TRAVEL_MODEL } from './travelModel';
import { DEFAULT_OPTIONS } from './generator';

/**
 * Review of 26.12.2026, cause 1: an empty drive never runs into a note's stop. The car waits the stop out where it
 * stood, so the legs after it leave at the stop's end and ask the route at the hour in which the ride before ended (the hour every checker reads). Invented data.
 *
 * Mutation controls (seen to fail): `leaveAfterStops` returning `fromMs` fails the first three tests;
 * `legStopOverlaps` returning [] fails the read-back test; using the stop's end for `hourMs` fails the hour test.
 */
const at = (hhmmss: string): number => Date.parse(`2026-09-08T${hhmmss}+02:00`);
const place = (lat: number, lon: number, label: string) => ({ lat, lon, label });
const BASE = place(51.0, 7.0, 'Base');
const A = place(51.01, 7.01, 'A');
const B = place(51.02, 7.02, 'B');
const shift = { id: 's1', driver: { id: 'd1', name: 'Driver One' }, vehicle: { plate: 'XX-1' }, startMs: at('13:00:00'), endMs: at('16:00:00'), plannedEndMs: at('16:00:00'), operatingDay: '2026-09-08' } as never;
const ride = (id: string, from: typeof A, to: typeof A, order: number, start: number, end: number) =>
  ({ tripId: id, shiftId: 's1', status: 'completed', pickup: from, dropoff: to, vehiclePosition: from, orderTransmittedMs: order, startMs: start, endMs: end, driver: { id: 'd1' } }) as never;
const stop = { startMs: at('13:40:00'), endMs: at('13:50:00'), noteId: 'n1', carId: null };
const stops = new Map([['d1', new Map([['2026-09-08', [stop]]])]]);
const hours: number[] = [];
const spyTravel = { ...ESTIMATE_TRAVEL_MODEL, drive: (a: never, b: never, hour: number) => { hours.push(hour); return ESTIMATE_TRAVEL_MODEL.drive(a, b, hour); } } as never;
const ctx = (withStops: boolean, travel = ESTIMATE_TRAVEL_MODEL as never): LegContext => ({
  base: BASE, baseLabel: 'Base', travel, margins: DEFAULT_OPTIONS, tenantId: null, vehicleIdByPlate: new Map(), seed: 1, runId: 'x',
  returnToBase: true, ...(withStops ? { stops } : {}),
});
const first = ride('r1', A, B, at('13:20:00'), at('13:25:00'), at('13:39:57'));
const second = ride('r2', A, B, at('13:55:00'), at('14:00:00'), at('14:20:00'));

describe('empty drives and a stop', () => {
  it('a ride ending 13:39:57 and a stop 13:40-13:50: no leg leaves before the stop ends', () => {
    const legs = buildRepositioningLegs([shift], [first, second], ctx(true));
    const after = legs.filter(l => l.previousTripId === 'r1');
    expect(after.length).toBeGreaterThan(0);
    for (const l of after) expect(l.departMs).toBeGreaterThanOrEqual(stop.endMs);
    expect(legStopOverlaps(legs, [shift], stops)).toEqual([]);
  });

  it('without the stop the same month leaves at the ride end (the control)', () => {
    const legs = buildRepositioningLegs([shift], [first, second], ctx(false));
    expect(legs.find(l => l.previousTripId === 'r1')!.departMs).toBe(at('13:39:57'));
    expect(legStopOverlaps(legs, [shift], stops).length).toBeGreaterThan(0);
  });

  it('a stop before the first order: the drive from the base leaves after it', () => {
    const early = { startMs: at('13:05:00'), endMs: at('13:12:00'), noteId: 'n2', carId: null };
    const m = new Map([['d1', new Map([['2026-09-08', [early]]])]]);
    const legs = buildRepositioningLegs([shift], [first], { ...ctx(true), stops: m });
    expect(legs.find(l => l.purpose === 'from_base')!.departMs).toBe(early.endMs);
  });

  it('a stop after the last ride: the drive to the base leaves after it', () => {
    const late = { startMs: at('14:25:00'), endMs: at('14:35:00'), noteId: 'n3', carId: null };
    const m = new Map([['d1', new Map([['2026-09-08', [late]]])]]);
    const legs = buildRepositioningLegs([shift], [second], { ...ctx(true), stops: m });
    expect(legs.find(l => l.purpose === 'to_base')!.departMs).toBe(late.endMs);
  });

  it('a stop across a full hour leaves at its end but asks the route at the hour the ride before ended (review 26.12, point 1)', () => {
    hours.length = 0;
    const across = { startMs: at('13:40:00'), endMs: at('14:10:00'), noteId: 'n4', carId: null };
    const m = new Map([['d1', new Map([['2026-09-08', [across]]])]]);
    const late = ride('r2', A, B, at('14:15:00'), at('14:20:00'), at('15:30:00'));
    const withStop = buildRepositioningLegs([shift], [first, late], { ...ctx(true, spyTravel), stops: m });
    const hoursWithStop = [...hours];
    hours.length = 0;
    buildRepositioningLegs([shift], [first, late], ctx(false, spyTravel));
    // The hours are the ones the checkers read: the same with and without the stop ...
    expect(hoursWithStop).toEqual([...hours]);
    // ... while the car still leaves only when the stop is over.
    expect(withStop.find(l => l.previousTripId === 'r1')!.departMs).toBe(across.endMs);
  });
});
