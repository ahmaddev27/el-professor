import type { StructuredNote } from '../monatsplanungPhase3';
import { fareFor, orderTimes, returnDrive, runShift, travelOf, type Context, type FixedRidePlaces, type PlannedShift } from './generator';
import { pointOfAddress, type AddressPoints } from './fixedPlaces';
import {
  BREAK_MINUTES, isoWeekStart, MAX_DAY_WORK_MINUTES, MAX_PART_MINUTES, MAX_WEEK_WORK_MINUTES, type DriverDayPlan,
} from './driverMonthPlan';
import { operatingDayIn, type PeriodDay } from './period';
import { emptyDriveSeconds, pickupDriveSeconds } from './repositioning';
import { noteVerdict, stopRunInto, vehicleVerdict } from './simulationConstraints';
import { unavailableDuring, type UnavailabilityWindow } from './vehicleAvailability';
import { localHour } from './time';
import type { GeoPoint, PoolAddress, SimDriver, SimRide, SimShift, SimVehicle } from './types';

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
  | 'rest_below_minimum'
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
  rest_below_minimum: 'Zwischen der vorigen Schicht des Fahrers und dieser Fahrt laege weniger als die Mindestruhezeit',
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
  /** Present when both addresses were located: the ride is driven to and from (28.12.2026); absent, it stands at the base anchor. */
  located?: true;
}

export interface NoteRidesReport {
  seen: number;
  placed: number;
  notPlaced: number;
  /** How many rides had both addresses located; absent when none had, so such a month is the month it was. */
  located?: number;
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
  /** Driver id to the instants his imported trips hold him; an extension keeps its rest from them. */
  realByDriver?: ReadonlyMap<string, readonly Busy[]>;
  plateKey: (plate: string) => string;
  unavailability: readonly UnavailabilityWindow[];
  vehicleGapMs: number;
  dayPlan: (driverId: string, day: string) => DriverDayPlan | undefined;
  /** A context on its own random stream: the base stream is never drawn from here. */
  ctx: Context;
  /**
   * The located points of the typed addresses, by address text (28.12.2026). A ride whose two addresses are
   * both located, with a route from the base to its pickup and from its drop-off home, is driven to and from;
   * any other ride stands at the base anchor, as before. Absent: every ride stands at the base anchor.
   */
  addressPoints?: AddressPoints;
}

/**
 * A typed ride's located places and the two drives its duty is laid out with: from the base to its pickup
 * (with a pickup's margin) and from its drop-off home (with an empty drive's margin), each asked at the
 * ride's own hour, as the read-back asks it.
 */
export interface TypedPlaces extends FixedRidePlaces { leadMs: number; homeMs: number }

function placesOf(ride: NoteRide, env: NoteRideEnv): TypedPlaces | null {
  const from = pointOfAddress(env.addressPoints, ride.fromAddress);
  const to = pointOfAddress(env.addressPoints, ride.toAddress);
  if (!from || !to) return null;
  const travel = travelOf(env.ctx);
  const pickup: PoolAddress = { label: ride.fromAddress, lat: from.lat, lon: from.lon };
  const dropoff: PoolAddress = { label: ride.toAddress, lat: to.lat, lon: to.lon };
  const lead = travel.drive(env.ctx.base, pickup, localHour(ride.startMs));
  const home = returnDrive(travel, env.ctx.base, dropoff, ride.endMs);
  if (!lead || !home) return null;
  return {
    pickup, dropoff, startMs: ride.startMs, endMs: ride.endMs,
    leadMs: pickupDriveSeconds(lead.seconds, env.ctx.opts) * 1000,
    homeMs: emptyDriveSeconds(home.seconds, env.ctx.opts) * 1000,
  };
}

/** The environment with every ride's places worked out once. */
interface PlacedEnv extends NoteRideEnv { located: ReadonlyMap<string, TypedPlaces | null> }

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

/** The drives around one typed ride a duty is laid out with: from the base before it, and home after it. */
export interface RideDrives { leadMs: number; homeMs: number }

