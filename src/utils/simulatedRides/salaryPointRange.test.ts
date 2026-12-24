import { describe, expect, it } from 'vitest';
import type { DriverPlanningFacts } from '../../lib/simulationInputsClient';
import { syntheticPool } from '../../test-utils/syntheticPool';
import { assessAgainstRange, computeHoursRange } from '../monthlyPlan/hoursRange';
import { DEFAULT_CALENDAR_FORM, parseCalendarForm } from './calendarForm';
import { calendarMonthInput, type CalendarEvents, type CalendarRunArgs } from './calendarRun';
import { assessPlanMinutes, planDriverMonth, wholeMinuteBounds, type DriverMonthInputs, type DriverPlanConfig } from './driverMonthPlan';
import { checkDriverShifts, generateFullMonth, type FullMonthInput, type FullMonthResult } from './fullMonth';
import { checksSheetRows, PAY_HEADERS, paySheetRows } from './monthClosing';
import { verifyMonth } from './monthVerification';
import type { DayRange } from './period';
import type { GeoPoint, PoolAddress } from './types';
import { readUberMonth, type UberIncomeRow } from './uberImport';
import { salaryIncomeInRange } from './uberImportLoader';

/**
 * 24.12.2026: Min = Max, from the full salary or from the income of chosen
 * days, is one point in hours, and that point is rarely a whole minute. The
 * month was planned on the point rounded to the nearest minute, which lies
 * over the maximum whenever its fraction is .5 or more, and `checkDriverShifts`
 * refused the month for that one minute. Invented data throughout.
 */

const form = parseCalendarForm(DEFAULT_CALENDAR_FORM);
if (!form.ok) throw new Error('the default calendar form must parse');

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const POOL: PoolAddress[] = syntheticPool(2500, { center: BASE });
const CARS = [
  { id: '33333333-3333-4333-8333-333333333333', plate: 'XX-PR1', tuev: null },
  { id: '44444444-4444-4444-8444-444444444444', plate: 'XX-PR2', tuev: null },
];
const GAMMA = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Fahrer Gamma' };
const HALF: DayRange = { from: '2026-09-07', to: '2026-09-20' };

const facts = (over: Partial<DriverPlanningFacts> = {}): Map<string, DriverPlanningFacts> => new Map([[GAMMA.id, {
  id: GAMMA.id, status: 'active', employment_type: 'employee', allowed_weekdays: null, planning_enabled: true, work_window_start: null,
  work_window_end: null, is_full_day_available: true, planning_min_salary: null, planning_max_salary: null, planning_hourly_rate: 14,
  salary_ratio: 0.5, planning_target_salary: null, target_monthly_hours: null, max_monthly_hours: null, planning_full_salary: true, ...over,
}]]);

const events = (over: Partial<CalendarEvents> = {}): CalendarEvents => ({
  notes: new Map(), facts: facts(), checks: [], unavailability: [], uber: null, realTrips: null, tariffTrips: null,
  simulation: { shareSetting: null, returnToBase: false, studyMode: { enabled: false, targetUmsatzCents: null }, stored: false, updatedAt: null },
  ...over,
});

const figures = (umsatzCents: number) => ({ umsatzCents, aktionenCents: 0, trinkgeldCents: 0, bargeldCents: 0, tripCount: null });
/** The salary income of the business month alone, as the loader hands it on: no day rows, so no day is held back. */
const uberIncome = (revenue: number, tips: number) => ({
  year: 2026, month: 9, days: [], periods: [], handRows: [], issues: [], dailyDetail: 'available' as const,
  dailyTotals: figures(0), insidePeriodTotals: figures(0), salaryIncome: { [GAMMA.id]: { revenue, tips } },
});

const args = (over: Partial<CalendarRunArgs> = {}): CalendarRunArgs => ({
  year: 2026, month: 9, seed: 7, tenantId: 'company-test',
  base: { point: BASE, source: 'saved_point', label: 'Gespeicherter Betriebssitz' },
  cars: CARS, carIds: CARS.map(c => c.id), drivers: [GAMMA], events: events(),
  sourcing: { points: POOL, travel: undefined, provenance: null, estimate: true },
  form,
  ...over,
});

function generate(input: FullMonthInput): FullMonthResult {
  const out = generateFullMonth(input);
  if (!out.ok) throw new Error(`generation refused: ${JSON.stringify(out.failure)}`);
  return out.result;
}

