import type { StructuredNote } from '../monatsplanungPhase3';
import { fareFor, orderTimes, returnDrive, runShift, travelOf, type Context, type FixedRidePlaces, type PlannedShift } from './generator';
import { pointOfAddress, type AddressPoints } from './fixedPlaces';
import type { EmbeddableTrip, EmbeddedTripRow, TripNotEmbeddedReason } from './embeddedTrips';
import {
  BREAK_MINUTES, isoWeekStart, MAX_DAY_WORK_MINUTES, MAX_PART_MINUTES, MAX_WEEK_WORK_MINUTES, type DriverDayPlan,
} from './driverMonthPlan';
import { operatingDayIn, type PeriodDay } from './period';
import { emptyDriveSeconds, pickupDriveSeconds } from './repositioning';
import { noteVerdict, stopRunInto, vehicleVerdict } from './simulationConstraints';
import { unavailableDuring, type UnavailabilityWindow } from './vehicleAvailability';
import { localHour } from './time';
import type { EmbeddedTrip, GeoPoint, PoolAddress, SimDriver, SimRide, SimShift, SimVehicle } from './types';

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
  | 'other_vehicle_same_day'
  | 'real_trip_bridge_incomplete';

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
  real_trip_bridge_incomplete: 'Vor oder nach der importierten Fahrt konnte keine vollstaendige simulierte Anschlussfahrt gebaut werden',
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
  /**
   * The real trips that may be built into a duty (28.12.2026; `selectEmbeddable`): a whole driver-day or none. They are
   * placed first, alone; a trip not placed is held by the caller's guard like any real trip.
   */
  embeddable?: readonly EmbeddableTrip[];
}

/**
 * A typed ride's located places and the two drives its duty is laid out with: from the base to its pickup
 * (with a pickup's margin) and from its drop-off home (with an empty drive's margin), each asked at the
 * ride's own hour, as the read-back asks it.
 */
export interface TypedPlaces extends FixedRidePlaces { leadMs: number; homeMs: number }

/** What a fixed ride's places are worked out from: its two address texts and its times. */
export interface PlaceQuery { fromAddress: string; toAddress: string; startMs: number; endMs: number }