/**
 * One driver-day's typed rides (time order) as a duty: one part up to 360
 * minutes, else two parts around the 30-minute break, which sits in a gap
 * between two typed rides and never inside one. Work is the span less the break.
 *
 * A ride at the base anchor is opened `leadMs` before it and needs no drive home.
 * One with located places (`drives`, 28.12.2026) is opened its own drive from the
 * base before it, and a break after it starts when the car is home; with
 * `returnHome` (the company's rule) the duty's end waits for the car too.
 */
export function layoutDuty(
  rides: readonly NoteRide[], leadMs: number, drives?: (ride: NoteRide) => RideDrives | null, returnHome = false,
): LayoutResult {
  const lead = (r: NoteRide): number => drives?.(r)?.leadMs ?? leadMs;
  const home = (r: NoteRide): number => drives?.(r)?.homeMs ?? 0;
  const last = rides[rides.length - 1];
  const startMs = rides[0].startMs - lead(rides[0]);
  const endMs = last.endMs + (returnHome ? home(last) : 0);
  const span = (endMs - startMs) / MINUTE;
  if (span <= MAX_PART_MINUTES) return { ok: true, layout: { startMs, endMs, breakAt: null, workMinutes: span } };
  const fits = (i: number): boolean => {
    const breakStart = rides[i].endMs + home(rides[i]);
    const breakEnd = breakStart + BREAK_MINUTES * MINUTE;
    return breakEnd + lead(rides[i + 1]) <= rides[i + 1].startMs
      && (breakStart - startMs) / MINUTE <= MAX_PART_MINUTES && (endMs - breakEnd) / MINUTE <= MAX_PART_MINUTES;
  };
  if (span - BREAK_MINUTES > MAX_DAY_WORK_MINUTES) return { ok: false, reason: 'day_cap_exceeded' };
  for (let i = 0; i < rides.length - 1; i++) {
    if (fits(i)) {
      const breakStart = rides[i].endMs + home(rides[i]);
      const breakAt = { startMs: breakStart, endMs: breakStart + BREAK_MINUTES * MINUTE };
      return { ok: true, layout: { startMs, endMs, breakAt, workMinutes: span - BREAK_MINUTES } };
    }
  }
  return { ok: false, reason: 'break_impossible' };
}

/** The notes with the given ids left out: a typed ride's own note must not block the duty built around it. */
export function notesWithout(
  notes: ReadonlyMap<string, readonly StructuredNote[]>, ids: ReadonlySet<string>,
): ReadonlyMap<string, readonly StructuredNote[]> {
  const out = new Map<string, readonly StructuredNote[]>();
  for (const [key, list] of notes) out.set(key, list.filter(n => !ids.has(n.id)));
  return out;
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
  if (stopRunInto(ride.driverId, ride.startMs, ride.endMs, env.notes, env, ride.noteId)) return refuse('blocked_by_other_note');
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
function planGroups(t: Tally & { groups?: Map<string, Group> }, env: PlacedEnv): void {
  const lead = pickupDriveSeconds(0, env.ctx.opts) * 1000;
  const drives = (r: NoteRide): RideDrives | null => env.located.get(r.id) ?? null;
  const returnHome = env.ctx.returnToBase === true;
  const restMs = env.ctx.opts.minDriverRestMinutes * MINUTE;
  const reserved = new Map<string, Busy[]>();
  const lastEnd = new Map<string, number>();
  const ordered = [...(t.groups?.values() ?? [])].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.driverId < b.driverId ? -1 : 1));
  for (const group of ordered) {
    const foreign = notesWithout(env.notes, new Set(group.rides.map(r => r.noteId)));
    const weekKey = `${group.driverId}|${isoWeekStart(group.day)}`;
    const accepted: NoteRide[] = [];
    for (const ride of group.rides) {
      const trial = layoutDuty([...accepted, ride], lead, drives, returnHome);
      if (!trial.ok) { t.reasons.set(ride.id, trial.reason); continue; }
      // The whole duty, gaps between the rides included, must stay clear of every OTHER blocking note.
      if (noteVerdict(group.driverId, trial.layout.startMs, trial.layout.endMs, foreign).blocking) { t.reasons.set(ride.id, 'blocked_by_other_note'); continue; }
      if ((t.weekMinutes.get(weekKey) ?? 0) + trial.layout.workMinutes > MAX_WEEK_WORK_MINUTES) { t.reasons.set(ride.id, 'week_cap_exceeded'); continue; }
      accepted.push(ride);
    }
    if (accepted.length === 0) continue;
    const layout = (layoutDuty(accepted, lead, drives, returnHome) as { ok: true; layout: Layout }).layout;
    // The rest is measured duty end to duty start, so a typed duty after another is refused here, never let through.
    const previous = lastEnd.get(group.driverId);
    if (previous !== undefined && layout.startMs - previous < restMs) {
      for (const r of accepted) t.reasons.set(r.id, 'rest_below_minimum');
      continue;
    }
    const vehicle = env.vehicles.find(v => v.id === accepted[0].carId) as NoteVehicle;
    const held = [...(env.realByPlate.get(env.plateKey(vehicle.plate)) ?? []), ...(reserved.get(vehicle.plate) ?? [])];
    const busy = held.some(b => layout.startMs < b.end + env.vehicleGapMs && layout.endMs > b.start - env.vehicleGapMs);
    if (busy) {
      const importBusy = (env.realByPlate.get(env.plateKey(vehicle.plate)) ?? []).some(b => layout.startMs < b.end && layout.endMs > b.start);
      for (const r of accepted) t.reasons.set(r.id, importBusy ? 'vehicle_busy' : 'overlaps_typed_ride');
      continue;
    }
    reserved.set(vehicle.plate, [...(reserved.get(vehicle.plate) ?? []), { start: layout.startMs, end: layout.endMs }]);
    lastEnd.set(group.driverId, layout.endMs);
    t.weekMinutes.set(weekKey, (t.weekMinutes.get(weekKey) ?? 0) + layout.workMinutes);
    t.plans.push({ group: { ...group, rides: accepted }, layout, vehicle });
    t.placed.push(...accepted);
  }
}