/** Everything that judges a driver's month against his range, on both sides. */
function expectRangeHolds(result: FullMonthResult, minutes: number): void {
  const plan = result.driverPlans.find(p => p.driverId === GAMMA.id);
  const outcome = result.driverOutcomes.find(o => o.driverId === GAMMA.id);
  expect(plan?.fullSalary).toBe('computed');
  expect(plan?.targetMinutes).toBe(minutes);
  expect(plan?.plannedMinutes).toBe(minutes);
  expect(outcome?.placedMinutes).toBe(minutes);
  // The maximum: what refused the month.
  expect(checkDriverShifts(result.month.shifts, result.driverPlans, result.vehicleUnavailability, result.provenance.options.minDriverRestMinutes)).toEqual([]);
  expect(result.violations).toEqual([]);
  const verification = verifyMonth(result);
  expect(verification.checks.filter(c => c.code === 'rules' || c.code === 'shift_limits').map(c => c.outcome)).toEqual(['passed', 'passed']);
  expect(verification.verdict).not.toBe('NOT_VALIDATED');
  // The minimum: nothing reads the largest whole minute as a shortfall.
  expect(plan?.discrepancies.filter(d => d.kind === 'capacity_below_minimum' || d.kind === 'target_cut_to_capacity')).toEqual([]);
  expect(plan?.assessment.position).toBe('in_range');
  expect(outcome?.assessment.position).toBe('in_range');
  const pay = paySheetRows(result);
  const open = pay.find(r => r[1] === GAMMA.id)?.[PAY_HEADERS.indexOf('Offene Punkte')];
  expect(String(open)).not.toContain('Stundenrahmen');
  const outside = checksSheetRows(result, verification).find(r => r[2] === 'Fahrer ausserhalb ihres Stundenrahmens');
  expect(outside?.[3]).toBe('keine');
}

describe('a driver on his full salary is planned on whole minutes, never over it', () => {
  it('1.296,29 € at 14 €/h is 5555,53 minutes: the month plans 5555 and is not refused', () => {
    const input = calendarMonthInput(args({ events: events({ uber: uberIncome(2345.67, 123.45) }) }));
    expect(input.drivers[0]).toMatchObject({ planning_full_salary: true, planning_full_salary_amount: 1296.29 });
    const result = generate(input);
    expect(result.driverPlans[0].range).toMatchObject({ minHours: 1296.29 / 14, effectiveMaxHours: 1296.29 / 14 });
    expectRangeHolds(result, 5555);
  });
});

const DAYS = Array.from({ length: 14 }, (_, i) => `2026-09-${String(i + 7).padStart(2, '0')}`);
const uberRow = (id: number, type: string, day: string, amount: number): UberIncomeRow => ({
  id, type, amount, date: day, driver_name: GAMMA.name, source: 'uber', source_driver_key: 'ext-gamma',
  source_period_start: day, source_period_end: day, trip_count: type === 'umsatz' ? 1 : null,
});
// Inside the chosen days 13 × 88,00 € + 90,50 € = 1.234,50 € Umsatz and 6 × 10,25 € = 61,50 € Trinkgeld; two days outside them.
const ROWS: UberIncomeRow[] = [
  ...DAYS.map((day, i) => uberRow(i + 1, 'umsatz', day, i === 0 ? 90.5 : 88)),
  ...DAYS.slice(0, 6).map((day, i) => uberRow(100 + i, 'trinkgeld', day, 10.25)),
  uberRow(200, 'umsatz', '2026-09-03', 300), uberRow(201, 'umsatz', '2026-09-25', 500),
];

describe('a driver of chosen days is planned on whole minutes, never over their salary', () => {
  it('678,75 € at 14 €/h is 2908,93 minutes: the days plan 2908 and are not refused', () => {
    const salaryIncome = salaryIncomeInRange(HALF, ROWS, [GAMMA]);
    expect(salaryIncome).toEqual({ [GAMMA.id]: { revenue: 1234.5, tips: 61.5 } });
    const uber = { ...readUberMonth(2026, 9, ROWS, [GAMMA], [], HALF), salaryIncome };
    // A stored range, and no full-salary flag: the chosen days plan him on their own income all the same.
    const stored = facts({ planning_full_salary: false, planning_min_salary: 2000, planning_max_salary: 2300 });
    const input = calendarMonthInput({ ...args({ events: events({ facts: stored, uber }) }), range: HALF });
    expect(input.drivers[0]).toMatchObject({ planning_full_salary: true, planning_full_salary_amount: 678.75 });
    const result = generate(input);
    expect(result.month.shifts.filter(s => s.operatingDay < HALF.from || s.operatingDay > HALF.to)).toEqual([]);
    expectRangeHolds(result, 2908);
  });
});

