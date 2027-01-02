import type { StructuredNote } from '../monatsplanungPhase3';
import {
  buildConstraintDecisionLog,
  effectOfNote,
  summariseConstraintLog,
  type ConstraintDecision,
  type ConstraintLogSummary,
  type WerkstattCheckRow,
} from '../constraintDecisionLog';
import { DEFAULT_OPTIONS, SHIFT_LIMITS, newAddressUse, runShift, validateRides, type Context, type FixedRidePlaces, type PlannedShift, type ShiftEnd } from './generator';
import type { RangeAssessment } from '../monthlyPlan/hoursRange';
import {
  assessPlanMinutes,
  BREAK_MINUTES,
  isoWeekStart,
  MAX_DAY_WORK_MINUTES,
  MAX_PART_MINUTES,
  MAX_WEEK_WORK_MINUTES,
  MIN_DAY_MINUTES,
  planDriverMonth,
  splitDutyMinutes,
  uberActivity,
  type DayStatus,
  type DriverDayPlan,
  type DriverMonthPlan,
  type DriverPlanConfig,
  type RequiredDay,
} from './driverMonthPlan';
import { buildPeriod, dayInRange, dayRangeOfMonth, operatingDayIn, type DayRange, type PeriodDay } from './period';
import type { BoundCarCause, NoteObligation } from './noteObligations';
import { buildNoteObligations, buildRequiredDays, fixedRideRequiredDays, isMustNote } from './noteObligationBuild';
import { noteClockWindow } from '../noteClockWindow';
import { pointOfAddress, type AddressPoints } from './fixedPlaces';
import { NOTE_RIDE_REASON_TEXT, notesWithout, placesOf, planNoteRides, type NoteRide, type NoteRideNotPlacedReason, type NoteRidesReport } from './noteRides';
import { embeddedReport, selectEmbeddable, TRIP_NOT_EMBEDDED_TEXT, type EmbeddedTripRow, type EmbeddedTripsReport, type TripNotEmbeddedReason } from './embeddedTrips';
import { fnv1a, fnv1a32 } from './hash';
import { createRng } from './rng';
import { countRevenue, type RevenueBreakdown } from './revenue';
import { marginProblem } from './repositioning';
import {
  buildRepositioningLegs,
  summariseRepositioning,
  type RepositioningLeg,
  type RepositioningSummary,
} from './repositioningLegs';
import { resolveShareRate, shareSettingProblem, type ShareSetting } from './monthlyRate';
import { grossUpCents } from './grossUp';
import { allocateImportedTips, reconcileMonth, type FinancialReconciliation, type ReconcileUber } from './reconciliation';
import { hasRangeIncome } from './uberImport';
import { resolveSettings, type SettingsProblem, type SimulationTenantSettings } from './tenantSettings';
import { routeChecks, summariseRouteChecks, type RouteCheck, type RouteCheckSummary } from './routeCheck';
import {
  blocksInSimulation,
  markNotesWithTypedRides,
  stopsTouching,
  clipNotesToPeriod,
  collapseDecisions,
  isRejectedNote,
  noteTouchesPeriod,
  noteStops,
  noteTimeAnchors,
  noteVerdict,
  vehicleBindings,
  vehicleVerdict,
  type NoteStop,
  type NoteTimeAnchor,
  type ShiftDecision,
  type VehicleBinding,
} from './simulationConstraints';
import { wallAt } from '../fahrtenbuchImportParser';
import { ESTIMATE_TRAVEL_MODEL, type TravelModel } from './travelModel';
import { isNoteRide, startsDuty, type GeneratedMonth, type GeneratorOptions, type GeoPoint, type PoolAddress, type SimRide, type SimShift, type SimVehicle } from './types';
import type { BaseSource } from './baseSelection';
import { unavailableDuring, type UnavailabilityWindow } from './vehicleAvailability';
import { plateKey, realTripsInRange, type RealTrip, type RealTripsRead } from './realTrips';
import { notReadFareTariff, type FareTariffRecord } from './fareTariff';
import { calibrateTariffToTarget, applyCalibratedTariff, computeSimulatedFareCents, type StudyModeConfig, DEFAULT_BASE_TARIFF } from './studyMode';

/**
 * A full calendar month of simulated rides (external audit round 3, section 2).
 *
 * ## Period-driven, not income-driven
 *
 * The generator this replaced was income-driven: it invented rides to explain the
 * income rows of a driver-week, so the month an auditor was shown covered four
 * operating days, the only ones with figures. That mode was removed on the
 * owner's word of 01.12.2026; its generator survives only as a test fixture
 * (`src/test-utils/weeksMonth.ts`).
 *
 * This one is **period-driven**: the day list is built from the calendar first
 * (`buildPeriod`), and the rides are placed into it. Every day of a 28-, 29-,
 * 30- or 31-day month is in the result, **including the days that carry no ride
 * at all**, each with the reason it is empty. Section 2 forbids shortening the
 * period to a sample, and a day list derived from the rides can only ever
 * contain days that have rides.
 *
 * ## The constraint section 2 states about itself, and it applies here
 *
 * "إذا تعذر إنتاج فترة كاملة دون اختلاق قدرة تشغيلية، أبلغ بالقيد ولا تعتبر
 * الإنجاز مكتملًا" — if a full period cannot be produced without inventing
 * operating capacity, report the constraint.
 *
 * What is **real**, read from the company's own tables: the drivers, their
 * UUIDs, their allowed weekdays and their structured notes; the vehicles,
 * their plates and their TÜV dates; the address pool (OpenStreetMap, via
 * Nominatim); the Betriebssitz.
 *
 * What is **invented**: the rides, and therefore the revenue. There is no
 * income figure for a period-driven month to match, so every fare here is the
 * generator's own draw. That is not a defect of this module and it cannot be
 * fixed inside it — a month that has not happened has no revenue to read. It
 * is why `provenance.inputSource` records `period_driven` and why the
 * workbook's own sheet says the revenue is generated. **A figure from this
 * generator is never a measurement.**
 *
 * Operating capacity is *not* invented: a day with no available driver or no
 * vehicle produces no ride and is reported as such, and no ride is ever placed
 * inside a driver's blocking note. Both are checked by reading the output back
 * (`validateFullMonth`), not only by the code that built it.
 *
 * ## The drivers lead (Round 8, version 4)
 *
 * Until version 3 the vehicles led: every vehicle drew a shift of 4½ to 6
 * hours on every day and took whichever driver was free, so every driver's
 * month came out of the dice and none of the Drivers page reached it, and a
 * shift that ended short of 240 minutes was thrown away. Now each driver's
 * month is planned first (`planDriverMonth`): his days, his window, his
 * minutes, from his salary range, his weekdays, his notes and what Uber
 * reported. A vehicle is then found for each planned driver-day, one that has
 * a valid TÜV, sits outside every `vehicle_unavailability` window and is free.
 * A driver-day no vehicle can carry is a refusal; the planned length is never
 * cut to fit a vehicle. The 360-minute ceiling and the 11 hours of rest stay;
 * the universal 240-minute floor is gone, because a driver's own range decides
 * how long his day is.
 */

/** A driver as this generator needs him: a UUID, a name, and his own rules. */
export interface FullMonthDriver {
  /** `drivers.id`. The only thing a note is matched on. */
  id: string;
  name: string;
  /** ISO weekdays he may work, Monday = 1. Null or empty means every day. */
  allowed_weekdays?: readonly number[] | null;
  /** False keeps him out of the plan entirely. */
  planning_enabled?: boolean;
  /**
   * `drivers.status`. Null is the column's default, `active`; anything but
   * `active` keeps him out (the CHECK admits only `inactive` beside it).
   */
  status?: string | null;
  /** The legacy free-text note. Read by the decision log, not by this generator. */
  notes?: string | null;
  /** The Drivers page's planning columns, read into `planDriverMonth` (Round 8). */
  employment_type?: string | null;
  work_window_start?: string | null;
  work_window_end?: string | null;
  is_full_day_available?: boolean | null;
  planning_min_salary?: number | null;
  planning_max_salary?: number | null;
  planning_hourly_rate?: number | null;
  /** Planned on the full computed salary: Min = Max = the amount below, the stored range is ignored. */
  planning_full_salary?: boolean;
  /** Set with the flag; null when the month's salary cannot be computed. */
  planning_full_salary_amount?: number | null;
  salary_ratio?: number | null;
  planning_target_salary?: number | null;
  target_monthly_hours?: number | null;
  max_monthly_hours?: number | null;
}

/** A vehicle as this generator needs it. */
export interface FullMonthVehicle extends SimVehicle {
  /** `cars.id`. */
  id: string;
  /** `YYYY-MM-DD`, or null when not recorded. */
  tuev_gueltig_bis?: string | null;
}

/** Where a month's simulation settings came from (see `FullMonthInput.settingsSource`). */
export type SettingsSource = 'company_settings' | 'script_arguments';

export interface FullMonthInput {
  year: number;
  /** 1..12. */
  month: number;
  /** The chosen days of the month (24.12.2026); absent for the whole month. */
  range?: DayRange;
  base: GeoPoint;
  pool: readonly PoolAddress[];
  vehicles: readonly FullMonthVehicle[];
  drivers: readonly FullMonthDriver[];
  /** Structured notes keyed by `drivers.id`. */
  driverNotesMap: Map<string, StructuredNote[]>;
  werkstattChecks?: readonly WerkstattCheckRow[];
  seed: number;
  settings?: Partial<SimulationTenantSettings>;
  options?: Partial<GeneratorOptions>;
  /**
   * Shifts a vehicle may carry on one operating day, at most `SHIFT_LIMITS`'s
   * 3 and that by default: the drivers decide how many shifts there are.
   */
  shiftsPerVehicleDay?: number;
  /**
   * Where the drive times come from. Absent is the labelled estimate. A
   * measured model expects `pool` to be the routed points and `base` to be
   * routed too; a pair without a route is never used.
   */
  travel?: TravelModel;
  /** How the routes and the addresses were obtained, recorded as given in the provenance. */
  routing?: RoutingProvenance;
  /** The company the month is simulated for, carried onto every repositioning record. */
  tenantId?: string;
  /** How the Betriebssitz is named on a repositioning record. */
  baseLabel?: string;
  /**
   * Where `base` came from (`resolveBase`): the saved point, or the company's
   * address geocoded at house level. Absent, the month cannot say that its
   * shifts start at the company's configured base, and its verdict says so.
   */
  baseSource?: BaseSource;
  /**
   * The company requires the car back at the base when a shift ends (D8, a
   * company setting, off by default). The drive home is then routed, counted
   * as working time inside the shift and recorded as a `to_base` leg.
   */
  returnToBase?: boolean;
  /** The company's `vehicle_unavailability` rows, read as instants (`readUnavailability`). */
  vehicleUnavailability?: readonly UnavailabilityWindow[];
  /** Plates of the run's cars that record no Fahrzeugtyp, so the column wrote the word Mietwagen (07.12.2026). Named in the run's record only; never on a ride or a shift. */
  vehiclesWithoutType?: readonly string[];
  /**
   * What Uber reported for the month (`readUberMonth`). Absent: no Uber figure
   * was read, and no ride carries a tip, because a tip is never drawn.
   */
  uber?: ReconcileUber;
  /**
   * The company's share setting (section 5). The share is taken of the
   * imported `umsatz` and shown, never booked. Absent: no rate is applied, and
   * the financial status says so.
   */
  shareSetting?: ShareSetting | null;
  /**
   * Where `shareSetting` and `returnToBase` were read: the company's stored
   * settings (the screen, always), or the arguments of
   * `scripts/fleetbook-round8-month.mts` on a stack whose settings table does
   * not exist yet. Absent is the company's. Printed on the closing's sheet 7,
   * because a month built on a typed-in rate must not read as the company's.
   */
  settingsSource?: SettingsSource;
  /** Operating days that already hold real trips, by driver UUID: never simulated over. */
  realTripDays?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The month's real trips (`readRealTrips`). Absent: nobody looked, and the
   * month cannot say it simulated over no real driver-day, so it is
   * VERIFICATION_INCOMPLETE. Present, they are carried unchanged, their
   * driver-days are not simulated, their vehicles are held while they ran, and
   * their drivers rest before and after them.
   */
  realTrips?: RealTripsRead;
  /**
   * Rides the office typed on driver notes (`loadNoteRides`). Each is placed
   * exactly as typed, with a duty built around it, or reported as not placed.
   * Absent or empty: the month is byte-identical to one without the feature.
   */
  noteRides?: readonly NoteRide[];
  /**
   * The located points of the fixed rides' addresses (typed rides and real trips), by address text
   * (`fixedPlaces.addressKey`), as the browser's geocoding pass found them (28.12.2026). Their legs to
   * and from the routed pool must be in `travel`. Absent: every typed ride stands at the base anchor.
   */
  addressPoints?: AddressPoints;
  /** Why the browser located no place (28.12.2026): the owner's switch for the locator is off, or the locator failed. */
  fixedPlacesStop?: 'locator_off' | 'locator_failed';
  /**
   * The company's live links of must-include notes (`driver_note_trips`,
   * `removed_at is null`): note id to the trip ids it links. A linked trip in
   * `realTrips` decides the note's operating day (noteObligations.ts).
   * Absent: no note is linked.
   */
  noteTripLinks?: ReadonlyMap<string, readonly string[]>;
  /**
   * The fare tariff (`measureFareTariff`, from the company's real trips of the
   * month and the five before it). Absent: nobody read the trips, and the month
   * runs on `STANDARD_FARE_TARIFF` with the record saying so (`not_read`).
   * Nothing here scales it; the record is printed as it came.
   */
  fareTariff?: FareTariffRecord;
  /**
   * Study mode configuration (owner request 02.12.2026). When enabled, the
   * simulator calibrates fares to match a target Umsatz. The month is generated
   * once with the base tariff, then fares are re-computed with a scaled tariff
   * so total fares equal the target. Output is labeled STUDY MODE.
   */
  studyMode?: StudyModeConfig;
}

/** What the caller measured before the month was built, printed on the source sheet. */
export interface RoutingProvenance {
  /** Points the matrix covers, the base included. */
  points: number;
  routedPairs: number;
  failedPairs: number;
  failuresByReason: Record<string, number>;
  computedAt: string | null;
  /** Pool addresses checked against the geocoder, and how many were kept. */
  addressesChecked?: number;
  addressesKept?: number;
  addressesDroppedByReason?: Record<string, number>;
  geocoderSource?: string | null;
}

/** Why a day, or a shift, carries no ride. One code per cause, stable. */
export type CapacityReason =
  | 'no_vehicle_in_fleet'
  | 'no_driver_in_pool'
  | 'operating_day_has_no_start_instant'
  | 'no_vehicle_free'
  | 'driver_blocked_by_note'
  | 'driver_weekday_not_allowed'
  | 'driver_resting'
  | 'driver_not_needed'
  | 'driver_window_too_short'
  | 'driver_window_unreadable'
  | 'driver_no_uber_activity'
  | 'driver_no_range_income'
  | 'driver_has_real_trips'
  | 'driver_configuration_required'
  | 'real_trip_bridge_incomplete'
  | 'shift_produced_no_ride'
  | 'vehicle_tuev_expired'
  | 'vehicle_unavailable';

/** One refusal, kept so the summary can say what was not generated and why. */
export interface CapacityRefusal {
  day: string;
  reason: CapacityReason;
  /** The vehicle's plate, where the refusal names one. */
  plate?: string;
  /** The driver's UUID, where the refusal names one. */
  driverId?: string;
  /** The note that blocked him, for `driver_blocked_by_note`; the window's reason for `vehicle_unavailable`. */
  noteType?: string;
  /** Its id (`unavailability:<id>` for a vehicle window), so the decision row names the event itself. */
  noteId?: string;
}

/** One day of the month, including a day with nothing on it. */
export interface DaySummary {
  day: string;
  isoWeekday: number;
  /** 23 or 25 on a transition day, 24 otherwise. */
  hours: number;
  shifts: number;
  /** The day's rides in the Fahrtenbuch report: completed and cancelled. */
  rides: number;
  completed: number;
  cancelled: number;
  fareCents: number;
  tipCents: number;
  cancelledFeeCents: number;
  km: number;
  /**
   * Drivers who actually held a ride this day. Not "could have worked": a
   * driver free all day who was never drawn is in neither this count nor the
   * refusals, and calling it availability would overstate what is measured.
   */
  driversWorked: number;
  /** Drivers kept off it, with the reason. */
  refusals: CapacityRefusal[];
  /** True when the day carries no ride. Section 2 asks for these explicitly. */
  zeroRideDay: boolean;
}

/** What built the month, so the month can be rebuilt from the record alone. */
export interface Provenance {
  generatorVersion: string;
  seed: number;
  year: number;
  month: number;
  settings: SimulationTenantSettings;
  options: GeneratorOptions;
  shiftsPerVehicleDay: number;
  /** `period_driven`: the days come from the calendar, the revenue is generated. */
  inputSource: 'period_driven';
  /** What was read from the company's tables, counted. */
  inputs: {
    drivers: number;
    vehicles: number;
    addressPool: number;
    driversWithNotes: number;
    structuredNotes: number;
    werkstattChecks: number;
    /** `vehicle_unavailability` windows read. */
    vehicleUnavailability: number;
    /** Drivers whose month could be planned from the Drivers page. */
    driversPlanned: number;
    /** Uber rows read: per-day rows and period totals. */
    uberDays: number;
    uberPeriods: number;
  };
  /** Always true. The month is simulated and says so in its own record. */
  simulated: true;
  /** Present only when chosen days were generated, not the whole month (24.12.2026). */
  range?: DayRange;
  /** The model every drive time came from. `measured: false` is the haversine estimate. */
  travel: { source: string; measured: boolean };
  routing: RoutingProvenance | null;
  /** The company the month was simulated for, when the caller named it. */
  tenantId: string | null;
  /** The point every shift leaves from, where it came from (null: not stated) and its name. */
  base: { lat: number; lon: number; source: BaseSource | null; label: string };
  /** Whether the company requires the car back at the base when a shift ends. */
  returnToBase: boolean;
  /** The real trips read for the month; null when none were read. */
  realTrips: { trips: number; driverDays: number; unattributed: number; unreadableAmounts: number; digest: string } | null;
  /** The fare tariff the month used, measured or the standard one with its reason. */
  fareTariff: FareTariffRecord;
  /** What the tips and the share were reconciled against: the Uber figures' digest and the share setting. */
  financial: { uberDigest: string | null; shareSetting: ShareSetting | null; settingsSource: SettingsSource };
  /** Study mode info: whether it was enabled, the target Umsatz, and the scale factor applied. */
  studyMode: { enabled: boolean; targetUmsatzCents: number | null; scaleFactor: number | null } | null;
  /**
   * Present only when the month's fares were grossed up (owner, 13.12.2026): the
   * net Uber paid, the rate, the gross target the study calibration then aimed at,
   * and how the ride count was brought down to reach it.
   */
  grossUp?: GrossUpRecord;
  /**
   * What the notes' vehicle bindings came to (07.12.2026): driver-days a note bound to a
   * car (`seen`, a conflict included), the ones not carried out (`notHonoured`: a conflict,
   * a car that was not free, a day with no duty, a time the duty did not cover) and the rest.
   */
  vehicleBindings: { seen: number; honoured: number; notHonoured: number };
  /** Present only when the month had typed rides: how many, and how many were placed. */
  noteRides?: { seen: number; placed: number; notPlaced: number; located?: number };
  /** Present only when real trips were built into duties (28.12.2026): how many. */
  embeddedTrips?: number;
  /** Plates whose Fahrzeugtyp column is the word `Mietwagen` because the car records no type. */
  vehiclesWithoutType: string[];
  /**
   * The run's identity: a hash of everything that built the month, so the same
   * inputs give the same id and a record can be traced to its month.
   */
  runId: string;
}

