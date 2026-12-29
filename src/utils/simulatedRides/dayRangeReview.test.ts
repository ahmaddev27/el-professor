import { describe, expect, it } from 'vitest';
import { generateFullMonth, type FullMonthDriver, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { noRealTrips, readRealTrips, type RealTripRow } from './realTrips';
import { buildMonthClosing, HAND_WEEK_ROW_LABEL, RANGE_WEEKS_ROW_LABEL, WEEKS_ROW_LABEL } from './monthClosing';
import { verifyMonth } from './monthVerification';
import { sourceSheetRows } from './monthWorkbook';
import { buildSimulatedStundennachweise } from './stundennachweisFromSim';
import { fullSalaryBlocked } from './calendarRun';
import { hasRangeIncome, readUberMonth, type UberDriverDay, type UberIncomeRow, type UberMonthImport } from './uberImport';
import { salaryIncomeInRange } from './uberImportLoader';
import { isoWeekStart, MAX_WEEK_WORK_MINUTES } from './driverMonthPlan';
import { weekOfDay, type DayRange } from './period';
import type { GeoPoint, PoolAddress } from './types';
import { syntheticPool } from '../../test-utils/syntheticPool';
import { shiftsIntoRealTripRest } from '../../test-utils/realTripRest';

/**
 * 24.12.2026: the review of the day range. Invented data throughout.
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
const EDGES: DayRange = { from: '2026-09-09', to: '2026-09-22' };

const input = (over: Partial<FullMonthInput> = {}): FullMonthInput => ({
  year: 2026, month: 9, base: BASE, pool: POOL, vehicles: VEHICLES, drivers: DRIVERS,
  driverNotesMap: new Map(), seed: 2713, shiftsPerVehicleDay: 3, realTrips: noRealTrips(), ...over,
});
function run(over: Partial<FullMonthInput> = {}): FullMonthResult {
  const out = generateFullMonth(input(over));
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}
const onFullSalary = (amount: number | null, rate: number | null = 13): FullMonthDriver => ({
  id: BETA, name: 'Fahrer Beta', planning_hourly_rate: rate, planning_full_salary: true, planning_full_salary_amount: amount,
});
const minutesOf = (shifts: FullMonthResult['month']['shifts']): number =>
  shifts.reduce((n, s) => n + ((s.plannedEndMs ?? s.endMs) - s.startMs) / 60_000, 0);

const uberRow = (id: number, day: string, amount: number, from = day, to = day): UberIncomeRow => ({
  id, type: 'umsatz', amount, date: day, driver_name: 'Fahrer Alpha', source: 'uber', source_driver_key: 'ext', source_period_start: from, source_period_end: to, trip_count: 1,
});
const handRow = (id: number, day: string, amount: number): UberIncomeRow => ({ ...uberRow(id, day, amount), source: null, source_driver_key: null, source_period_start: null, source_period_end: null });
const ALPHA_REF = { id: ALPHA, name: 'Fahrer Alpha' };

describe('1: a driver with no income on the chosen days', () => {
  const drivers = (beta: FullMonthDriver): FullMonthDriver[] => [DRIVERS[0], beta];
  const planned = (r: FullMonthResult) => verifyMonth(r).checks.find(c => c.code === 'drivers_planned');

  it('is planned from the salary even when the chosen days have no income', () => {
    const r = run({ range: HALF, drivers: drivers(onFullSalary(500)) });
    expect(r.driverPlans.find(p => p.driverId === BETA)).toMatchObject({ planned: true });
    expect(r.month.shifts.filter(s => s.driver.id === BETA).length).toBeGreaterThan(0);
    expect(planned(r)?.outcome).toBe('passed');
    expect(JSON.stringify(buildMonthClosing(r).payload.sheets)).not.toContain('keine Uber-Einnahmen an den gewaehlten Tagen');
  });

  it('control: with income and no hourly rate, or in a whole month with no figures, stays a configuration problem', () => {
    for (const r of [
      run({ range: HALF, drivers: drivers(onFullSalary(500, null)) }),
      run({ drivers: drivers(onFullSalary(null)) }),
    ]) {
      expect(r.driverPlans.find(p => p.driverId === BETA)?.notPlannedReason).toBe('configuration_required');
      expect(planned(r)?.outcome).toBe('not_verified');
    }
  });
});

describe('2: a hand-typed row stands for its Monday-to-Sunday week', () => {
  const rows = [handRow(1, '2026-09-10', 30), handRow(2, '2026-09-16', 50), handRow(3, '2026-09-21', 70)];

  it('knows the week of a day', () => {
    expect(weekOfDay('2026-09-13')).toEqual({ from: '2026-09-07', to: '2026-09-13' });
    expect(weekOfDay('2026-09-14')).toEqual({ from: '2026-09-14', to: '2026-09-20' });
  });

  it('counts only a week wholly inside the chosen days', () => {
    expect(salaryIncomeInRange(EDGES, rows, [ALPHA_REF])).toEqual({ [ALPHA]: { revenue: 50, tips: 0 } });
    expect(salaryIncomeInRange(HALF, rows, [ALPHA_REF])).toEqual({ [ALPHA]: { revenue: 80, tips: 0 } });
  });

  it('lists a week reaching outside as a hand-typed week, never as an Uber period', () => {
    const read = readUberMonth(2026, 9, rows, [ALPHA_REF], [], EDGES);
    expect(read.periods).toEqual([]);
    expect(read.handWeeks?.map(p => [p.periodStart, p.periodEnd, p.placement, p.figures.umsatzCents])).toEqual([
      ['2026-09-07', '2026-09-13', 'crosses_month_boundary', 3_000],
      ['2026-09-21', '2026-09-27', 'crosses_month_boundary', 7_000],
    ]);
    expect(read.handRows.map(h => h.date)).toEqual(['2026-09-16']);
    expect(read.insidePeriodTotals.umsatzCents).toBe(0);
  });

  it('control: a whole month keeps them as hand rows', () => {
    const read = readUberMonth(2026, 9, rows, [ALPHA_REF], []);
    expect(read.periods).toEqual([]);
    expect(read.handWeeks).toBeUndefined();
    expect(read.handRows).toHaveLength(3);
  });

  it('is no Uber figure anywhere when the chosen days hold no real Uber row', () => {
    const typed = [handRow(1, '2026-09-10', 30), { ...handRow(2, '2026-09-21', 4), type: 'trinkgeld' }];
    const uber = readUberMonth(2026, 9, typed, [ALPHA_REF], [], EDGES);
    const r = run({ range: EDGES, drivers: [DRIVERS[0]], uber });
    expect(r.financial.reasons).toContain('no_uber_figures');
    expect(r.financial.reasons).toContain('hand_rows');
    expect(r.financial.reasons).not.toContain('simulated_without_uber');
    expect(r.financial.periods).toEqual([]);
    expect(r.financial.totals.tipsImportedCents).toBe(0);
    expect(r.month.rides.reduce((n, ride) => n + ride.tip, 0)).toBe(0);
    expect(r.provenance.inputs.uberPeriods).toBe(0);

    const sheet = buildMonthClosing(r).payload.sheets.flatMap(s => s.rows);
    const listed = sheet.filter(row => row[1] === HAND_WEEK_ROW_LABEL);
    expect(listed.map(row => [row[2], row[row.length - 2]])).toEqual([
      ['2026-09-07', 'Von Hand erfasst, keine Uber-Zahl: Umsatz 30,00 EUR'],
      ['2026-09-21', 'Von Hand erfasst, keine Uber-Zahl: Trinkgeld 4,00 EUR'],
    ]);
    // The money columns are Uber's: a typed week fills none of them.
    for (const row of listed) expect(row.slice(6, -2).every(cell => cell === '')).toBe(true);
  });

  it('ignores the earning days and plans the salary contract across the chosen range', () => {
    const days = ['2026-09-14', '2026-09-15', '2026-09-16', '2026-09-17', '2026-09-18'].map((day, i) => uberRow(10 + i, day, 100));
    const uber = readUberMonth(2026, 9, [handRow(1, '2026-09-10', 30), ...days], [ALPHA_REF], [], EDGES);
    const r = run({ range: EDGES, drivers: [DRIVERS[0]], uber });
    expect(r.month.shifts.length).toBeGreaterThan(0);
    expect(r.month.shifts.some(s => s.operatingDay < '2026-09-14')).toBe(true);
    expect(r.month.shifts.some(s => s.operatingDay > '2026-09-18')).toBe(true);
  });
});

describe('5: the Stundennachweis of chosen days', () => {
  const night = DRIVERS.map(d => ({ ...d, planning_min_salary: 2000, planning_max_salary: 2000, work_window_start: '20:00', work_window_end: '04:00', allowed_weekdays: [7, 1, 2, 3, 4] }));
  const sheetRows = () => buildSimulatedStundennachweise(run({ range: HALF, drivers: [night[0]] }), new Date('2026-12-24T10:00:00Z')).sheets[0].exportData.rows;

  it('holds the chosen days, and no other day of the month without work', () => {
    const rows = sheetRows();
    const dayOfMonth = rows.map(r => r.date.getDate());
    expect(dayOfMonth.filter(d => d <= 20)).toEqual(Array.from({ length: 14 }, (_, i) => i + 7));
    expect(rows.filter(r => r.date.getDate() > 20 && r.von1 === '')).toEqual([]);
  });

  it('keeps the row after midnight of the last evening, and only that one', () => {
    const rows = sheetRows();
    const dayOfMonth = rows.map(r => r.date.getDate());
    expect(dayOfMonth.filter(d => d > 20)).toEqual([21]);
    expect(rows[rows.length - 1].von1).toMatch(/^0[0-3]:/);
  });
});

describe('7: a range is not called a month', () => {
  const half = () => run({ range: HALF });
  const whole = () => run();
  const labels = (r: FullMonthResult) => ({
    source: sourceSheetRows(r, verifyMonth(r)).map(row => String(row[0])).filter(l => l.startsWith('Echte Fahrten im ')),
    closing: JSON.stringify(buildMonthClosing(r).payload.sheets),
  });

  it('says Zeitraum in a range', () => {
    expect(labels(half()).source).toEqual(['Echte Fahrten im Zeitraum (IMPORTIERT, unveraendert, nicht in dieser Datei)']);
    expect(labels(half()).closing).toContain(RANGE_WEEKS_ROW_LABEL);
    expect(labels(half()).closing).not.toContain(WEEKS_ROW_LABEL);
  });

  it('control: says Monat in a whole month', () => {
    expect(labels(whole()).source).toEqual(['Echte Fahrten im Monat (IMPORTIERT, unveraendert, nicht in dieser Datei)']);
    expect(labels(whole()).closing).toContain(WEEKS_ROW_LABEL);
    expect(labels(whole()).closing).not.toContain(RANGE_WEEKS_ROW_LABEL);
  });
});

describe('8: the controls of the first range tests', () => {
  const day = '2026-09-08';
  const tripRow = {
    id: 'in', import_id: 'imp', trip_date: day, start_at: `${day}T08:00:00Z`, end_at: `${day}T08:30:00Z`, start_time: '10:00', end_time: '10:30',
    original_driver_id: ALPHA, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-TB1', route_start: 'A', route_end: 'B',
    price_amount: 10, tip_amount: 0, cash_amount: 0, online_amount: 10, is_canceled: false, trip_status: 'completed', is_simulated: false,
  } as unknown as RealTripRow;
  const daysOfAlpha = (r: FullMonthResult) => r.month.shifts.filter(s => s.driver.id === ALPHA && s.operatingDay === day);
  const heavy = DRIVERS.map(d => ({ ...d, planning_min_salary: 3000, planning_max_salary: 3000 }));

  it('without the real trip the same run plans that driver over the trip and its rest', () => {
    const realTrips = readRealTrips({ year: 2026, month: 9, rows: [tripRow], drivers: [ALPHA_REF], timeZone: 'Europe/Berlin', operatingDayStartHour: 0 });
    // The day may be simulated around the trip (28.12.2026): what the trip takes is its time and the driver's rest.
    expect(shiftsIntoRealTripRest(run({ range: HALF, drivers: heavy }), ALPHA, realTrips.trips)).not.toEqual([]);
    const withTrip = run({ range: HALF, drivers: heavy, realTrips });
    expect(daysOfAlpha(withTrip)).not.toEqual([]);
    expect(shiftsIntoRealTripRest(withTrip, ALPHA)).toEqual([]);
  });

  it('counts the edge week over its chosen days alone', () => {
    const edgeWeek = (r: FullMonthResult) => r.month.shifts.filter(s => s.driver.id === ALPHA && isoWeekStart(s.operatingDay) === '2026-09-07');
    const range = edgeWeek(run({ range: EDGES, drivers: heavy }));
    const month = edgeWeek(run({ drivers: heavy }));
    expect([...new Set(range.map(s => s.operatingDay))].sort()).toEqual(['2026-09-09', '2026-09-10', '2026-09-11', '2026-09-12', '2026-09-13']);
    // Five days of at most eight hours: the whole week would reach the 48-hour cap instead.
    expect(minutesOf(range)).toBe(5 * 480);
    expect(minutesOf(month)).toBe(MAX_WEEK_WORK_MINUTES);
  });
});

describe('9: only a driver with no income at all has "no income" on the chosen days', () => {
  const drivers: FullMonthDriver[] = [DRIVERS[0], onFullSalary(null)];
  const BETA_REF = { id: BETA, name: 'Fahrer Beta' };
  const figures = { umsatzCents: 4_000, aktionenCents: 0, trinkgeldCents: 0, bargeldCents: 0, tripCount: null };
  const activeDay: UberDriverDay = {
    driverId: BETA, driverName: 'Fahrer Beta', date: '2026-09-14', figures, identity: 'partner_link', rowIds: ['x'], negativeTypes: [], overlapsPeriod: false,
  };
  const reading = (over: Partial<UberMonthImport>): UberMonthImport => ({ ...readUberMonth(2026, 9, [], [ALPHA_REF, BETA_REF], [], HALF), ...over });
  const cases: [string, UberMonthImport, DayRange?][] = [
    ['Uber days but no salary basis (renamed driver)', reading({ days: [activeDay] })],
    ['only a week crossing the edge', reading({ periods: [{
      driverId: BETA, driverName: 'Fahrer Beta', periodStart: '2026-09-01', periodEnd: '2026-09-08', days: 8, placement: 'crosses_month_boundary',
      figures, identity: 'partner_link', rowIds: ['w'], negativeTypes: [], overlappingDailyDates: [],
    }] })],
    ['a net of zero', reading({ salaryIncome: { [BETA]: { revenue: 0, tips: 0 } } })],
    ['only a typed week crossing the edge', readUberMonth(2026, 9, [{ ...handRow(1, '2026-09-10', 70), driver_name: 'Fahrer Beta' }], [BETA_REF], [], EDGES), EDGES],
  ];

  it.each(cases)('%s stays a configuration problem, worded so', (_name, uber, range = HALF) => {
    const r = run({ range, drivers, uber });
    const plan = r.driverPlans.find(p => p.driverId === BETA);
    expect(plan).toMatchObject({ planned: false, notPlannedReason: 'configuration_required' });
    expect(verifyMonth(r).checks.find(c => c.code === 'drivers_planned')?.outcome).toBe('not_verified');
    const closing = JSON.stringify(buildMonthClosing(r).payload.sheets);
    expect(closing).toContain('Einnahmen vorhanden, aber nicht auswertbar');
    expect(closing).not.toContain('keine Uber-Einnahmen an den gewaehlten Tagen');
    expect(fullSalaryBlocked(input({ range, drivers, uber }))).toEqual([{ id: BETA, name: 'Fahrer Beta', reason: 'not_computable' }]);
  });

  it('control: another driver\'s income does not count as this one\'s', () => {
    const uber = reading({ days: [{ ...activeDay, driverId: ALPHA, driverName: 'Fahrer Alpha' }] });
    expect(hasRangeIncome(uber, BETA_REF)).toBe(false);
    expect(run({ range: HALF, drivers, uber }).driverPlans.find(p => p.driverId === BETA)?.notPlannedReason).toBe('configuration_required');
    expect(fullSalaryBlocked(input({ range: HALF, drivers, uber }))).toEqual([{ id: BETA, name: 'Fahrer Beta', reason: 'no_figures' }]);
  });
});