export function placesOf(ride: PlaceQuery, env: { addressPoints?: AddressPoints; ctx: Context }): TypedPlaces | null {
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

/**
 * One driver-day's fixed rides. `pinned` is set once the day's real trips were placed on their own (phase A): typed rides
 * of that day then join the same duty (phase B), and the real trips are never refused again.
 */
interface Group { driverId: string; day: string; rides: NoteRide[]; pinned?: Planned }

/** A real trip as the planner sees it: a ride with the trip's own times, texts and car. */
type Fixed = NoteRide & { real?: EmbeddableTrip };
const realOf = (r: NoteRide): EmbeddableTrip | undefined => (r as Fixed).real;
const isReal = (r: NoteRide): boolean => realOf(r) !== undefined;

function realFixed(e: EmbeddableTrip): Fixed {
  const { trip } = e;
  return {
    id: trip.tripId, noteId: `real:${trip.tripId}`, driverId: trip.driverId as string, carId: e.vehicle.id,
    fromAddress: trip.pickup as string, toAddress: trip.destination as string, km: 0,
    startMs: trip.startMs as number, endMs: trip.endMs as number, real: e,
  };
}

/** A real trip is refused with the typed rides' reasons, or with the day's: another trip of its driver-day was refused. */
type FixedReason = NoteRideNotPlacedReason | 'day_refused';

const compareRides = (a: NoteRide, b: NoteRide): number => a.startMs - b.startMs || (a.id < b.id ? -1 : 1);
const dayKey = (day: string, driverId: string): string => `${day}|${driverId}`;

/** The reason one ride cannot be placed on its own, or null. Everything here reads the ride and the month, never another ride. */
function standaloneReason(
  ride: NoteRide, env: NoteRideEnv, pinnedDays: ReadonlySet<string>,
): { day: string | null; reason: NoteRideNotPlacedReason | null } {
  const real = realOf(ride);
  const day = real ? real.trip.operatingDay : operatingDayIn(ride.startMs, env.timeZone, env.operatingDayStartHour);
  if (!env.period.some(p => p.day === day)) return { day, reason: 'outside_month' };
  const vehicle = ride.carId === null ? null : env.vehicles.find(v => v.id === ride.carId);
  const refuse = (reason: NoteRideNotPlacedReason) => ({ day, reason });
  if (ride.carId === null) return refuse('note_without_vehicle');
  if (!vehicle) return refuse('vehicle_not_in_fleet');
  if (!env.drivers.some(d => d.id === ride.driverId)) return refuse('driver_not_found');
  // A typed ride joins the duty built around the day's real trips; on any other real day it is refused, as before.
  if (!real && env.realDays.get(ride.driverId)?.has(day) && !pinnedDays.has(dayKey(day, ride.driverId))) return refuse('imported_trip_on_day');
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
  reasons: Map<string, FixedReason>;
  days: Map<string, string | null>;
  plans: Planned[];
  weekMinutes: Map<string, number>;
  groups: Map<string, Group>;
}

const emptyTally = (): Tally => ({ reasons: new Map(), days: new Map(), plans: [], weekMinutes: new Map(), groups: new Map() });

/**
 * Splits the rides into placeable groups (one driver, one operating day) and the ones that cannot be placed, with the
 * reason. Real trips (`whole`) are judged by the driver-day: one refusal refuses every trip of it, and its group is gone.
 */
function classify(rides: readonly NoteRide[], env: NoteRideEnv, t: Tally, whole: boolean): void {
  const pinnedDays = new Set([...t.groups.values()].filter(g => g.pinned).map(g => dayKey(g.day, g.driverId)));
  const failed = new Map<string, FixedReason>();
  for (const ride of [...rides].sort(compareRides)) {
    const { day, reason } = standaloneReason(ride, env, pinnedDays);
    t.days.set(ride.id, day);
    const key = dayKey(day ?? '', ride.driverId);
    if (reason || day === null) { t.reasons.set(ride.id, reason ?? 'outside_month'); if (whole) failed.set(key, reason ?? 'outside_month'); continue; }
    const group = t.groups.get(key) ?? { driverId: ride.driverId, day, rides: [] };
    t.groups.set(key, group);
    const taken = [...t.groups.values()].flatMap(g => g.rides);
    if (overlapsAny(ride, taken.filter(o => o.driverId === ride.driverId || o.carId === ride.carId))) {
      t.reasons.set(ride.id, 'overlaps_typed_ride');
      if (whole) failed.set(key, 'overlaps_typed_ride');
      continue;
    }
    if (group.rides.some(o => o.carId !== ride.carId)) {
      t.reasons.set(ride.id, 'other_vehicle_same_day');
      if (whole) failed.set(key, 'other_vehicle_same_day');
      continue;
    }
    group.rides.push(ride);
  }
  for (const key of failed.keys()) refuseDay(t, key, rides);
}

/** Every real trip of one driver-day is refused: the ones with no reason of their own carry `day_refused`. */
function refuseDay(t: Tally, key: string, rides: readonly NoteRide[]): void {
  t.groups.delete(key);
  for (const r of rides) {
    if (dayKey(t.days.get(r.id) ?? '', r.driverId) === key && !t.reasons.has(r.id)) t.reasons.set(r.id, 'day_refused');
  }
}

/** The constants a layout is worked out with, the same for every group of a run. */
interface Kit {
  lead: number;
  drives: (r: NoteRide) => RideDrives | null;
  returnHome: boolean;
  restMs: number;
}

const kitOf = (env: PlacedEnv): Kit => ({
  lead: pickupDriveSeconds(0, env.ctx.opts) * 1000,
  drives: r => env.located.get(r.id) ?? null,
  returnHome: env.ctx.returnToBase === true,
  restMs: env.ctx.opts.minDriverRestMinutes * MINUTE,
});

type Attempt =
  | { ok: true; planned: Planned }
  /** `refused` are the rides the reason belongs to; empty when every refusal was already recorded one by one. */
  | { ok: false; reason: NoteRideNotPlacedReason; refused: readonly NoteRide[] };

const sortedRides = (list: readonly NoteRide[]): NoteRide[] => [...list].sort(compareRides);

/** The driver's other duties and (for a group holding real trips) the real trips left on the host must lie a rest away. */
function restClash(layout: Layout, group: Group, others: readonly Planned[], env: NoteRideEnv, restMs: number): boolean {
  const near = (b: Busy): boolean => layout.startMs < b.end + restMs && b.start < layout.endMs + restMs;
  if (others.some(p => p.group.driverId === group.driverId && near({ start: p.layout.startMs, end: p.layout.endMs }))) return true;
  return group.rides.some(isReal) && (env.realByDriver?.get(group.driverId) ?? []).some(near);
}

/** The duty cannot take the car: a real trip holds it, or another duty of the run has it, each with the vehicle gap. */
function vehicleClash(layout: Layout, vehicle: NoteVehicle, others: readonly Planned[], env: NoteRideEnv): NoteRideNotPlacedReason | null {
  const imports = env.realByPlate.get(env.plateKey(vehicle.plate)) ?? [];
  const reserved = others.filter(p => p.vehicle.plate === vehicle.plate).map(p => ({ start: p.layout.startMs, end: p.layout.endMs }));
  const busy = [...imports, ...reserved].some(b => layout.startMs < b.end + env.vehicleGapMs && layout.endMs > b.start - env.vehicleGapMs);
  if (!busy) return null;
  return imports.some(b => layout.startMs < b.end && layout.endMs > b.start) ? 'vehicle_busy' : 'overlaps_typed_ride';
}

/**
 * One group as a duty: the rides that fit under the caps (a typed ride that does not is refused with its reason; a real
 * trip that does not refuses the whole day, `whole`), then the rest and the vehicle. A pinned group starts from its real
 * trips, which are never refused here: when the typed rides do not fit the duty stays as it was.
 */
function tryGroup(group: Group, env: PlacedEnv, t: Tally, kit: Kit, whole: boolean): Attempt {
  const foreign = notesWithout(env.notes, new Set(group.rides.map(r => r.noteId)));
  const weekKey = `${group.driverId}|${isoWeekStart(group.day)}`;
  const others = t.plans.filter(p => p !== group.pinned);
  const weekBase = others.filter(p => `${p.group.driverId}|${isoWeekStart(p.group.day)}` === weekKey).reduce((n, p) => n + p.layout.workMinutes, 0);
  const accepted: NoteRide[] = whole ? [] : group.rides.filter(isReal);
  for (const ride of group.rides.filter(r => whole || !isReal(r))) {
    const trial = layoutDuty(sortedRides([...accepted, ride]), kit.lead, kit.drives, kit.returnHome);
    const reason: NoteRideNotPlacedReason | null = !trial.ok ? trial.reason
      // The whole duty, gaps between the rides included, must stay clear of every OTHER blocking note.
      : noteVerdict(group.driverId, trial.layout.startMs, trial.layout.endMs, foreign).blocking ? 'blocked_by_other_note'
        : weekBase + trial.layout.workMinutes > MAX_WEEK_WORK_MINUTES ? 'week_cap_exceeded' : null;
    if (reason && whole) return { ok: false, reason, refused: group.rides };
    if (reason) { t.reasons.set(ride.id, reason); continue; }
    accepted.push(ride);
  }
  if (accepted.length === 0) return { ok: false, reason: 'break_impossible', refused: [] };
  const sorted = sortedRides(accepted);
  const layout = (layoutDuty(sorted, kit.lead, kit.drives, kit.returnHome) as { ok: true; layout: Layout }).layout;
  const vehicle = env.vehicles.find(v => v.id === sorted[0].carId) as NoteVehicle;
  const planned: Planned = { group: { ...group, rides: sorted }, layout, vehicle };
  // The rest is measured duty end to duty start, so a typed duty after another is refused here, never let through.
  if (restClash(layout, group, others, env, kit.restMs)) return { ok: false, reason: 'rest_below_minimum', refused: sorted };
  const clash = vehicleClash(layout, vehicle, others, env);
  return clash ? { ok: false, reason: clash, refused: sorted } : { ok: true, planned };
}

const byDayAndDriver = (a: Group, b: Group): number =>
  (a.day < b.day ? -1 : a.day > b.day ? 1 : a.driverId < b.driverId ? -1 : a.driverId > b.driverId ? 1 : 0);

/**
 * The placement plan: per group, the rides that fit one duty under the caps, the layout and the reserved vehicle window.
 * Groups are taken in day and driver order, so the plan never depends on the order the rides were read in. `real` is
 * phase A (real trips alone, a refused day leaves the plan), the other phase B (typed rides, joining a pinned group).
 */
function planGroups(t: Tally, env: PlacedEnv, phase: 'real' | 'typed'): void {
  const kit = kitOf(env);
  const whole = phase === 'real';
  for (const group of [...t.groups.values()].sort(byDayAndDriver)) {
    if (!whole && group.pinned && group.rides.every(isReal)) continue;
    const attempt = tryGroup(group, env, t, kit, whole);
    if (!attempt.ok) {
      for (const r of attempt.refused) if (whole || !isReal(r)) t.reasons.set(r.id, attempt.reason);
      if (whole) t.groups.delete(dayKey(group.day, group.driverId));
      continue;
    }
    if (group.pinned) t.plans[t.plans.indexOf(group.pinned)] = attempt.planned;
    else t.plans.push(attempt.planned);
    if (whole) group.pinned = attempt.planned;
  }
}

/** Minutes each driver-week holds in the placed duties: what an extension's budget is counted from. */
function tallyWeeks(t: Tally): void {
  t.weekMinutes = new Map();
  for (const p of t.plans) {
    const key = `${p.group.driverId}|${isoWeekStart(p.group.day)}`;
    t.weekMinutes.set(key, (t.weekMinutes.get(key) ?? 0) + p.layout.workMinutes);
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
    ...orderTimes(ctx, transmitMs, ride.startMs, position, places ? places.pickup : position),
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
type FillEnd = { endAtBase: true } | { endAt: PoolAddress; finalDropoffRequired?: boolean } | Record<string, never>;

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
  const plan: PlannedShift = {
    vehicle, startMs: from, plannedEndMs: to, operatingDay: day, ...end,
    // Keep the final passenger destination aligned with the next fixed pickup when that route fits.
    ...('endAt' in end ? {
      finalDropoff: end.endAt,
      ...(end.finalDropoffRequired ? { finalDropoffRequired: true } : {}),
    } : {}),
    ...(after ? { after } : {}),
  };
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

interface BuiltPart { rides: SimRide[]; endMs: number; embedded: EmbeddedTrip[] }
interface BuiltDuty extends NoteDuty { bridgeIncompleteTripIds: string[] }

/** The route kilometres of an embedded trip: pickup to drop-off at the trip's hour, two decimals as a generated ride's km are; null without a route. */
function routeKmOf(places: TypedPlaces, ctx: Context): number | null {
  const leg = travelOf(ctx).drive(places.pickup, places.dropoff, localHour(places.startMs));
  return leg ? Math.round(leg.km * 100) / 100 : null;
}

function embeddedTripOf(e: EmbeddableTrip, ctx: Context): EmbeddedTrip {
  const { places } = e;
  return { tripId: e.trip.tripId, pickup: places.pickup, dropoff: places.dropoff, startMs: places.startMs, endMs: places.endMs, routeKm: routeKmOf(places, ctx) };
}

function buildPart(env: PlacedEnv, planned: Planned, spec: PartSpec, driver: SimDriver, last: boolean): BuiltPart {
  const { vehicle, group } = planned;
  const rides: SimRide[] = [];
  const embedded: EmbeddedTrip[] = [];
  let cursor = spec.startMs;
  let endMs = spec.startMs;
  // The located fixed ride the car has just left, or null: at the duty's start, and after a ride at the base anchor, it is at the base.
  let after: TypedPlaces | null = null;
  const owner = { shiftId: spec.id, driver };
  for (const typed of spec.typed) {
    const places = env.located.get(typed.id) ?? null;
    const real = realOf(typed);
    const head = fill(env, vehicle, group.day, cursor, typed.startMs, places
      ? { endAt: places.pickup, ...(real ? { finalDropoffRequired: true } : {}) }
      : { endAtBase: true }, after, owner);
    rides.push(...head.rides);
    // A real trip makes no ride of the month: the shift carries it, and the rides before and after are driven around it.
    if (real) embedded.push(embeddedTripOf(real, env.ctx));
    else rides.push(typedRide(typed, spec.id, vehicle, driver, env.ctx, spec.startMs, places));
    cursor = typed.endMs;
    endMs = typed.endMs;
    after = places;
  }
  const tail = fill(env, vehicle, group.day, cursor, spec.endMs, last ? {} : { endAtBase: true }, after, owner);
  rides.push(...tail.rides);
  // A part that must end at the base and ends with a located fixed ride lasts until the car is home (the layout holds that drive).
  const home = tail.rides.length === 0 && after && (!last || env.ctx.returnToBase === true) ? after.homeMs : 0;
  return { rides, endMs: Math.max(endMs + home, tail.endMs), embedded };
}

function samePoint(a: GeoPoint | null | undefined, b: GeoPoint): boolean {
  return a?.lat === b.lat && a.lon === b.lon;
}

function bridgeIsComplete(trip: EmbeddedTrip, rides: readonly SimRide[], base: GeoPoint): boolean {
  const beforeRides = rides
    .filter(r => !r.note && r.status === 'completed' && r.endMs !== null && r.endMs <= trip.startMs)
    .sort((a, b) => a.startMs! - b.startMs!);
  const firstBefore = beforeRides[0];
  const before = beforeRides[beforeRides.length - 1];
  const after = rides
    .filter(r => !r.note && r.status === 'completed' && r.startMs !== null && r.startMs >= trip.endMs)
    .sort((a, b) => a.startMs! - b.startMs!)[0];
  return samePoint(firstBefore?.vehiclePosition, base)
    && samePoint(before?.dropoff, trip.pickup)
    && samePoint(after?.pickup, trip.dropoff);
}

function buildDuty(env: PlacedEnv, planned: Planned, id: string): BuiltDuty {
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
      ...(built.embedded.length > 0 ? { embedded: built.embedded } : {}),
    });
  });
  const embedded = shifts.flatMap(shift => shift.embedded ?? []);
  return {
    day: group.day, driverId: group.driverId, vehicle, shifts, rides, startMs: layout.startMs, endMs: layout.endMs,
    bridgeIncompleteTripIds: embedded.filter(trip => !bridgeIsComplete(trip, rides, env.ctx.base)).map(trip => trip.tripId),
  };
}

