/**
 * FB-HIGH-001 — the order-transmission timestamp the generator writes.
 *
 * An external audit of a re-exported SIMULIERT month (fahrtenbuch234123.xlsx,
 * 255 rows, 2026-10-01 to 2026-10-04) found 52 cells of "Uhrzeit der
 * Auftragsuebermittlung" carrying two decimal points, among them
 *
 *   B2 (fine)  2026-10-01 18:30:00.146
 *   B3 (bad)   2026-10-01 18:49:25.441.665771484375
 *   B4 (bad)   2026-10-01 18:55:41.929.50390625
 *
 * Both halves of the cause are pinned here:
 *
 *   the producer  `approachDuringRide` measured `early` in fractional
 *                 milliseconds, so `orderTransmittedMs` was not a whole number
 *                 of milliseconds for the ~23 % of rides whose order reached
 *                 the car during the previous ride.
 *   the boundary  `formatStamp` printed `String(ms % 1000)`, which for a
 *                 fractional ms is "441.665771484375" where three digits
 *                 belong, and `padStart(3, '0')` leaves it.
 *
 * `DATETIME_RE` in fahrtenbuchImportParser is the one shape the importer
 * accepts and it admits exactly one fractional group of 1-9 digits. A second
 * dot is therefore not a question of precision: the value does not parse at
 * all. The row is still stored, so nothing downstream can read a time that
 * column is the key of.
 *
 * The file this month was once written to (the weeks mode's import path) was
 * removed on 01.12.2026; the producer and the formatter, which the calendar
 * month's workbook still uses, stay pinned here.
 */
import { describe, expect, it } from 'vitest';
import { DATETIME_RE, classifyTimestampCell, wallTimeToInstant } from '../fahrtenbuchImportParser';
import { validateRides } from './generator';
import { addDays } from './figures';
import { generateFromFigures, mondaysOfMonth } from '../../test-utils/weeksMonth';
import { formatStamp } from './time';
import type { GeneratedMonth, GeoPoint, PoolAddress, SimRide } from './types';

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = Array.from({ length: 400 }, (_, i) => ({
  label: `Teststraße ${i}, 42651 Solingen, Deutschland`,
  lat: 51.1 + Math.floor(i / 20) * 0.0055,
  lon: 7.0 + (i % 20) * 0.0085,
}));
/** Seven names and four plates, as the audited file has. */
const DRIVERS = ['Timo Hahn', 'Lena Müller', 'Chris Muster', 'Dana Probe', 'Emil Test', 'Fritz Demo', 'Gerd Beispiel'];
const VEHICLES = [
  { plate: 'SG-YA12', type: 'Toyota Corolla Touring Sports' },
  { plate: 'SG-YA14', type: 'Toyota Corolla Touring Sports' },
  { plate: 'SG-YA15', type: 'Toyota Corolla Touring Sports' },
  { plate: 'SG-YA18', type: 'Toyota Corolla Touring Sports' },
];
const INCOME = mondaysOfMonth(2026, 9).flatMap((monday, w) => DRIVERS.flatMap((name, d) => [
  { driver_name: name, type: 'umsatz', date: addDays(monday, 6), amount: 1100 + w * 90 + d * 130 + 0.41 },
  { driver_name: name, type: 'bargeld', date: addDays(monday, 6), amount: 250 + d },
  { driver_name: name, type: 'trinkgeld', date: addDays(monday, 6), amount: 30 },
]));

const month: GeneratedMonth = generateFromFigures({
  year: 2026, month: 9, base: BASE, pool: POOL, seed: 7, income: INCOME, occupied: new Set(),
  vehicles: VEHICLES, drivers: DRIVERS.map(name => ({ name })),
}).month;

const dots = (s: string): number => (s.match(/\./g) ?? []).length;

/** The instant a Berlin wall-clock reading names, for building a fixture. */
function instant(year: number, month_: number, day: number, hour: number, minute: number, second: number): number {
  const result = wallTimeToInstant({ year, month: month_, day, hour, minute, second });
  if (result.kind !== 'ok') throw new Error('fixture wall time is not a unique instant');
  return result.ms;
}

