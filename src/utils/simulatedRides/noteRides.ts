import type { StructuredNote } from '../monatsplanungPhase3';
import { fareFor, orderTimes, runShift, type Context, type PlannedShift } from './generator';
import {
  BREAK_MINUTES, isoWeekStart, MAX_DAY_WORK_MINUTES, MAX_PART_MINUTES, MAX_WEEK_WORK_MINUTES, type DriverDayPlan,
} from './driverMonthPlan';
import { operatingDayIn, type PeriodDay } from './period';
import { pickupDriveSeconds } from './repositioning';
import { noteVerdict, vehicleVerdict } from './simulationConstraints';
import { unavailableDuring, type UnavailabilityWindow } from './vehicleAvailability';
import type { SimDriver, SimRide, SimShift, SimVehicle } from './types';

/**
 * A ride the office typed on a driver note (`driver_note_rides`), as the loader
 * reads it. The note supplies the driver and the vehicle; everything else is the
 * office's entry and is carried exactly: addresses, km, start and end.
 */
export interface NoteRide {
  id: string;
  noteId: string;
  driverId: string;
  /** The note's `car_id`; null when the note has none (the ride is then not placed). */
  carId: string | null;
  fromAddress: string;
  toAddress: string;
  km: number;
  startMs: number;
  endMs: number;
}

export type NoteRideNotPlacedReason =
  | 'imported_trip_on_day'
  | 'blocked_by_other_note'
  | 'vehicle_unavailable'
  | 'vehicle_busy'
  | 'overlaps_typed_ride'
  | 'outside_month'
  | 'ride_exceeds_caps'
  | 'day_cap_exceeded'
  | 'week_cap_exceeded'
  | 'break_impossible'
  | 'note_without_vehicle'
  | 'vehicle_not_in_fleet'
  | 'driver_not_found'
  | 'other_vehicle_same_day';

/** German, for sheet H and the screen. */
export const NOTE_RIDE_REASON_TEXT: Record<NoteRideNotPlacedReason, string> = {
  imported_trip_on_day: 'Der Fahrer hat an diesem Betriebstag importierte Fahrten (IMPORTIERT)',
  blocked_by_other_note: 'Eine andere Notiz sperrt den Fahrer in diesem Zeitraum',
  vehicle_unavailable: 'Das Fahrzeug ist an diesem Tag nicht verfuegbar (TUEV oder Ausfallzeitraum)',
  vehicle_busy: 'Das Fahrzeug ist in diesem Zeitraum durch importierte Fahrten belegt',
  overlaps_typed_ride: 'Die Fahrt ueberschneidet sich mit einer anderen Notiz-Fahrt von Fahrer oder Fahrzeug',
  outside_month: 'Die Fahrt liegt ausserhalb des Monats',
  ride_exceeds_caps: 'Die Fahrt allein ueberschreitet die 480 Minuten Arbeitszeit am Tag',
  day_cap_exceeded: 'Mit dieser Fahrt wuerden die 480 Minuten Arbeitszeit am Tag ueberschritten',
  week_cap_exceeded: 'Mit dieser Fahrt wuerden die 2880 Minuten Arbeitszeit in der Woche ueberschritten',
  break_impossible: 'Die vorgeschriebene Pause von 30 Minuten passt zwischen die Notiz-Fahrten dieses Tages nicht',
  note_without_vehicle: 'Die Notiz hat kein Fahrzeug',
  vehicle_not_in_fleet: 'Das Fahrzeug der Notiz gehoert nicht zur Flotte dieses Monats',
  driver_not_found: 'Der Fahrer der Notiz ist nicht in der Fahrerliste',
  other_vehicle_same_day: 'Derselbe Fahrer hat am selben Betriebstag eine Notiz-Fahrt auf einem anderen Fahrzeug',
};

export interface NoteRideRow {
  ride: NoteRide;
  /** The operating day of the start, null when the clock has no reading. */
  day: string | null;
  placed: boolean;
  reason: NoteRideNotPlacedReason | null;
  driverName: string;
  plate: string;
}

export interface NoteRidesReport {
  seen: number;
  placed: number;
  notPlaced: number;
  rows: NoteRideRow[];
}

export const noNoteRides = (): NoteRidesReport => ({ seen: 0, placed: 0, notPlaced: 0, rows: [] });

