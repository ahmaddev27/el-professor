import type { DriverPlanningFacts } from '../../lib/simulationInputsClient';
import type { CompanySimulationSettings } from '../../lib/simulationSettingsClient';
import type { WerkstattCheckRow } from '../constraintDecisionLog';
import type { StructuredNote } from '../monatsplanungPhase3';
import { toCents } from '../money';
import { calcSalaryFromIncome } from '../salaryDue';
import type { BaseSource } from './baseSelection';
import type { DayRange } from './period';
import type { CalendarFormResult } from './calendarForm';
import { measureFareTariff, notReadFareTariff, type TariffTripRow } from './fareTariff';
import type { FullMonthInput, RoutingProvenance, SettingsSource } from './fullMonth';
import type { ShareSetting } from './monthlyRate';
import type { NoteRide } from './noteRides';
import { readRealTrips, type RealTrip, type RealTripDriverRef, type RealTripRow, type RealTripsRead } from './realTrips';
import { resolveSettings } from './tenantSettings';
import { fleetPlateKeys, hasStoredKilometres, isEmbeddingCandidate, pointOfAddress, type AddressPoints } from './fixedPlaces';
import type { FixedRidePoints, TravelModel } from './travelModel';
import type { GeoPoint, PoolAddress } from './types';
import { hasRangeIncome, type UberMonthImport } from './uberImport';
import { readUnavailability, type VehicleUnavailabilityRow } from './vehicleAvailability';

/**
 * The calendar month's input, built from what was loaded. One function, so the
 * `Fahrten simulieren` screen and `scripts/fleetbook-round8-month.mts` hand the
 * generator the same thing: a script that rebuilt this mapping would be a
 * second planner that only resembles the screen's, and its example months
 * would prove nothing about the screen.
 */

/** `fahrzeugtyp` is the car's own type (`cars.fahrzeugtyp`); null reads as the word Mietwagen, and the run says so. */
export interface CalendarCar { id: string; plate: string; tuev: string | null; fahrzeugtyp?: string | null }

/** The type a car's rides carry in the Fahrzeugtyp column: its own, else the word Mietwagen. */
export function carFahrzeugtyp(c: CalendarCar): string {
  return c.fahrzeugtyp?.trim() || 'Mietwagen';
}

