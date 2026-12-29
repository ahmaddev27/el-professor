import { describe, expect, it } from 'vitest';
import { DEFAULT_CALENDAR_FORM, parseCalendarForm } from './calendarForm';
import type { DriverPlanningFacts } from '../../lib/simulationInputsClient';
import { calendarMonthInput, fixedRideTexts, fullSalaryBlocked, locatedFixedRides, readMonthRealTrips, savedBasePoint, type CalendarEvents, type CalendarRunArgs } from './calendarRun';
import { planDriverMonth } from './driverMonthPlan';
import { planConfigOf } from './fullMonth';
import { addressKey } from './fixedPlaces';
import type { RealTripRow } from './realTrips';

const form = parseCalendarForm(DEFAULT_CALENDAR_FORM);
if (!form.ok) throw new Error('the default calendar form must parse');

const events = (over: Partial<CalendarEvents> = {}): CalendarEvents => ({
  notes: new Map(), facts: new Map(), checks: [], unavailability: [], uber: null, realTrips: null, tariffTrips: null, simulation: { shareSetting: null, returnToBase: false, studyMode: { enabled: false, targetUmsatzCents: null }, stored: false, updatedAt: null }, ...over,
});

const figures = (umsatzCents: number) => ({ umsatzCents, aktionenCents: 0, trinkgeldCents: 0, bargeldCents: 0, tripCount: null });
const uberMonth = (dailyUmsatz: number, periodUmsatz: number) => ({
  year: 2026, month: 9, days: [], periods: [], handRows: [], issues: [], dailyDetail: 'available' as const,
  dailyTotals: figures(dailyUmsatz), insidePeriodTotals: figures(periodUmsatz),
});

const args = (over: Partial<CalendarRunArgs> = {}): CalendarRunArgs => ({
  year: 2026, month: 9, seed: 7, tenantId: 'company-a',
  base: { point: { lat: 51.2, lon: 7.1 }, source: 'saved_point', label: 'Gespeicherter Betriebssitz' },
  cars: [{ id: 'car-1', plate: 'W-AB 1', tuev: '2027-01-31' }, { id: 'car-2', plate: 'W-AB 2', tuev: null }],
  carIds: ['car-2'],
  drivers: [{ id: 'd-1', name: 'Anna' }],
  events: events(),
  sourcing: { points: [], travel: undefined, provenance: null, estimate: true },
  form,
  ...over,
});

