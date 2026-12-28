import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noRealTrips, readRealTrips, type RealTripRow } from './realTrips';
import { buildMonthClosing } from './monthClosing';
import { verifyMonth } from './monthVerification';
import { reportFileName, sourceSheetRows, uberStyleFileName } from './monthWorkbook';
import { fahrtenbuchZipFileName, hoursSummaryFileName, summaryOfSet } from './stundennachweisZip';
import { buildSimulatedStundennachweise, simulatedSheetBaseName } from './stundennachweisFromSim';
import { dayRangeOfMonth, periodFileTag, rangeLabelDe, type DayRange } from './period';
import { isoWeekStart, MAX_WEEK_WORK_MINUTES } from './driverMonthPlan';
import { noteRideReadWindow } from './noteRidesLoader';
import { readUberMonth, type UberIncomeRow } from './uberImport';
import { salaryIncomeInRange } from './uberImportLoader';
import { calendarMonthInput, type CalendarEvents } from './calendarRun';
import { DEFAULT_CALENDAR_FORM, parseCalendarForm } from './calendarForm';
import type { DriverPlanningFacts } from '../../lib/simulationInputsClient';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';
import { shiftsIntoRealTripRest } from '../../test-utils/realTripRest';

/**
 * 24.12.2026: the operator may generate only some days of the month. Invented
 * data throughout.
 */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const VEHICLES = [
  { id: '11111111-1111-4111-8111-111111111111', plate: 'XX-TB1', type: 'Mietwagen' },
  { id: '22222222-2222-4222-8222-222222222222', plate: 'XX-TB2', type: 'Mietwagen' },
];
const ALPHA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BETA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAY = { planning_min_salary: 500, planning_max_salary: 700, planning_hourly_rate: 13 } as const;
const DRIVERS: FullMonthDriver[] = [{ id: ALPHA, name: 'Fahrer Alpha', ...PAY }, { id: BETA, name: 'Fahrer Beta', ...PAY }];
const HALF: DayRange = { from: '2026-09-07', to: '2026-09-20' };
const WHOLE: DayRange = { from: '2026-09-01', to: '2026-09-30' };

const input = (over: Partial<FullMonthInput> = {}): FullMonthInput => ({
  year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS,
  driverNotesMap: new Map(), seed: 2713, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...over,
});
function run(over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth(input(over));
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}
const inside = (day: string, r: DayRange) => day >= r.from && day <= r.to;
const whole = run();
const half = run({ range: HALF });