/**
 * Bumped whenever the generated month would differ for the same seed. A month
 * carries it so a figure can be traced to the code that made it.
 */
/**
 * The shift lengths a calendar month is read back against: no floor, because a
 * driver's own range decides how short his day is (Round 8), and the
 * 360-minute ceiling of one shift or one part, because no stretch of work may
 * be longer without a break (§4 ArbZG). A duty over 360 minutes is two parts
 * with the break between them. The weeks generator keeps `SHIFT_LIMITS`' 240 to 360.
 */
export const CALENDAR_SHIFT_LIMITS = { minMinutes: 0, maxMinutes: MAX_PART_MINUTES } as const;

// 4.1.0 (27.11.2026): the wait for the next order is capped at CALENDAR_MAX_WAIT_SECONDS.
// 4.2.0 (28.11.2026): a day holds up to 480 minutes, as two parts around a 30-minute break at the base.
// 4.3.0 (29.11.2026): the seeded monthly share on the simulated fares is gone; the only share is D1's.
// 4.4.0 (01.12.2026): the fare tariff is measured from the company's real trips; the old constants are the declared fallback.
// 4.5.0 (03.12.2026): notes in the simulator: a rejected note only reviews, a long note is cut to the period, sheet H says what the simulator did and names two conflicts, the provenance counts the notes that matter.
// 4.6.0 (07.12.2026): a note's vehicle binds the driver's operating day (bound drivers are placed first, on that car, or not at all and sheet H says why); the Fahrzeugtyp column is the car's own.
// 4.7.0 (08.12.2026): fare noise after the floor; a duty's first order comes after an idle lead-in.
// 4.8.0 (11.12.2026): the per-day minutes are varied day to day (seeded; same total, floor and week cap), so a month is not the same shift on every worked day.
// 4.9.0 (11.12.2026): the calendar month always calibrates fares to the month's real Uber earnings and always draws a random 30-33 % company share; the Fahrtenbuch day is a plain calendar day (operating-day start 0). SIMULIERT and the import refusal are untouched.
// 4.10.0 (12.12.2026): each approach to the next order lands on the least-used near address of the pool, never the previous dropoff.
// 4.11.0 (13.12.2026): the fares show the gross the customer paid, net / (1 - r) with r the month's share rate, reached with fewer rides inside the measured fare band. SIMULIERT and the import refusal are untouched.
// 4.12.0 (13.12.2026): a grossed-up month reaches its count. The orders that reach a car during a ride are thinned with the same factor as the wait (the share 0.34 alone kept the count 28 % over target); without a measured band the mean fare is the month's own fares at the standard tariff; sheet 4's gap sets the fares against the gross of the Umsatz. A month without the gross-up draws the same rides as 4.11.0.
// 4.13.0 (14.12.2026): a timed breakdown, control or accident note blocks its driver in its clock window (simulator only).
// 4.14.0 (14.12.2026): no address is used twice in a calendar month (Abholort, Zielort, cancelled order, waiting stop), drawn without replacement from a much larger pool; a month the pool cannot cover is refused as address_pool_too_small, never finished with a repeat.
// 4.15.0 (18.12.2026): a timed note that does not block (a Blitzer, or a binding note with a time) places the driver's duty so a ride runs at that minute, on the note's car when it names one; a time no duty can hold is a sheet H row and nothing is invented. Tips are whole euros 0-10 per ride, no value twice per driver-day up to 55 euros, the cents a remainder.
// 4.16.0 (20.12.2026): a driver's daily worked-hours no longer repeat one value. varyDurations now redistributes within each ISO week up to each day's own raw capacity (<= 480), not the week-divided ~411 share that left a capacity-bound seven-day driver no headroom; the 48-hour week and the monthly total stay exact. The Stundennachweis daily duty length therefore varies day to day instead of printing the same two shifts (owner, 20.12.2026).
// 4.17.0 (26.12.2026): notes in the book: a must-include note names the day it needs worked, a stopping one a ride-free stretch inside the duty; the duty is placed around both.
// 4.18.0 (27.12.2026): a one-day note that names a window (a start and an end, no stop type) asks its day for the whole window: the day gets the window plus 30 minutes from the driver's other days, the start covers the most minutes of it, and the line says what the duty covered.
// 4.19.0 (01.01.2027): a real-trip bridge requires the final passenger ride to end at the imported pickup; an unreachable pickup is never replaced with a random destination.
// 4.20.0: an embedded real trip is accepted only when simulated rides connect from the company base to its pickup and from its drop-off onward.
export const FULL_MONTH_GENERATOR_VERSION = 'full-month/4.20.0';

/**
 * The longest wait for the next order after a ride, in a calendar month (owner,
 * 27.11.2026): a shift is a block of rides, so the car is not left standing for
 * the generator's own 100-minute tail.
 */
export const CALENDAR_MAX_WAIT_SECONDS = 30 * 60;

export interface FullMonthResult {
  month: GeneratedMonth;
  period: PeriodDay[];
  days: DaySummary[];
  revenue: RevenueBreakdown;
  constraints: ConstraintDecision[];
  constraintSummary: ConstraintLogSummary;
  /** The conflict rows appended to `constraints` (a blocked day with imported trips, a block beside an obligatory note). Not in `constraintSummary`. */
  constraintConflicts: number;
  /** Every must-include note of the period and what became of it (noteObligations.ts), sorted by `compareObligations`. */
  noteObligations: NoteObligation[];
  refusals: CapacityRefusal[];
  provenance: Provenance;
  /** Rules checked by reading the result back. Empty means every rule held. */
  violations: string[];
  /** Every placed shift, and every refusal collapsed per day, vehicle, driver and reason. */
  decisions: ShiftDecision[];
  /** The route check of the month, read back from the rides with the model they were built with. */
  routeChecks: RouteCheck[];
  routeSummary: RouteCheckSummary;
  /** Every empty drive, as a record of its own. Never a ride row. */
  repositioning: RepositioningLeg[];
  repositioningSummary: RepositioningSummary;
  /** How each accepted shift was scheduled: what the ride loop refused before it stopped. */
  scheduling: SchedulingRecord[];
  /** Every driver's month as planned from the Drivers page, before any vehicle was chosen. */
  driverPlans: DriverMonthPlan[];
  /** What became of each plan: the minutes actually placed, against his range. */
  driverOutcomes: DriverMonthOutcome[];
  /** The vehicle windows the month was built around. */
  vehicleUnavailability: UnavailabilityWindow[];
  /** The month's real trips exactly as read (`IMPORTIERT`); null when none were read. */
  realTrips: RealTripsRead | null;
  /** Rides typed on notes, and what became of each (empty when the month had none). */
  noteRides: NoteRidesReport;
  /** What became of each real trip the embedding was tried for (28.12.2026); absent when none was tried. */
  embeddedTrips?: EmbeddedTripsReport;
  /**
   * The money against Uber (section 5 and 6): the tips' allocation, the share
   * per driver-day and the financial status. Separate from the export verdict
   * (D10): an unconfigured share never blocks a valid Fahrtenbuch.
   */
  financial: FinancialReconciliation;
}

/** One driver's month as built, against what was planned for him. */
export interface DriverMonthOutcome {
  driverId: string;
  driverName: string;
  planned: boolean;
  /** Minutes the plan asked for. */
  plannedMinutes: number;
  /** Minutes of the shifts placed, each from its start to its planned end. */
  placedMinutes: number;
  placedShifts: number;
  /** Planned driver-days on which no shift could be placed, with the refusal that stopped it. */
  missedDays: { date: string; reason: CapacityReason }[];
  /** The placed minutes against his range: a shortfall is reported here, never filled in. */
  assessment: RangeAssessment;
}

/** One accepted shift's scheduling record, for the operational report. */
export interface SchedulingRecord {
  shiftId: string;
  /** The duty this shift belongs to: its own id for a single shift, the shared id of two parts. */
  dutyId: string;
  /** 1 or 2 for the parts of a duty over 360 minutes; null for a single shift. */
  part: 1 | 2 | null;
  day: string;
  plate: string;
  driverId: string | null;
  startMs: number;
  plannedEndMs: number;
  endMs: number;
  /** What the last try found when the ride loop stopped. */
  endedBy: ShiftEnd;
  /** Tries of a step that found nothing, by what they found. */
  refusedSteps: Partial<Record<ShiftEnd, number>>;
}

export type FullMonthFailure =
  | { kind: 'settings'; problem: SettingsProblem }
  | { kind: 'options'; problem: NonNullable<ReturnType<typeof marginProblem>> }
  | { kind: 'month_out_of_range' }
  | { kind: 'day_range_invalid' }
  | {
      kind: 'address_pool_too_small';
      /**
       * How far the month got before the pool ran out (16.12.2026): the addresses it had
       * used and the share of the month's planned duty minutes it had reached. Absent when
       * no shift was built. The page reads it to ask for a routed set the whole month can
       * use, instead of growing the set a step at a time; the month itself never reads it.
       */
      reached?: { labels: number; plannedShare: number };
    }
  | {
      /**
       * A calendar month produced no simulated completed ride, so its fares cannot be
       * calibrated to the real Uber earnings (owner, 21.12.2026). `driver_configuration`
       * when no driver has a usable hours range (missing Stundenlohn or Gehaltsspanne, so
       * every driver is configuration_required); `no_open_day` when every driver that could
       * be planned had no day left to simulate, because each driver-day already holds a real
       * trip (an import or the Uber pull) or carries no Uber earnings (owner, 23.12.2026),
       * with the driver-day counts in `days`; `other` for any other empty month. Replaces a
       * raw throw out of calibrateTariffToTarget that reached the screen in English.
       */
      kind: 'no_simulated_rides';
      reason: 'driver_configuration' | 'no_open_day' | 'other';
      /** Only for `no_open_day`: the candidate drivers' days by why they stayed closed. */
      days?: NoOpenDayCounts;
    };

/** The days of the drivers that could have been planned, by why none of them was open. */
export interface NoOpenDayCounts {
  /** Driver-days that already hold a real trip (an import or the Uber pull). */
  realTrips: number;
  /** Driver-days with no Uber earnings. */
  noUberActivity: number;
  /** Driver-days closed for any other reason (weekday, absence, working-time window, clock). */
  other: number;
}

export type NoRidesReason =
  | { reason: 'driver_configuration' | 'other' }
  | { reason: 'no_open_day'; days: NoOpenDayCounts };

/**
 * Why a month whose plan produced no simulated completed ride produced none, read from the
 * driver plans alone (owner, 23.12.2026). An inactive driver or one not to be planned is not
 * a candidate; when no candidate remains, or every candidate lacks a usable hours range, the
 * reason is the configuration. When every candidate has a usable range but no open day, the
 * reason is `no_open_day`, with the candidates' days counted by status. Anything else (a
 * planned driver, or a mix of the two) is `other`.
 */
export function noRidesReason(plans: readonly DriverMonthPlan[]): NoRidesReason {
  if (plans.some(p => p.planned)) return { reason: 'other' };
  const candidates = plans.filter(p => p.notPlannedReason !== 'inactive' && p.notPlannedReason !== 'planning_disabled');
  if (candidates.length === 0) return { reason: 'driver_configuration' };
  if (candidates.every(p => p.notPlannedReason === 'no_eligible_day')) {
    const days: NoOpenDayCounts = { realTrips: 0, noUberActivity: 0, other: 0 };
    for (const plan of candidates) {
      for (const day of plan.days) {
        if (day.status === 'real_trips') days.realTrips += 1;
        else if (day.status === 'no_uber_activity' || day.status === 'no_range_income') days.noUberActivity += 1;
        else days.other += 1;
      }
    }
    return { reason: 'no_open_day', days };
  }
  if (candidates.every(p => p.notPlannedReason === 'configuration_required')) return { reason: 'driver_configuration' };
  return { reason: 'other' };
}

interface Busy {
  start: number;
  end: number;
}

const clash = (list: readonly Busy[] | undefined, s: number, e: number, buffer: number): boolean =>
  (list ?? []).some(b => s < b.end + buffer && e > b.start - buffer);

/** The driver-days of `days` without the ones in `drop` (`driver|day`): the map itself when none is dropped. */
function withoutDays<T extends ReadonlyMap<string, ReadonlySet<string>>>(days: T | undefined, drop: ReadonlySet<string>): T | undefined {
  if (!days || drop.size === 0) return days;
  const out = new Map<string, Set<string>>();
  for (const [driverId, held] of days) {
    const kept = [...held].filter(day => !drop.has(`${driverId}|${day}`));
    if (kept.length > 0) out.set(driverId, new Set(kept));
  }
  return out as unknown as T;
}

/**
 * The instants real trips occupy, by plate key and by driver. A trip without
 * both instants holds nothing here; its driver-day is still excluded by day.
 */
function realTripWindows(trips: readonly RealTrip[]): { byPlate: Map<string, Busy[]>; byDriver: Map<string, Busy[]> } {
  const byPlate = new Map<string, Busy[]>();
  const byDriver = new Map<string, Busy[]>();
  for (const t of trips) {
    // A cancelled trip is a record, not a driving job: the driver and the
    // vehicle were free then, so it never cuts a window (owner 28.12.2026).
    if (t.canceled) continue;
    if (t.startMs === null || t.endMs === null || t.endMs < t.startMs) continue;
    const held = { start: t.startMs, end: t.endMs };
    if (t.plate) byPlate.set(plateKey(t.plate), [...(byPlate.get(plateKey(t.plate)) ?? []), held]);
    if (t.driverId) byDriver.set(t.driverId, [...(byDriver.get(t.driverId) ?? []), held]);
  }
  return { byPlate, byDriver };
}

/** The trip ids built into each duty (a two-part duty is one), by duty id. */
function embeddedByDuty(shifts: readonly SimShift[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const s of shifts) {
    if (!s.embedded?.length && !s.bridgedRealTripId) continue;
    const key = s.dutyId ?? s.id;
    out.set(key, new Set([
      ...(out.get(key) ?? []),
      ...(s.embedded?.map(e => e.tripId) ?? []),
      ...(s.bridgedRealTripId ? [s.bridgedRealTripId] : []),
    ]));
  }
  return out;
}

/**
 * The read-back for §4: a simulated shift never lies on a real driver-day,
 * never takes a vehicle while a real trip ran in it (with the vehicle gap),
 * never cuts the driver's rest before or after a real trip, and no simulated
 * ride carries a real trip's id. A duty may hold the real trips built into it
 * (an embedded trip lies inside its shift); every other shift is still read
 * against them. Returns one line per broken rule.
 */
export function checkRealTrips(month: GeneratedMonth, real: RealTripsRead | null, opts: GeneratorOptions): string[] {
  if (!real || real.trips.length === 0) return [];
  const out: string[] = [];
  const allHeld = realTripWindows(real.trips);
  const gapMs = opts.minVehicleGapMinutes * 60_000;
  const restMs = opts.minDriverRestMinutes * 60_000;
  const embeddedOf = embeddedByDuty(month.shifts);
  for (const s of month.shifts) {
    const end = s.plannedEndMs ?? s.endMs;
    const driverId = s.driver.id;
    // A duty may hold the trips built into it (all its parts); every other shift is read against them like any real trip.
    const own = embeddedOf.get(s.dutyId ?? s.id);
    const held = own ? realTripWindows(real.trips.filter(t => !own.has(t.tripId))) : allHeld;
    for (const e of s.embedded ?? []) {
      if (e.startMs < s.startMs || e.endMs > end) out.push(`${s.id}: the embedded trip ${e.tripId} lies outside its shift`);
    }
    // Never produced in calendar mode; if it were, the rules below could not be checked, so it is reported, not passed.
    if (driverId === undefined) out.push(`${s.id}: the shift names no driver id, so it cannot be checked against the real trips`);
    // A shift on a real driver-day is allowed now (owner 28.12.2026): it must only
    // avoid the real trips themselves, with the vehicle gap and the driver's rest.
    if (clash(held.byPlate.get(plateKey(s.vehicle.plate)), s.startMs, end, gapMs)) {
      out.push(`${s.id}: vehicle ${s.vehicle.plate} is held by a real trip during the shift`);
    }
    if (driverId !== undefined && clash(held.byDriver.get(driverId), s.startMs, end, restMs)) {
      out.push(`${s.id}: driver ${driverId} has a real trip within the rest before or after the shift`);
    }
  }
  const realIds = new Set(real.trips.map(t => t.tripId));
  for (const r of month.rides) {
    if (r.tripId && realIds.has(r.tripId)) out.push(`${r.tripId}: a simulated ride carries a real trip's id`);
  }
  return out;
}

/** The smallest address pool that does not repeat itself. */
const MIN_POOL = 8;

export type FullMonthOutcome = { ok: true; result: FullMonthResult } | { ok: false; failure: FullMonthFailure };

/** Why the ride count is what it is in a grossed-up month. */
export type GrossUpStatus =
  /** The wait for the next order was lengthened, so fewer and dearer rides reach the gross. */
  | 'reduced'
  /** Today's wait already gives no more rides than the mean fare asks for, or no longer wait comes closer. */
  | 'not_reduced';

/**
 * Where the mean fare that sets the ride count comes from (4.12.0).
 * `measured_band`: the mean of the band measured from the company's own real
 * trips. `month_fares`: no band was measured, so the mean of the month's own
 * completed fares at its tariff (the declared standard tariff), before they are
 * calibrated to the gross. Until 4.12.0 a month without a band kept its count
 * and only dearer fares reached the gross.
 */
export type GrossUpMeanFareSource = 'measured_band' | 'month_fares';

export interface GrossUpRecord {
  /** Uber's net for the month: the study target before the gross-up. */
  netUmsatzCents: number;
  /** r: the month's share rate, the same draw the share line shows. */
  rateBasisPoints: number;
  /** net / (1 - r), half-cent rounded away from zero: the target the fares are calibrated to. */
  grossTargetCents: number;
  /** Completed rides at today's wait. */
  rideCountBefore: number;
  /** The mean fare the count is set by, in cents; null only when the month has no completed ride to take it from. */
  meanFareCents: number | null;
  meanFareSource: GrossUpMeanFareSource;
  /** The gross target over the mean fare; null where the mean fare is. */
  rideCountTarget: number | null;
  /** Completed rides of the month as built. */
  rideCountAfter: number;
  /** The factor on the median wait for the next order (1: today's wait). */
  waitMedianScale: number;
  /** Whether the month's average fare lies inside the measured band; null where no band was measured. */
  averageInBand: boolean | null;
  status: GrossUpStatus;
}