interface Busy { start: number; end: number }

export interface NoteVehicle extends SimVehicle {
  id: string;
  tuev_gueltig_bis?: string | null;
}

export interface NoteRideEnv {
  timeZone: string;
  operatingDayStartHour: number;
  period: readonly PeriodDay[];
  vehicles: readonly NoteVehicle[];
  drivers: readonly SimDriver[];
  /** The notes as the simulator judges them (cut to the period). */
  notes: ReadonlyMap<string, readonly StructuredNote[]>;
  /** Driver id to the operating days his imported trips fall on. */
  realDays: ReadonlyMap<string, ReadonlySet<string>>;
  /** Plate key to the instants imported trips hold the vehicle. */
  realByPlate: ReadonlyMap<string, readonly Busy[]>;
  plateKey: (plate: string) => string;
  unavailability: readonly UnavailabilityWindow[];
  vehicleGapMs: number;
  dayPlan: (driverId: string, day: string) => DriverDayPlan | undefined;
  /** A context on its own random stream: the base stream is never drawn from here. */
  ctx: Context;
}

/** One placed duty: its shifts (one part, or two around the break) and every ride in them. */
export interface NoteDuty {
  day: string;
  driverId: string;
  vehicle: NoteVehicle;
  shifts: SimShift[];
  rides: SimRide[];
  /** What the duty holds: first start to last end. */
  startMs: number;
  endMs: number;
}

const MINUTE = 60_000;
const QUARTER_MS = 15 * MINUTE;

interface Layout {
  startMs: number;
  endMs: number;
  /** The break, when the duty is two parts. */
  breakAt: { startMs: number; endMs: number } | null;
  workMinutes: number;
}

type LayoutResult = { ok: true; layout: Layout } | { ok: false; reason: 'day_cap_exceeded' | 'break_impossible' };

/**
 * One driver-day's typed rides (time order) as a duty: one part up to 360
 * minutes, else two parts around the 30-minute break, which sits in a gap
 * between two typed rides and never inside one. Work is the span less the break.
 */
export function layoutDuty(rides: readonly NoteRide[], leadMs: number): LayoutResult {
  const startMs = rides[0].startMs - leadMs;
  const endMs = rides[rides.length - 1].endMs;
  const span = (endMs - startMs) / MINUTE;
  if (span <= MAX_PART_MINUTES) return { ok: true, layout: { startMs, endMs, breakAt: null, workMinutes: span } };
  const fits = (i: number): boolean => {
    const breakStart = rides[i].endMs;
    const breakEnd = breakStart + BREAK_MINUTES * MINUTE;
    return breakEnd + leadMs <= rides[i + 1].startMs
      && (breakStart - startMs) / MINUTE <= MAX_PART_MINUTES && (endMs - breakEnd) / MINUTE <= MAX_PART_MINUTES;
  };
  if (span - BREAK_MINUTES > MAX_DAY_WORK_MINUTES) return { ok: false, reason: 'day_cap_exceeded' };
  for (let i = 0; i < rides.length - 1; i++) {
    if (fits(i)) {
      const breakAt = { startMs: rides[i].endMs, endMs: rides[i].endMs + BREAK_MINUTES * MINUTE };
      return { ok: true, layout: { startMs, endMs, breakAt, workMinutes: span - BREAK_MINUTES } };
    }
  }
  return { ok: false, reason: 'break_impossible' };
}

interface Group { driverId: string; day: string; rides: NoteRide[] }

const compareRides = (a: NoteRide, b: NoteRide): number => a.startMs - b.startMs || (a.id < b.id ? -1 : 1);

