import { describe, expect, it } from 'vitest';
import { checkRealTrips, generateFullMonth, type FullMonthDriver, type FullMonthInput } from './fullMonth';
import { ESTIMATE_TRAVEL_MODEL, pointKey } from './travelModel';
import { syntheticPool } from '../../test-utils/syntheticPool';
import type { StructuredNote } from '../monatsplanungPhase3';
import type { RealTripsRead } from './realTrips';
import { addressKey, type AddressPoints } from './fixedPlaces';

const driverId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const plate = 'XX T 15';
const day = '2026-11-14';
const base = { lat: 51.1657, lon: 7.0671 };
const note: StructuredNote = {
  id: 'note-control', driver_id: driverId, note_type: 'kontrolle', note_text: 'Kontrolle',
  note_planning_behavior: 'must_include_in_plan', is_full_day: false,
  start_date: day, end_date: day, start_time: '02:30', end_time: '05:30', note_date: null,
};

const realTrips: RealTripsRead = {
  trips: [{
    label: 'IMPORTIERT', tripId: 'real-1', importId: 'import-real-1', tripDate: day,
    startMs: Date.parse(`${day}T04:41:00+01:00`), endMs: Date.parse(`${day}T04:52:00+01:00`),
    startTime: '04:41', endTime: '04:52', operatingDay: day, dayFrom: 'start_at',
    driverId, driverName: 'Fahrer Eins', identity: 'driver_id', plate,
    pickup: 'A', destination: 'B', fareCents: 1000, tipCents: 0, fareStoredCents: 1000,
    tipStoredCents: 0, cashCents: 0, onlineCents: 1000, actionCents: 0,
    status: 'completed', canceled: false, declinedFeeCents: 0, sourceRowKey: null,
    raw: null, orderTransmittedMs: null,
  }],
  days: new Map([[driverId, new Set([day])]]), unattributed: [], unreadableAmounts: [], simulatedSkipped: 0, outsideMonth: 0,
};

const addressPoints: AddressPoints = new Map([
  [addressKey('A'), { lat: 51.17, lon: 7.08 }],
  [addressKey('B'), { lat: 51.18, lon: 7.09 }],
]);

const input: FullMonthInput = {
  year: 2026, month: 11, base, baseSource: 'saved_point', pool: syntheticPool(2500, { zip: '42651', city: 'Solingen', center: base }),
  vehicles: [{ id: 'vehicle-1', plate, type: 'Mietwagen' }],
  drivers: [{ id: driverId, name: 'Fahrer Eins', planning_min_salary: 600, planning_max_salary: 1200, planning_hourly_rate: 13 } satisfies FullMonthDriver],
  driverNotesMap: new Map([[driverId, [note]]]), seed: 4711, shiftsPerVehicleDay: 3,
  travel: { source: 'test-router', measured: true, drive: ESTIMATE_TRAVEL_MODEL.drive, ride: ESTIMATE_TRAVEL_MODEL.ride }, realTrips, addressPoints,
  noteTripLinks: new Map([['note-control', ['real-1']]]),
};