/**
 * The factors on the median wait for the next order that a grossed-up month
 * chooses from, weakest first. The 30-minute ceiling of one wait
 * (CALENDAR_MAX_WAIT_SECONDS, the owner's rule of 27.11.2026) still holds and
 * the duty's hours never change, so a long factor lowers the count less than
 * its size suggests: from 10 on most waits sit at the ceiling, and what still
 * moves is the share of orders reaching the car during a ride, which thins with
 * the factor (`duringRideShare`). 20 and 50 are there for that share (4.12.0):
 * on the test month they took the count from 28 % above its target to 2 %.
 */
export const GROSS_UP_WAIT_SCALES: readonly number[] = [1.25, 1.5, 2, 3, 4, 6, 10, 20, 50];

type GrossUpBasis = Pick<GrossUpRecord, 'netUmsatzCents' | 'rateBasisPoints' | 'grossTargetCents'>;

/**
 * The gross-up of a month (owner, 13.12.2026), or null where none applies. The
 * customer paid 10, Uber kept 3 (30 % of the 10) and paid 7, and the month's
 * umsatz is 7: the Fahrtenbuch shows the 10, net / (1 - r), never net x (1 + r).
 * r is the month's share rate, resolved exactly as the share line resolves it,
 * so the figure on the screen and the factor agree. It applies only where study
 * mode has a target to raise and the rate is one for the whole month: a fixed
 * share, or a random share drawn per month. A per-day draw (no longer offered by
 * the screen) has no single r, and its month keeps the net target.
 */
function grossUpBasisOf(input: FullMonthInput): GrossUpBasis | null {
  const study = input.studyMode;
  if (!study?.enabled || study.targetUmsatzCents === null || !(study.targetUmsatzCents > 0)) return null;
  const setting = input.shareSetting;
  if (!setting || shareSettingProblem(setting)) return null;
  if (setting.mode === 'random' && setting.scope !== 'month') return null;
  const rateBasisPoints = resolveShareRate(setting, { year: input.year, month: input.month, day: 1 }).rateBasisPoints;
  const grossTargetCents = grossUpCents(study.targetUmsatzCents, rateBasisPoints);
  if (grossTargetCents === null) return null;
  return { netUmsatzCents: study.targetUmsatzCents, rateBasisPoints, grossTargetCents };
}

export function generateFullMonth(input: FullMonthInput): FullMonthOutcome {
  const basis = grossUpBasisOf(input);
  if (!basis) return runFullMonth(input, { grossUp: null });
  const before = countCompletedRides(input, 1);
  // Until the rides are numbered the count at the factor 1 draws exactly what the
  // full pass would, so a month it refuses is answered as it stands, not built again.
  if (!('completed' in before)) return before;
  // Fewer, dearer rides: as many as the gross target over a mean fare. The mean
  // is the company's own measured band; without one it is the month's own
  // fares at its tariff, before calibration (4.12.0), so neither a band nor a
  // count is invented. The count is moved only through the wait for the next
  // order, the same draws with a longer median, so every month stays
  // seed-deterministic.
  const fareTariff = input.fareTariff ?? notReadFareTariff();
  const band = fareTariff.source === 'measured' && fareTariff.fareBand.meanCents > 0 ? fareTariff.fareBand : null;
  const meanFareSource: GrossUpMeanFareSource = band ? 'measured_band' : 'month_fares';
  const meanFareCents = band ? band.meanCents
    : before.completed > 0 && before.fareCents > 0 ? Math.round(before.fareCents / before.completed) : null;
  if (meanFareCents === null) {
    return runFullMonth(input, {
      grossUp: {
        ...basis, rideCountBefore: before.completed, meanFareCents, meanFareSource, rideCountTarget: null,
        waitMedianScale: 1, status: 'not_reduced',
      },
    });
  }
  const rideCountTarget = Math.max(1, Math.round(basis.grossTargetCents / meanFareCents));
  const probes = before.completed > rideCountTarget
    ? probeWaitScales(input, rideCountTarget, before.completed)
    : [{ scale: 1, count: before.completed }];
  // The probe closest to the target; on a tie the weaker factor.
  const chosen = probes.reduce((best, p) =>
    Math.abs(p.count - rideCountTarget) < Math.abs(best.count - rideCountTarget)
    || (Math.abs(p.count - rideCountTarget) === Math.abs(best.count - rideCountTarget) && p.scale < best.scale) ? p : best);
  return runFullMonth(input, {
    waitMedianScale: chosen.scale,
    grossUp: {
      ...basis, rideCountBefore: before.completed, meanFareCents, meanFareSource, rideCountTarget,
      waitMedianScale: chosen.scale, status: chosen.scale > 1 ? 'reduced' : 'not_reduced',
    },
  });
}

/**
 * The wait factors tried for a month that has more rides than its target, with
 * the count each gave. The strongest factor first: if it still leaves the month
 * at or above the target, no weaker one can come closer and it is the answer
 * (two passes). Otherwise a halving search over the ladder, because every pass
 * builds the whole month and the screen builds it in the browser.
 */
function probeWaitScales(input: FullMonthInput, target: number, before: number): { scale: number; count: number }[] {
  const probes = [{ scale: 1, count: before }];
  const ladder = GROSS_UP_WAIT_SCALES;
  const strongest = completedOf(countCompletedRides(input, ladder[ladder.length - 1]));
  if (strongest === null) return probes;
  probes.push({ scale: ladder[ladder.length - 1], count: strongest });
  if (strongest >= target) return probes;
  // Index -1 stands for the factor 1, whose count is above the target.
  let above = -1;
  let below = ladder.length - 1;
  while (below - above > 1) {
    const mid = Math.floor((above + below) / 2);
    const count = completedOf(countCompletedRides(input, ladder[mid]));
    if (count === null) break;
    probes.push({ scale: ladder[mid], count });
    if (count === target) break;
    if (count > target) above = mid; else below = mid;
  }
  return probes;
}

/** What a pass that stops at the numbered rides answers: the completed rides and their fares before calibration. */
interface MonthCount {
  completed: number;
  /** The completed rides' fares in cents, before any calibration (the sum calibration starts from). */
  fareCents: number;
}

/** The completed rides a month would have with this wait factor, or the month's refusal when it cannot be built. */
function countCompletedRides(input: FullMonthInput, waitMedianScale: number): MonthCount | FullMonthOutcome {
  return runFullMonth(input, { grossUp: null, waitMedianScale, countOnly: true });
}

const completedOf = (count: MonthCount | FullMonthOutcome): number | null => ('completed' in count ? count.completed : null);

interface MonthPass {
  /** The gross-up to apply, without the count the pass itself produces. */
  grossUp: Omit<GrossUpRecord, 'rideCountAfter' | 'averageInBand'> | null;
  waitMedianScale?: number;
  /** Stop once the rides are numbered and answer their completed count and fares. */
  countOnly?: boolean;
}

/** What one pass is told and tells about the real trips it builds into duties (28.12.2026). */
interface EmbedPass {
  /** Trips a previous pass refused, by trip id, with the placement's reason: not tried again. */
  excluded: ReadonlyMap<string, TripNotEmbeddedReason>;
  /** Filled by the pass: the trips it chose but could not place, with the reason. */
  refused: Map<string, TripNotEmbeddedReason>;
  /** Located typed rides a previous pass could not place, by ride id: their day is not asked of the plan again. */
  unaskedTyped: ReadonlySet<string>;
  /** Filled by the pass: the typed rides that asked their day of the plan and were not placed. */
  refusedTyped: Set<string>;
}

/** Passes at most: each one that refuses a chosen trip or an asking typed ride is followed by one without it. */
const EMBED_PASSES = 3;

function runFullMonth(input: FullMonthInput, pass: MonthPass & { countOnly: true }): FullMonthOutcome | MonthCount;
function runFullMonth(input: FullMonthInput, pass: MonthPass): FullMonthOutcome;
/**
 * A real trip is chosen for a duty before the plan, and the planner may still refuse it (a cap, the rest, the vehicle).
 * The plan was then made without that trip, so its day was planned whole instead of being cut around the trip and the
 * driver's rest (#613). The month is therefore built again with the refused trips out of the choice: their days take
 * the #613 path, and the report keeps the planner's reason. A located typed ride that asked its day of the plan and was
 * not placed stops asking, so its month is planned as before 28.12.2026. Without a refusal there is one pass, as before.
 * A refusal still fresh in the last pass stays held by the guard on a day planned whole: no overlap, at worst a day
 * short of its planned minutes (reported as a missed duty).
 */
function runFullMonth(input: FullMonthInput, pass: MonthPass): FullMonthOutcome | MonthCount {
  let excluded = new Map<string, TripNotEmbeddedReason>();
  let unaskedTyped = new Set<string>();
  for (let n = 1; ; n++) {
    const embed: EmbedPass = { excluded, refused: new Map(), unaskedTyped, refusedTyped: new Set() };
    const out = runMonthPass(input, pass, embed);
    const fresh = [...embed.refused].filter(([id]) => !excluded.has(id));
    if ((fresh.length === 0 && embed.refusedTyped.size === 0) || n >= EMBED_PASSES) return out;
    excluded = new Map([...excluded, ...fresh]);
    unaskedTyped = new Set([...unaskedTyped, ...embed.refusedTyped]);
  }
}