describe('calendarMonthInput: the one place the screen and the script build the month', () => {
  it('takes only the chosen cars, as Mietwagen with their TÜV date', () => {
    expect(calendarMonthInput(args()).vehicles).toEqual([{ id: 'car-2', plate: 'W-AB 2', type: 'Mietwagen', tuev_gueltig_bis: null }]);
  });

  it('a car carries its own Fahrzeugtyp, trimmed, and a car without one writes Mietwagen and is named', () => {
    const input = calendarMonthInput(args({
      cars: [{ id: 'car-1', plate: 'W-AB 1', tuev: null, fahrzeugtyp: '  Toyota Corolla Touring Sports ' }, { id: 'car-2', plate: 'W-AB 2', tuev: null, fahrzeugtyp: null },
        { id: 'car-3', plate: 'W-AB 3', tuev: null, fahrzeugtyp: '   ' }],
      carIds: ['car-1', 'car-2', 'car-3'],
    }));
    expect(input.vehicles?.map(v => v.type)).toEqual(['Toyota Corolla Touring Sports', 'Mietwagen', 'Mietwagen']);
    expect(input.vehiclesWithoutType).toEqual(['W-AB 2', 'W-AB 3']);
  });

  it('a car that is not chosen is not named as untyped', () => {
    expect(calendarMonthInput(args()).vehiclesWithoutType).toEqual(['W-AB 2']);
  });

  it('a driver whose planning row was not read has no range, so the month reports him rather than guessing one', () => {
    const [driver] = calendarMonthInput(args()).drivers;
    expect(driver).toMatchObject({ id: 'd-1', name: 'Anna', planning_min_salary: null, planning_max_salary: null, planning_hourly_rate: null, allowed_weekdays: null });
    expect(driver.planning_enabled).toBe(true);
  });

  it('the company share is always a random month-scope draw on the run seed, and the return to the base is off', () => {
    const input = calendarMonthInput(args());
    expect(input.shareSetting).toEqual({ mode: 'random', scope: 'month', seed: 7 });
    expect(input.returnToBase).toBe(false);
    expect(input.settingsSource).toBe('company_settings');
  });

  it('the stored share and return-to-base are ignored, but the settings source is still handed on', () => {
    const input = calendarMonthInput(args({
      events: events({ simulation: { shareSetting: { mode: 'fixed', percent: 31 }, returnToBase: true, studyMode: { enabled: false, targetUmsatzCents: null }, stored: false, updatedAt: null } }),
      settingsSource: 'script_arguments',
    }));
    expect(input.shareSetting).toEqual({ mode: 'random', scope: 'month', seed: 7 });
    expect(input.returnToBase).toBe(false);
    expect(input.settingsSource).toBe('script_arguments');
  });

  it('the fares calibrate to the real Uber earnings when there are any, and stay on the measured tariff otherwise', () => {
    expect(calendarMonthInput(args()).studyMode).toEqual({ enabled: false, targetUmsatzCents: null });
    const withUber = calendarMonthInput(args({ events: events({ uber: uberMonth(120000, 30000) }) }));
    expect(withUber.studyMode).toEqual({ enabled: true, targetUmsatzCents: 150000 });
  });

  it('no real trips read is undefined, so the month stays VERIFICATION_INCOMPLETE; an empty read is a read', () => {
    expect(calendarMonthInput(args()).realTrips).toBeUndefined();
    const read = calendarMonthInput(args({ events: events({ realTrips: { rows: [], drivers: [] } }) })).realTrips;
    expect(read?.trips).toEqual([]);
  });

  it('reads a Reidey trip\'s car type from the whole fleet, a car not chosen for the month included', () => {
    const reidey = {
      id: 'trip-r', import_id: 'import-r', trip_date: '2026-09-14', start_at: '2026-09-14T08:00:00Z', end_at: '2026-09-14T08:20:00Z',
      start_time: '10:00', end_time: '10:20', original_driver_id: 'd-1', original_driver_name: 'Anna', car_identifier: 'W AB 1',
      route_start: 'A', route_end: 'B', price_amount: '10.00', tip_amount: null, cash_amount: null, online_amount: null, action_amount: null,
      is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: null, is_simulated: false,
      raw_data_json: { uber_trip_uuid: '55555555-5555-4555-8555-555555555501', Zahlungsart: 'Bargeld' }, order_transmitted_at: null,
    };
    const fleet = [{ id: 'car-1', plate: 'W-AB 1', tuev: null, fahrzeugtyp: 'Testmodell Kombi' }, { id: 'car-2', plate: 'W-AB 2', tuev: null }];
    const read = calendarMonthInput(args({ cars: fleet, carIds: ['car-2'], events: events({ realTrips: { rows: [reidey], drivers: [{ id: 'd-1', name: 'Anna' }] } }) })).realTrips;
    expect(read?.trips.map(t => t.carType)).toEqual(['Testmodell Kombi']);
  });

  it('typed rides reach the generator only when there are some, so a month without any is the month it was', () => {
    const ride = { id: 'nr-1', noteId: 'n-1', driverId: 'd-1', carId: 'c-1', fromAddress: 'A', toAddress: 'B', km: 1, startMs: 1, endMs: 2 };
    expect('noteRides' in calendarMonthInput(args())).toBe(false);
    expect('noteRides' in calendarMonthInput(args({ events: events({ noteRides: [] }) }))).toBe(false);
    expect('noteRides' in calendarMonthInput(args({ events: events({ noteRides: null }) }))).toBe(false);
    expect(calendarMonthInput(args({ events: events({ noteRides: [ride] }) })).noteRides).toEqual([ride]);
  });

  it('the base keeps its source and label', () => {
    const input = calendarMonthInput(args({ base: { point: { lat: 51.3, lon: 7.2 }, source: 'company_address', label: 'Firmenanschrift' } }));
    expect(input).toMatchObject({ base: { lat: 51.3, lon: 7.2 }, baseSource: 'company_address', baseLabel: 'Firmenanschrift' });
  });
});

describe('savedBasePoint', () => {
  it('reads both halves, as numbers or numeric text, and refuses half a point', () => {
    expect(savedBasePoint({ base_latitude: '51.25', base_longitude: 7.15 })).toEqual({ lat: 51.25, lon: 7.15 });
    expect(savedBasePoint({ base_latitude: 51.25, base_longitude: null })).toBeNull();
    expect(savedBasePoint({ base_latitude: 'x', base_longitude: 7 })).toBeNull();
    expect(savedBasePoint(null)).toBeNull();
  });
});