describe('a duty bridged around one real ride', () => {
  it('keeps the generated duty around the imported ride', () => {
    const out = generateFullMonth(input);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const dayStart = Date.parse(`${day}T00:00:00+01:00`);
    const dayEnd = Date.parse(`${day}T24:00:00+01:00`);
    const rides = out.result.month.rides.filter(r => r.startMs !== null && r.startMs >= dayStart && r.startMs < dayEnd);
    const shifts = out.result.month.shifts.filter(s => s.operatingDay === day).sort((a, b) => a.startMs - b.startMs);
    const realStart = Date.parse(`${day}T04:41:00+01:00`);
    const realEnd = Date.parse(`${day}T04:52:00+01:00`);
    expect(shifts.some(s => s.endMs <= realStart)).toBe(true);
    expect(shifts.some(s => s.startMs >= realEnd)).toBe(true);
    expect(rides.every(r => r.startMs === null || r.endMs === null || r.endMs <= realStart || r.startMs >= realEnd)).toBe(true);
    expect(shifts.every(s => s.vehicle.type === 'Mietwagen' && s.operatingDay === day)).toBe(true);
    expect(Math.max(...shifts.map(s => s.plannedEndMs ?? s.endMs)) - Math.min(...shifts.map(s => s.startMs))).toBeLessThanOrEqual(4 * 60 * 60_000);
    expect(checkRealTrips(out.result.month, realTrips, out.result.provenance.options)).toEqual([]);
    expect(shifts.every(s => s.bridgedRealTripId === 'real-1')).toBe(true);
    const before = shifts.find(s => s.id.endsWith('.before'))!;
    const after = shifts.find(s => s.id.endsWith('.after'))!;
    const generatedBefore = rides.filter(r => r.shiftId === before.id);
    const generatedAfter = rides.filter(r => r.shiftId === after.id);
    expect(generatedBefore.length).toBeGreaterThan(0);
    expect(generatedAfter.length).toBeGreaterThan(0);
    expect(generatedBefore[0]?.vehiclePosition).toEqual(base);
    expect(generatedBefore[generatedBefore.length - 1]?.endMs).toBeLessThanOrEqual(realStart);
    expect(generatedAfter[0]?.startMs).toBeGreaterThanOrEqual(realEnd);
    expect(generatedBefore[generatedBefore.length - 1]?.dropoff.label).toBe('A');
    expect(generatedAfter[0]?.pickup.label).toBe('B');
  });

  it('builds around the imported trip without a note link', () => {
    const out = generateFullMonth({ ...input, driverNotesMap: new Map(), noteTripLinks: new Map() });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shifts = out.result.month.shifts.filter(s => s.operatingDay === day).sort((a, b) => a.startMs - b.startMs);
    const rides = out.result.month.rides.filter(r => r.shiftId.startsWith('N'));
    const realStart = Date.parse(`${day}T04:41:00+01:00`);
    const realEnd = Date.parse(`${day}T04:52:00+01:00`);
    expect(shifts.some(s => s.embedded?.some(e => e.tripId === 'real-1'))).toBe(true);
    expect(rides[0]?.vehiclePosition).toEqual(base);
    const before = rides.filter(r => r.endMs !== null && r.endMs <= realStart).sort((a, b) => a.endMs! - b.endMs!);
    const after = rides.filter(r => r.startMs !== null && r.startMs >= realEnd).sort((a, b) => a.startMs! - b.startMs!);
    expect(before[before.length - 1]?.dropoff.label).toBe('A');
    expect(after[0]?.pickup.label).toBe('B');
  });

  it('refuses the whole bridge when the imported pickup cannot be reached', () => {
    const pickupPoint = addressPoints.get(addressKey('A'))!;
    const noRouteToPickup = {
      ...input.travel!,
      ride: (from: { lat: number; lon: number }, to: { lat: number; lon: number }, hour: number) =>
        pointKey(to) === pointKey(pickupPoint) ? null : ESTIMATE_TRAVEL_MODEL.ride(from, to, hour),
    };
    const out = generateFullMonth({
      ...input, driverNotesMap: new Map(), noteTripLinks: new Map(), travel: noRouteToPickup,
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shifts = out.result.month.shifts.filter(s => s.operatingDay === day);
    expect(shifts.some(s => s.embedded?.some(e => e.tripId === 'real-1'))).toBe(false);
    expect(shifts.some(s => s.bridgedRealTripId === 'real-1')).toBe(false);
    expect(out.result.embeddedTrips?.rows).toContainEqual(expect.objectContaining({
      tripId: 'real-1', placed: false, reason: 'real_trip_bridge_incomplete',
    }));
  });

  it('refuses the whole bridge when no simulated ride can continue from the imported drop-off', () => {
    const dropoffPoint = addressPoints.get(addressKey('B'))!;
    const noRouteFromDropoff = {
      ...input.travel!,
      ride: (from: { lat: number; lon: number }, to: { lat: number; lon: number }, hour: number) =>
        pointKey(from) === pointKey(dropoffPoint) ? null : ESTIMATE_TRAVEL_MODEL.ride(from, to, hour),
    };
    const out = generateFullMonth({
      ...input, driverNotesMap: new Map(), noteTripLinks: new Map(), travel: noRouteFromDropoff,
    });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const shifts = out.result.month.shifts.filter(s => s.operatingDay === day);
    expect(shifts.some(s => s.embedded?.some(e => e.tripId === 'real-1'))).toBe(false);
    expect(shifts.some(s => s.bridgedRealTripId === 'real-1')).toBe(false);
    expect(out.result.embeddedTrips?.rows).toContainEqual(expect.objectContaining({
      tripId: 'real-1', placed: false, reason: 'real_trip_bridge_incomplete',
    }));
  });
});