/**
 * The ride exactly as typed. Only the fare, the payment and the order's clock come from the simulator, and from its own
 * stream. Its places are the located points of its addresses when it has them (28.12.2026), and the car is then where its
 * pickup is when the order comes; otherwise both are the base anchor, as before.
 */
function typedRide(ride: NoteRide, shiftId: string, vehicle: SimVehicle, driver: SimDriver, ctx: Context, partStartMs: number, places: TypedPlaces | null): SimRide {
  const { rng } = ctx;
  const seconds = (ride.endMs - ride.startMs) / 1000;
  // The order is transmitted inside the duty (an ordinary first ride's order never precedes its shift): the
  // draw is always taken, so the stream is what it was, and only its use is capped by the room before the part opens.
  const leadSeconds = Math.min(rng.int(60, 300), Math.max(0, Math.floor((ride.startMs - partStartMs) / 1000)));
  const transmitMs = ride.startMs - leadSeconds * 1000;
  const anchor = (label: string) => ({ label, lat: ctx.base.lat, lon: ctx.base.lon });
  const position: GeoPoint = places ? { lat: places.pickup.lat, lon: places.pickup.lon } : { lat: ctx.base.lat, lon: ctx.base.lon };
  return {
    shiftId,
    vehicle,
    driver,
    status: 'completed',
    ...orderTimes(ctx, transmitMs, ride.startMs),
    startMs: ride.startMs,
    endMs: ride.endMs,
    vehiclePosition: position,
    pickup: places ? places.pickup : anchor(ride.fromAddress),
    dropoff: places ? places.dropoff : anchor(ride.toAddress),
    fare: fareFor(rng, ride.km, seconds, ctx.fareTariff),
    tip: 0,
    km: ride.km,
    payment: rng.chance(ctx.opts.appPaymentShare) ? 'App' : 'Bar',
    note: { noteId: ride.noteId, noteRideId: ride.id },
  };
}

interface ExtensionLimits {
  minStart: number;
  maxEnd: number;
  budgetMinutes: number;
  /** Whether the stretch is clear of every other blocking note and of the vehicle's out-of-service windows. */
  free: (startMs: number, endMs: number) => boolean;
}