describe('calendarMonthInput: the company share is always a random draw on the run seed (11.12.2026)', () => {
  it('ignores a stored random setting and uses the run seed, not the stored seed', () => {
    const input = calendarMonthInput(args({ seed: 987654, events: events({ simulation: { shareSetting: { mode: 'random', scope: 'month', seed: 42 }, returnToBase: false, studyMode: { enabled: false, targetUmsatzCents: null }, stored: true, updatedAt: null } }) }));
    expect(input.seed).toBe(987654);
    expect(input.shareSetting).toEqual({ mode: 'random', scope: 'month', seed: 987654 });
  });

  it('ignores a stored fixed setting and a missing one alike, forcing the random draw', () => {
    expect(calendarMonthInput(args({ seed: 987654, events: events({ simulation: { shareSetting: { mode: 'fixed', percent: 33 }, returnToBase: false, studyMode: { enabled: false, targetUmsatzCents: null }, stored: true, updatedAt: null } }) })).shareSetting).toEqual({ mode: 'random', scope: 'month', seed: 987654 });
    expect(calendarMonthInput(args({ seed: 987654 })).shareSetting).toEqual({ mode: 'random', scope: 'month', seed: 987654 });
  });
});

describe('a driver planned on the full salary (24.12.2026)', () => {
  const facts = (over: Partial<DriverPlanningFacts> = {}): Map<string, DriverPlanningFacts> => new Map([['d-1', {
    id: 'd-1', status: 'active', employment_type: 'employee', allowed_weekdays: null, planning_enabled: true, work_window_start: null,
    work_window_end: null, is_full_day_available: true, planning_min_salary: null, planning_max_salary: null, planning_hourly_rate: 14,
    salary_ratio: 0.5, planning_target_salary: null, target_monthly_hours: null, max_monthly_hours: null, planning_full_salary: true, ...over,
  }]]);
  const uber = (salaryIncome: Record<string, { revenue: number; tips: number }>) => ({ ...uberMonth(0, 0), salaryIncome });
  const inputFor = (over: Partial<DriverPlanningFacts> = {}, income: Record<string, { revenue: number; tips: number }> = { 'd-1': { revenue: 2000, tips: 120 } }) =>
    calendarMonthInput(args({ events: events({ facts: facts(over), uber: uber(income) }) }));
  const planConfigOfInput = (input: ReturnType<typeof calendarMonthInput>) => planDriverMonth(planConfigOf(input.drivers[0]), {
    year: 2026, month: 9, settings: { timeZone: 'Europe/Berlin', operatingDayStartHour: 0 },
    notes: new Map(), uberActiveDays: new Map(), uberWeeklyOnly: new Set(),
  });

  it('with empty Min/Max gets Min = Max = (revenue × ratio) + tips, and the hours of that salary', () => {
    const input = inputFor();
    expect(input.drivers[0]).toMatchObject({ planning_full_salary: true, planning_full_salary_amount: 1120 });
    const config = planConfigOfInput(input);
    expect(config.range).toMatchObject({ minHours: 80, maxHours: 80, usable: true });
    expect(config.printed).toMatchObject({ minSalary: 1120, maxSalary: 1120 });
    expect(config.fullSalary).toBe('computed');
    expect(config.planned).toBe(true);
    expect(fullSalaryBlocked(input)).toEqual([]);
  });

  it('a stored range is ignored once the flag is set', () => {
    expect(inputFor({ planning_min_salary: 1, planning_max_salary: 9999 }).drivers[0].planning_full_salary_amount).toBe(1120);
  });

  it('without Uber figures gets the full-salary reason, never missing Min/Max', () => {
    const input = inputFor({}, {});
    const plan = planConfigOfInput(input);
    expect(plan.notPlannedReason).toBe('configuration_required');
    expect(plan.fullSalary).toBe('unavailable');
    expect(plan.discrepancies[0]).toEqual({ kind: 'configuration_required', problems: ['full_salary_unavailable'] });
    expect(fullSalaryBlocked(input)).toEqual([{ id: 'd-1', name: 'Anna', reason: 'no_figures' }]);
  });

  it('a salary with no hourly rate is named as the missing rate', () => {
    const input = inputFor({ planning_hourly_rate: null });
    expect(fullSalaryBlocked(input)).toEqual([{ id: 'd-1', name: 'Anna', reason: 'no_hourly_rate' }]);
    expect(planConfigOfInput(input).discrepancies[0]).toEqual({ kind: 'configuration_required', problems: ['missing_hourly_rate'] });
  });

  it('a driver without the flag is handed on exactly as before', () => {
    const plain = { planning_full_salary: false, planning_min_salary: 700, planning_max_salary: 800 };
    const withIncome = inputFor(plain).drivers[0];
    expect('planning_full_salary' in withIncome).toBe(false);
    expect('planning_full_salary_amount' in withIncome).toBe(false);
    expect(withIncome).toMatchObject({ planning_min_salary: 700, planning_max_salary: 800 });
    const plan = planConfigOfInput(inputFor(plain));
    expect('fullSalary' in plan).toBe(false);
  });
});