/** The Betriebssitz an administrator saved in `trip_analysis_settings`, or null when either half is missing. */
export function savedBasePoint(row: { base_latitude?: number | string | null; base_longitude?: number | string | null } | null): GeoPoint | null {
  const lat = Number(row?.base_latitude);
  const lon = Number(row?.base_longitude);
  return row?.base_latitude != null && row?.base_longitude != null && Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

export interface CalendarDriver { id: string; name: string }

/** Everything read for the month besides the cars, the drivers and the base. */
export interface CalendarEvents {
  notes: Map<string, StructuredNote[]>;
  facts: Map<string, DriverPlanningFacts>;
  checks: WerkstattCheckRow[];
  unavailability: VehicleUnavailabilityRow[];
  uber: UberMonthImport | null;
  /** The month's real trips and the drivers they name (Round 8, §4). */
  realTrips: { rows: RealTripRow[]; drivers: RealTripDriverRef[] } | null;
  /** The rides the office typed on notes for the month; absent or empty for a month with none. */
  noteRides?: NoteRide[] | null;
  /** The live links of must-include notes (note id to trip ids); absent or empty: no note is linked. */
  noteTripLinks?: ReadonlyMap<string, readonly string[]> | null;
  /**
   * The company's real, completed trips of the month and the five before it,
   * the only thing the fare tariff is measured from (`loadTariffTripRows`).
   * Null: they were not read, and the month runs on the standard tariff and
   * says so.
   */
  tariffTrips: TariffTripRow[] | null;
  /** The company's simulation settings as stored now (Round 8, S8). */
  simulation: CompanySimulationSettings | null;
}

/** The pool a run draws from and the model that times it. `travel` absent is the labelled estimate. */
export interface CalendarSourcing {
  points: readonly PoolAddress[];
  travel: TravelModel | undefined;
  provenance: RoutingProvenance | null;
  estimate: boolean;
  /** True when every address of the city's pool was drawn: routing more would add none. */
  poolDrawnInFull?: boolean;
  /** The located places of the fixed rides' addresses (28.12.2026); `travel` then holds their drives. */
  addressPoints?: AddressPoints;
  /** Why no fixed place was located (28.12.2026); it travels with `addressPoints`, beside the model the places sit in. */
  fixedPlacesStop?: 'locator_off' | 'locator_failed';
}

/** The month's real trips and the fleet's plates: what decides which real trips are asked of the locator. */
export interface FixedRealTrips {
  read: RealTripsRead | undefined;
  cars: readonly { plate: string }[];
}

/** The real trips that may be built into a duty: candidates whose plate names exactly one car of the whole fleet. */
function embeddingCandidates(real: FixedRealTrips | undefined): RealTrip[] {
  if (!real?.read) return [];
  const fleet = fleetPlateKeys(real.cars.map(c => c.plate));
  return real.read.trips.filter(t => isEmbeddingCandidate(t, fleet));
}

/** The address texts of the month's fixed rides that the screen asks the locator for (28.12.2026): typed rides and embedding candidates. */
export function fixedRideTexts(events: Pick<CalendarEvents, 'noteRides'>, real?: FixedRealTrips): string[] {
  return [
    ...(events.noteRides ?? []).flatMap(r => [r.fromAddress, r.toAddress]),
    ...embeddingCandidates(real).flatMap(t => [t.pickup ?? '', t.destination ?? '']),
  ];
}

/**
 * The fixed rides whose two addresses were both located: what their drives are routed for. A real trip's own drive
 * is measured only when its Kilometer cell is empty, the one cell the route kilometres may fill.
 */
export function locatedFixedRides(events: Pick<CalendarEvents, 'noteRides'>, points: AddressPoints, real?: FixedRealTrips): FixedRidePoints[] {
  const typed = (events.noteRides ?? []).map(r => ({ from: r.fromAddress, to: r.toAddress, ownLeg: undefined as boolean | undefined }));
  const recorded = embeddingCandidates(real).map(t => ({ from: t.pickup ?? '', to: t.destination ?? '', ownLeg: !hasStoredKilometres(t) }));
  return [...typed, ...recorded].flatMap(r => {
    const pickup = pointOfAddress(points, r.from);
    const dropoff = pointOfAddress(points, r.to);
    return pickup && dropoff ? [{ pickup, dropoff, ...(r.ownLeg === undefined ? {} : { ownLeg: r.ownLeg }) }] : [];
  });
}

export interface CalendarRunArgs {
  year: number;
  month: number;
  /** The chosen days of the month (24.12.2026); absent for the whole month. */
  range?: DayRange;
  seed: number;
  tenantId: string;
  base: { point: GeoPoint; source: BaseSource; label: string };
  /** The fleet, and the ids of the cars chosen for the month. */
  cars: readonly CalendarCar[];
  carIds: readonly string[];
  drivers: readonly CalendarDriver[];
  events: CalendarEvents;
  sourcing: CalendarSourcing;
  /** A form `parseCalendarForm` accepted. */
  form: Extract<CalendarFormResult, { ok: true }>;
  /** Where `events.simulation` came from; the screen always reads the company's. */
  settingsSource?: SettingsSource;
  /** The month's real trips as `readMonthRealTrips` read them; absent: read here. The screen reads once and passes it. */
  realTripsRead?: RealTripsRead;
}

/**
 * The month's real trips, read one way for the input and for the locator's questions: the month's own time zone and
 * operating-day start, the whole fleet for a Reidey trip's car type. Undefined without trips or without valid settings.
 */
export function readMonthRealTrips(a: Pick<CalendarRunArgs, 'year' | 'month' | 'events' | 'cars' | 'form'>): RealTripsRead | undefined {
  const cut = resolveSettings(a.form.settings);
  if (!a.events.realTrips || !cut.ok) return undefined;
  return readRealTrips({
    year: a.year, month: a.month, ...a.events.realTrips, timeZone: cut.settings.timeZone, operatingDayStartHour: cut.settings.operatingDayStartHour,
    // The whole fleet, not only the cars chosen: a Reidey trip's car type is read from the car of its plate.
    cars: a.cars.map(c => ({ plate: c.plate, fahrzeugtyp: c.fahrzeugtyp ?? null })),
  });
}

/**
 * A random share draws from the run's seed (owner, 01.12.2026), so the one
 * number every report prints is the whole record. The share keeps its own
 * stream: monthlyRate.ts mixes the seed with a constant and the date. The
 * stored seed is kept in the database and read by nothing here. A fixed
 * setting, or none, passes through unchanged.
 */
export function shareSettingForRun(setting: ShareSetting | null, runSeed: number): ShareSetting | null {
  return setting && setting.mode === 'random' ? { ...setting, seed: runSeed } : setting;
}

/**
 * The full computed salary of a driver planned on it, by the same rule as
 * `MonthlyPlanPage`: (Umsatz + Aktionen) × salary_ratio + Trinkgeld of the
 * business month. Null when no figures say what it is, never a silent zero.
 * Rounded once, here, to whole cents, half away from zero (`toCents`): the
 * formula gives 1.296,285 € for 2.345,67 € at 0,5 plus 123,45 €, and the
 * Monatsabschluss prints, and the hours are derived from, 1.296,29 €.
 */
function fullSalaryAmount(a: CalendarRunArgs, driverId: string): number | null {
  const basis = a.events.uber?.salaryIncome?.[driverId];
  if (!basis) return null;
  const { amountDue } = calcSalaryFromIncome({ ...basis, salaryRatio: a.events.facts.get(driverId)?.salary_ratio });
  if (!Number.isFinite(amountDue)) return null;
  const cents = toCents(amountDue);
  return cents > 0 ? cents / 100 : null;
}

/**
 * Added only for a flagged driver, so every other driver's input is the one it
 * always was. For chosen days (owner, 24.12.2026) every driver is planned this
 * way: the hours come from the income of those days alone, never from the
 * stored monthly Min/Max.
 */
function fullSalaryFields(a: CalendarRunArgs, driverId: string) {
  return a.range || a.events.facts.get(driverId)?.planning_full_salary
    ? { planning_full_salary: true, planning_full_salary_amount: fullSalaryAmount(a, driverId) }
    : {};
}

export type FullSalaryBlockReason = 'no_figures' | 'not_computable' | 'no_hourly_rate';

/** The drivers planned on their full salary who cannot be planned, and why; the screen says it in the UI language. */
export function fullSalaryBlocked(input: FullMonthInput): { id: string; name: string; reason: FullSalaryBlockReason }[] {
  return input.drivers.flatMap((d): { id: string; name: string; reason: FullSalaryBlockReason }[] => {
    if (!d.planning_full_salary || d.planning_enabled === false || (d.status ?? 'active') !== 'active') return [];
    const explicitHours = input.settings?.monthlyHoursByDriver?.[d.id];
    if (explicitHours !== undefined && Number.isFinite(explicitHours) && explicitHours >= 0) return [];
    if (d.planning_full_salary_amount == null) {
      // On chosen days a driver may have income that no salary can be computed from.
      const reason = input.range && hasRangeIncome(input.uber, d) ? 'not_computable' as const : 'no_figures' as const;
      return [{ id: d.id, name: d.name, reason }];
    }
    const rate = d.planning_hourly_rate;
    return rate != null && rate > 0 ? [] : [{ id: d.id, name: d.name, reason: 'no_hourly_rate' }];
  });
}

export function calendarMonthInput(a: CalendarRunArgs): FullMonthInput {
  // Real trips are kept as read and their driver-days are not simulated
  // over; their operating day is cut the way the month's settings cut it.
  const realTrips = a.realTripsRead ?? readMonthRealTrips(a);
  // Edit 3 (owner, 11.12.2026): the month's real imported Uber earnings that the
  // fares are calibrated to — the daily rows plus the period rows wholly inside
  // the month, in cents. Zero when no Uber month was read.
  const monthEarningsCents = (a.events.uber?.dailyTotals.umsatzCents ?? 0)
    + (a.events.uber?.insidePeriodTotals.umsatzCents ?? 0);
  return {
    ...(a.range ? { range: a.range } : {}),
    year: a.year, month: a.month, base: a.base.point, baseSource: a.base.source, baseLabel: a.base.label, pool: a.sourcing.points, seed: a.seed,
    vehicles: a.cars.filter(c => a.carIds.includes(c.id)).map(c => ({ id: c.id, plate: c.plate, type: carFahrzeugtyp(c), tuev_gueltig_bis: c.tuev })),
    vehiclesWithoutType: a.cars.filter(c => a.carIds.includes(c.id) && !c.fahrzeugtyp?.trim()).map(c => c.plate),
    // A driver whose row could not be read has no hours range, so he is
    // reported as CONFIGURATION_REQUIRED rather than planned on a guess.
    drivers: a.drivers.map(d => {
      const f = a.events.facts.get(d.id);
      return {
        id: d.id, name: d.name, status: f?.status ?? null, employment_type: f?.employment_type ?? null,
        allowed_weekdays: f?.allowed_weekdays ?? null, planning_enabled: f?.planning_enabled ?? true,
        work_window_start: f?.work_window_start ?? null, work_window_end: f?.work_window_end ?? null,
        is_full_day_available: f?.is_full_day_available ?? null,
        planning_min_salary: f?.planning_min_salary ?? null, planning_max_salary: f?.planning_max_salary ?? null,
        planning_hourly_rate: f?.planning_hourly_rate ?? null, salary_ratio: f?.salary_ratio ?? null,
        planning_target_salary: f?.planning_target_salary ?? null,
        target_monthly_hours: f?.target_monthly_hours ?? null, max_monthly_hours: f?.max_monthly_hours ?? null,
        ...fullSalaryFields(a, d.id),
      };
    }),
    driverNotesMap: a.events.notes, werkstattChecks: a.events.checks,
    vehicleUnavailability: readUnavailability(a.events.unavailability), uber: a.events.uber ?? undefined, realTrips,
    // Left out entirely when there are none, so a month without typed rides is the input it always was.
    ...(a.events.noteRides && a.events.noteRides.length > 0 ? { noteRides: a.events.noteRides } : {}),
    ...(a.events.noteTripLinks && a.events.noteTripLinks.size > 0 ? { noteTripLinks: a.events.noteTripLinks } : {}),
    // The fare tariff reads the real trips' fares, kilometres and times and
    // nothing else: never the Uber figures above, never the share below.
    fareTariff: a.events.tariffTrips
      ? measureFareTariff({ rows: a.events.tariffTrips, year: a.year, month: a.month })
      : notReadFareTariff(),
    // Edit 2 (owner, 11.12.2026): the company's share is ALWAYS a random 30–33 %
    // of the month's imported Uber umsatz (month scope). The stored share setting
    // is ignored; the one number every report prints is the run's seed, as before.
    shareSetting: shareSettingForRun({ mode: 'random', scope: 'month', seed: 0 }, a.seed),
    // Edit 3 (owner, 11.12.2026): the fares are ALWAYS calibrated so their total
    // equals the month's real imported Uber earnings. A month with no Uber earnings
    // has nothing to calibrate to and runs on its measured tariff. The SIMULIERT
    // marker and the import refusal are untouched. The return to the base is off.
    returnToBase: false,
    studyMode: monthEarningsCents > 0
      ? { enabled: true, targetUmsatzCents: monthEarningsCents }
      : { enabled: false, targetUmsatzCents: null },
    settingsSource: a.settingsSource ?? 'company_settings',
    settings: a.form.settings, options: a.form.options, shiftsPerVehicleDay: a.form.shiftsPerVehicleDay,
    travel: a.sourcing.travel, routing: a.sourcing.provenance ?? undefined, tenantId: a.tenantId,
    // Left out when nothing was located, so such a month is the input it always was.
    ...(a.sourcing.addressPoints && a.sourcing.addressPoints.size > 0 ? { addressPoints: a.sourcing.addressPoints } : {}),
    ...(a.sourcing.fixedPlacesStop ? { fixedPlacesStop: a.sourcing.fixedPlacesStop } : {}),
  };
}