describe('the chosen days', () => {
  it('the whole month is never a range; a range outside the month or backwards is refused', () => {
    expect(dayRangeOfMonth(2026, 9, WHOLE)).toBeUndefined();
    expect(dayRangeOfMonth(2026, 9, HALF)).toEqual(HALF);
    expect(dayRangeOfMonth(2026, 9, { from: '2026-08-31', to: '2026-09-02' })).toBeNull();
    expect(dayRangeOfMonth(2026, 9, { from: '2026-09-10', to: '2026-09-09' })).toBeNull();
    const out = generateFullMonth(input({ range: { from: '2026-09-10', to: '2026-10-01' } }));
    expect(out.ok ? null : out.failure.kind).toBe('day_range_invalid');
  });

  it('a range that is the whole month is the month it always was', () => {
    expect(run({ range: WHOLE })).toEqual(whole);
    expect('range' in whole.provenance).toBe(false);
  });

  it('a partial range generates only inside it and records it', () => {
    expect(half.month.shifts.length).toBeGreaterThan(0);
    expect(half.month.shifts.filter(s => !inside(s.operatingDay, HALF))).toEqual([]);
    expect(half.month.rides.filter(r => !half.month.shifts.some(x => x.id === r.shiftId))).toEqual([]);
    expect(half.days.map(d => d.day)).toEqual(Array.from({ length: 14 }, (_, i) => `2026-09-${String(i + 7).padStart(2, '0')}`));
    // The same pay is planned in full inside the range, not thinned out over the month.
    const minutes = (r: FullMonthResult) => r.month.shifts.reduce((n, x) => n + ((x.plannedEndMs ?? x.endMs) - x.startMs) / 60_000, 0);
    expect(minutes(half)).toBeGreaterThan(minutes(whole) * 0.9);
    expect(half.provenance.range).toEqual(HALF);
    expect(half.provenance.runId).not.toBe(whole.provenance.runId);
  });

  it('counts the 48-hour week over the chosen days alone, at both edges', () => {
    const range = { from: '2026-09-09', to: '2026-09-22' };
    const heavy = DRIVERS.map(d => ({ ...d, planning_min_salary: 3000, planning_max_salary: 3000 }));
    const r = run({ range, drivers: heavy });
    const weeks = new Map<string, number>();
    for (const s of r.month.shifts) {
      const key = `${s.driver.id}|${isoWeekStart(s.operatingDay)}`;
      weeks.set(key, (weeks.get(key) ?? 0) + ((s.plannedEndMs ?? s.endMs) - s.startMs) / 60_000);
    }
    expect(r.month.shifts.filter(s => !inside(s.operatingDay, range))).toEqual([]);
    expect([...weeks.values()].filter(m => m > MAX_WEEK_WORK_MINUTES)).toEqual([]);
    // The week of 7 September holds its five chosen days (9 to 13), not the two before them.
    expect(weeks.get(`${ALPHA}|2026-09-07`)).toBeGreaterThan(0);
  });

  it('carries the real trips inside the range and leaves the others out, never simulating over one', () => {
    const row = (id: string, day: string): RealTripRow => ({
      id, import_id: 'imp', trip_date: day, start_at: `${day}T08:00:00Z`, end_at: `${day}T08:30:00Z`, start_time: '10:00', end_time: '10:30',
      original_driver_id: ALPHA, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-TB1', route_start: 'A', route_end: 'B',
      price_amount: 10, tip_amount: 0, cash_amount: 0, online_amount: 10, is_canceled: false, trip_status: 'completed', is_simulated: false,
    } as unknown as RealTripRow);
    const realTrips = readRealTrips({
      year: 2026, month: 9, rows: [row('in', '2026-09-08'), row('out', '2026-09-25')], drivers: [{ id: ALPHA, name: 'Fahrer Alpha' }],
      timeZone: 'Europe/Berlin', operatingDayStartHour: 0,
    });
    const r = run({ range: HALF, realTrips });
    expect((r.realTrips?.trips ?? []).map(t => t.tripId)).toEqual(['in']);
    // The day may be simulated around the trip (28.12.2026), never over it or the driver's rest.
    expect(shiftsIntoRealTripRest(r, ALPHA)).toEqual([]);
  });
});

const uberRow = (id: number, day: string, amount: number, from = day, to = day): UberIncomeRow => ({
  id, type: 'umsatz', amount, date: day, driver_name: 'Anna', source: 'uber', source_driver_key: 'ext', source_period_start: from, source_period_end: to, trip_count: 1,
});
const ANNA = { id: 'd-1', name: 'Anna' };
const handRow = (id: number, day: string, amount: number): UberIncomeRow => ({ ...uberRow(id, day, amount), source: null, source_driver_key: null, source_period_start: null, source_period_end: null });
const ROWS = [handRow(4, '2026-09-10', 30), handRow(5, '2026-09-28', 70), uberRow(1, '2026-09-08', 100), uberRow(2, '2026-09-25', 900), uberRow(3, '2026-09-14', 400, '2026-09-14', '2026-09-22')];

