import { describe, it, expect } from 'vitest';
import type { FahrtenbuchTrip } from '../hooks/useFahrtenbuch';
import {
  buildDriverHourSummary,
  resolveFinalRides,
  type DriverHourSummaryRow,
  type ShiftedRide,
  type SummaryDriverConfig,
} from './historicalDriverHourSummary';
import { computeLohnartSeconds, getGermanNationalHolidays } from './historicalWorkingHoursCleanEngine';

const GAP = 60;
const OWNER = 'DEMO Inhaber';
const A = 'DEMO Fahrer A';
const B = 'DEMO Fahrer B';
const CONFIGS: SummaryDriverConfig[] = [
  { driverId: 'd-a', driverName: A, isOwner: false, hourlyCents: 1300 },
  { driverId: 'd-o', driverName: OWNER, isOwner: true, hourlyCents: 1300 },
];

// A Sunday that is no national holiday, checked in the test below.
const SUNDAY = '2026-11-01';
const MONDAY = '2026-11-02';

function ms(date: string, hhmm: string): number {
  return Date.parse(`${date}T${hhmm}:00`);
}

let seq = 0;
function trip(driver: string, date: string, from: string, to: string, extra: Partial<FahrtenbuchTrip> = {}): FahrtenbuchTrip {
  seq += 1;
  const endDate = to < from ? nextDay(date) : date;
  return {
    id: `t-${seq}`,
    is_canceled: false,
    trip_date: date,
    start_time: from,
    end_time: to,
    assigned_driver_name: driver,
    original_driver_name: driver,
    // The end column first, as most imported rows carry it: the times are read by name.
    raw_data_json: { 'Uhrzeit des Fahrtendes': `${endDate}T${to}:00`, 'Uhrzeit des Fahrtbeginns': `${date}T${from}:00` },
    ...extra,
  } as unknown as FahrtenbuchTrip;
}

function nextDay(date: string): string {
  const d = new Date(`${date}T12:00:00`);
  d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
}

function summarize(trips: FahrtenbuchTrip[], notes = new Map<string, string>(), shifts = new Map<string, ShiftedRide>(), gap = GAP) {
  return buildDriverHourSummary(trips, shifts, notes, CONFIGS, OWNER, 2026, gap);
}

function rowOf(rows: DriverHourSummaryRow[], name: string): DriverHourSummaryRow {
  const r = rows.find(x => x.driverName === name);
  if (!r) throw new Error(`no row for ${name}`);
  return r;
}

describe('fixture dates', () => {
  it('SUNDAY is a Sunday and no national holiday', () => {
    expect(new Date(`${SUNDAY}T12:00:00`).getDay()).toBe(0);
    expect(getGermanNationalHolidays(2026).has(SUNDAY)).toBe(false);
    expect(getGermanNationalHolidays(2026).has(MONDAY)).toBe(false);
  });
});

describe('duty rule (§ 3b Abs. 3)', () => {
  it('1: one duty 22:00-01:30 in two rides gives the second ride night40', () => {
    const rows = summarize([trip(A, '2026-11-10', '22:00', '23:50'), trip(A, '2026-11-11', '00:40', '01:30')]);
    const a = rowOf(rows, A);
    expect(a.night40Sec).toBe(50 * 60);
    // control: the same ride alone (begun at its own start) has no night40
    const own = computeLohnartSeconds(ms('2026-11-11', '00:40'), ms('2026-11-11', '01:30'), new Set(), ms('2026-11-11', '00:40'));
    expect(own.night40Sec).toBe(0);
    expect(own.night25Sec).toBe(50 * 60);
  });

  it('2: two duties (gap above the limit) keep the second ride at night25', () => {
    const rows = summarize([trip(A, '2026-11-10', '19:00', '19:30'), trip(A, '2026-11-11', '00:30', '01:30')]);
    const a = rowOf(rows, A);
    expect(a.night40Sec).toBe(0);
    expect(a.night25Sec).toBe(60 * 60);
  });

  it('3: Sunday 22:00 to Monday 03:00 carries Sunday and night40; Monday alone is night25 only', () => {
    const duty = rowOf(summarize([trip(A, SUNDAY, '22:00', '23:50'), trip(A, MONDAY, '00:20', '03:00')]), A);
    // Monday 00:20-03:00 = 160 minutes carried as Sunday, and 40 % night
    expect(duty.sundaySec).toBeGreaterThanOrEqual(160 * 60);
    expect(duty.night40Sec).toBe(160 * 60);
    const alone = rowOf(summarize([trip(A, MONDAY, '00:20', '03:00')]), A);
    expect(alone.night25Sec).toBe(160 * 60);
    expect(alone.night40Sec).toBe(0);
    expect(alone.sundaySec).toBe(0);
  });

  it('4: a note-reassigned ride at 00:40 is night25 alone, night40 after an earlier ride of the override driver', () => {
    const lone = trip(A, '2026-11-11', '00:40', '01:30');
    const loneNotes = new Map([[lone.id, B]]);
    expect(rowOf(summarize([lone], loneNotes), B).night25Sec).toBe(50 * 60);
    expect(rowOf(summarize([lone], loneNotes), B).night40Sec).toBe(0);

    const late = trip(A, '2026-11-11', '00:40', '01:30');
    const earlier = trip(B, '2026-11-10', '22:30', '23:55');
    const rows = summarize([earlier, late], new Map([[late.id, B]]));
    expect(rowOf(rows, B).night40Sec).toBe(50 * 60);
    expect(rowOf(rows, B).night25Sec).toBe(55 * 60); // only the earlier ride's 23:00-23:55 (22:30-23:00 is base)
  });

  it('5: a vehicle switch across midnight stays one duty', () => {
    const rows = summarize([
      trip(A, '2026-11-10', '23:00', '23:50', { car_identifier: 'DEMO-1' } as Partial<FahrtenbuchTrip>),
      trip(A, '2026-11-11', '00:10', '02:00', { car_identifier: 'DEMO-2' } as Partial<FahrtenbuchTrip>),
    ]);
    expect(rowOf(rows, A).night40Sec).toBe(110 * 60);
  });

  it('an overlapping long ride cannot split a duty (latest end, not previous end)', () => {
    const rows = summarize([
      trip(A, '2026-11-10', '22:00', '23:55'),
      trip(A, '2026-11-10', '22:10', '22:20'),
      trip(A, '2026-11-11', '00:30', '01:00'),
    ]);
    expect(rowOf(rows, A).night40Sec).toBe(30 * 60);
  });
});