/** The real-trip windows with the refused trips added: a duty never grows into, or stands on, a trip the guard keeps. */
function withHeld(env: NoteRideEnv, refused: readonly EmbeddableTrip[]): NoteRideEnv {
  if (refused.length === 0) return env;
  const byPlate = new Map(env.realByPlate);
  const byDriver = new Map(env.realByDriver ?? []);
  for (const { trip, vehicle } of refused) {
    const held = { start: trip.startMs as number, end: trip.endMs as number };
    byPlate.set(env.plateKey(vehicle.plate), [...(byPlate.get(env.plateKey(vehicle.plate)) ?? []), held]);
    byDriver.set(trip.driverId as string, [...(byDriver.get(trip.driverId as string) ?? []), held]);
  }
  return { ...env, realByPlate: byPlate, realByDriver: byDriver };
}

/**
 * Phase A: the real trips on their own, a whole driver-day or nothing. A trip refused here is held by the guard like any
 * other real trip, so the run is repeated with its window held until no placed duty stands on a refused trip.
 */
function placeRealTrips(embeddable: readonly EmbeddableTrip[], env: PlacedEnv): { t: Tally; refused: Map<string, FixedReason> } {
  const refused = new Map<string, FixedReason>();
  for (;;) {
    const live = embeddable.filter(e => !refused.has(e.trip.tripId));
    const held = withHeld(env, embeddable.filter(e => refused.has(e.trip.tripId))) as PlacedEnv;
    const t = emptyTally();
    classify(live.map(realFixed), held, t, true);
    planGroups(t, held, 'real');
    const fresh = live.filter(e => !t.plans.some(p => p.group.rides.some(r => r.id === e.trip.tripId)));
    for (const e of fresh) refused.set(e.trip.tripId, t.reasons.get(e.trip.tripId) ?? 'day_refused');
    const clash = fresh.some(e => t.plans.some(p => standsOn(p, e, env)));
    if (!clash) return { t, refused };
  }
}

