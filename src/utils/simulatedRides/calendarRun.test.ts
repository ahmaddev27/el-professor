import { describe, expect, it } from 'vitest';
import { DEFAULT_CALENDAR_FORM, parseCalendarForm } from './calendarForm';
import { calendarMonthInput, savedBasePoint, type CalendarEvents, type CalendarRunArgs } from './calendarRun';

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