function runMonthPass(input: FullMonthInput, pass: MonthPass, embed: EmbedPass): FullMonthOutcome | MonthCount {
  if (!Number.isInteger(input.month) || input.month < 1 || input.month > 12) {
    return { ok: false, failure: { kind: 'month_out_of_range' } };
  }
  const resolved = resolveSettings(input.settings);
  if (!resolved.ok) return { ok: false, failure: { kind: 'settings', problem: resolved.problem } };
  const settings = resolved.settings;
  if (input.pool.length < MIN_POOL) return { ok: false, failure: { kind: 'address_pool_too_small' } };

  const opts: GeneratorOptions = { ...DEFAULT_OPTIONS, ...input.options };
  const optionsProblem = marginProblem(opts);
  if (optionsProblem) return { ok: false, failure: { kind: 'options', problem: optionsProblem } };
  const shiftsPerVehicleDay = Math.max(
    1,
    Math.min(SHIFT_LIMITS.maxPerVehicleDay, input.shiftsPerVehicleDay ?? SHIFT_LIMITS.maxPerVehicleDay),
  );
  const fareTariff = input.fareTariff ?? notReadFareTariff();
  const ctx: Context = {
    rng: createRng(input.seed),
    opts,
    base: input.base,
    pool: input.pool,
    usedTransmits: new Set(),
    travel: input.travel,
    returnToBase: input.returnToBase === true,
    maxWaitSeconds: CALENDAR_MAX_WAIT_SECONDS,
    fareTariff: fareTariff.tariff,
    pickupUsage: new Map(),
    addressUse: newAddressUse(),
    ...(pass.waitMedianScale !== undefined ? { waitMedianScale: pass.waitMedianScale } : {}),
  };
  const travel = input.travel ?? ESTIMATE_TRAVEL_MODEL;
  const baseLabel = input.baseLabel ?? 'Betriebssitz';

  const range = dayRangeOfMonth(input.year, input.month, input.range);
  if (range === null) return { ok: false, failure: { kind: 'day_range_invalid' } };
  // Built from the whole month and then cut, so a day's own facts do not move.
  const period = buildPeriod(input.year, input.month, settings).filter(d => dayInRange(d.day, range));
  // The real trips the month reports. The vehicle and driver holds below still
  // read every trip: a ride just outside the chosen days is still a real ride.
  const realRead = input.realTrips ? realTripsInRange(input.realTrips, range) : undefined;
  // What the simulator judges against. The log (sheet H) keeps the originals, so
  // a reader sees the note's real dates.
  const typedNoteIds = new Set((input.noteRides ?? []).map(r => r.noteId));
  const notesInPeriod = markNotesWithTypedRides(period.length > 0
    ? clipNotesToPeriod(input.driverNotesMap, period[0].day, period[period.length - 1].day)
    : input.driverNotesMap, typedNoteIds) as Map<string, StructuredNote[]>;
  const accepted: ShiftDecision[] = [];
  const scheduling: SchedulingRecord[] = [];
  const month: GeneratedMonth = { shifts: [], rides: [], droppedShifts: 0 };
  const refusals: CapacityRefusal[] = [];
  const vehicleBusy = new Map<string, Busy[]>();
  const driverLastEnd = new Map<string, number>();
  let nextShift = 1;
  // A real trip holds its vehicle while it ran and is part of its driver's
  // working time: a simulated shift keeps the vehicle gap and the driver's rest
  // from both, exactly as from a simulated shift.
  // The trips built into a duty are not held here: their duty holds the car and the driver, and a trip the duty
  // cannot take is added back below, once the placement has said so.
  const selection = selectEmbeddable(realRead?.trips ?? [], {
    vehicles: input.vehicles,
    ...(input.addressPoints ? { addressPoints: input.addressPoints } : {}),
    ...(input.fixedPlacesStop ? { fixedPlacesStop: input.fixedPlacesStop } : {}),
    ...(embed.excluded.size > 0 ? { excluded: embed.excluded } : {}),
    ctx,
  });
  const embeddableIds = new Set(selection.embeddable.map(e => e.trip.tripId));
  const embeddableTrips = selection.embeddable.map(e => e.trip);
  const embeddableDays = new Set(embeddableTrips.map(t => `${t.driverId}|${t.operatingDay}`));
  const planTrips = (input.realTrips?.trips ?? []).filter(t => !embeddableIds.has(t.tripId));
  const realHeld = realTripWindows(planTrips);
  for (const v of input.vehicles) {
    const held = realHeld.byPlate.get(plateKey(v.plate));
    if (held) vehicleBusy.set(v.plate, [...held]);
  }

  const pool = input.drivers.filter(d => d.planning_enabled !== false && isActiveDriver(d));
  // A negative workshop check is reported, not confirmed, and names no window:
  // the shift on that vehicle that day runs and is marked for a person to review.
  const workshopOn = new Map<string, WerkstattCheckRow>();
  for (const check of input.werkstattChecks ?? []) {
    if (check.status === 'negative') workshopOn.set(`${check.car_id}|${check.check_date}`, check);
  }

  // Every driver's month is planned before any vehicle is looked at.
  const uber = input.uber
    ? uberActivity(input.uber)
    : { activeDays: new Map<string, Set<string>>(), weeklyOnly: new Set<string>() };
  const rangeIncome = new Set(range ? input.drivers.filter(d => hasRangeIncome(input.uber, d)).map(d => d.id) : []);
  // Must-include notes (owner, 26.12.2026): the stops of the stopping ones, and the days each note needs worked.
  // A note carrying typed rides asks nothing of the plan as a note (its rides are the duty); each fixed ride, typed or real,
  // asks its own day below (28.12.2026). With none of any, nothing below is added.
  const noteDayEnv = {
    notes: notesInPeriod,
    period: { firstDay: period[0]?.day ?? '', lastDay: period[period.length - 1]?.day ?? '' },
    settings,
    typedNoteIds,
    links: input.noteTripLinks,
    realTrips: input.realTrips?.trips ?? [],
  };
  const stopsOf = period.length > 0
    ? noteStops(notesInPeriod, input.vehicles, noteDayEnv.period, settings, typedNoteIds)
    : new Map<string, Map<string, NoteStop[]>>();
  const requiredOf: Map<string, RequiredDay[]> = period.length > 0
    ? buildRequiredDays({ ...noteDayEnv, stops: stopsOf })
    : new Map<string, RequiredDay[]>();
  // Only a typed ride with both places located asks its day of the plan; one the locator could not place leaves its
  // day as it was (owner, 28.12.2026), and so does one an earlier pass could not place.
  const placeEnv = { ...(input.addressPoints ? { addressPoints: input.addressPoints } : {}), ctx };
  const askingTyped = (input.noteRides ?? []).filter(r => !embed.unaskedTyped.has(r.id) && placesOf(r, placeEnv) !== null);
  if (period.length > 0) {
    fixedRideRequiredDays(askingTyped, embeddableTrips, settings, noteDayEnv.period, requiredOf);
  }
  // A valid must-include note also opens a real-trip day. The real rides remain
  // held by `planTrips` and still cut the usable window; the note only prevents
  // the day from being discarded as "real trips, no simulated duty".
  const noteDays = new Set<string>();
  for (const [driverId, required] of requiredOf) {
    for (const row of required) for (const day of row.days) noteDays.add(`${driverId}|${day}`);
  }
  // The driver-days whose real trips are built into a duty are planned whole;
  // note days are opened as well, so the scheduler can complete the duty around
  // the imported rides without changing those rides.
  const planDays = withoutDays(input.realTrips?.days ?? input.realTripDays, new Set([...embeddableDays, ...noteDays]));
  const driverPlans = input.drivers.map(d => planDriverMonth(planConfigOf(d), {
    ...(stopsOf.has(d.id) ? { stopSpans: stopsOf.get(d.id) } : {}),
    seed: input.seed,
    year: input.year,
    month: input.month,
    ...(range ? { range, rangeIncome } : {}),
    settings,
    notes: notesInPeriod,
    uberActiveDays: uber.activeDays,
    uberWeeklyOnly: uber.weeklyOnly,
    realTrips: planTrips,
    minDriverRestMinutes: opts.minDriverRestMinutes,
    realTripDays: planDays,
    ...(requiredOf.size > 0 ? { requiredDays: requiredOf } : {}),
  }));
  const planByDriver = new Map(driverPlans.map(p => [p.driverId, p]));
  // The month's planned duty minutes, and the minutes of the duties tried so far: what a
  // refused month reports as the share it reached.
  let plannedMinutesTotal = 0;
  for (const d of pool) {
    for (const day of planByDriver.get(d.id)?.days ?? []) {
      if (day.status === 'planned' && day.plannedMinutes > 0) plannedMinutesTotal += day.plannedMinutes;
    }
  }
  let plannedMinutesTried = 0;
  const dayPlanOf = new Map(driverPlans.flatMap(p => p.days.map(d => [`${p.driverId}|${d.date}`, d] as const)));
  const unavailability = input.vehicleUnavailability ?? [];
  const missed = new Map<string, { date: string; reason: CapacityReason }[]>();
  // The cars the notes tie drivers to, read through the simulator's own rules (the
  // notes are already cut to the period), and what became of each binding.
  const binds = period.length > 0
    ? vehicleBindings(notesInPeriod, input.vehicles, { firstDay: period[0].day, lastDay: period[period.length - 1].day }, settings)
    : { bindings: new Map<string, Map<string, VehicleBinding>>(), conflicts: [] };
  const bindingReviews: BindingReview[] = [];
  // The times the notes name (owner, 18.12.2026): a duty is placed so a simulated ride
  // runs at each, and a time no ride runs at is reported on sheet H.
  const anchorsOf = period.length > 0
    ? noteTimeAnchors(notesInPeriod, input.vehicles, { firstDay: period[0].day, lastDay: period[period.length - 1].day }, settings)
    : new Map<string, Map<string, NoteTimeAnchor[]>>();
  const timeReviews: NoteTimeReview[] = [];
  const driverById = new Map(input.drivers.map(d => [d.id, d] as const));
  const clock = (ms: number): string => {
    const w = wallAt(ms, settings.timeZone);
    return `${String(w.hour).padStart(2, '0')}:${String(w.minute).padStart(2, '0')}`;
  };
  const poolIds = new Set(pool.map(d => d.id));
  const noDutyCause = (driverId: string, day: string): NoDutyCause =>
    !poolIds.has(driverId) ? 'driver_not_in_pool' : dayPlanOf.get(`${driverId}|${day}`)?.status ?? 'driver_not_in_pool';

  // Rides typed on notes (own random stream, so the base stream is never drawn
  // from for them): their duties are laid out first and reserve vehicle and driver
  // before any simulated shift is placed. Without typed rides nothing below runs.
  const typedRides = input.noteRides ?? [];
  const noteCtx: Context = { ...ctx, rng: createRng(fnv1a32(`${input.seed}:note-rides`)) };
  const noteMonth = planNoteRides(typedRides, {
    timeZone: settings.timeZone,
    operatingDayStartHour: settings.operatingDayStartHour,
    period,
    vehicles: input.vehicles,
    drivers: input.drivers,
    notes: notesInPeriod,
    realDays: input.realTrips?.days ?? input.realTripDays ?? new Map(),
    realByPlate: realHeld.byPlate,
    realByDriver: realHeld.byDriver,
    plateKey,
    unavailability,
    vehicleGapMs: opts.minVehicleGapMinutes * 60_000,
    dayPlan: (driverId, day) => dayPlanOf.get(`${driverId}|${day}`),
    ctx: noteCtx,
    ...(input.addressPoints ? { addressPoints: input.addressPoints } : {}),
    embeddable: selection.embeddable,
  });
  const noteDutiesOn = new Map<string, typeof noteMonth.duties>();
  const driverReal = typedRides.length > 0 || selection.embeddable.length > 0 ? new Map(realHeld.byDriver) : realHeld.byDriver;
  // A real trip the duties could not take goes back to the guard, as every real trip was held before, and is
  // reported to the caller, which builds the month again without it (runFullMonth).
  const asked = new Set(askingTyped.map(r => r.id));
  for (const row of noteMonth.report.rows) if (!row.placed && asked.has(row.ride.id)) embed.refusedTyped.add(row.ride.id);
  for (const { trip, vehicle } of selection.embeddable.filter(e => noteMonth.verdicts.get(e.trip.tripId) !== null)) {
    embed.refused.set(trip.tripId, noteMonth.verdicts.get(trip.tripId) ?? 'day_refused');
    const held = { start: trip.startMs as number, end: trip.endMs as number };
    vehicleBusy.set(vehicle.plate, [...(vehicleBusy.get(vehicle.plate) ?? []), held]);
    driverReal.set(trip.driverId as string, [...(driverReal.get(trip.driverId as string) ?? []), held]);
  }
  for (const duty of noteMonth.duties) {
    noteDutiesOn.set(duty.day, [...(noteDutiesOn.get(duty.day) ?? []), duty]);
    const window = { start: duty.startMs, end: duty.endMs };
    vehicleBusy.set(duty.vehicle.plate, [...(vehicleBusy.get(duty.vehicle.plate) ?? []), window]);
    driverReal.set(duty.driverId, [...(driverReal.get(duty.driverId) ?? []), window]);
  }

  // Minutes of work a driver already holds in an ISO week, for the weeks that hold a typed duty only.
  const weekMinutes = new Map<string, number>();
  for (const duty of noteMonth.duties) {
    const key = `${duty.driverId}|${isoWeekStart(duty.day)}`;
    const minutes = duty.shifts.reduce((n, sh) => n + ((sh.plannedEndMs ?? sh.endMs) - sh.startMs) / 60_000, 0);
    weekMinutes.set(key, (weekMinutes.get(key) ?? 0) + minutes);
  }

  for (const day of period) {
    // The flag is never cleared and refuses the month below, so nothing after the
    // shift that ran out can change the answer: it is not built (16.12.2026).
    if (ctx.addressUse?.exhausted) break;
    for (const duty of noteDutiesOn.get(day.day) ?? []) {
      for (const shift of duty.shifts) {
        month.shifts.push(shift);
        scheduling.push({
          shiftId: shift.id, dutyId: shift.dutyId ?? shift.id, part: shift.part ?? null, day: day.day, plate: duty.vehicle.plate,
          driverId: duty.driverId, startMs: shift.startMs, plannedEndMs: shift.plannedEndMs ?? shift.endMs, endMs: shift.endMs,
          endedBy: 'no_budget', refusedSteps: {},
        });
        accepted.push({
          day: day.day, dutyId: shift.dutyId, part: shift.part, plate: duty.vehicle.plate, vehicleId: duty.vehicle.id ?? null,
          driverId: duty.driverId, outcome: 'accepted', code: 'accepted_note_ride',
          reason: duty.rides.some(isNoteRide) || !duty.shifts.some(sh => sh.embedded)
            ? 'Schicht um eine auf der Notiz erfasste Fahrt gebaut' : 'Schicht um eine importierte Fahrt gebaut',
          eventRef: null, certainty: null,
          startMs: shift.startMs, endMs: shift.endMs, count: 1,
        });
      }
      month.rides.push(...duty.rides);
      driverLastEnd.set(duty.driverId, Math.max(driverLastEnd.get(duty.driverId) ?? 0, duty.endMs));
    }
    if (input.vehicles.length === 0) {
      refusals.push({ day: day.day, reason: 'no_vehicle_in_fleet' });
      continue;
    }
    if (pool.length === 0) {
      refusals.push({ day: day.day, reason: 'no_driver_in_pool' });
      continue;
    }
    if (day.startMs === null) {
      refusals.push({ day: day.day, reason: 'operating_day_has_no_start_instant' });
      continue;
    }
    const dayEndMs = day.startMs + day.hours * 3_600_000;

    // The vehicles' own state for the day, recorded once per vehicle. An
    // expired TÜV keeps a vehicle off the road all day; an unavailability
    // window only for the shifts it overlaps, which `placeDriverShift` asks.
    const usable: FullMonthVehicle[] = [];
    const tuevOf = new Map<string, ReturnType<typeof vehicleVerdict>>();
    for (const vehicle of input.vehicles) {
      const verdict = vehicleVerdict(vehicle, day.day);
      if (verdict.kind === 'blocked') {
        refusals.push({ day: day.day, reason: 'vehicle_tuev_expired', plate: vehicle.plate });
        continue;
      }
      const window = unavailableDuring(unavailability, vehicle.id, day.startMs, dayEndMs);
      if (window) {
        refusals.push({
          day: day.day, reason: 'vehicle_unavailable', plate: vehicle.plate, noteType: window.reason, noteId: `unavailability:${window.id}`,
        });
      }
      tuevOf.set(vehicle.plate, verdict);
      usable.push(vehicle);
    }

    // The day's planned drivers, in an order drawn per day, so the first
    // driver of the list is not always the first to choose a vehicle.
    const planned: { driver: FullMonthDriver; plan: DriverDayPlan }[] = [];
    // A driver the office typed a ride for has his duty today already (the one built around that ride): no simulated one on top.
    const noteDrivers = new Set((noteDutiesOn.get(day.day) ?? []).map(d => d.driverId));
    for (const driver of pool) {
      const dayPlan = dayPlanOf.get(`${driver.id}|${day.day}`);
      if (!dayPlan || noteDrivers.has(driver.id)) continue;
      if (dayPlan.status === 'planned' && dayPlan.plannedMinutes > 0) {
        planned.push({ driver, plan: dayPlan });
        continue;
      }
      const refusal = dayRefusal(day.day, driver.id, dayPlan, planByDriver.get(driver.id));
      if (refusal) refusals.push(refusal);
    }
    shuffleInPlace(planned, ctx.rng);
    // A driver a note ties to a car is placed before the others, so nobody else can
    // take that car first. The shuffle above has already consumed the month's random
    // stream, and a stable partition consumes none: a month with no binding is the
    // month it was.
    // A day holding his real rides is not a failure to plan: his rides stand in the book (the owner's case).
    const hasRealTripsOn = (driverId: string, date: string): boolean =>
      (input.realTrips?.trips ?? []).some(t => t.driverId === driverId && t.operatingDay === date && !t.canceled);
    const boundOf = (driverId: string): VehicleBinding | undefined => binds.bindings.get(driverId)?.get(day.day);
    if (planned.some(p => boundOf(p.driver.id))) {
      const bound = planned.filter(p => boundOf(p.driver.id));
      planned.splice(0, planned.length, ...bound, ...planned.filter(p => !boundOf(p.driver.id)));
    }
    for (const [driverId, days] of binds.bindings) {
      const binding = days.get(day.day);
      if (!binding || planned.some(p => p.driver.id === driverId) || noteDrivers.has(driverId) || !driverById.has(driverId)) continue;
      if (hasRealTripsOn(driverId, day.day)) continue;
      // His own plan gives him no duty today: a note never invents one.
      bindingReviews.push({ kind: 'vehicle_bound_no_duty', driverId, day: day.day, binding, cause: noDutyCause(driverId, day.day) });
    }
    for (const [driverId, days] of anchorsOf) {
      const list = days.get(day.day);
      if (!list || planned.some(p => p.driver.id === driverId) || noteDrivers.has(driverId) || !driverById.has(driverId)) continue;
      if (hasRealTripsOn(driverId, day.day)) continue;
      // A time on the note's car is the binding's row above; a time on a note with no car is reported here.
      for (const anchor of list) {
        if (anchor.carId === null) timeReviews.push({ driverId, day: day.day, anchor, window: null, cause: noDutyCause(driverId, day.day) });
      }
    }

    const shiftsOn = new Map<string, number>();
    // The typed duties hold their vehicles' shifts for the day like any other duty (one per duty, a break between two parts included).
    for (const duty of noteDutiesOn.get(day.day) ?? []) shiftsOn.set(duty.vehicle.plate, (shiftsOn.get(duty.vehicle.plate) ?? 0) + 1);
    for (const { driver, plan: dayPlan } of planned) {
      if (ctx.addressUse?.exhausted) break;
      const binding = boundOf(driver.id);
      // The times his notes name today: any vehicle for a note with no car, the bound car for one that names it.
      // A time on a car he is not bound to (two notes naming different cars) is the conflict row's, not a target.
      const anchors = (anchorsOf.get(driver.id)?.get(day.day) ?? []).filter(a => a.carId === null || a.carId === binding?.carId);
      const requiredWindows = (requiredOf.get(driver.id) ?? [])
        .filter(r => r.days.includes(day.day) && r.fromMs !== null && r.toMs !== null)
        .map(r => ({ start: r.fromMs as number, end: r.toMs as number }));
      const realBridge = (input.realTrips?.trips ?? [])
        .filter(t => t.driverId === driver.id && t.operatingDay === day.day && t.plate !== null && t.startMs !== null && t.endMs !== null)
        .map(t => {
          const embedded = selection.embeddable.find(e => e.trip.tripId === t.tripId);
          const pickupPoint = t.pickup ? pointOfAddress(input.addressPoints, t.pickup) : undefined;
          const dropoffPoint = t.destination ? pointOfAddress(input.addressPoints, t.destination) : undefined;
          const places = embedded?.places ?? (pickupPoint && dropoffPoint ? {
            pickup: { label: t.pickup!, lat: pickupPoint.lat, lon: pickupPoint.lon },
            dropoff: { label: t.destination!, lat: dropoffPoint.lat, lon: dropoffPoint.lon },
            startMs: t.startMs as number,
            endMs: t.endMs as number,
          } : undefined);
          return {
            start: t.startMs as number,
            end: t.endMs as number,
            plate: t.plate as string,
            tripId: t.tripId,
            places,
          };
        })
        .filter((real): real is NonNullable<typeof real> => real !== null)
        .find(real => {
          // A valid imported ride is itself a fixed anchor. It must not depend
          // on an office note or a live note link: otherwise the real ride is
          // read and shown, but the driver's duty is generated somewhere else
          // (or not generated at all), leaving no simulated approach from the
          // company's base to its pickup.
          const named = anchors.some(a => real.start < (a.endAt ?? a.at) && real.end > a.at);
          const required = requiredWindows.some(w => real.start < w.end && real.end > w.start);
          const imported = selection.embeddable.some(e => e.trip.tripId === real.tripId);
          return (named || required || imported) && (!binding || plateKey(real.plate) === plateKey(binding.plate));
        });
      const noDuty = (cause: CapacityReason): void => {
        // A real ride already accounts for this driver's day. A refusal caused
        // by the real ride's rest window must not be reported as if the bound
        // note or its clock had failed; the imported ride is the evidence.
        if (hasRealTripsOn(driver.id, day.day)) return;
        if (binding) bindingReviews.push({ kind: 'vehicle_bound_no_duty', driverId: driver.id, day: day.day, binding, cause });
        for (const anchor of anchors) {
          if (anchor.carId === null) timeReviews.push({ driverId: driver.id, day: day.day, anchor, window: null, cause });
        }
      };
      // Simulated duties give way to typed ones in the week: what the week's 2880 minutes have left after the typed duties
      // and the simulated ones already placed (chronological, so the later days give way). Without typed rides the map is empty.
      const weekKey = `${driver.id}|${isoWeekStart(day.day)}`;
      const left = MAX_WEEK_WORK_MINUTES - (weekMinutes.get(weekKey) ?? 0);
      const plan = weekMinutes.has(weekKey) && left < dayPlan.plannedMinutes ? { ...dayPlan, plannedMinutes: left } : dayPlan;
      if (plan.plannedMinutes < MIN_DAY_MINUTES) {
        refusals.push({ day: day.day, reason: 'driver_not_needed', driverId: driver.id });
        noDuty('driver_not_needed');
        continue;
      }
      plannedMinutesTried += plan.plannedMinutes;
      const placed = placeDriverShift({
        binding,
        ctx,
        day,
        driver,
        plan,
        vehicles: usable,
        unavailability,
        shiftsPerVehicleDay,
        shiftsOn,
        notes: notesInPeriod,
        vehicleBusy,
        driverLastEnd,
        driverReal,
        ...(realBridge ? { realBridge } : {}),
        refusals,
        shiftId: `S${nextShift}`,
        anchors: anchors.map(a => a.at),
        rideLocations: anchors.flatMap(a => a.location ? [{ at: a.at, location: a.location }] : []),
        windows: anchors.flatMap(a => (a.endAt === undefined ? [] : [{ startMs: a.at, endMs: a.endAt }])),
        dayStartMs: day.startMs,
        // A stop is the driver's, not the car's: every stop of the driver and day, whatever car the notes name.
        stops: stopsOf.get(driver.id)?.get(day.day) ?? [],
        keepClear: stopsTouching(stopsOf.get(driver.id), plan.windowStartMs ?? 0, plan.windowEndMs ?? 0),
        nextInstantMs: nextRequiredInstant(requiredOf.get(driver.id), period[period.indexOf(day) + 1]?.day),
      });
      if (!placed.ok) {
        if (binding && placed.boundCause) {
          bindingReviews.push({ kind: 'vehicle_bound_unavailable', driverId: driver.id, day: day.day, binding, cause: placed.boundCause });
          for (const anchor of anchors) {
            if (anchor.carId === null) timeReviews.push({ driverId: driver.id, day: day.day, anchor, window: null, cause: placed.boundCause });
          }
        } else {
          noDuty(placed.reason);
        }
        month.droppedShifts += 1;
        missed.set(driver.id, [...(missed.get(driver.id) ?? []), { date: day.day, reason: placed.reason }]);
        continue;
      }
      const vehicle = placed.vehicle;
      // The duty was placed so a ride runs at each time its notes name (owner, 18.12.2026); a time
      // no completed ride runs over is reported, never covered by a ride made up for it.
      if (anchors.length > 0) {
        const from = Math.min(...placed.parts.map(p => p.shift.startMs));
        const to = Math.max(...placed.parts.map(p => p.plannedEndMs));
        const window = `${clock(from)}-${clock(to)}`;
        for (const anchor of anchors) {
          if (placed.parts.some(p => anchor.endAt !== undefined ? dutyTouches(p, anchor.at, anchor.endAt) : p.rides.some(r => rideRunsAt(r, anchor.at)))) continue;
          if (anchor.carId !== null && binding) {
            bindingReviews.push({ kind: 'vehicle_bound_time_outside_duty', driverId: driver.id, day: day.day, binding, cause: `${clock(anchor.namedAt ?? anchor.at)}|${window}` });
          } else {
            timeReviews.push({ driverId: driver.id, day: day.day, anchor, window, cause: null });
          }
        }
      }
      nextShift += 1;
      if (weekMinutes.has(weekKey)) {
        weekMinutes.set(weekKey, (weekMinutes.get(weekKey) ?? 0) + placed.parts.reduce((n, p) => n + (p.plannedEndMs - p.shift.startMs) / 60_000, 0));
      }
      for (const part of placed.parts) {
        month.shifts.push(part.shift);
        month.rides.push(...part.rides);
        scheduling.push({
          shiftId: part.shift.id,
          dutyId: part.shift.dutyId ?? part.shift.id,
          part: part.shift.part ?? null,
          day: day.day,
          plate: vehicle.plate,
          driverId: driver.id,
          startMs: part.shift.startMs,
          plannedEndMs: part.plannedEndMs,
          endMs: part.shift.endMs,
          endedBy: part.endedBy,
          refusedSteps: part.refusedSteps,
        });
      }
      const verdict = tuevOf.get(vehicle.plate) ?? vehicleVerdict(vehicle, day.day);
      const workshop = workshopOn.get(`${vehicle.id}|${day.day}`) ?? null;
      const reviews = [
        ...placed.review.map(n => isRejectedNote(n)
          ? `Notiz ${n.note_type} als abgelehnt geprüft - nicht sperrend, bitte prüfen`
          : `Notiz ${n.note_type} ohne bestätigten Zeitraum - nicht sperrend, bitte prüfen`),
        ...(verdict.kind === 'review' ? [verdict.reason] : []),
        ...(workshop ? [`Werkstatt-Prüfung negativ am ${workshop.check_date} - kein Ausfallzeitraum erfasst, nicht sperrend, bitte prüfen`] : []),
      ];
      const review = reviewOf(placed.review, verdict, workshop);
      for (const { shift } of placed.parts) accepted.push({
        day: day.day,
        dutyId: shift.dutyId,
        part: shift.part,
        plate: vehicle.plate,
        vehicleId: vehicle.id,
        driverId: driver.id,
        outcome: reviews.length > 0 ? 'accepted_with_review' : 'accepted',
        code: review?.code ?? 'accepted',
        reason: reviews.length > 0 ? reviews.join('; ') : 'Keine bestätigte Einschränkung im Zeitraum',
        eventRef: review?.eventRef ?? null,
        certainty: review?.certainty ?? null,
        startMs: shift.startMs,
        endMs: shift.endMs,
        count: 1,
      });
    }
  }
  // No address repeats in a calendar month (owner, 14.12.2026): a shift cut short because
  // every address it could still use was taken refuses the month, it is never finished with a repeat.
  if (ctx.addressUse?.exhausted) {
    const reached = plannedMinutesTried > 0 && plannedMinutesTotal > 0
      ? { labels: ctx.addressUse.labels.size, plannedShare: Math.min(1, plannedMinutesTried / plannedMinutesTotal) }
      : null;
    return { ok: false, failure: { kind: 'address_pool_too_small', ...(reached ? { reached } : {}) } };
  }
  const driverOutcomes = driverPlans.map(plan => outcomeOf(plan, month.shifts, missed.get(plan.driverId) ?? []));

  // A cancellation earns nothing unless the tenant says so (decision 3 of
  // 29.10.2026). The
  // generator's own draw from CANCELLATION_FEES stays drawn, so the random
  // stream and every later ride are what they were; only the cell is zero.
  for (const ride of month.rides) if (ride.status === 'cancelled') ride.fare = 0;

  month.rides.sort((a, b) => a.orderTransmittedMs - b.orderTransmittedMs);
  // The month's ride list is final here, so every order gets its identity now,
  // in transmission order.
  let rideNo = 0;
  for (const ride of month.rides) ride.tripId = `F${String(++rideNo).padStart(5, '0')}`;
  const completedRides = month.rides.filter(r => r.status === 'completed').length;
  if (pass.countOnly) {
    return { completed: completedRides, fareCents: computeSimulatedFareCents(month) };
  }

  // Study mode (owner, 02.12.2026): the fares are scaled to the target BEFORE
  // anything reads them. Until 03.12.2026 this block sat after reconcileMonth and
  // countRevenue, so the financial card and the revenue totals carried the fares
  // before scaling while the rides and the sheets carried the scaled ones; the
  // study-mode test in fullMonth.test.ts pins the order. Tips are not scaled and
  // their allocation never reads a fare, so it runs after this block unchanged.
  // Since 13.12.2026 a grossed-up month aims at the gross (net / (1 - r)), not the net.
  let studyModeProvenance: Provenance['studyMode'] = null;
  let grossUpProvenance: GrossUpRecord | null = null;
  const studyTargetCents = pass.grossUp ? pass.grossUp.grossTargetCents : input.studyMode?.targetUmsatzCents ?? null;
  // Calibration scales the fares to the month's real Uber earnings, which needs at least one
  // simulated completed ride. When the plan produced none — because no driver has a usable hours
  // range (no Stundenlohn or Gehaltsspanne, so every driver is configuration_required), or because
  // every driver-day already holds a real trip or carries no Uber earnings (owner, 23.12.2026) —
  // refuse with a clear reason instead of throwing deep inside calibrateTariffToTarget, whose
  // English message used to reach the screen (owner, 21.12.2026). Byte-identical for any month
  // that has rides, so no generator version bump and the goldens are untouched.
  if (completedRides === 0 && input.studyMode?.enabled && studyTargetCents !== null && studyTargetCents > 0) {
    return { ok: false, failure: { kind: 'no_simulated_rides', ...noRidesReason(driverPlans) } };
  }
  if (input.studyMode?.enabled && studyTargetCents !== null && studyTargetCents > 0) {
    const calibratedTariff = calibrateTariffToTarget(DEFAULT_BASE_TARIFF, month, studyTargetCents);
    applyCalibratedTariff(month, calibratedTariff);
    studyModeProvenance = {
      enabled: true,
      targetUmsatzCents: studyTargetCents,
      scaleFactor: calibratedTariff.scaleFactor,
    };
    if (pass.grossUp) {
      const band = fareTariff.source === 'measured' ? fareTariff.fareBand : null;
      const average = completedRides > 0 ? studyTargetCents / completedRides : null;
      grossUpProvenance = {
        ...pass.grossUp,
        rideCountAfter: completedRides,
        averageInBand: band && average !== null ? average >= band.lowCents && average <= band.highCents : null,
      };
    }
  } else {
    studyModeProvenance = {
      enabled: false,
      targetUmsatzCents: input.studyMode?.targetUmsatzCents ?? null,
      scaleFactor: null,
    };
  }

  // Section 6: no tip is drawn. The generator's draw stays drawn, so the
  // shared random stream and every ride are what they were; every tip is then
  // discarded and the imported Trinkgeld is spread over the driver's own
  // completed rides of its day (or week), exactly, to the cent.
  const tipAllocations = allocateImportedTips({ uber: input.uber ?? null, rides: month.rides, shifts: month.shifts, seed: input.seed });
  const financial = reconcileMonth({
    uber: input.uber ?? null,
    rides: month.rides,
    shifts: month.shifts,
    allocations: tipAllocations,
    shareSetting: input.shareSetting ?? null,
  });

  const revenue = countRevenue(month.rides, settings);

  const constraintLog = buildConstraintDecisionLog({
    drivers: input.drivers,
    driverNotesMap: input.driverNotesMap,
    vehicles: input.vehicles,
    werkstattChecks: input.werkstattChecks,
    // The month's first day: the whole period is judged against one stated day
    // rather than against the clock, so the log of a month does not change
    // tomorrow.
    asOfDate: period[0]?.day,
  });

  // Sheet F's "Einschraenkungen geprueft" counts the events weighed, so it is
  // summarised over the log's own rows; the conflict rows only follow them in
  // sheet H and are counted on a line of their own.
  const eventRows = simulatorView(constraintLog, input.driverNotesMap);
  const conflicts = conflictRows(driverPlans);
  const bindingRows = vehicleBindingRows(binds.conflicts, bindingReviews, driverById);
  const timeRows = noteTimeRows(timeReviews, driverById, clock);
  const noteRideRows = noteRideDecisionRows(noteMonth.report);
  const embeddedTrips = embeddedReport(realRead?.trips ?? [], selection, noteMonth.verdicts, id => driverById.get(id)?.name ?? '');
  const embeddedRows = embeddedTrips ? embeddedDecisionRows(embeddedTrips.rows) : [];
  const mustNoteRows = [...noteStopRows(stopsOf, driverById, noteDayEnv.period.firstDay), ...contradictoryTimeRows(notesInPeriod, noteDayEnv.period, driverById)];
  const constraints = [...eventRows, ...conflicts, ...bindingRows, ...timeRows, ...noteRideRows, ...embeddedRows, ...mustNoteRows];

  const days = summariseDays(period, month, refusals, settings);
  const driverIds = new Set(input.drivers.map(d => d.id));
  const relevant = [...input.driverNotesMap].filter(([id]) => driverIds.has(id)).map(([, list]) => ({
    count: list.filter(n => n.note_planning_behavior !== 'neutral' && period.length > 0
      && noteTouchesPeriod(n, period[0].day, period[period.length - 1].day)).length,
  }));
  const provenance: Provenance = {
    generatorVersion: FULL_MONTH_GENERATOR_VERSION,
    seed: Math.trunc(input.seed),
    year: input.year,
    month: input.month,
    settings,
    options: opts,
    shiftsPerVehicleDay,
    inputSource: 'period_driven',
    inputs: {
      drivers: input.drivers.length,
      vehicles: input.vehicles.length,
      addressPool: input.pool.length,
      // Both count the notes this month can feel: a driver of the run, a
      // behaviour that is not neutral, dates touching the period. Not every row loaded.
      driversWithNotes: relevant.filter(r => r.count > 0).length,
      structuredNotes: relevant.reduce((n, r) => n + r.count, 0),
      werkstattChecks: input.werkstattChecks?.length ?? 0,
      vehicleUnavailability: unavailability.length,
      driversPlanned: driverPlans.filter(p => p.planned).length,
      uberDays: input.uber?.days.length ?? 0,
      uberPeriods: input.uber?.periods.length ?? 0,
    },
    simulated: true,
    // Only for chosen days, so a whole month keeps its record and run id.
    ...(range ? { range } : {}),
    travel: { source: travel.source, measured: travel.measured },
    routing: input.routing ?? null,
    tenantId: input.tenantId ?? null,
    base: { lat: input.base.lat, lon: input.base.lon, source: input.baseSource ?? null, label: baseLabel },
    returnToBase: ctx.returnToBase === true,
    realTrips: realRead ? {
      trips: realRead.trips.length,
      driverDays: [...realRead.days.values()].reduce((n, days) => n + days.size, 0),
      unattributed: realRead.unattributed.length,
      unreadableAmounts: realRead.unreadableAmounts.length,
      digest: fnv1a(realRead.trips.map(t => `${t.tripId}|${t.operatingDay}|${t.driverId ?? ''}|${t.plate ?? ''}|${t.startMs ?? ''}|${t.endMs ?? ''}`).join('\n')),
    } : null,
    fareTariff,
    financial: { uberDigest: uberDigestOf(input.uber), shareSetting: input.shareSetting ?? null, settingsSource: input.settingsSource ?? 'company_settings' },
    studyMode: studyModeProvenance,
    ...(grossUpProvenance ? { grossUp: grossUpProvenance } : {}),
    vehicleBindings: bindingTally(binds, bindingReviews),
    ...(noteMonth.report.seen > 0 ? { noteRides: {
      seen: noteMonth.report.seen, placed: noteMonth.report.placed, notPlaced: noteMonth.report.notPlaced,
      // Only a month whose typed rides were located names it, so a month without keeps the id it had (28.12.2026).
      ...(noteMonth.report.located ? { located: noteMonth.report.located } : {}),
    } } : {}),
    // Only a month that built a real trip into a duty names it, so a month without keeps the id it had (28.12.2026).
    ...(embeddedTrips && embeddedTrips.placed > 0 ? { embeddedTrips: embeddedTrips.placed } : {}),
    vehiclesWithoutType: [...(input.vehiclesWithoutType ?? [])],
    runId: '',
  };
  provenance.runId = runIdOf(provenance);

  const checks = routeChecks(month.rides, travel, opts);
  const repositioning = buildRepositioningLegs(month.shifts, month.rides, {
    base: input.base,
    baseLabel,
    travel,
    margins: opts,
    tenantId: provenance.tenantId,
    vehicleIdByPlate: new Map(input.vehicles.map(v => [v.plate, v.id])),
    seed: provenance.seed,
    runId: provenance.runId,
    returnToBase: provenance.returnToBase,
    stops: stopsOf.size > 0 ? stopsOf : undefined,
  });
  const decisions = [...accepted, ...collapseDecisions(refusals.map(refusalDecision(input.vehicles)))];

  return {
    ok: true,
    result: {
      month,
      period,
      days,
      revenue,
      constraints,
      constraintSummary: summariseConstraintLog(eventRows),
      constraintConflicts: conflicts.length,
      noteObligations: buildNoteObligations({
        ...noteDayEnv,
        stops: stopsOf,
        drivers: input.drivers,
        vehicles: input.vehicles,
        poolIds,
        plans: planByDriver,
        shifts: month.shifts,
        rides: month.rides,
        typedRides: noteMonth.report,
        missed,
        boundReviews: bindingReviews.filter(r => r.kind === 'vehicle_bound_unavailable'),
        carConflicts: binds.conflicts,
      }),
      refusals,
      provenance,
      violations: [
        ...validateFullMonth(month, period, notesInPeriod, settings, input.vehicles, stopsOf),
        ...legStopOverlaps(repositioning, month.shifts, stopsOf),
        ...checkDriverShifts(month.shifts, driverPlans, unavailability, opts.minDriverRestMinutes),
        ...validateRides(month, input.base, travel, opts, CALENDAR_SHIFT_LIMITS, provenance.returnToBase),
        ...checkRealTrips(month, input.realTrips ?? null, opts),
        ...financial.violations,
      ],
      decisions,
      routeChecks: checks,
      routeSummary: summariseRouteChecks(checks),
      repositioning,
      repositioningSummary: summariseRepositioning(repositioning),
      scheduling,
      driverPlans,
      driverOutcomes,
      vehicleUnavailability: [...unavailability],
      realTrips: realRead ?? null,
      noteRides: noteMonth.report,
      ...(embeddedTrips ? { embeddedTrips } : {}),
      financial,
    },
  };
}