/**
 * How far the duty reaches past its typed rides on a planned day: up to that
 * day's planned minutes, only inside the driver's own window, and never into
 * another duty of the plate (with the vehicle buffer), another duty or trip of
 * the driver (with his rest), another blocking note, or past the week's budget.
 * A duty of two parts, or one with no plan or window that day, gets no neighbours.
 */
function extend(layout: Layout, plan: DriverDayPlan | undefined, ctx: Context, limits: ExtensionLimits): Layout {
  if (layout.breakAt !== null || !plan || plan.status !== 'planned' || plan.windowStartMs === null || plan.windowEndMs === null) return layout;
  if (layout.startMs < plan.windowStartMs || layout.endMs > plan.windowEndMs) return layout;
  const target = Math.min(plan.plannedMinutes, MAX_PART_MINUTES) * MINUTE;
  const wanted = Math.floor((target - (layout.endMs - layout.startMs)) / QUARTER_MS) * QUARTER_MS;
  const extra = Math.min(wanted, Math.floor((limits.budgetMinutes * MINUTE) / QUARTER_MS) * QUARTER_MS);
  if (extra <= 0) return layout;
  const headRoom = Math.max(0, Math.floor((layout.startMs - Math.max(plan.windowStartMs, limits.minStart)) / QUARTER_MS) * QUARTER_MS);
  let head = Math.min(headRoom, ctx.rng.int(0, extra / QUARTER_MS) * QUARTER_MS);
  if (head > 0 && !limits.free(layout.startMs - head, layout.startMs)) head = 0;
  const tailRoom = Math.max(0, Math.floor((Math.min(plan.windowEndMs, limits.maxEnd) - layout.endMs) / QUARTER_MS) * QUARTER_MS);
  let tail = Math.min(tailRoom, extra - head);
  if (tail > 0 && !limits.free(layout.endMs, layout.endMs + tail)) tail = 0;
  const startMs = layout.startMs - head;
  const endMs = layout.endMs + tail;
  return { ...layout, startMs, endMs, workMinutes: (endMs - startMs) / MINUTE };
}

/** The nearest fixed neighbours of a duty on one resource: how late the previous one ends and how early the next one starts. */
function narrow(layout: Layout, windows: readonly Busy[], buffer: number, into: { minStart: number; maxEnd: number }): void {
  for (const w of windows) {
    if (w.end <= layout.startMs) into.minStart = Math.max(into.minStart, w.end + buffer);
    else if (w.start >= layout.endMs) into.maxEnd = Math.min(into.maxEnd, w.start - buffer);
  }
}

/**
 * Extends every placed duty, in plan order, against what is fixed by then: every
 * other typed duty (earlier ones as extended, later ones as typed), the imported
 * trips, and the driver's week. Run after all groups are placed, so a duty can
 * never grow into a window another typed duty reserved.
 */
function extendPlans(t: Tally, env: NoteRideEnv): void {
  const restMs = env.ctx.opts.minDriverRestMinutes * MINUTE;
  const granted = new Map<string, number>();
  t.plans.forEach((planned, i) => {
    const { driverId, day } = planned.group;
    const others = t.plans.filter((_, j) => j !== i);
    const into = { minStart: -Infinity, maxEnd: Infinity };
    const sameDriver = others.filter(o => o.group.driverId === driverId).map(o => ({ start: o.layout.startMs, end: o.layout.endMs }));
    const samePlate = others.filter(o => o.vehicle.plate === planned.vehicle.plate).map(o => ({ start: o.layout.startMs, end: o.layout.endMs }));
    narrow(planned.layout, samePlate, env.vehicleGapMs, into);
    narrow(planned.layout, env.realByPlate.get(env.plateKey(planned.vehicle.plate)) ?? [], env.vehicleGapMs, into);
    narrow(planned.layout, sameDriver, restMs, into);
    narrow(planned.layout, env.realByDriver?.get(driverId) ?? [], restMs, into);
    const weekKey = `${driverId}|${isoWeekStart(day)}`;
    const foreign = notesWithout(env.notes, new Set(planned.group.rides.map(r => r.noteId)));
    const next = extend(planned.layout, env.dayPlan(driverId, day), env.ctx, {
      ...into,
      budgetMinutes: MAX_WEEK_WORK_MINUTES - (t.weekMinutes.get(weekKey) ?? 0) - (granted.get(weekKey) ?? 0),
      free: (from, to) => !noteVerdict(driverId, from, to, foreign).blocking && !unavailableDuring(env.unavailability, planned.vehicle.id, from, to),
    });
    granted.set(weekKey, (granted.get(weekKey) ?? 0) + next.workMinutes - planned.layout.workMinutes);
    planned.layout = next;
  });
}