/** The reason one ride cannot be placed on its own, or null. Everything here reads the ride and the month, never another ride. */
function standaloneReason(ride: NoteRide, env: NoteRideEnv): { day: string | null; reason: NoteRideNotPlacedReason | null } {
  const day = operatingDayIn(ride.startMs, env.timeZone, env.operatingDayStartHour);
  if (!env.period.some(p => p.day === day)) return { day, reason: 'outside_month' };
  const vehicle = ride.carId === null ? null : env.vehicles.find(v => v.id === ride.carId);
  const refuse = (reason: NoteRideNotPlacedReason) => ({ day, reason });
  if (ride.carId === null) return refuse('note_without_vehicle');
  if (!vehicle) return refuse('vehicle_not_in_fleet');
  if (!env.drivers.some(d => d.id === ride.driverId)) return refuse('driver_not_found');
  if (env.realDays.get(ride.driverId)?.has(day)) return refuse('imported_trip_on_day');
  const other = noteVerdict(ride.driverId, ride.startMs, ride.endMs, env.notes).blocking;
  if (other && other.id !== ride.noteId) return refuse('blocked_by_other_note');
  if (vehicleVerdict(vehicle, day).kind === 'blocked'
    || unavailableDuring(env.unavailability, vehicle.id, ride.startMs, ride.endMs)) return refuse('vehicle_unavailable');
  if ((ride.endMs - ride.startMs) / MINUTE > MAX_DAY_WORK_MINUTES) return refuse('ride_exceeds_caps');
  return { day, reason: null };
}

const overlapsAny = (ride: NoteRide, list: readonly NoteRide[]): boolean =>
  list.some(o => ride.startMs < o.endMs && ride.endMs > o.startMs);

interface Planned { group: Group; layout: Layout; vehicle: NoteVehicle }

interface Tally {
  placed: NoteRide[];
  reasons: Map<string, NoteRideNotPlacedReason>;
  days: Map<string, string | null>;
  plans: Planned[];
  weekMinutes: Map<string, number>;
  vehiclePlan: Map<string, NoteRide[]>;
}

/** Splits the rides into placeable groups (one driver, one operating day) and the ones that cannot be placed, with the reason. */
function classify(rides: readonly NoteRide[], env: NoteRideEnv): Tally {
  const t: Tally = { placed: [], reasons: new Map(), days: new Map(), plans: [], weekMinutes: new Map(), vehiclePlan: new Map() };
  const groups = new Map<string, Group>();
  for (const ride of [...rides].sort(compareRides)) {
    const { day, reason } = standaloneReason(ride, env);
    t.days.set(ride.id, day);
    if (reason || day === null) { t.reasons.set(ride.id, reason ?? 'outside_month'); continue; }
    const key = `${day}|${ride.driverId}`;
    const group = groups.get(key) ?? { driverId: ride.driverId, day, rides: [] };
    groups.set(key, group);
    const taken = [...groups.values()].flatMap(g => g.rides);
    if (overlapsAny(ride, taken.filter(o => o.driverId === ride.driverId || o.carId === ride.carId))) {
      t.reasons.set(ride.id, 'overlaps_typed_ride');
      continue;
    }
    if (group.rides.some(o => o.carId !== ride.carId)) { t.reasons.set(ride.id, 'other_vehicle_same_day'); continue; }
    group.rides.push(ride);
  }
  return Object.assign(t, { groups });
}

/**
 * The placement plan: per group, the rides that fit one duty under the caps (a
 * later ride that does not fit is refused with its reason), the layout and the
 * reserved vehicle window. Groups are taken in day and driver order, so the plan
 * never depends on the order the rides were read in.
 */
function planGroups(t: Tally & { groups?: Map<string, Group> }, env: NoteRideEnv): void {
  const lead = pickupDriveSeconds(0, env.ctx.opts) * 1000;
  const reserved = new Map<string, Busy[]>();
  const ordered = [...(t.groups?.values() ?? [])].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.driverId < b.driverId ? -1 : 1));
  for (const group of ordered) {
    const accepted: NoteRide[] = [];
    for (const ride of group.rides) {
      const trial = layoutDuty([...accepted, ride], lead);
      const week = isoWeekStart(group.day);
      const others = (t.weekMinutes.get(`${group.driverId}|${week}`) ?? 0);
      if (!trial.ok) { t.reasons.set(ride.id, trial.reason); continue; }
      if (others + trial.layout.workMinutes > MAX_WEEK_WORK_MINUTES) { t.reasons.set(ride.id, 'week_cap_exceeded'); continue; }
      accepted.push(ride);
    }
    if (accepted.length === 0) continue;
    const layout = (layoutDuty(accepted, lead) as { ok: true; layout: Layout }).layout;
    const vehicle = env.vehicles.find(v => v.id === accepted[0].carId) as NoteVehicle;
    const held = [...(env.realByPlate.get(env.plateKey(vehicle.plate)) ?? []), ...(reserved.get(vehicle.plate) ?? [])];
    const busy = held.some(b => layout.startMs < b.end + env.vehicleGapMs && layout.endMs > b.start - env.vehicleGapMs);
    if (busy) {
      const importBusy = (env.realByPlate.get(env.plateKey(vehicle.plate)) ?? []).some(b => layout.startMs < b.end && layout.endMs > b.start);
      for (const r of accepted) t.reasons.set(r.id, importBusy ? 'vehicle_busy' : 'overlaps_typed_ride');
      continue;
    }
    reserved.set(vehicle.plate, [...(reserved.get(vehicle.plate) ?? []), { start: layout.startMs, end: layout.endMs }]);
    const weekKey = `${group.driverId}|${isoWeekStart(group.day)}`;
    t.weekMinutes.set(weekKey, (t.weekMinutes.get(weekKey) ?? 0) + layout.workMinutes);
    t.plans.push({ group: { ...group, rides: accepted }, layout, vehicle });
    t.placed.push(...accepted);
  }
}