/**
 * The same month with its route check asked again of `travel`, a model that
 * holds more measured drives than the one the month was built with (12.12.2026).
 * Nothing the generator decided moves: the rides, the shifts, the empty drives,
 * the violations, the provenance and the run id are the result's own. Only
 * `routeChecks` and `routeSummary` are computed again, with the margins the
 * month was built with, so a pair across two shifts that the generator's
 * sparse matrix did not hold is checked against a measured route instead of
 * being reported as having none.
 */
export function withRouteChecks(result: FullMonthResult, travel: TravelModel): FullMonthResult {
  const checks = routeChecks(result.month.rides, travel, result.provenance.options);
  return { ...result, routeChecks: checks, routeSummary: summariseRouteChecks(checks) };
}

/** The imported figures a run reconciled against, as one hash; null when none were read. */
function uberDigestOf(uber: ReconcileUber | undefined): string | null {
  if (!uber) return null;
  const f = (x: { umsatzCents: number; aktionenCents: number; trinkgeldCents: number; bargeldCents: number }) =>
    `${x.umsatzCents}|${x.aktionenCents}|${x.trinkgeldCents}|${x.bargeldCents}`;
  return fnv1a([
    ...uber.days.map(d => `D|${d.driverId}|${d.date}|${f(d.figures)}|${d.overlapsPeriod}`),
    ...uber.periods.map(p => `P|${p.driverId}|${p.periodStart}|${p.periodEnd}|${p.placement}|${f(p.figures)}|${p.overlappingDailyDates.join(',')}`),
    `H|${uber.handRows?.length ?? 0}|I|${uber.issues?.length ?? 0}`,
  ].join('\n'));
}

/**
 * Sheet H as the simulator applied it. `effectOfNote` is the Monatsplanung
 * planner's rule and reports a blocking note with no window of its own, or one a
 * reviewer rejected, as `hard_block`. The simulator does not block on either,
 * so its rows say `human_review` and why. Rows that do block, and every other
 * row, are passed through byte for byte.
 */
function simulatorView(
  log: readonly ConstraintDecision[],
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
): ConstraintDecision[] {
  const byId = new Map<string, StructuredNote>();
  for (const list of notes.values()) for (const n of list) if (n.id) byId.set(n.id, n);
  return log.map(row => {
    const note = row.source === 'driver_note' && row.noteId ? byId.get(row.noteId) : undefined;
    if (note && row.effect === 'human_review' && note.note_planning_behavior !== 'exclude_from_plan' && blocksInSimulation(note)) {
      return { ...row, effect: 'hard_block', needsHumanReview: false, reason: 'Zeitlich genaue Panne, Kontrolle oder Unfall - in der Simulation sperrend im Zeitfenster der Notiz' };
    }
    if (!note || row.effect !== 'hard_block' || blocksInSimulation(note)) return row;
    const reason = isRejectedNote(note)
      ? 'Notiz als abgelehnt geprüft - in der Simulation nicht sperrend, bitte prüfen'
      : 'Zeitraum aus dem Eingangsdatum der Notiz abgeleitet - in der Simulation nicht sperrend, nur zur Prüfung';
    return { ...row, effect: 'human_review', needsHumanReview: true, reason };
  });
}

/**
 * The two note conflicts the plans found, as review rows for sheet H. Plan
 * discrepancies are printed nowhere else.
 */
function conflictRows(plans: readonly DriverMonthPlan[]): ConstraintDecision[] {
  const out: ConstraintDecision[] = [];
  for (const plan of plans) {
    for (const d of plan.discrepancies) {
      if (d.kind !== 'real_trips_on_unavailable_day' && d.kind !== 'note_block_and_obligation') continue;
      const conflict = d.kind === 'real_trips_on_unavailable_day';
      out.push({
        subject: 'driver',
        subjectId: plan.driverId,
        subjectLabel: plan.driverName,
        identityMatch: 'uuid',
        event: conflict ? 'conflict_real_trips_on_blocked_day' : 'conflict_block_and_obligation',
        eventLabel: conflict ? 'Konflikt: importierte Fahrten an einem gesperrten Tag' : 'Konflikt: sperrende Notiz und Pflichtnotiz zur selben Zeit',
        source: 'driver_note',
        certainty: 'reported',
        effect: 'human_review',
        windowStart: d.date,
        windowEnd: d.date,
        windowStartTime: null,
        windowEndTime: null,
        windowFromNoticeDate: false,
        needsHumanReview: true,
        reason: d.kind === 'real_trips_on_unavailable_day'
          ? `Bestätigte Notiz (${d.noteType}) sperrt den Tag, aber es gibt importierte Fahrten - der Tag wird nicht simuliert, bitte prüfen`
          : `Sperrende Notiz (${d.blockingType}) und Pflichtnotiz (${d.obligationType}) überschneiden sich - die Simulation folgt der Sperre, bitte prüfen`,
      });
    }
  }
  return out;
}

/** A typed ride that was not placed, as a review row for sheet H: never dropped silently. */
function noteRideDecisionRows(report: NoteRidesReport): ConstraintDecision[] {
  return report.rows.filter(r => !r.placed).map(r => ({
    subject: 'driver' as const,
    subjectId: r.ride.driverId,
    subjectLabel: r.driverName,
    identityMatch: 'uuid' as const,
    event: 'note_ride_not_placed',
    eventLabel: 'Fahrt laut Notiz nicht platziert',
    source: 'driver_note' as const,
    certainty: 'reported' as const,
    effect: 'human_review' as const,
    windowStart: r.day,
    windowEnd: r.day,
    windowStartTime: null,
    windowEndTime: null,
    windowFromNoticeDate: false,
    needsHumanReview: true,
    reason: `${NOTE_RIDE_REASON_TEXT[r.reason as NoteRideNotPlacedReason]} (${r.reason}) - die Fahrt steht nicht in der Datei, bitte Notiz oder Fahrt korrigieren`,
    noteId: r.ride.noteId,
  }));
}

/** A real trip built into a duty, or kept as it was with the reason, for sheet H (28.12.2026). */
function embeddedDecisionRows(rows: readonly EmbeddedTripRow[]): ConstraintDecision[] {
  return rows.map(r => ({
    subject: 'driver' as const,
    subjectId: r.driverId,
    subjectLabel: r.driverName,
    identityMatch: 'uuid' as const,
    event: r.placed ? 'real_trip_embedded' : 'real_trip_not_embedded',
    eventLabel: r.placed ? 'Importierte Fahrt in die Schicht eingebaut' : 'Importierte Fahrt nicht eingebaut',
    source: 'driver_note' as const,
    certainty: 'reported' as const,
    effect: r.placed ? 'none' as const : 'human_review' as const,
    windowStart: r.day,
    windowEnd: r.day,
    windowStartTime: null,
    windowEndTime: null,
    windowFromNoticeDate: false,
    needsHumanReview: !r.placed,
    reason: r.placed
      ? 'Die importierte Fahrt steht mit ihren Zeiten in der Schicht; davor und danach fahren simulierte Fahrten (SIMULIERT)'
      : `${TRIP_NOT_EMBEDDED_TEXT[r.reason as keyof typeof TRIP_NOT_EMBEDDED_TEXT]} (${r.reason}) - der Tag bleibt wie bisher: Fenster um die Fahrt, Ruhezeit des Fahrers`,
  }));
}

type BindingReviewKind = 'vehicle_bound_unavailable' | 'vehicle_bound_no_duty' | 'vehicle_bound_time_outside_duty';

/** Why a driver had no duty on a day: the placement's refusal, or the plan's own status of the day. */
type NoDutyCause = CapacityReason | DayStatus | 'driver_not_in_pool';

/** A binding that was not carried out, with the cause code of its kind (the time row carries `HH:MM|window`). */
type BindingReview = { driverId: string; day: string; binding: VehicleBinding } & (
  | { kind: Extract<BindingReviewKind, 'vehicle_bound_unavailable'>; cause: BoundCarCause }
  | { kind: Extract<BindingReviewKind, 'vehicle_bound_no_duty'>; cause: NoDutyCause }
  | { kind: Extract<BindingReviewKind, 'vehicle_bound_time_outside_duty'>; cause: `${string}|${string}` }
);