/** Where a stretch between fixed points must leave the car: at the base, at a located typed ride's pickup, or anywhere. */
type FillEnd = { endAtBase: true } | { endAt: PoolAddress } | Record<string, never>;

/**
 * Simulated neighbours between fixed points: ordinary shifts. One before a typed ride at the base anchor ends at the
 * base; one before a located typed ride ends where the car reaches its pickup in time, and one after a located typed
 * ride opens at its drop-off (28.12.2026).
 */
function fill(
  env: NoteRideEnv, vehicle: NoteVehicle, day: string, from: number, to: number, end: FillEnd,
  after: FixedRidePlaces | null, owner: { shiftId: string; driver: SimDriver },
): { rides: SimRide[]; endMs: number } {
  if (to - from < 20 * MINUTE) return { rides: [], endMs: from };
  const plan: PlannedShift = { vehicle, startMs: from, plannedEndMs: to, operatingDay: day, ...end, ...(after ? { after } : {}) };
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

function buildPart(env: PlacedEnv, planned: Planned, spec: PartSpec, driver: SimDriver, last: boolean): { rides: SimRide[]; endMs: number } {
  const { vehicle, group } = planned;
  const rides: SimRide[] = [];
  let cursor = spec.startMs;
  let endMs = spec.startMs;
  // The located typed ride the car has just left, or null: at the duty's start, and after a ride at the base anchor, it is at the base.
  let after: TypedPlaces | null = null;
  const owner = { shiftId: spec.id, driver };
  for (const typed of spec.typed) {
    const places = env.located.get(typed.id) ?? null;
    const head = fill(env, vehicle, group.day, cursor, typed.startMs, places ? { endAt: places.pickup } : { endAtBase: true }, after, owner);
    rides.push(...head.rides, typedRide(typed, spec.id, vehicle, driver, env.ctx, spec.startMs, places));
    cursor = typed.endMs;
    endMs = typed.endMs;
    after = places;
  }
  const tail = fill(env, vehicle, group.day, cursor, spec.endMs, last ? {} : { endAtBase: true }, after, owner);
  rides.push(...tail.rides);
  // A part that must end at the base and ends with a located typed ride lasts until the car is home (the layout holds that drive).
  const home = tail.rides.length === 0 && after && (!last || env.ctx.returnToBase === true) ? after.homeMs : 0;
  return { rides, endMs: Math.max(endMs + home, tail.endMs) };
}

function buildDuty(env: PlacedEnv, planned: Planned, id: string): NoteDuty {
  const { group, vehicle } = planned;
  const driver = env.drivers.find(d => d.id === group.driverId) as SimDriver;
  const { layout } = planned;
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
  const withPlaces: PlacedEnv = { ...env, located: new Map(rides.map(r => [r.id, placesOf(r, env)])) };
  const t = classify(rides, withPlaces);
  planGroups(t, withPlaces);
  extendPlans(t, withPlaces);
  const duties = t.plans.map((planned, i) => buildDuty(withPlaces, planned, `N${i + 1}`));
  const rows = [...rides].sort(compareRides).map((ride): NoteRideRow => {
    const reason = t.reasons.get(ride.id) ?? null;
    const vehicle = env.vehicles.find(v => v.id === ride.carId);
    return {
      ride, day: t.days.get(ride.id) ?? null, placed: reason === null, reason,
      driverName: env.drivers.find(d => d.id === ride.driverId)?.name ?? '', plate: vehicle?.plate ?? '',
      ...(withPlaces.located.get(ride.id) ? { located: true as const } : {}),
    };
  });
  const placed = rows.filter(r => r.placed).length;
  const located = rows.filter(r => r.located).length;
  return { duties, report: { seen: rows.length, placed, notPlaced: rows.length - placed, ...(located > 0 ? { located } : {}), rows } };
}