describe('resolver parity with the export loop', () => {
  it('6: shifted, note-reassigned, protected and regular rides carry what the export writes', () => {
    const shifted = trip(A, '2026-11-10', '10:00', '11:00');
    const noted = trip(A, '2026-11-10', '12:00', '13:00');
    const protectedRide = trip(A, '2026-11-10', '14:00', '15:00', { protectedOriginalDriverId: null } as Partial<FahrtenbuchTrip>);
    const regular = trip(B, '2026-11-10', '16:00', '17:00');
    const shiftedAndProtected = trip(A, '2026-11-10', '18:00', '19:00', { protectedOriginalDriverId: null } as Partial<FahrtenbuchTrip>);
    const notedAndProtected = trip(B, '2026-11-10', '20:00', '21:00', { protectedOriginalDriverId: null } as Partial<FahrtenbuchTrip>);
    const shifts = new Map<string, ShiftedRide>([
      [shifted.id, { newDriver: B, newStartMs: ms('2026-11-10', '09:00'), newEndMs: ms('2026-11-10', '09:45') }],
      [shiftedAndProtected.id, { newDriver: B, newStartMs: ms('2026-11-10', '05:00'), newEndMs: ms('2026-11-10', '06:00') }],
    ]);
    const notes = new Map([[noted.id, B], [notedAndProtected.id, A]]);
    const trips = [shifted, noted, protectedRide, regular, shiftedAndProtected, notedAndProtected];

    // By hand from the export loop (:4399-4430): a protected row is written as imported;
    // a shifted row gets the owner name and the new times; a note renames a row that
    // is neither shifted nor protected; every other row keeps its imported driver.
    const expected = [
      { tripId: shifted.id, driver: OWNER, startMs: ms('2026-11-10', '09:00'), endMs: ms('2026-11-10', '09:45') },
      { tripId: noted.id, driver: B, startMs: ms('2026-11-10', '12:00'), endMs: ms('2026-11-10', '13:00') },
      { tripId: protectedRide.id, driver: A, startMs: ms('2026-11-10', '14:00'), endMs: ms('2026-11-10', '15:00') },
      { tripId: regular.id, driver: B, startMs: ms('2026-11-10', '16:00'), endMs: ms('2026-11-10', '17:00') },
      { tripId: shiftedAndProtected.id, driver: A, startMs: ms('2026-11-10', '18:00'), endMs: ms('2026-11-10', '19:00') },
      { tripId: notedAndProtected.id, driver: B, startMs: ms('2026-11-10', '20:00'), endMs: ms('2026-11-10', '21:00') },
    ];
    expect(resolveFinalRides(trips, shifts, notes, OWNER)).toEqual(expected);
  });
});

describe('totals invariant', () => {
  it('7: total and base seconds per driver equal the old per-ride sums', () => {
    const trips = [
      trip(A, SUNDAY, '22:00', '23:50'), trip(A, MONDAY, '00:20', '03:00'), trip(A, MONDAY, '14:00', '17:30'),
      trip(B, '2026-11-10', '22:00', '23:50'), trip(B, '2026-11-11', '00:40', '01:30'), trip(B, '2026-11-11', '05:00', '09:00'),
    ];
    const holidays = getGermanNationalHolidays(2026);
    getGermanNationalHolidays(2025).forEach(h => holidays.add(h));
    getGermanNationalHolidays(2027).forEach(h => holidays.add(h));
    const old = new Map<string, { total: number; base: number }>();
    for (const t of trips) {
      const l = computeLohnartSeconds(
        Date.parse(String((t.raw_data_json as Record<string, string>)['Uhrzeit des Fahrtbeginns'])),
        Date.parse(String((t.raw_data_json as Record<string, string>)['Uhrzeit des Fahrtendes'])),
        holidays,
      );
      const o = old.get(t.assigned_driver_name!) ?? { total: 0, base: 0 };
      old.set(t.assigned_driver_name!, { total: o.total + l.totalSec, base: o.base + l.baseSec });
    }
    const rows = summarize(trips);
    expect(rows.map(r => r.driverName).sort()).toEqual([A, B].sort());
    for (const row of rows) {
      expect(row.totalSec).toBe(old.get(row.driverName)!.total);
      expect(row.baseSec).toBe(old.get(row.driverName)!.base);
    }
  });
});
