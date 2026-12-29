import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthResult } from './fullMonth';
import { noRealTrips, readRealTrips, type RealTripRow } from './realTrips';
import type { EmbeddedTrip, GeoPoint, PoolAddress, SimShift } from './types';
import { buildSimulatedStundennachweise } from './stundennachweisFromSim';
import { summaryOfSet } from './stundennachweisZip';
import { syntheticPool } from '../../test-utils/syntheticPool';

/** A duty that holds a real trip (28.12.2026): its minutes count once, inside the duty. Invented data only. */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { zip: '42651', city: 'Solingen', center: BASE });
const VEHICLES = [{ id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' }];
const ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRIVERS: FullMonthDriver[] = [
  { id: ID_A, name: 'Fahrer Alpha', planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 13, allowed_weekdays: [1, 2, 3, 4, 5] },
];
const out = generateFullMonth({
  year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS, driverNotesMap: new Map(),
  seed: 4242, shiftsPerVehicleDay: 3, realTrips: noRealTrips(),
});
if (!out.ok) throw new Error('generation refused');
const r = out.result;
const GENERATED_AT = new Date('2026-12-08T10:00:00Z');
const wall = (w: string): number => Date.parse(`${w.replace(' ', 'T')}+02:00`);
const at = (w: string): string => new Date(wall(w)).toISOString();

const tripRow = (id: string, from: string, to: string): RealTripRow => ({
  id, import_id: 'import-invented', trip_date: from.slice(0, 10),
  start_at: at(from), end_at: at(to), start_time: from.slice(11, 16), end_time: to.slice(11, 16),
  original_driver_id: ID_A, original_driver_name: 'Fahrer Alpha',
  car_identifier: 'XX-TB1', route_start: 'Testweg 1, 42651 Teststadt', route_end: 'Testweg 9, 42651 Teststadt',
  price_amount: '12.40', tip_amount: '0.00', cash_amount: '12.40', online_amount: '0.00', action_amount: '0.00',
  is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: `invented:${id}`, is_simulated: false,
});
const embeddedOf = (id: string, from: string, to: string): EmbeddedTrip => ({
  tripId: id, pickup: POOL[0], dropoff: POOL[1], startMs: wall(from), endMs: wall(to), routeKm: null,
});
const dutyOf = (from: string, to: string, embedded?: EmbeddedTrip[]): SimShift => {
  const tpl = r.month.shifts.find(s => s.driver.id === ID_A)!;
  return {
    ...tpl, id: `duty-${from}`, dutyId: undefined, part: undefined, breakAfter: undefined, endsAtBase: undefined,
    startMs: wall(from), endMs: wall(to), plannedEndMs: wall(to), ...(embedded ? { embedded } : {}),
  };
};
const monthOf = (shifts: SimShift[], rows: RealTripRow[]): FullMonthResult => ({
  ...r,
  month: { ...r.month, shifts },
  realTrips: readRealTrips({
    year: 2026, month: 9, rows, drivers: [{ id: ID_A, name: 'Fahrer Alpha' }], timeZone: 'Europe/Berlin', operatingDayStartHour: 4,
  }),
});
const sheetA = (res: FullMonthResult) => buildSimulatedStundennachweise(res, GENERATED_AT).sheets.find(s => s.driverId === ID_A)!;

describe('a duty that holds an embedded real trip', () => {
  const DUTY = ['2026-09-14 09:00', '2026-09-14 13:00'] as const;
  const inside = embeddedOf('t-in', '2026-09-14 10:00', '2026-09-14 10:30');
  const rows = [tripRow('t-in', '2026-09-14 10:00:00', '2026-09-14 10:30:00')];

  it('counts the trip once: the total is the duty span, not span plus trip', () => {
    const s = sheetA(monthOf([dutyOf(...DUTY, [inside])], rows));
    expect(s.exportData.totals.grundlohn).toBe(240);
    expect([s.placedMinutes, s.importedMinutes, s.importedDays]).toEqual([240, 0, []]);
    expect(s.exportData.importedDayLines).toBeUndefined();
  });

  it('names no left-out line for it and the summary has no IMPORTIERT line', () => {
    const res = monthOf([dutyOf(...DUTY, [inside])], rows);
    const set = buildSimulatedStundennachweise(res, GENERATED_AT);
    expect(set.realLeftOut).toEqual([]);
    const summary = summaryOfSet(res, set, GENERATED_AT, { companyName: 'Demo Taxi GmbH', personalnummerByDriverId: new Map() });
    expect(summary.importedLines).toEqual([]);
  });

  it('control: the same trip, not embedded, is a second block beside the duty (today\'s rule)', () => {
    const s = sheetA(monthOf([dutyOf(...DUTY)], rows));
    expect(s.importedMinutes).toBe(30);
    expect(s.importedDays).toEqual(['2026-09-14']);
  });

  it('the night hours of a duty holding a trip across 00:00-04:00 equal those of the same duty without it', () => {
    const night = ['2026-09-15 22:00', '2026-09-16 03:00'] as const;
    const trip = embeddedOf('t-n', '2026-09-16 00:30', '2026-09-16 01:30');
    const nightRows = [tripRow('t-n', '2026-09-16 00:30:00', '2026-09-16 01:30:00')];
    const plain = sheetA(monthOf([dutyOf(...night)], []));
    const held = sheetA(monthOf([dutyOf(...night, [trip])], nightRows));
    expect(held.exportData.totals).toMatchObject({ grundlohn: 300, nachtarbeit: 60, nacht04: 180 });
    expect(held.exportData.totals).toEqual(plain.exportData.totals);
    expect(held.exportData.rows).toEqual(plain.exportData.rows);
    expect([held.importedMinutes, held.importedDays]).toEqual([0, []]);
  });

  it('a trip not embedded, on another day, keeps its real block and its line', () => {
    const other = tripRow('t-out', '2026-09-05 10:00:00', '2026-09-05 10:20:00');
    const s = sheetA(monthOf([dutyOf(...DUTY, [inside])], [...rows, other]));
    expect(s.importedMinutes).toBe(20);
    expect(s.importedDays).toEqual(['2026-09-05']);
    expect(s.exportData.totals.grundlohn).toBe(260);
    expect(s.exportData.importedDayLines).toEqual(['Zeiten vom 05.09.2026 aus echten Fahrten (IMPORTIERT), erste Abfahrt bis letzte Ankunft']);
  });

  it('a month without embedded trips gives exactly the sheets it gave before', () => {
    const res = monthOf([dutyOf(...DUTY)], rows);
    const noField = { ...res, month: { ...res.month, shifts: res.month.shifts.map(s => { const copy: SimShift = { ...s }; delete copy.embedded; return copy; }) } };
    expect(buildSimulatedStundennachweise(res, GENERATED_AT)).toEqual(buildSimulatedStundennachweise(noField, GENERATED_AT));
  });
});