describe('hours and calibration come from the income of the chosen days', () => {
  it('sums the salary income of the chosen days; a week reaching outside is not counted', () => {
    expect(salaryIncomeInRange(HALF, ROWS, [ANNA])).toEqual({ 'd-1': { revenue: 130, tips: 0 } });
  });

  it('plans every driver on that income, stored Min/Max unused, and calibrates to the days alone', () => {
    const uber = readUberMonth(2026, 9, ROWS, [ANNA], [], HALF);
    expect(uber.periods.map(p => p.placement)).toContain('crosses_month_boundary');
    const form = parseCalendarForm(DEFAULT_CALENDAR_FORM);
    if (!form.ok) throw new Error('form');
    const facts = new Map([['d-1', { id: 'd-1', planning_min_salary: 2000, planning_max_salary: 2300, planning_hourly_rate: 14, salary_ratio: 0.5, planning_full_salary: false } as DriverPlanningFacts]]);
    const events: CalendarEvents = {
      notes: new Map(), facts, checks: [], unavailability: [], realTrips: null, tariffTrips: null,
      uber: { ...uber, salaryIncome: salaryIncomeInRange(HALF, ROWS, [ANNA]) },
      simulation: { shareSetting: null, returnToBase: false, studyMode: { enabled: false, targetUmsatzCents: null }, stored: false, updatedAt: null },
    };
    const args = {
      year: 2026, month: 9, seed: 7, tenantId: 't', base: { point: BASE, source: 'saved_point' as const, label: 'x' },
      cars: [{ id: 'car-1', plate: 'XX-TB1', tuev: null }], carIds: ['car-1'], drivers: [ANNA], events,
      sourcing: { points: [], travel: undefined, provenance: null, estimate: true }, form,
    };
    const partial = calendarMonthInput({ ...args, range: HALF });
    expect(partial.range).toEqual(HALF);
    expect(partial.drivers[0]).toMatchObject({ planning_full_salary: true, planning_full_salary_amount: 65 });
    expect(partial.studyMode).toEqual({ enabled: true, targetUmsatzCents: 10_000 });
    const month = calendarMonthInput(args);
    expect('range' in month).toBe(false);
    expect('planning_full_salary' in month.drivers[0]).toBe(false);
  });

  it('reads typed note rides of the chosen operating days only', () => {
    expect(noteRideReadWindow(2026, 9, { operatingDayStartHour: 0, timeZone: 'Europe/Berlin' }, HALF))
      .toEqual({ from: '2026-09-06T22:00:00.000Z', to: '2026-09-20T22:00:00.000Z' });
    expect(noteRideReadWindow(2026, 9, { operatingDayStartHour: 0, timeZone: 'Europe/Berlin' }))
      .toEqual({ from: '2026-08-31T22:00:00.000Z', to: '2026-09-30T22:00:00.000Z' });
  });
});

describe('the files say which days they cover', () => {
  const label = rangeLabelDe(HALF);

  it('names', () => {
    expect(label).toBe('07.09.2026 bis 20.09.2026');
    expect(periodFileTag(2026, 9, undefined)).toBe('2026-09');
    expect(uberStyleFileName(2026, 9, 'u', HALF)).toBe('2026-09-07_2026-09-20_Fahrtenbuch_u.xlsx');
    expect(uberStyleFileName(2026, 9, 'u')).toBe('2026-09-01_2026-09-30_Fahrtenbuch_u.xlsx');
    const verification = verifyMonth(half);
    expect(reportFileName('Monatsbericht', half, verification)).toContain('_2026-09-07_2026-09-20_');
    expect(fahrtenbuchZipFileName(half)).toContain('2026-09-07_2026-09-20');
    expect(hoursSummaryFileName(half)).toContain('2026-09-07_2026-09-20');
    expect(hoursSummaryFileName(whole)).not.toContain('2026-09-07');
    expect(simulatedSheetBaseName('A', 9, 2026, HALF)).toContain('2026-09-07_2026-09-20');
  });

  it('reports and Stundennachweise', () => {
    expect(sourceSheetRows(half, verifyMonth(half))).toContainEqual(['Zeitraum', label]);
    expect(sourceSheetRows(whole, verifyMonth(whole)).filter(r => r[0] === 'Zeitraum')).toEqual([]);
    const set = buildSimulatedStundennachweise(half, new Date('2026-12-24T10:00:00Z'));
    expect(set.sheets.length).toBeGreaterThan(0);
    expect(JSON.stringify(set.sheets[0])).toContain(label);
    expect(JSON.stringify(buildMonthClosing(half).payload.sheets)).toContain(`"Zeitraum","${label}"`);
    expect(JSON.stringify(summaryOfSet(half, set, new Date('2026-12-24T10:00:00Z'), { companyName: 'Firma', personalnummerByDriverId: new Map() }))).toContain(label);
  });
});