/** Driver-days bound by a note, and how many of them were not carried out (a day counts once). */
function bindingTally(
  binds: { bindings: Map<string, Map<string, VehicleBinding>>; conflicts: readonly { driverId: string; day: string }[] },
  reviews: readonly BindingReview[],
): Provenance['vehicleBindings'] {
  const bound = [...binds.bindings.values()].reduce((n, days) => n + days.size, 0);
  const seen = bound + binds.conflicts.length;
  const failed = new Set([...reviews.map(r => `${r.driverId}|${r.day}`), ...binds.conflicts.map(c => `${c.driverId}|${c.day}`)]);
  return { seen, honoured: seen - failed.size, notHonoured: failed.size };
}

/** The binding review rows of sheet H, in the order the day loop met them. Never in the log's summary counts. */
/** A sheet H row for a driver's note the day loop could not carry out: reported, for a person to look at. */
function noteReviewRow(
  drivers: ReadonlyMap<string, FullMonthDriver>,
  event: string,
  eventLabel: string,
  driverId: string,
  day: string,
  noteId: string | null,
  reason: string,
): ConstraintDecision {
  return {
    subject: 'driver',
    subjectId: driverId,
    subjectLabel: drivers.get(driverId)?.name ?? '',
    identityMatch: 'uuid',
    event,
    eventLabel,
    source: 'driver_note',
    certainty: 'reported',
    effect: 'human_review',
    windowStart: day,
    windowEnd: day,
    windowStartTime: null,
    windowEndTime: null,
    windowFromNoticeDate: false,
    needsHumanReview: true,
    reason,
    noteId,
  };
}

function vehicleBindingRows(
  conflicts: readonly { driverId: string; day: string; noteIds: string[]; plates: string[] }[],
  reviews: readonly BindingReview[],
  drivers: ReadonlyMap<string, FullMonthDriver>,
): ConstraintDecision[] {
  const row = (event: string, eventLabel: string, driverId: string, day: string, noteId: string | null, reason: string): ConstraintDecision =>
    noteReviewRow(drivers, event, eventLabel, driverId, day, noteId, reason);
  const out = conflicts.map(c => row('vehicle_bound_conflict', 'Fahrzeugbindung aus Notiz: Konflikt', c.driverId, c.day, c.noteIds[0] ?? null,
    `Notizen binden den Fahrer an diesem Betriebstag an verschiedene Fahrzeuge (${c.plates.join(' und ')}) - keine Bindung, bitte prüfen`));
  for (const r of reviews) {
    const plate = r.binding.plate;
    if (r.kind === 'vehicle_bound_unavailable') {
      out.push(row(r.kind, 'Fahrzeugbindung aus Notiz: Fahrzeug nicht verfügbar', r.driverId, r.day, r.binding.noteId,
        `Notiz bindet den Fahrer an ${plate}, das Fahrzeug war nicht frei (${r.cause}) - keine Schicht simuliert, kein anderes Fahrzeug genommen, bitte prüfen`));
    } else if (r.kind === 'vehicle_bound_no_duty') {
      out.push(row(r.kind, 'Fahrzeugbindung aus Notiz: keine Schicht', r.driverId, r.day, r.binding.noteId,
        `Notiz bindet den Fahrer an ${plate}, aber er hat an diesem Betriebstag keine simulierte Schicht (${r.cause}) - nichts erfunden, bitte prüfen`));
    } else {
      const [at, window] = r.cause.split('|');
      out.push(row(r.kind, 'Fahrzeugbindung aus Notiz: keine Fahrt zur Uhrzeit', r.driverId, r.day, r.binding.noteId,
        `Notiz nennt ${at} Uhr auf ${plate}, keine simulierte Fahrt läuft zu dieser Minute (Schicht ${window}) - nichts erfunden, bitte prüfen`));
    }
  }
  return out;
}

/** A must-include stop is a ride-free stretch inside the duty, never a day off (owner, 26.12.2026). */
function noteStopRows(
  stops: ReadonlyMap<string, ReadonlyMap<string, readonly NoteStop[]>>,
  drivers: ReadonlyMap<string, FullMonthDriver>,
  firstDay: string,
): ConstraintDecision[] {
  const out: ConstraintDecision[] = [];
  for (const [driverId, days] of stops) {
    if (!drivers.has(driverId)) continue;
    for (const [day, list] of days) {
      // A stop that began before the period is kept free inside it and has no row of its own.
      if (day < firstDay) continue;
      for (const stop of list) {
        out.push(noteReviewRow(drivers, 'note_stop', 'Pflichtnotiz mit Uhrzeit: Halt', driverId, day, stop.noteId,
          'Pflichtnotiz: keine Fahrt in dieser Zeit, der Tag bleibt im Plan'));
      }
    }
  }
  return out;
}

const STOPPING_TYPES: ReadonlySet<string> = new Set(['breakdown', 'kontrolle', 'accident']);

/** A note whose end lies before its start by more than 12 hours: the time is ignored, the note still ties the day and the car. */
function contradictoryTimeRows(
  notes: ReadonlyMap<string, readonly StructuredNote[]>,
  period: { firstDay: string; lastDay: string },
  drivers: ReadonlyMap<string, FullMonthDriver>,
): ConstraintDecision[] {
  const out: ConstraintDecision[] = [];
  for (const [driverId, list] of notes) {
    if (!drivers.has(driverId)) continue;
    for (const note of list) {
      if (isRejectedNote(note) || !(isMustNote(note) || STOPPING_TYPES.has(note.note_type))) continue;
      if (noteClockWindow(note)?.contradictory !== true) continue;
      const day = (note.start_date ?? note.note_date ?? '').slice(0, 10);
      if (day < period.firstDay || day > period.lastDay) continue;
      out.push(noteReviewRow(drivers, 'note_time_contradictory', 'Notiz mit widersprüchlicher Uhrzeit', driverId, day, note.id,
        isMustNote(note)
          ? 'Die Uhrzeit der Notiz ist widersprüchlich (Ende vor Beginn) und wurde nicht verwendet - die Notiz bindet nur Tag und Fahrzeug, bitte in der Notiz korrigieren'
          : 'Die Uhrzeit der Notiz ist widersprüchlich (Beginn, Ende) und wurde nicht verwendet; die Notiz sperrt nichts.'));
    }
  }
  return out;
}

/** A time a note with no car names that no completed simulated ride runs over (owner, 18.12.2026). */
interface NoteTimeReview {
  driverId: string;
  day: string;
  anchor: NoteTimeAnchor;
  /** The duty's window, `HH:MM-HH:MM`, or null when the driver had no duty that day. */
  window: string | null;
  /** Why there was no duty, when there was none. */
  cause: NoDutyCause | BoundCarCause | null;
}

/** The note time rows of sheet H, after the binding rows. Never in the log's summary counts, and not in the binding tally. */
function noteTimeRows(
  reviews: readonly NoteTimeReview[],
  drivers: ReadonlyMap<string, FullMonthDriver>,
  clock: (ms: number) => string,
): ConstraintDecision[] {
  return reviews.map(r => noteReviewRow(drivers, 'note_time_not_covered', 'Notiz mit Uhrzeit: keine Fahrt zur Uhrzeit', r.driverId, r.day, r.anchor.noteId,
    r.window !== null
      ? `Notiz nennt ${clock(r.anchor.namedAt ?? r.anchor.at)} Uhr, keine simulierte Fahrt läuft zu dieser Minute (Schicht ${r.window}) - nichts erfunden, bitte prüfen`
      : `Notiz nennt ${clock(r.anchor.namedAt ?? r.anchor.at)} Uhr, aber der Fahrer hat an diesem Betriebstag keine simulierte Schicht (${r.cause}) - nichts erfunden, bitte prüfen`));
}

/** A window note is held by the duty, not by one ride: a part of the duty lies inside the window (27.12.2026). */
function dutyTouches(part: PlacedPart, fromMs: number, toMs: number): boolean {
  return part.shift.startMs < toMs && fromMs < part.plannedEndMs;
}

/** A completed ride that runs over the instant: picked up at or before it, dropped off at or after it. */
function rideRunsAt(ride: SimRide, atMs: number): boolean {
  return ride.status === 'completed' && ride.startMs !== null && ride.endMs !== null && ride.startMs <= atMs && atMs <= ride.endMs;
}

/** The review a shift is accepted with, most specific first: a note, the TÜV, a workshop check. */
function reviewOf(
  notes: readonly StructuredNote[],
  verdict: ReturnType<typeof vehicleVerdict>,
  workshop: WerkstattCheckRow | null,
): Pick<ShiftDecision, 'code' | 'eventRef' | 'certainty'> | null {
  if (notes.length > 0) {
    // A rejected note keeps the certainty its window earns; the notice-dated one is the assumption.
    if (isRejectedNote(notes[0])) return { code: 'rejected_note', eventRef: notes[0].id ?? null, certainty: effectOfNote(notes[0]).certainty };
    return { code: 'unconfirmed_note', eventRef: notes[0].id ?? null, certainty: 'assumed_from_notice_date' };
  }
  if (verdict.kind === 'review') return { code: verdict.code, eventRef: 'tuev', certainty: 'reported' };
  if (workshop) return { code: 'werkstatt_negative', eventRef: `werkstatt:${workshop.check_date}`, certainty: 'reported' };
  return null;
}

/**
 * The run's id: the period, the seed and a hash of everything else that built it.
 * The cars' master data (plate, Fahrzeugtyp) is not part of it, only their count (`inputs.vehicles`):
 * two runs with the same seed and different car types share a runId.
 */
function runIdOf(p: Provenance): string {
  const mm = String(p.month).padStart(2, '0');
  const basis = JSON.stringify([p.generatorVersion, p.tenantId, p.seed, p.year, p.month, p.settings, p.options,
    p.shiftsPerVehicleDay, p.inputs, p.travel, p.routing?.computedAt ?? null, p.base, p.returnToBase, p.realTrips, p.fareTariff, p.financial,
    // Only a month that has a binding names it, so a month without one keeps the id it had.
    ...(p.vehicleBindings.seen > 0 ? [p.vehicleBindings] : []),
    // Same rule for typed rides: a month without any keeps the id it had.
    ...(p.noteRides ? [p.noteRides] : []),
    // And for real trips built into duties (28.12.2026).
    ...(p.embeddedTrips ? [{ embeddedTrips: p.embeddedTrips }] : []),
    // And for the gross-up (13.12.2026): a month that has none keeps the id it had.
    ...(p.grossUp ? [p.grossUp] : []),
    // And for chosen days (24.12.2026): a whole month keeps the id it had.
    ...(p.range ? [p.range] : [])]);
  return `SIM-${p.year}-${mm}-${p.seed}-${fnv1a(basis)}`;
}

const REFUSAL_TEXT: Record<CapacityReason, string> = {
  no_vehicle_in_fleet: 'Kein Fahrzeug im Bestand',
  no_driver_in_pool: 'Kein Fahrer im Pool',
  operating_day_has_no_start_instant: 'Betriebstag hat keinen eindeutigen Startzeitpunkt (Zeitumstellung)',
  no_vehicle_free: 'Kein Fahrzeug im Fenster des Fahrers frei',
  driver_blocked_by_note: 'Bestätigte sperrende Notiz im Zeitfenster',
  driver_weekday_not_allowed: 'Wochentag für den Fahrer nicht erlaubt',
  driver_resting: 'Ruhezeit nach der letzten Schicht lässt im Fenster keinen Platz',
  driver_not_needed: 'Fahrer an diesem Tag nicht eingeplant - Monatsziel mit weniger Tagen erreicht',
  driver_window_too_short: 'Arbeitsfenster des Fahrers an diesem Tag zu kurz',
  driver_window_unreadable: 'Arbeitsfenster fällt in die Zeitumstellung und ist nicht eindeutig',
  driver_no_uber_activity: 'Uber meldet für den Fahrer an diesem Tag keine Fahrt',
  driver_no_range_income: 'Keine Uber-Einnahmen des Fahrers an den gewählten Tagen - kein Gehalt, nicht eingeplant',
  driver_has_real_trips: 'Fahrer hat an diesem Tag echte Fahrten - nicht simuliert',
  driver_configuration_required: 'Stundenrahmen oder Arbeitsfenster des Fahrers fehlt (CONFIGURATION_REQUIRED)',
  real_trip_bridge_incomplete: 'Vor oder nach der importierten Fahrt konnte keine vollstaendige simulierte Anschlussfahrt gebaut werden',
  shift_produced_no_ride: 'Schicht ergab keine Fahrt (keine berechnete Route oder keine Zeit)',
  vehicle_tuev_expired: 'TÜV abgelaufen - Fahrzeug nicht eingesetzt',
  vehicle_unavailable: 'Fahrzeug laut Ausfallzeitraum nicht verfügbar',
};

/** Refusals that rest on a recorded event with its own window, not on a drawn moment. */
const CONFIRMED_REFUSALS: ReadonlySet<CapacityReason> = new Set(['driver_blocked_by_note', 'vehicle_tuev_expired', 'vehicle_unavailable']);

function refusalDecision(vehicles: readonly FullMonthVehicle[]) {
  const idByPlate = new Map(vehicles.map(v => [v.plate, v.id]));
  return (r: CapacityRefusal): ShiftDecision => ({
    day: r.day,
    plate: r.plate ?? '',
    vehicleId: r.plate ? idByPlate.get(r.plate) ?? null : null,
    driverId: r.driverId ?? null,
    outcome: 'excluded',
    code: r.reason,
    reason: r.noteType ? `${REFUSAL_TEXT[r.reason]} (${r.noteType})` : REFUSAL_TEXT[r.reason],
    eventRef: r.noteId ?? (r.reason === 'vehicle_tuev_expired' ? 'tuev' : null),
    certainty: CONFIRMED_REFUSALS.has(r.reason) ? 'confirmed' : null,
    startMs: null,
    endMs: null,
    count: 1,
  });
}

const isActiveDriver = (d: FullMonthDriver): boolean => d.status == null || d.status === 'active';

/** A driver as `planDriverMonth` reads him. A null status is the column's default, `active`. */
export function planConfigOf(d: FullMonthDriver): DriverPlanConfig {
  return {
    id: d.id,
    name: d.name,
    status: isActiveDriver(d) ? 'active' : 'inactive',
    employmentType: d.employment_type ?? null,
    planningEnabled: d.planning_enabled ?? null,
    allowedWeekdays: d.allowed_weekdays ?? null,
    workWindowStart: d.work_window_start ?? null,
    workWindowEnd: d.work_window_end ?? null,
    isFullDayAvailable: d.is_full_day_available ?? null,
    minSalary: d.planning_min_salary ?? null,
    maxSalary: d.planning_max_salary ?? null,
    hourlyRate: d.planning_hourly_rate ?? null,
    salaryRatio: d.salary_ratio ?? null,
    targetSalary: d.planning_target_salary ?? null,
    targetMonthlyHours: d.target_monthly_hours ?? null,
    maxMonthlyHours: d.max_monthly_hours ?? null,
    ...(d.planning_full_salary ? { fullSalary: { amount: d.planning_full_salary_amount ?? null } } : {}),
  };
}

/** Why a driver has no shift on a day his plan did not give him, or null when nothing needs saying. */
function dayRefusal(day: string, driverId: string, d: DriverDayPlan, plan: DriverMonthPlan | undefined): CapacityRefusal | null {
  const note = d.blockingNote ? { noteType: d.blockingNote.type, noteId: d.blockingNote.id } : {};
  switch (d.status) {
    case 'weekday_not_allowed': return { day, reason: 'driver_weekday_not_allowed', driverId };
    case 'absent': return { day, reason: 'driver_blocked_by_note', driverId, ...note };
    case 'window_too_short': return { day, reason: 'driver_window_too_short', driverId, ...note };
    case 'clock_unreadable': return { day, reason: 'driver_window_unreadable', driverId };
    case 'no_uber_activity': return { day, reason: 'driver_no_uber_activity', driverId };
    case 'no_range_income': return { day, reason: 'driver_no_range_income', driverId };
    case 'not_needed': return { day, reason: 'driver_not_needed', driverId };
    case 'driver_not_planned':
      return plan?.notPlannedReason === 'configuration_required' ? { day, reason: 'driver_configuration_required', driverId } : null;
    default: return null;
  }
}

/** Fisher–Yates on the month's own stream, so the order is the seed's. */
function shuffleInPlace<T>(items: T[], rng: Context['rng']): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = rng.int(0, i);
    [items[i], items[j]] = [items[j], items[i]];
  }
}

const QUARTER_MS = 15 * 60_000;

interface DriverShiftArgs {
  /** The car a note ties this driver to today: only that car is offered, and no other is taken in its place. */
  binding?: VehicleBinding;
  ctx: Context;
  day: PeriodDay;
  driver: FullMonthDriver;
  plan: DriverDayPlan;
  /** The day's vehicles with a valid TÜV. */
  vehicles: readonly FullMonthVehicle[];
  unavailability: readonly UnavailabilityWindow[];
  shiftsPerVehicleDay: number;
  /** Shifts already placed today, by plate. */
  shiftsOn: Map<string, number>;
  notes: Map<string, StructuredNote[]>;
  vehicleBusy: Map<string, Busy[]>;
  driverLastEnd: Map<string, number>;
  /** The driver's real trips, as instants: rest is kept from them as from a shift. */
  driverReal: ReadonlyMap<string, readonly Busy[]>;
  /** A real ride inside a required note window. Simulated rides are built in
   * two independent segments around it; the real row is merged later. */
  realBridge?: { start: number; end: number; plate: string; tripId: string; places?: FixedRidePlaces };
  refusals: CapacityRefusal[];
  shiftId: string;
  /**
   * Instants the driver's notes name today (owner, 18.12.2026). The start is drawn
   * among the quarter hours whose duty holds the most of them, and each part is
   * steered so a ride runs at the ones it holds. Absent or empty: drawn as before.
   */
  anchors?: readonly number[];
  rideLocations?: readonly { at: number; location: { lat: number; lon: number } }[];
  /** The windows among those anchors (a note's start and end, 27.12.2026): the start covering most of them is preferred. */
  windows?: readonly { startMs: number; endMs: number }[];
  /** When the operating day begins: a duty that begins then holds a window that begins then. */
  dayStartMs?: number | null;
  /** The driver's must-include stops today (26.12.2026): no ride and no empty drive runs inside one. */
  /** The stops that begin on this operating day: the duty is placed to hold them. */
  stops?: readonly NoteStop[];
  /** Every stop that touches the day's window, the own ones included: no ride or drive runs inside any of them. */
  keepClear?: readonly NoteStop[];
  /** The earliest instant the driver's must-include notes name on the next operating day, if any. */
  nextInstantMs?: number;
}

/** The earliest instant a driver's must-include notes name on `day`, or undefined. */
function nextRequiredInstant(rows: readonly { days: readonly string[]; fromMs: number | null }[] | undefined, day: string | undefined): number | undefined {
  if (!rows || day === undefined) return undefined;
  const at = rows.filter(r => r.fromMs !== null && r.days.length === 1 && r.days[0] === day).map(r => r.fromMs as number);
  return at.length > 0 ? Math.min(...at) : undefined;
}