describe('formatStamp writes a timestamp of whole milliseconds', () => {
  // The two cells the audit names, rebuilt from the fractional milliseconds
  // that produced them: 441.665771484375 and 929.50390625.
  const b3 = instant(2026, 10, 1, 18, 49, 25) + 441.665771484375;
  const b4 = instant(2026, 10, 1, 18, 55, 41) + 929.50390625;

  it('prints B3 of the evidence workbook as one fraction, not two', () => {
    expect(formatStamp(b3, true)).toBe('2026-10-01 18:49:25.441');
    expect(dots(formatStamp(b3, true))).toBe(1);
  });

  it('prints B4 of the evidence workbook as one fraction, not two', () => {
    expect(formatStamp(b4, true)).toBe('2026-10-01 18:55:41.929');
    expect(dots(formatStamp(b4, true))).toBe(1);
  });

  it('leaves a whole-millisecond instant exactly as it was, B2 included', () => {
    // B2 of the workbook: the 203 cells of the column that were already fine.
    expect(formatStamp(instant(2026, 10, 1, 18, 30, 0) + 146, true)).toBe('2026-10-01 18:30:00.146');
    expect(formatStamp(instant(2026, 9, 7, 7, 30, 0) + 534, true)).toBe('2026-09-07 07:30:00.534');
    expect(formatStamp(instant(2026, 9, 7, 7, 30, 0) + 5, true)).toBe('2026-09-07 07:30:00.005');
    expect(formatStamp(instant(2026, 9, 7, 7, 30, 0), true)).toBe('2026-09-07 07:30:00.000');
    expect(formatStamp(instant(2026, 9, 7, 7, 30, 0) + 534, false)).toBe('2026-09-07 07:30:00.000');
  });

  it('keeps the second it prints and the milliseconds it prints on the same instant', () => {
    // A fraction may not be rounded up into the next second: 999.7 ms is still
    // second 25, and a value printed as .000 of second 26 never happened.
    expect(formatStamp(instant(2026, 10, 1, 18, 49, 25) + 999.7, true)).toBe('2026-10-01 18:49:25.999');
  });

  it('writes what the published format accepts, for every value it can be given', () => {
    for (const ms of [b3, b4, instant(2026, 10, 1, 18, 30, 0) + 146, instant(2026, 3, 29, 5, 0, 0) + 0.5]) {
      const text = formatStamp(ms, true);
      expect(text).toMatch(DATETIME_RE);
      expect(classifyTimestampCell(text).kind).toBe('datetime');
    }
  });
});

describe('the published format, as the importer defines it', () => {
  it('accepts a longer fraction than the generator writes, up to nine digits', () => {
    expect(classifyTimestampCell('2026-10-01 18:49:25.441666').kind).toBe('datetime');
    expect(classifyTimestampCell('2026-10-01 18:49:25.441665771').kind).toBe('datetime');
  });

  it('does not accept the malformed value, so it was never a precision question', () => {
    expect('2026-10-01 18:49:25.441.665771484375').not.toMatch(DATETIME_RE);
    expect(classifyTimestampCell('2026-10-01 18:49:25.441.665771484375').kind).toBe('other');
    expect(classifyTimestampCell('2026-10-01 18:55:41.929.50390625').kind).toBe('other');
  });
});

describe('a generated month', () => {
  it('was built from four vehicles and more than one driver', () => {
    expect(new Set(month.rides.map(r => r.vehicle.plate)).size).toBe(4);
    expect(new Set(month.rides.map(r => r.driver.name)).size).toBeGreaterThan(1);
    expect(month.rides.length).toBeGreaterThan(200);
  });

  it('carries every instant as a whole number of milliseconds', () => {
    const fractional = month.rides.filter(r => [
      r.orderReceivedMs, r.orderTransmittedMs, r.plannedPickupMs, r.startMs, r.endMs,
    ].some(ms => ms !== null && !Number.isInteger(ms)));
    expect(fractional.map(r => r.orderTransmittedMs)).toEqual([]);
  });
});

describe('validateRides reads the whole-millisecond rule back from the output', () => {
  // The rule is checked where every other rule of the brief is checked, so the
  // next writer of a ride instant cannot lose it silently: SimulatedRidesPage
  // refuses to build a file when validateRides reports anything.
  it('finds nothing in a month the generator built', () => {
    expect(validateRides(month, BASE)).toEqual([]);
  });

  it('names a ride whose order time is not a whole number of milliseconds', () => {
    const broken: SimRide[] = month.rides.map(r => ({ ...r }));
    broken[3] = { ...broken[3], orderTransmittedMs: broken[3].orderTransmittedMs + 0.665771484375 };
    const findings = validateRides({ ...month, rides: broken }, BASE);
    expect(findings.some(f => f.includes('orderTransmittedMs'))).toBe(true);
  });

  it('names a ride whose start is not a whole number of milliseconds', () => {
    const broken: SimRide[] = month.rides.map(r => ({ ...r }));
    const i = broken.findIndex(r => r.startMs !== null);
    broken[i] = { ...broken[i], startMs: (broken[i].startMs as number) + 0.5 };
    expect(validateRides({ ...month, rides: broken }, BASE).some(f => f.includes('startMs'))).toBe(true);
  });
});

describe('FB-WARN-002: a prebooked ride and its planned pickup', () => {
  // The audit found 11 prebooked rides starting 32 to 287 seconds before their
  // scheduled pickup. The generator does not model a booking made in advance:
  // it derives the planned pickup from the realised start, rounded up to the
  // next five minutes, so such a ride starts at or before its planned pickup
  // by less than 300 seconds and never after it. That asymmetry is recorded
  // here as the behaviour it is; a real file would hold late starts too.
  it('puts the planned pickup on the five-minute mark at or after the start', () => {
    const prebooked = month.rides.filter(r => r.prebooked && r.plannedPickupMs !== null && r.startMs !== null);
    expect(prebooked.length).toBeGreaterThan(0);
    for (const ride of prebooked) {
      const planned = ride.plannedPickupMs as number;
      const diff = (planned - (ride.startMs as number)) / 1000;
      expect(planned % 300_000).toBe(0);
      expect(diff).toBeGreaterThanOrEqual(0);
      expect(diff).toBeLessThan(300);
    }
  });

  it('gives a ride that was not prebooked no planned pickup at all', () => {
    expect(month.rides.filter(r => !r.prebooked).every(r => r.plannedPickupMs === null)).toBe(true);
  });
});