describe('real trips in the fixed rides (28.12.2026)', () => {
  const DRIVER = '11111111-1111-4111-8111-111111111111';
  const FROM = 'Teststraße 5, 42651 Teststadt';
  const TO = 'Teststraße 9, 42651 Teststadt';
  const fleet = [{ id: 'car-1', plate: 'XX-TEST-1', tuev: null }, { id: 'car-2', plate: 'XX-TEST-2', tuev: null }];
  const trip = (over: Partial<RealTripRow> = {}): RealTripRow => ({
    id: 'trip-1', import_id: 'import-1', trip_date: '2026-09-08', start_at: '2026-09-08T08:00:00Z', end_at: '2026-09-08T08:25:00Z',
    start_time: '10:00:00', end_time: '10:25:00', original_driver_id: DRIVER, original_driver_name: 'Fahrer Alpha', car_identifier: 'XX-TEST-1',
    route_start: FROM, route_end: TO, price_amount: '8.70', tip_amount: '0.00', cash_amount: '0.00', online_amount: '8.70', action_amount: '0.00',
    is_canceled: false, trip_status: 'completed', declined_fee_cents: null, source_row_key: 'uber:abc', is_simulated: false, raw_data_json: null, ...over,
  });
  const withTrips = (rows: RealTripRow[], cars = fleet) => {
    const e = events({ realTrips: { rows, drivers: [{ id: DRIVER, name: 'Fahrer Alpha' }] } });
    return { e, real: { read: readMonthRealTrips(args({ events: e, cars })), cars } };
  };
  const asked = (rows: RealTripRow[], cars = fleet) => { const { e, real } = withTrips(rows, cars); return fixedRideTexts(e, real); };

  it('asks the two texts of a candidate real trip', () => {
    expect(asked([trip()])).toEqual([FROM, TO]);
  });

  it('asks nothing of a cancelled trip, one without instants, one without a driver id', () => {
    expect(asked([trip({ is_canceled: true })])).toEqual([]);
    expect(asked([trip({ start_at: null })])).toEqual([]);
    expect(asked([trip({ original_driver_id: null, original_driver_name: null })])).toEqual([]);
  });

  it('asks nothing of a trip whose plate is not exactly one car of the fleet', () => {
    expect(asked([trip({ car_identifier: 'XX-TEST-9' })])).toEqual([]);
    expect(asked([trip()], [...fleet, { id: 'car-3', plate: 'xx test 1', tuev: null }])).toEqual([]);
  });

  it('gives ownLeg true only for an empty stored Kilometer cell', () => {
    const points = new Map([[addressKey(FROM), { lat: 51.1, lon: 7.1 }], [addressKey(TO), { lat: 51.2, lon: 7.2 }]]);
    const own = (raw: Record<string, unknown> | null) => {
      const { e, real } = withTrips([trip({ raw_data_json: raw })]);
      return locatedFixedRides(e, points, real).map(r => r.ownLeg);
    };
    expect(own(null)).toEqual([true]);
    expect(own({ Kilometer: '' })).toEqual([true]);
    expect(own({ Kilometer: 4.2 })).toEqual([false]);
    expect(own({ Kilometer: 0 })).toEqual([false]);
  });

  it('leaves out a trip with one text not located', () => {
    const { e, real } = withTrips([trip()]);
    expect(locatedFixedRides(e, new Map([[addressKey(FROM), { lat: 51.1, lon: 7.1 }]]), real)).toEqual([]);
  });

  it('the stop reaches the input, and is absent when null', () => {
    expect(calendarMonthInput(args({ sourcing: { points: [], travel: undefined, provenance: null, estimate: true, fixedPlacesStop: 'locator_off' } })).fixedPlacesStop).toBe('locator_off');
    expect('fixedPlacesStop' in calendarMonthInput(args())).toBe(false);
  });

  it('a month without real trips or typed rides is the input it always was', () => {
    const input = calendarMonthInput(args());
    expect(fixedRideTexts(events())).toEqual([]);
    expect(Object.keys(input)).not.toContain('addressPoints');
    expect(Object.keys(input)).not.toContain('fixedPlacesStop');
  });

  it('a pre-read month is the one calendarMonthInput reads itself', () => {
    const { e } = withTrips([trip()]);
    const a = args({ events: e });
    expect(calendarMonthInput({ ...a, realTripsRead: readMonthRealTrips(a) }).realTrips?.trips.length).toBe(calendarMonthInput(a).realTrips?.trips.length);
  });
});