describe('the computed full salary is whole cents', () => {
  const amountOf = (revenue: number, tips: number) =>
    calendarMonthInput(args({ events: events({ uber: uberIncome(revenue, tips) }) })).drivers[0].planning_full_salary_amount;

  it('rounds the formula once, at its source', () => {
    expect(2345.67 * 0.5 + 123.45).not.toBe(1296.29);
    expect(amountOf(2345.67, 123.45)).toBe(1296.29);
    expect(amountOf(2000, 120)).toBe(1120);
  });

  it('rounds half a cent away from zero, as money.ts does', () => {
    expect(amountOf(0.25, 0)).toBe(0.13);
    expect(amountOf(2.25, 0)).toBe(1.13);
  });

  it('the plan prints the rounded salary and takes its hours from it', () => {
    const input = calendarMonthInput(args({ events: events({ uber: uberIncome(2345.67, 123.45) }) }));
    const result = generate(input);
    expect(result.driverPlans[0].printed).toMatchObject({ minSalary: 1296.29, maxSalary: 1296.29 });
    const pay = paySheetRows(result).find(r => r[1] === GAMMA.id);
    expect(pay?.[PAY_HEADERS.indexOf('Gehaltsrahmen min (EUR, Konfiguration)')]).toBe(1296.29);
    expect(pay?.[PAY_HEADERS.indexOf('Gehaltsrahmen max (EUR, Konfiguration)')]).toBe(1296.29);
  });
});

describe('wholeMinuteBounds: the whole minutes a range is planned on', () => {
  /** The rule before 24.12.2026, for every range at least one whole minute wide. */
  const before = (min: number, max: number | null) => ({
    minMinutes: Math.ceil(min * 60), targetMinutes: max == null ? Math.ceil(min * 60) : Math.round(((min + max) / 2) * 60),
  });
  const ranges = [12, 12.82, 13, 13.9, 14, 15.5].flatMap(rate => Array.from({ length: 80 }, (_, i) => 50_000 + i * 3_331)
    .flatMap(minCents => [0, 1, 7, 13, 100, 2_500, 40_000].map(width => ({ min: minCents / 100 / rate, max: (minCents + width) / 100 / rate }))));

  it('a range at least one whole minute wide is planned exactly as before', () => {
    // Selected by width, not by the implementation's own narrow test, so the comparison is not circular.
    const wide = ranges.filter(r => (r.max - r.min) * 60 >= 1);
    expect(wide.length).toBeGreaterThan(1000);
    expect(wide.filter(r => {
      const b = wholeMinuteBounds(r.min, r.max);
      const old = before(r.min, r.max);
      return b.narrow || b.minMinutes !== old.minMinutes || b.targetMinutes !== old.targetMinutes
        || b.targetMinutes > r.max * 60 + 1e-6 || b.targetMinutes < b.minMinutes;
    })).toEqual([]);
  });

  it('a range narrower than one whole minute is planned on its largest whole minute, never over its maximum', () => {
    const narrow = ranges.filter(r => Math.ceil(r.min * 60) > Math.floor(r.max * 60 + 1e-6));
    expect(narrow.length).toBeGreaterThan(100);
    expect(narrow.filter(r => {
      const b = wholeMinuteBounds(r.min, r.max);
      return !b.narrow || b.targetMinutes !== Math.floor(r.max * 60 + 1e-6) || b.minMinutes !== b.targetMinutes || b.targetMinutes > r.max * 60 + 1e-6;
    })).toEqual([]);
    expect(wholeMinuteBounds(1296.29 / 14, 1296.29 / 14)).toEqual({ minMinutes: 5555, targetMinutes: 5555, narrow: true });
  });

  it('a point that is a whole minute only up to floating-point noise keeps that minute', () => {
    // 900,90 € and 1.024,10 € at 14 €/h are 3861 and 4389 minutes; floating point lands just under each.
    expect((900.9 / 14) * 60).toBeLessThan(3861);
    expect(wholeMinuteBounds(900.9 / 14, 900.9 / 14)).toMatchObject({ minMinutes: 3861, targetMinutes: 3861 });
    expect(wholeMinuteBounds(1024.1 / 14, 1024.1 / 14)).toMatchObject({ minMinutes: 4389, targetMinutes: 4389 });
    for (const [salary, minutes] of [[900.9, 3861], [1024.1, 4389]]) {
      const range = computeHoursRange({ minSalary: salary, maxSalary: salary, hourlyRate: 14, isOwner: false });
      expect(assessPlanMinutes(minutes, range, false)).toEqual({ position: 'in_range', deviationHours: 0 });
    }
  });

  it('a point that is a whole minute, and a range without a ceiling, keep their minute', () => {
    expect(wholeMinuteBounds(1120 / 14, 1120 / 14)).toEqual({ minMinutes: 4800, targetMinutes: 4800, narrow: false });
    expect(wholeMinuteBounds(1296.29 / 14, null)).toEqual({ minMinutes: 5556, targetMinutes: 5556, narrow: false });
  });
});