/** One placed shift of a duty, with what the scheduling record and the read-back need of it. */
interface PlacedPart {
  shift: SimShift;
  plannedEndMs: number;
  endedBy: ShiftEnd;
  refusedSteps: Partial<Record<ShiftEnd, number>>;
  rides: SimRide[];
}

type DriverShift =
  | {
      ok: true;
      /** One part for a duty up to 360 minutes, two with the break between them. */
      parts: PlacedPart[];
      vehicle: FullMonthVehicle;
      review: StructuredNote[];
    }
  | { ok: false; reason: CapacityReason; /** Why the bound car was not free, when a binding was the cause. */ boundCause?: BoundCarCause };

/**
 * The planned driver-day's duty, or the reason there is none.
 *
 * The length is the plan's, exactly; only the start is drawn, on a quarter-hour
 * grid inside the driver's window and after his rest. The vehicle is chosen
 * for that window: a valid TÜV (the caller passes only those), outside every
 * unavailability window, free with the gap between two shifts, and under the
 * day's shift cap. The vehicle is held, and the driver's rest counts, to the
 * planned end — he is on duty until then whether or not an order came.
 *
 * A day over 360 minutes is one duty of two parts (§4 ArbZG): part 1 ends with
 * the car at the base, the break of 30 minutes follows there, part 2 starts
 * from the base. The duty is placed whole or not at all: a part that produces
 * no ride fails the attempt and the next draw starts afresh.
 */
function placeDriverShift(args: DriverShiftArgs): DriverShift {
  const { ctx, day, driver, plan, refusals } = args;
  const { rng, opts } = ctx;
  const refuse = (reason: CapacityReason, extra: Partial<CapacityRefusal> = {}): DriverShift => {
    refusals.push({ day: day.day, reason, driverId: driver.id, ...extra });
    return { ok: false, reason };
  };
  if (plan.windowStartMs === null || plan.windowEndMs === null) return refuse('driver_window_unreadable');
  if (args.realBridge) {
    const bridge = args.realBridge;
    const vehicle = args.vehicles.find(v => plateKey(v.plate) === plateKey(bridge.plate));
    if (vehicle && bridge.start > plan.windowStartMs && bridge.end < plan.windowEndMs) {
      // A real ride covered by a valid note belongs to one compact duty block,
      // not to the driver's next arbitrary salary slot. Keep four hours around
      // it and split that block into generated work before and after the real
      // ride. The imported row is merged into the same chronological block by
      // the Fahrtenbuch renderer.
      const requestedBlockMinutes = 4 * 60;
      const requestedBlockMs = requestedBlockMinutes * 60_000;
      const blockStart = Math.max(plan.windowStartMs, bridge.start - requestedBlockMs / 2);
      const blockEnd = Math.min(plan.windowEndMs, blockStart + requestedBlockMs);
      const beforeMs = bridge.start - blockStart;
      const afterMs = blockEnd - bridge.end;
      const blockMinutes = Math.floor((blockEnd - blockStart) / 60_000);
      const total = beforeMs + afterMs;
      const beforeMinutes = total > 0 ? Math.floor(blockMinutes * beforeMs / total) : 0;
      const afterMinutes = blockMinutes - beforeMinutes;
      const makePart = (id: string, from: number, until: number, minutes: number, anchors: readonly number[], side: 'before' | 'after'): PlacedPart | null => {
        if (until - from < 20 * 60_000 || minutes <= 0) return null;
        const fixed = bridge.places;
        const run = runShift(ctx, {
          vehicle, startMs: from, plannedEndMs: until, operatingDay: day.day,
          rideAtMs: anchors.filter(a => from <= a && a <= until),
          stops: args.stops ?? [],
          ...(fixed && side === 'before' ? { endAt: fixed.pickup } : {}),
          ...(fixed && side === 'before' ? { finalDropoff: fixed.pickup } : {}),
          ...(fixed && side === 'before' ? { finalDropoffRequired: true } : {}),
          ...(fixed && side === 'after' ? { after: fixed } : {}),
        }, { shiftId: id, vehicle, driver });
        if (!run) return null;
        return {
          shift: {
            id, vehicle, driver, operatingDay: day.day, startMs: from, endMs: run.endMs, plannedEndMs: until,
            bridgedRealTripId: bridge.tripId,
          },
          plannedEndMs: until, endedBy: run.endedBy, refusedSteps: run.refusedSteps, rides: run.rides,
        };
      };
      const first = makePart(args.shiftId + '.before', blockStart, bridge.start, beforeMinutes, args.anchors ?? [], 'before');
      const second = makePart(args.shiftId + '.after', bridge.end, blockEnd, afterMinutes, args.anchors ?? [], 'after');
      const beforeRides = first?.rides.filter(r => !r.note && r.status === 'completed' && r.startMs !== null && r.endMs !== null) ?? [];
      const afterRides = second?.rides.filter(r => !r.note && r.status === 'completed' && r.startMs !== null && r.endMs !== null) ?? [];
      const firstBefore = beforeRides[0];
      const lastBefore = beforeRides[beforeRides.length - 1];
      const firstAfter = afterRides[0];
      const fixed = bridge.places;
      const bridgeComplete = !!fixed && !!first && !!second && !!firstBefore && !!lastBefore && !!firstAfter
        && pointMatches(firstBefore.vehiclePosition, ctx.base)
        && lastBefore.endMs !== null && lastBefore.endMs <= bridge.start
        && pointMatches(lastBefore.dropoff, fixed.pickup)
        && firstAfter.startMs !== null && firstAfter.startMs >= bridge.end
        && pointMatches(firstAfter.pickup, fixed.dropoff);
      if (bridgeComplete && first && second) {
        const parts = [first, second];
        args.shiftsOn.set(vehicle.plate, (args.shiftsOn.get(vehicle.plate) ?? 0) + parts.length);
        args.vehicleBusy.set(vehicle.plate, [
          ...(args.vehicleBusy.get(vehicle.plate) ?? []),
          ...parts.map(p => ({ start: p.shift.startMs, end: p.plannedEndMs })),
        ]);
        args.driverLastEnd.set(driver.id, parts[parts.length - 1].plannedEndMs);
        return { ok: true, parts, vehicle, review: [] };
      }
      return refuse('real_trip_bridge_incomplete');
    }
    return refuse(vehicle ? 'real_trip_bridge_incomplete' : 'no_vehicle_in_fleet');
  }
  const twoParts = plan.plannedMinutes > MAX_PART_MINUTES;
  const workMs = plan.plannedMinutes * 60_000;
  const breakMs = twoParts ? BREAK_MINUTES * 60_000 : 0;
  const lengthMs = workMs + breakMs;
  const restMs = opts.minDriverRestMinutes * 60_000;
  const { windowStartMs, windowEndMs } = plan;
  const real = args.driverReal.get(driver.id) ?? [];
  const earliest = Math.max(windowStartMs, (args.driverLastEnd.get(driver.id) ?? -Infinity) + restMs,
    ...real.filter(b => b.end <= windowEndMs).map(b => b.end + restMs));
  const baseLatestEnd = Math.min(windowEndMs, ...real.filter(b => b.start >= windowStartMs).map(b => b.start - restMs));
  // The evening before a required instant or stop: first try to end early enough that the rest rule
  // leaves the note's time to him; when that leaves no room, place the duty as it always was.
  const pulledEnd = args.nextInstantMs === undefined ? Infinity : args.nextInstantMs - NEXT_DAY_LEAD_MS - restMs;
  const pulls = pulledEnd < baseLatestEnd && earliest <= pulledEnd - lengthMs;
  const vehicleGap = opts.minVehicleGapMinutes * 60_000;

  type Tried = { kind: 'resting' } | { kind: 'ok'; shift: DriverShift } | { kind: 'failed'; lastProblem: CapacityReason; boundCause?: BoundCarCause };
  // The twelve draws of one window. A duty is never lost through the pull: when the pulled window has room but
  // places nothing (the only car is out, every draw meets a clash), the same draws are made in the normal one.
  const tryWindow = (latestEnd: number): Tried => {
    const latestStart = latestEnd - lengthMs;
    if (earliest > latestStart) return { kind: 'resting' };
    const slots = Math.floor((latestStart - earliest) / QUARTER_MS);
    // Empty without a note's time, and then every draw below is the one it always was.
    const slotStarts = anchoredSlots(args.anchors ?? [], earliest, slots, plan.plannedMinutes, ctx.returnToBase === true, args.stops ?? [], args.windows ?? [], args.dayStartMs ?? null)
      .map(k => earliest + k * QUARTER_MS);
    // Null without a note's window, and then the starts are the quarter hours above.
    const endingAtLatest = startEndingAtLatest(slotStarts, earliest, latestStart, args.anchors ?? [], plan.plannedMinutes, ctx.returnToBase === true, args.stops ?? [], args.windows ?? [], args.dayStartMs ?? null);
    const anchored = endingAtLatest === null ? slotStarts : [endingAtLatest];
    let lastProblem: CapacityReason = 'no_vehicle_free';
    let boundCause: BoundCarCause | undefined;
    for (let attempt = 0; attempt < 12; attempt++) {
      // The first draws hold the note's times; the last are free, so a time that cannot be met never costs the duty.
      const startMs = anchored.length > 0 && attempt < ANCHORED_ATTEMPTS ? anchored[rng.int(0, anchored.length - 1)] : earliest + rng.int(0, slots) * QUARTER_MS;
      const endMs = startMs + lengthMs;
      // The plan cut the window around every confirmed note already; asked again
      // so a note the plan missed blocks here rather than in the read-back.
      const verdict = noteVerdict(driver.id, startMs, endMs, args.notes);
      if (verdict.blocking) {
        refusals.push({
          day: day.day, reason: 'driver_blocked_by_note', driverId: driver.id, noteType: verdict.blocking.note_type, noteId: verdict.blocking.id,
        });
        lastProblem = 'driver_blocked_by_note';
        continue;
      }
      let free = args.vehicles.filter(v => (args.shiftsOn.get(v.plate) ?? 0) < args.shiftsPerVehicleDay
        && !clash(args.vehicleBusy.get(v.plate), startMs, endMs, vehicleGap)
        && !unavailableDuring(args.unavailability, v.id, startMs, endMs));
      if (args.binding) {
        // No silent fallback: the bound car or no shift at all.
        free = free.filter(v => v.id === args.binding!.carId);
        if (free.length === 0) {
          boundCause = boundCarCause(args, args.binding.carId, startMs, endMs, vehicleGap);
          lastProblem = 'no_vehicle_free';
          continue;
        }
      }
      if (free.length === 0) {
        lastProblem = 'no_vehicle_free';
        continue;
      }
      const vehicle = rng.pick(free);
      const parts = runDuty(args, vehicle, startMs, plan.plannedMinutes);
      if (!parts) {
        refusals.push({ day: day.day, reason: 'shift_produced_no_ride', plate: vehicle.plate, driverId: driver.id });
        lastProblem = 'shift_produced_no_ride';
        continue;
      }
      args.vehicleBusy.set(vehicle.plate, [...(args.vehicleBusy.get(vehicle.plate) ?? []), { start: startMs, end: endMs }]);
      args.shiftsOn.set(vehicle.plate, (args.shiftsOn.get(vehicle.plate) ?? 0) + 1);
      args.driverLastEnd.set(driver.id, endMs);
      return { kind: 'ok', shift: { ok: true, parts, vehicle, review: verdict.review } };
    }
    return { kind: 'failed', lastProblem, ...(boundCause ? { boundCause } : {}) };
  };

  let tried: Tried = pulls ? tryWindow(pulledEnd) : { kind: 'failed', lastProblem: 'no_vehicle_free' };
  if (tried.kind !== 'ok') tried = tryWindow(baseLatestEnd);
  if (tried.kind === 'ok') return tried.shift;
  if (tried.kind === 'resting') return refuse('driver_resting');
  if (tried.lastProblem !== 'no_vehicle_free') return { ok: false, reason: tried.lastProblem };
  refuse('no_vehicle_free');
  return tried.boundCause ? { ok: false, reason: 'no_vehicle_free', boundCause: tried.boundCause } : { ok: false, reason: 'no_vehicle_free' };
}

/** Why the car a note names was not free for this window: a stable code for sheet H. */
function boundCarCause(args: DriverShiftArgs, carId: string, startMs: number, endMs: number, gapMs: number): BoundCarCause {
  const car = args.vehicles.find(v => v.id === carId);
  if (!car) return 'not_usable_today';
  if (unavailableDuring(args.unavailability, car.id, startMs, endMs)) return 'unavailable';
  if (clash(args.vehicleBusy.get(car.plate), startMs, endMs, gapMs)) return 'busy';
  return 'shift_cap_reached';
}

/** How many of the draws of a duty's start hold a note's times before the rest are drawn free. */
const ANCHORED_ATTEMPTS = 8;
/** Before a required instant of the next day the duty ends this long ahead of the rest (point 8). */
const NEXT_DAY_LEAD_MS = 30 * 60_000;
/** Room a stop wants before and after it inside one part, at most (point 6). */
const STOP_ROOM_CAP_MS = 30 * 60_000;
/** The way home, taken off the room after a stop when its part ends at the base. */
const STOP_WAY_HOME_MS = 30 * 60_000;
/** Room after a part opens for the first order and the drive to it, before a note's time. */
const ANCHOR_AFTER_OPEN_MS = 15 * 60_000;
/** Room before a part closes for the ride over a note's time. */
const ANCHOR_BEFORE_CLOSE_MS = 30 * 60_000;
/** The same for a part that ends at the base: the way home has to fit as well. */
const ANCHOR_BEFORE_BASE_CLOSE_MS = 60 * 60_000;

/** The parts of a duty from its start: one up to 360 minutes, else two around the break, the first ending at the base. */
function dutyParts(startMs: number, minutes: number): { from: number; until: number; atBase: boolean }[] {
  if (minutes <= MAX_PART_MINUTES) return [{ from: startMs, until: startMs + minutes * 60_000, atBase: false }];
  const { part1, part2 } = splitDutyMinutes(minutes);
  const end1 = startMs + part1 * 60_000;
  const breakEnd = end1 + BREAK_MINUTES * 60_000;
  return [{ from: startMs, until: end1, atBase: true }, { from: breakEnd, until: breakEnd + part2 * 60_000, atBase: false }];
}

/**
 * The quarter hours (counted from `earliest`, 0 to `slots`) whose duty holds the
 * most of the note's times, each with room for a ride to run over it; empty when
 * no start holds any. Draws nothing.
 *
 * `windows` (27.12.2026) are the notes among the times that name a start and an end: of the starts that hold the
 * most, only those whose duty (first begin to last end, a break inside counts) covers the most minutes of the
 * windows stay, so the list is only ever shorter and the draw from it is the same single draw. A duty that begins
 * exactly when the operating day begins (`dayStartMs`) holds a window that begins then: no duty has the 15 minutes
 * before it.
 */
function anchoredSlots(
  anchors: readonly number[],
  earliest: number,
  slots: number,
  minutes: number,
  returnToBase: boolean,
  stops: readonly NoteStop[] = [],
  windows: readonly { startMs: number; endMs: number }[] = [],
  dayStartMs: number | null = null,
): number[] {
  const stopBest = stops.length > 0 ? stopSlots(stops, earliest, slots, minutes, returnToBase) : [];
  if (anchors.length === 0) return stopBest;
  const heldBy = (k: number): number => anchorsHeld(earliest + k * QUARTER_MS, anchors, minutes, returnToBase, windows, dayStartMs);
  let best = 0;
  let out: number[] = [];
  const candidates = stopBest.length > 0 ? stopBest : Array.from({ length: slots + 1 }, (_, k) => k);
  for (const k of candidates) {
    const held = heldBy(k);
    if (held > best) {
      best = held;
      out = [k];
    } else if (held > 0 && held === best) {
      out.push(k);
    }
  }
  if (out.length > 0 && windows.length > 0) out = mostWindowCovered(out, windows, earliest, minutes);
  return out.length > 0 || stopBest.length === 0 ? out : stopBest;
}

/** Of these starts, the ones whose duty (first begin to last end) overlaps the windows for the most minutes. */
function mostWindowCovered(
  starts: readonly number[], windows: readonly { startMs: number; endMs: number }[], earliest: number, minutes: number,
): number[] {
  const covered = (k: number): number => windowCover(earliest + k * QUARTER_MS, windows, minutes);
  const most = Math.max(...starts.map(covered));
  return starts.filter(k => covered(k) === most);
}

/** How many of the note's times the duty from `startMs` holds, each with room for a ride to run over it. */
function anchorsHeld(
  startMs: number,
  anchors: readonly number[],
  minutes: number,
  returnToBase: boolean,
  windows: readonly { startMs: number; endMs: number }[],
  dayStartMs: number | null,
): number {
  const parts = dutyParts(startMs, minutes);
  const opensDay = (at: number, from: number): boolean => at === from && from === dayStartMs && windows.some(w => w.startMs === at);
  return anchors.filter(at => parts.some(p => (p.from + ANCHOR_AFTER_OPEN_MS <= at || opensDay(at, p.from))
    && at <= p.until - (p.atBase || returnToBase ? ANCHOR_BEFORE_BASE_CLOSE_MS : ANCHOR_BEFORE_CLOSE_MS))).length;
}

/** The milliseconds of the windows that the duty from `startMs` (first begin to last end, a break inside counts) overlaps. */
function windowCover(startMs: number, windows: readonly { startMs: number; endMs: number }[], minutes: number): number {
  const parts = dutyParts(startMs, minutes);
  const from = parts[0].from;
  const until = parts[parts.length - 1].until;
  return windows.reduce((n, w) => n + Math.max(0, Math.min(until, w.endMs) - Math.max(from, w.startMs)), 0);
}

/**
 * The start whose duty ends at the latest end the day allows (27.12.2026), on the whole minute, when it holds as many
 * of the note's times as the starts `anchoredSlots` chose and covers more of a window than they do. A window that runs
 * to the end of the operating day (03:00-06:00, cut at 04:00) is covered to 04:00 only by a duty that ends at 04:00,
 * and the quarter hours counted from `earliest` reach that minute only when the duty's length happens to fit them; the
 * mirror of a duty that begins when the operating day begins. Null without a window, on a day with a stop (the stop's
 * starts stay), when those starts are empty, and when one of them ends there already or covers as much: the starts
 * and the draw from them are then the ones they always were.
 */
function startEndingAtLatest(
  chosen: readonly number[],
  earliest: number,
  latestStart: number,
  anchors: readonly number[],
  minutes: number,
  returnToBase: boolean,
  stops: readonly NoteStop[],
  windows: readonly { startMs: number; endMs: number }[],
  dayStartMs: number | null,
): number | null {
  const exact = Math.floor(latestStart / 60_000) * 60_000;
  if (windows.length === 0 || stops.length > 0 || chosen.length === 0 || exact < earliest || chosen.includes(exact)) return null;
  const held = (startMs: number) => anchorsHeld(startMs, anchors, minutes, returnToBase, windows, dayStartMs);
  if (held(exact) < held(chosen[0])) return null;
  return windowCover(exact, windows, minutes) > windowCover(chosen[0], windows, minutes) ? exact : null;
}