/** A placed duty stands on a refused real trip: on its car (with the vehicle gap) or within its driver's rest. */
function standsOn(p: Planned, e: EmbeddableTrip, env: NoteRideEnv): boolean {
  const rest = env.ctx.opts.minDriverRestMinutes * MINUTE;
  const { trip } = e;
  const start = trip.startMs as number;
  const end = trip.endMs as number;
  const car = env.plateKey(p.vehicle.plate) === env.plateKey(e.vehicle.plate)
    && p.layout.startMs < end + env.vehicleGapMs && p.layout.endMs > start - env.vehicleGapMs;
  return car || (p.group.driverId === trip.driverId && p.layout.startMs < end + rest && p.layout.endMs > start - rest);
}

/** What became of every real trip offered: `null` when it stands in a duty, else why not. */
export type EmbedVerdicts = Map<string, TripNotEmbeddedReason | null>;

export interface NoteRidesPlan {
  duties: NoteDuty[];
  report: NoteRidesReport;
  /** One entry per real trip offered (`env.embeddable`); empty when none was. */
  verdicts: EmbedVerdicts;
  /** The refused real trips' rows are the caller's (`embeddedReport`); this is the placed and refused trips in one list. */
  rows: EmbeddedTripRow[];
}

/**
 * Every typed ride of the month, and every real trip offered for embedding: placed duties, and a row per ride that says
 * whether it was placed and, when not, why. Nothing here draws from the base random stream, and a month with neither
 * returns at once. Real trips are placed first, alone (phase A); typed rides then join their day's duty or form their own.
 */