describe('assessPlanMinutes: the largest whole minute meets its point, and nothing else moves', () => {
  const point = computeHoursRange({ minSalary: 1296.29, maxSalary: 1296.29, hourlyRate: 14, isOwner: false });
  const wide = computeHoursRange({ minSalary: 1400, maxSalary: 1680, hourlyRate: 14, isOwner: false });

  it('5555 minutes meet the point the monthly plan would call short', () => {
    expect(assessAgainstRange(5555, point).position).toBe('below');
    expect(assessPlanMinutes(5555, point, false)).toEqual({ position: 'in_range', deviationHours: 0 });
  });

  it('a minute less is still short, a minute more still over, and a wide range or the owner is judged as before', () => {
    for (const minutes of [0, 5554, 5556]) expect(assessPlanMinutes(minutes, point, false)).toEqual(assessAgainstRange(minutes, point));
    for (const minutes of [0, 1, 5999, 6000, 6600, 7200, 7201]) expect(assessPlanMinutes(minutes, wide, false)).toEqual(assessAgainstRange(minutes, wide));
    expect(assessPlanMinutes(5555, point, true)).toEqual(assessAgainstRange(5555, point, true));
  });
});

describe('planDriverMonth: the minimum of a point is its largest whole minute', () => {
  // The four Mondays of September 2026, each 480 minutes: 1920 minutes of capacity.
  const MONDAYS: DriverPlanConfig = {
    id: GAMMA.id, name: GAMMA.name, status: 'active', employmentType: 'employee', planningEnabled: true, allowedWeekdays: [1],
    workWindowStart: null, workWindowEnd: null, isFullDayAvailable: true, minSalary: null, maxSalary: null, hourlyRate: 16,
    salaryRatio: 0.5, targetSalary: null, targetMonthlyHours: null, maxMonthlyHours: null,
  };
  const inputs: DriverMonthInputs = {
    year: 2026, month: 9, settings: { timeZone: 'Europe/Berlin', operatingDayStartHour: 0 }, notes: new Map(), uberActiveDays: new Map(), uberWeeklyOnly: new Set(),
  };

  it('512,20 € at 16 €/h is 1920,75 minutes: a capacity of 1920 holds it in full', () => {
    const plan = planDriverMonth({ ...MONDAYS, fullSalary: { amount: 512.2 } }, inputs);
    expect(plan.capacityMinutes).toBe(1920);
    expect(plan.targetMinutes).toBe(1920);
    expect(plan.plannedMinutes).toBe(1920);
    expect(plan.discrepancies.filter(d => d.kind === 'capacity_below_minimum' || d.kind === 'target_cut_to_capacity')).toEqual([]);
    expect(plan.assessment.position).toBe('in_range');
  });

  it('533,50 € at 16 €/h is 2000,63 minutes: 1920 still falls short of 2000, and says so', () => {
    const plan = planDriverMonth({ ...MONDAYS, fullSalary: { amount: 533.5 } }, inputs);
    expect(plan.discrepancies).toContainEqual({ kind: 'capacity_below_minimum', minMinutes: 2000, capacityMinutes: 1920 });
    expect(plan.plannedMinutes).toBe(1920);
    expect(plan.assessment.position).toBe('below');
  });

  it('a stored Min = Max is the same point and is planned the same way', () => {
    const plan = planDriverMonth({ ...MONDAYS, minSalary: 512.2, maxSalary: 512.2 }, inputs);
    expect(plan.targetMinutes).toBe(1920);
    expect(plan.assessment.position).toBe('in_range');
  });
});