/**
 * The quarter hours whose duty holds every stop inside one part with room before and after it
 * (the smaller of the two, at most 30 minutes; after, less the way home when that part ends at
 * the base), best score first: only the best ones are returned, empty when no start holds them all.
 */
function stopSlots(stops: readonly NoteStop[], earliest: number, slots: number, minutes: number, returnToBase: boolean): number[] {
  let best = -1;
  let out: number[] = [];
  for (let k = 0; k <= slots; k++) {
    const parts = dutyParts(earliest + k * QUARTER_MS, minutes);
    const scores = stops.map(stop => Math.max(-1, ...parts.map(p => {
      if (stop.startMs < p.from || stop.endMs > p.until) return -1;
      const after = p.until - stop.endMs - (p.atBase || returnToBase ? STOP_WAY_HOME_MS : 0);
      return Math.min(stop.startMs - p.from, after, STOP_ROOM_CAP_MS);
    })));
    const score = Math.min(...scores);
    if (score > best) {
      best = score;
      out = [k];
    } else if (score >= 0 && score === best) {
      out.push(k);
    }
  }
  return out;
}

/** Runs the one shift, or both parts of a duty; null when any of them produced no ride. */
function runDuty(
  args: DriverShiftArgs,
  vehicle: FullMonthVehicle,
  startMs: number,
  minutes: number,
): PlacedPart[] | null {
  const { ctx, day, driver } = args;
  const place = (shiftId: string, from: number, until: number, extra: Partial<PlannedShift>, shiftExtra: Partial<SimShift>): PlacedPart | null => {
    const rideAtMs = (args.anchors ?? []).filter(at => from <= at && at <= until);
    const inPart = (args.keepClear ?? args.stops ?? []).filter(x => x.startMs < until && x.endMs > from).map(x => ({ startMs: x.startMs, endMs: x.endMs }));
    const planned: PlannedShift = {
      vehicle, startMs: from, plannedEndMs: until, operatingDay: day.day, ...extra,
      ...(rideAtMs.length > 0 ? { rideAtMs } : {}),
      ...(args.rideLocations && args.rideLocations.length > 0 ? { rideLocations: args.rideLocations } : {}),
      ...(inPart.length > 0 ? { stops: inPart } : {}),
    };
    const run = runShift(ctx, planned, { shiftId, vehicle, driver });
    if (!run) return null;
    const shift: SimShift = { id: shiftId, vehicle, driver, operatingDay: day.day, startMs: from, endMs: run.endMs, plannedEndMs: until, ...shiftExtra };
    return { shift, plannedEndMs: until, endedBy: run.endedBy, refusedSteps: run.refusedSteps, rides: run.rides };
  };
  const parts = dutyParts(startMs, minutes);
  if (parts.length === 1) {
    const one = place(args.shiftId, parts[0].from, parts[0].until, {}, {});
    return one && [one];
  }
  const [p1, p2] = parts;
  const first = place(`${args.shiftId}.1`, p1.from, p1.until, { endAtBase: true },
    { dutyId: args.shiftId, part: 1, breakAfter: { startMs: p1.until, endMs: p2.from }, endsAtBase: true });
  if (!first) return null;
  const second = place(`${args.shiftId}.2`, p2.from, p2.until, {}, { dutyId: args.shiftId, part: 2 });
  if (!second) return null;
  return [first, second];
}

function pointMatches(a: GeoPoint | null | undefined, b: GeoPoint): boolean {
  return a !== null && a !== undefined && a.lat === b.lat && a.lon === b.lon;
}

/** The minutes of a shift the driver is on duty: start to planned end. */
const dutyMinutes = (s: SimShift): number => ((s.plannedEndMs ?? s.endMs) - s.startMs) / 60_000;

function outcomeOf(plan: DriverMonthPlan, shifts: readonly SimShift[], missed: { date: string; reason: CapacityReason }[]): DriverMonthOutcome {
  const own = shifts.filter(s => s.driver.id === plan.driverId);
  const placedMinutes = own.reduce((n, s) => n + dutyMinutes(s), 0);
  return {
    driverId: plan.driverId,
    driverName: plan.driverName,
    planned: plan.planned,
    plannedMinutes: plan.plannedMinutes,
    placedMinutes,
    placedShifts: new Set(own.map(s => s.dutyId ?? s.id)).size,
    missedDays: missed,
    assessment: assessPlanMinutes(placedMinutes, plan.range, plan.isOwner),
  };
}

/**
 * The driver-led rules, read back from the shifts (Round 8). Each shift names
 * its driver by UUID, lies on a day his plan gave him and inside that day's
 * window, is at most 360 minutes from start to planned end, ends its last
 * ride by the planned end and does not touch its vehicle's unavailability
 * window. Per driver: one duty per operating day, the rest between two duties,
 * the week's 48 hours and (but for the owner) no more minutes than his range's
 * maximum. A duty is one shift, or exactly two parts on one vehicle with at
 * least 30 minutes between them, the first ending at the base, 480 minutes of
 * work at most (§3, §4 ArbZG).
 */
export function checkDriverShifts(
  shifts: readonly SimShift[],
  plans: readonly DriverMonthPlan[],
  unavailability: readonly UnavailabilityWindow[],
  restMinutes: number,
): string[] {
  const out: string[] = [];
  const dayPlan = new Map(plans.flatMap(p => p.days.map(d => [`${p.driverId}|${d.date}`, d] as const)));
  const planOf = new Map(plans.map(p => [p.driverId, p]));
  const byDriver = new Map<string, SimShift[]>();

  for (const s of shifts) {
    const id = s.driver.id;
    if (typeof id !== 'string' || id === '') {
      out.push(`${s.id}: the shift names no driver id`);
      continue;
    }
    byDriver.set(id, [...(byDriver.get(id) ?? []), s]);
    const end = s.plannedEndMs ?? s.endMs;
    const minutes = (end - s.startMs) / 60_000;
    if (minutes > MAX_PART_MINUTES) out.push(`${s.id}: a shift of ${minutes} minutes is longer than ${MAX_PART_MINUTES}`);
    if (s.endMs > end) out.push(`${s.id}: the last ride ends after the shift's planned end`);
    const d = dayPlan.get(`${id}|${s.operatingDay}`);
    // A duty built around a typed ride exists because the office typed it, not because the plan wanted a shift that day.
    if (s.fromNote) {
      // nothing to read against the driver's weekday plan or window
    } else if (!d || d.status !== 'planned') {
      out.push(`${s.id}: driver ${id} is not planned on ${s.operatingDay}`);
    } else if (d.windowStartMs === null || d.windowEndMs === null || s.startMs < d.windowStartMs || end > d.windowEndMs) {
      out.push(`${s.id}: the shift lies outside driver ${id}'s window on ${s.operatingDay}`);
    }
    if (!s.vehicle.id) out.push(`${s.id}: the shift names no vehicle id`);
    const window = s.vehicle.id ? unavailableDuring(unavailability, s.vehicle.id, s.startMs, end) : null;
    if (window) out.push(`${s.id}: runs on ${s.vehicle.plate} inside its unavailability window ${window.id} (${window.reason})`);
  }

  for (const [id, list] of byDriver) {
    const duties = groupDuties(list, out);
    const days = new Set<string>();
    for (const [i, duty] of duties.entries()) {
      if (days.has(duty.day)) out.push(`driver ${id}: two duties on ${duty.day}`);
      days.add(duty.day);
      const prev = duties[i - 1];
      if (prev && duty.startMs < prev.endMs + restMinutes * 60_000) {
        out.push(`driver ${id}: ${prev.label} and ${duty.label} leave less than ${restMinutes} minutes of rest`);
      }
    }
    const weeks = new Map<string, number>();
    for (const duty of duties) weeks.set(isoWeekStart(duty.day), (weeks.get(isoWeekStart(duty.day)) ?? 0) + duty.workMinutes);
    for (const [week, minutes] of weeks) {
      if (minutes > MAX_WEEK_WORK_MINUTES) out.push(`driver ${id}: ${minutes} minutes of work in the week of ${week} exceed ${MAX_WEEK_WORK_MINUTES}`);
    }
    const plan = planOf.get(id);
    // The month's range maximum is the plan's; a duty built around a typed ride replaces that day's plan and is not held to it.
    const total = list.filter(s => !s.fromNote).reduce((n, s) => n + dutyMinutes(s), 0);
    const max = plan && !plan.isOwner ? plan.range.effectiveMaxHours : null;
    if (max !== null && total > max * 60 + 1e-6) {
      out.push(`driver ${id}: ${total} minutes in the month exceed the maximum of ${Math.floor(max * 60)}`);
    }
  }
  return out;
}

interface Duty { label: string; day: string; startMs: number; endMs: number; workMinutes: number; fromNote: boolean }

/** One driver's shifts as duties, in start order, each checked against §3 and §4 ArbZG. */
function groupDuties(list: readonly SimShift[], out: string[]): Duty[] {
  const byDuty = new Map<string, SimShift[]>();
  for (const s of list) byDuty.set(s.dutyId ?? s.id, [...(byDuty.get(s.dutyId ?? s.id) ?? []), s]);
  const duties: Duty[] = [];
  for (const [label, parts] of byDuty) {
    const sorted = [...parts].sort((a, b) => a.startMs - b.startMs);
    const work = sorted.reduce((n, s) => n + dutyMinutes(s), 0);
    checkDutyShape(label, sorted, work, out);
    const last = sorted[sorted.length - 1];
    duties.push({ label, day: sorted[0].operatingDay, startMs: sorted[0].startMs, endMs: last.plannedEndMs ?? last.endMs, workMinutes: work, fromNote: sorted[0].fromNote === true });
  }
  return duties.sort((a, b) => a.startMs - b.startMs);
}

function checkDutyShape(label: string, parts: readonly SimShift[], work: number, out: string[]): void {
  if (parts.length === 1 && parts[0].dutyId === undefined && parts[0].part === undefined) return;
  const [one, two] = parts;
  if (parts.length !== 2 || one.part !== 1 || two.part !== 2) {
    out.push(`${label}: a duty is one shift or exactly parts 1 and 2`);
    return;
  }
  if (one.operatingDay !== two.operatingDay) out.push(`${label}: the parts lie on two operating days`);
  if (one.vehicle.plate !== two.vehicle.plate) out.push(`${label}: the parts run on two vehicles`);
  const gap = (two.startMs - (one.plannedEndMs ?? one.endMs)) / 60_000;
  if (gap < BREAK_MINUTES) out.push(`${label}: the break between the parts is ${gap} minutes, less than ${BREAK_MINUTES}`);
  if (work > MAX_DAY_WORK_MINUTES) out.push(`${label}: ${work} minutes of work in one day exceed ${MAX_DAY_WORK_MINUTES}`);
  if (one.endsAtBase !== true) out.push(`${label}: part 1 does not end at the base`);
}

/** Every day of the period with its figures, zero-ride days included. */
function summariseDays(
  period: readonly PeriodDay[],
  month: GeneratedMonth,
  refusals: readonly CapacityRefusal[],
  settings: SimulationTenantSettings,
): DaySummary[] {
  const dayOf = (ride: SimRide): string =>
    operatingDayIn(ride.startMs ?? ride.orderTransmittedMs, settings.timeZone, settings.operatingDayStartHour);

  const ridesByDay = new Map<string, SimRide[]>();
  for (const ride of month.rides) {
    const key = dayOf(ride);
    ridesByDay.set(key, [...(ridesByDay.get(key) ?? []), ride]);
  }
  const shiftsByDay = new Map<string, number>();
  for (const shift of month.shifts.filter(startsDuty)) shiftsByDay.set(shift.operatingDay, (shiftsByDay.get(shift.operatingDay) ?? 0) + 1);

  return period.map(day => {
    const all = ridesByDay.get(day.day) ?? [];
    const rides = all;
    const breakdown = countRevenue(rides, settings);
    const dayRefusals = refusals.filter(r => r.day === day.day);
    const workedDrivers = new Set(rides.map(r => r.driver.id ?? `name:${r.driver.name}`));
    return {
      day: day.day,
      isoWeekday: day.isoWeekday,
      hours: day.hours,
      shifts: shiftsByDay.get(day.day) ?? 0,
      rides: rides.length,
      completed: breakdown.counts.completed,
      cancelled: breakdown.counts.cancelled,
      fareCents: breakdown.fareCents,
      tipCents: breakdown.tipCents,
      cancelledFeeCents: breakdown.cancelledFeeCents,
      km: breakdown.km,
      driversWorked: workedDrivers.size,
      refusals: dayRefusals,
      zeroRideDay: rides.length === 0,
    };
  });
}

/**
 * The rules, checked by reading the finished month back.
 *
 * The same discipline as `validateRides`: a rule the builder keeps is a rule
 * only until someone edits the builder, so the rules section 2 states are
 * re-derived from the output. A violation is a string, so the workbook's
 * validation sheet can print it.
 */
export function validateFullMonth(
  month: GeneratedMonth,
  period: readonly PeriodDay[],
  notes: Map<string, StructuredNote[]>,
  settings: SimulationTenantSettings,
  vehicles: readonly FullMonthVehicle[] = [],
  stops: ReadonlyMap<string, ReadonlyMap<string, readonly NoteStop[]>> = new Map(),
): string[] {
  const out: string[] = [];

  // 1. Every ride falls inside the period. A ride dated outside the month it
  //    claims to be is the one error a day-by-day summary cannot show.
  const days = new Set(period.map(d => d.day));
  for (const ride of month.rides) {
    const day = operatingDayIn(
      ride.startMs ?? ride.orderTransmittedMs,
      settings.timeZone,
      settings.operatingDayStartHour,
    );
    if (!days.has(day)) out.push(`ride of shift ${ride.shiftId} falls on ${day}, outside the generated period`);
  }

  // 2. No driver holds two overlapping rides, and no vehicle does. Section 5
  //    asks for both, and the check is on absolute instants.
  out.push(...overlaps(month.rides, r => r.driver.id ?? `name:${r.driver.name}`, 'driver'));
  out.push(...overlaps(month.rides, r => r.vehicle.plate, 'vehicle'));

  // 3. No shift sits inside a CONFIRMED blocking note of its driver. The same
  //    rule the generator applies (`noteVerdict`), read back from the output.
  // The note a typed ride sits on may itself be a blocking type: a duty built around it is judged against every OTHER note,
  // so its simulated neighbours still respect those.
  const ownNotes = new Map<string, Set<string>>();
  for (const ride of month.rides) {
    if (ride.note) ownNotes.set(ride.shiftId, (ownNotes.get(ride.shiftId) ?? new Set<string>()).add(ride.note.noteId));
  }
  for (const shift of month.shifts) {
    const id = findDriverId(notes, shift);
    if (id === null) continue;
    const judged = shift.fromNote ? notesWithout(notes, ownNotes.get(shift.id) ?? new Set<string>()) : notes;
    const blocking = noteVerdict(id, shift.startMs, shift.endMs, judged).blocking;
    if (blocking) out.push(`shift ${shift.id} runs inside a confirmed ${blocking.note_type} note of its driver`);
  }

  // 3a. No ride, and no empty drive to its pickup, overlaps a must-include stop of its driver (26.12.2026).
  //     A duty built around a typed ride is the office's, not the planner's, and is left out.
  out.push(...stopOverlaps(month, stops));

  // 3b. No shift on a vehicle whose TÜV had expired before the operating day.
  const vehicleByPlate = new Map(vehicles.map(v => [v.plate, v]));
  for (const shift of month.shifts) {
    const vehicle = vehicleByPlate.get(shift.vehicle.plate);
    if (vehicle && vehicleVerdict(vehicle, shift.operatingDay).kind === 'blocked') {
      out.push(`shift ${shift.id} runs on ${shift.vehicle.plate} after its TÜV expired`);
    }
  }

  // 4. A cancelled ride carries no fare.
  for (const ride of month.rides) {
    if (ride.status === 'cancelled' && ride.fare !== 0) {
      out.push(`cancelled ride of shift ${ride.shiftId} carries a fare`);
    }
  }

  return out;
}

/** A ride occupies its driver from the order's transmission (the empty drive) to its end. */
/** Every empty drive of a driver, not only the one to the pickup, stays out of a stop. */
export function legStopOverlaps(
  legs: readonly { shiftId: string; departMs: number; arriveMs: number | null }[],
  shifts: readonly SimShift[],
  stops: ReadonlyMap<string, ReadonlyMap<string, readonly NoteStop[]>>,
): string[] {
  const out: string[] = [];
  if (stops.size === 0) return out;
  const byShift = new Map(shifts.map(s => [s.id, s] as const));
  for (const leg of legs) {
    const shift = byShift.get(leg.shiftId);
    const id = shift?.driver.id;
    if (!shift || shift.fromNote || typeof id !== 'string' || leg.arriveMs === null) continue;
    for (const list of stops.get(id)?.values() ?? []) {
      for (const stop of list) {
        if (leg.departMs < stop.endMs && leg.arriveMs > stop.startMs) out.push(`an empty drive of shift ${leg.shiftId} overlaps the stop of note ${stop.noteId}`);
      }
    }
  }
  return out;
}

function stopOverlaps(month: GeneratedMonth, stops: ReadonlyMap<string, ReadonlyMap<string, readonly NoteStop[]>>): string[] {
  const out: string[] = [];
  if (stops.size === 0) return out;
  const typed = new Set(month.shifts.filter(s => s.fromNote).map(s => s.id));
  for (const ride of month.rides) {
    const id = ride.driver.id;
    if (typeof id !== 'string' || typed.has(ride.shiftId) || ride.startMs === null || ride.endMs === null) continue;
    const from = Math.min(ride.orderTransmittedMs, ride.startMs);
    for (const list of stops.get(id)?.values() ?? []) {
      for (const stop of list) {
        if (from < stop.endMs && ride.endMs > stop.startMs) out.push(`a ride of shift ${ride.shiftId} overlaps the stop of note ${stop.noteId}`);
      }
    }
  }
  return out;
}

/**
 * The driver's UUID behind a shift, or null.
 *
 * It returns null rather than matching on the name, which section 5 forbids —
 * so a null means "not checked", never "checked and clean".
 * `generateFullMonth` always passes drivers that carry their id, so for a month
 * this generator built the answer is never null.
 */
function findDriverId(notes: Map<string, StructuredNote[]>, shift: SimShift): string | null {
  const id = shift.driver.id;
  return typeof id === 'string' && notes.has(id) ? id : null;
}

function overlaps(rides: readonly SimRide[], key: (r: SimRide) => string, what: string): string[] {
  const out: string[] = [];
  const groups = new Map<string, SimRide[]>();
  for (const ride of rides) {
    if (ride.startMs === null || ride.endMs === null) continue;
    groups.set(key(ride), [...(groups.get(key(ride)) ?? []), ride]);
  }
  for (const [name, list] of groups) {
    const sorted = [...list].sort((a, b) => (a.startMs as number) - (b.startMs as number));
    for (let i = 1; i < sorted.length; i++) {
      if ((sorted[i].startMs as number) < (sorted[i - 1].endMs as number)) {
        out.push(`${what} ${name} holds two overlapping rides`);
      }
    }
  }
  return out;
}