/** The ride exactly as typed. Only the fare, the payment and the order's clock come from the simulator, and from its own stream. */
function typedRide(ride: NoteRide, shiftId: string, vehicle: SimVehicle, driver: SimDriver, ctx: Context): SimRide {
  const { rng } = ctx;
  const seconds = (ride.endMs - ride.startMs) / 1000;
  const transmitMs = ride.startMs - rng.int(60, 300) * 1000;
  const anchor = (label: string) => ({ label, lat: ctx.base.lat, lon: ctx.base.lon });
  return {
    shiftId,
    vehicle,
    driver,
    status: 'completed',
    ...orderTimes(ctx, transmitMs, ride.startMs),
    startMs: ride.startMs,
    endMs: ride.endMs,
    vehiclePosition: { lat: ctx.base.lat, lon: ctx.base.lon },
    pickup: anchor(ride.fromAddress),
    dropoff: anchor(ride.toAddress),
    fare: fareFor(rng, ride.km, seconds, ctx.fareTariff),
    tip: 0,
    km: ride.km,
    payment: rng.chance(ctx.opts.appPaymentShare) ? 'App' : 'Bar',
    note: { noteId: ride.noteId, noteRideId: ride.id },
  };
}

/**
 * How far the duty reaches past its typed rides on a planned day: up to that
 * day's planned minutes, and only inside the driver's own window. A duty of two
 * parts, or one with no plan or window that day, gets no neighbours at its ends.
 */
function extend(layout: Layout, plan: DriverDayPlan | undefined, ctx: Context): Layout {
  if (layout.breakAt !== null || !plan || plan.status !== 'planned' || plan.windowStartMs === null || plan.windowEndMs === null) return layout;
  if (layout.startMs < plan.windowStartMs || layout.endMs > plan.windowEndMs) return layout;
  const target = Math.min(plan.plannedMinutes, MAX_PART_MINUTES) * MINUTE;
  const extra = Math.floor((target - (layout.endMs - layout.startMs)) / QUARTER_MS) * QUARTER_MS;
  if (extra <= 0) return layout;
  const headRoom = Math.floor((layout.startMs - plan.windowStartMs) / QUARTER_MS) * QUARTER_MS;
  const head = Math.min(headRoom, ctx.rng.int(0, extra / QUARTER_MS) * QUARTER_MS);
  const tailRoom = Math.floor((plan.windowEndMs - layout.endMs) / QUARTER_MS) * QUARTER_MS;
  const tail = Math.min(tailRoom, extra - head);
  const startMs = layout.startMs - head;
  const endMs = layout.endMs + tail;
  return { ...layout, startMs, endMs, workMinutes: (endMs - startMs) / MINUTE };
}

/** Simulated neighbours between fixed points: ordinary shifts, each ending at the base because the typed ride starts there. */
function fill(env: NoteRideEnv, vehicle: NoteVehicle, day: string, from: number, to: number, endAtBase: boolean, owner: { shiftId: string; driver: SimDriver }): { rides: SimRide[]; endMs: number } {
  if (to - from < 20 * MINUTE) return { rides: [], endMs: from };
  const plan: PlannedShift = { vehicle, startMs: from, plannedEndMs: to, operatingDay: day, ...(endAtBase ? { endAtBase: true } : {}) };
  const run = runShift(env.ctx, plan, { shiftId: owner.shiftId, vehicle, driver: owner.driver });
  return run ? { rides: run.rides, endMs: run.endMs } : { rides: [], endMs: from };
}