export function planNoteRides(rides: readonly NoteRide[], env: NoteRideEnv): NoteRidesPlan {
  const offered = env.embeddable ?? [];
  if (rides.length === 0 && offered.length === 0) return { duties: [], report: noNoteRides(), verdicts: new Map(), rows: [] };
  const located = new Map<string, TypedPlaces | null>([
    ...rides.map(r => [r.id, placesOf(r, env)] as const), ...offered.map(e => [e.trip.tripId, e.places] as const),
  ]);
  const base: PlacedEnv = { ...env, located };
  const { t, refused } = placeRealTrips(offered, base);
  const withPlaces = withHeld(base, offered.filter(e => refused.has(e.trip.tripId))) as PlacedEnv;
  classify(rides, withPlaces, t, false);
  planGroups(t, withPlaces, 'typed');
  t.plans.sort((a, b) => byDayAndDriver(a.group, b.group));
  tallyWeeks(t);
  extendPlans(t, withPlaces);
  const builtDuties = t.plans.map((planned, i) => {
    const hasRealTrip = planned.group.rides.some(isReal);
    const addressUse = hasRealTrip ? env.ctx.addressUse : undefined;
    const usedLabels = addressUse ? new Set(addressUse.labels) : null;
    const pendingLabels = addressUse ? new Set(addressUse.pending) : null;
    const exhaustedBefore = addressUse?.exhausted;
    const tryExhaustedBefore = addressUse?.tryExhausted;
    const pickupUsage = hasRealTrip && env.ctx.pickupUsage ? new Map(env.ctx.pickupUsage) : null;
    const duty = buildDuty(withPlaces, planned, `N${i + 1}`);
    if (duty.bridgeIncompleteTripIds.length > 0) {
      if (addressUse && usedLabels && pendingLabels) {
        addressUse.labels.clear();
        usedLabels.forEach(label => addressUse.labels.add(label));
        addressUse.pending.clear();
        pendingLabels.forEach(label => addressUse.pending.add(label));
        addressUse.exhausted = exhaustedBefore ?? false;
        addressUse.tryExhausted = tryExhaustedBefore ?? false;
      }
      const currentPickupUsage = env.ctx.pickupUsage;
      if (pickupUsage && currentPickupUsage) {
        currentPickupUsage.clear();
        pickupUsage.forEach((count, label) => currentPickupUsage.set(label, count));
      }
    }
    return duty;
  });
  const incompleteDays = new Set(builtDuties
    .filter(duty => duty.bridgeIncompleteTripIds.length > 0)
    .map(duty => dayKey(duty.day, duty.driverId)));
  if (incompleteDays.size > 0) {
    for (const planned of t.plans) {
      if (!incompleteDays.has(dayKey(planned.group.day, planned.group.driverId))) continue;
      for (const ride of planned.group.rides) {
        t.reasons.set(ride.id, realOf(ride) ? 'real_trip_bridge_incomplete' : 'imported_trip_on_day');
      }
    }
  }
  const duties = builtDuties.filter(duty => !incompleteDays.has(dayKey(duty.day, duty.driverId)));
  const rows = [...rides].sort(compareRides).map((ride): NoteRideRow => {
    const reason = (t.reasons.get(ride.id) ?? null) as NoteRideNotPlacedReason | null;
    const vehicle = env.vehicles.find(v => v.id === ride.carId);
    return {
      ride, day: t.days.get(ride.id) ?? null, placed: reason === null, reason,
      driverName: env.drivers.find(d => d.id === ride.driverId)?.name ?? '', plate: vehicle?.plate ?? '',
      ...(withPlaces.located.get(ride.id) ? { located: true as const } : {}),
    };
  });
  const placed = rows.filter(r => r.placed).length;
  const nLocated = rows.filter(r => r.located).length;
  const report: NoteRidesReport = rides.length === 0 ? noNoteRides()
    : { seen: rows.length, placed, notPlaced: rows.length - placed, ...(nLocated > 0 ? { located: nLocated } : {}), rows };
  return { duties, report, ...embedOutcome(offered, duties, t, env) };
}

function embedOutcome(offered: readonly EmbeddableTrip[], duties: readonly NoteDuty[], t: Tally, env: NoteRideEnv): { verdicts: EmbedVerdicts; rows: EmbeddedTripRow[] } {
  const verdicts: EmbedVerdicts = new Map();
  const rows: EmbeddedTripRow[] = [];
  for (const { trip, vehicle } of offered) {
    const inDuty = duties.some(duty => duty.shifts.some(shift => shift.embedded?.some(e => e.tripId === trip.tripId)));
    const reason = inDuty ? null : (t.reasons.get(trip.tripId) ?? 'day_refused') as TripNotEmbeddedReason;
    verdicts.set(trip.tripId, reason);
    rows.push({
      tripId: trip.tripId, driverId: trip.driverId as string, driverName: env.drivers.find(d => d.id === trip.driverId)?.name ?? '',
      plate: vehicle.plate, day: trip.operatingDay, startMs: trip.startMs as number, endMs: trip.endMs as number, placed: inDuty, reason,
    });
  }
  return { verdicts, rows };
}