interface PartSpec { id: string; startMs: number; endMs: number; typed: NoteRide[] }

function partsOf(planned: Planned, layout: Layout, id: string): PartSpec[] {
  const rides = planned.group.rides;
  if (layout.breakAt === null) return [{ id, startMs: layout.startMs, endMs: layout.endMs, typed: rides }];
  const cut = layout.breakAt.startMs;
  return [
    { id: `${id}.1`, startMs: layout.startMs, endMs: cut, typed: rides.filter(r => r.endMs <= cut) },
    { id: `${id}.2`, startMs: layout.breakAt.endMs, endMs: layout.endMs, typed: rides.filter(r => r.startMs >= layout.breakAt!.endMs) },
  ];
}

function buildPart(env: NoteRideEnv, planned: Planned, spec: PartSpec, driver: SimDriver, last: boolean): { rides: SimRide[]; endMs: number } {
  const { vehicle, group } = planned;
  const rides: SimRide[] = [];
  let cursor = spec.startMs;
  let endMs = spec.startMs;
  const owner = { shiftId: spec.id, driver };
  for (const typed of spec.typed) {
    const head = fill(env, vehicle, group.day, cursor, typed.startMs, true, owner);
    rides.push(...head.rides, typedRide(typed, spec.id, vehicle, driver, env.ctx));
    cursor = typed.endMs;
    endMs = typed.endMs;
  }
  const tail = fill(env, vehicle, group.day, cursor, spec.endMs, !last, owner);
  rides.push(...tail.rides);
  return { rides, endMs: Math.max(endMs, tail.endMs) };
}

function buildDuty(env: NoteRideEnv, planned: Planned, id: string): NoteDuty {
  const { group, vehicle } = planned;
  const driver = env.drivers.find(d => d.id === group.driverId) as SimDriver;
  const layout = extend(planned.layout, env.dayPlan(group.driverId, group.day), env.ctx);
  const specs = partsOf(planned, layout, id);
  const shifts: SimShift[] = [];
  const rides: SimRide[] = [];
  specs.forEach((spec, i) => {
    const built = buildPart(env, planned, spec, driver, i === specs.length - 1);
    rides.push(...built.rides);
    const two = specs.length === 2;
    shifts.push({
      id: spec.id, vehicle, driver, operatingDay: group.day, startMs: spec.startMs, endMs: built.endMs, plannedEndMs: spec.endMs, fromNote: true,
      ...(two ? { dutyId: id, part: (i + 1) as 1 | 2 } : {}),
      ...(two && i === 0 ? { breakAfter: layout.breakAt as { startMs: number; endMs: number }, endsAtBase: true as const } : {}),
    });
  });
  return { day: group.day, driverId: group.driverId, vehicle, shifts, rides, startMs: layout.startMs, endMs: layout.endMs };
}

/**
 * Every typed ride of the month: placed duties, and a row per ride that says
 * whether it was placed and, when not, why. Nothing here draws from the base
 * random stream, and a month with no typed rides returns at once.
 */
export function planNoteRides(rides: readonly NoteRide[], env: NoteRideEnv): { duties: NoteDuty[]; report: NoteRidesReport } {
  if (rides.length === 0) return { duties: [], report: noNoteRides() };
  const t = classify(rides, env);
  planGroups(t, env);
  const duties = t.plans.map((planned, i) => buildDuty(env, planned, `N${i + 1}`));
  const rows = [...rides].sort(compareRides).map((ride): NoteRideRow => {
    const reason = t.reasons.get(ride.id) ?? null;
    const vehicle = env.vehicles.find(v => v.id === ride.carId);
    return {
      ride, day: t.days.get(ride.id) ?? null, placed: reason === null, reason,
      driverName: env.drivers.find(d => d.id === ride.driverId)?.name ?? '', plate: vehicle?.plate ?? '',
    };
  });
  const placed = rows.filter(r => r.placed).length;
  return { duties, report: { seen: rows.length, placed, notPlaced: rows.length - placed, rows } };
}
