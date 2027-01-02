import type { Rng } from './rng';
import { haversineKm, PICKUP_HANDLING_SECONDS, interpolate } from './geo';
import { byDistance } from './nearestFirst';
import { isUniqueWallTime, localHour } from './time';
import { emptyDriveSeconds, isPreferredLeg, pickupDriveSeconds, type MarginOptions } from './repositioning';
import { ESTIMATE_TRAVEL_MODEL, pointKey, type TravelLeg, type TravelModel } from './travelModel';
import { STANDARD_FARE_TARIFF, type FareTariff } from './fareTariff';
import { isAnchoredNoteRide } from './fixedPlaces';
import { isNoteRide, type GeneratedMonth, type GeneratorOptions, type EmbeddedTrip, type GeoPoint, type PoolAddress, type SimDriver, type SimRide, type SimShift, type SimVehicle } from './types';

/**
 * The time between two rides of one vehicle, and why it is never a row.
 *
 * A ride row is not the whole journey. Per ride the car does three things:
 *
 *   A  where it stood when the order arrived (column "Standort des Fahrzeugs
 *      bei Auftragsuebermittlung")
 *      |  the approach to the pickup: NOT a row, NOT billed, NOT in Kilometer
 *   B  Abholort, the passenger gets in
 *      |  the ride: this is Kilometer and Fahrpreis
 *   C  Zielort
 *
 * The rule that keeps the file physically possible is a constraint on TIME:
 *
 *   gap between two rides >= travel( previous Zielort -> new Standort -> new Abholort )
 *
 * Two legs. The first version honoured at most one and put the Standort on
 * the way, so 49 % of a month's transitions implied more than 120 km/h against
 * 6 % in a real export. The gap now also holds the wait for the order, which a
 * real car spends parked or cruising: the real median gap is 12.6 minutes, the
 * generator's used to be 2. An order that reaches the car while it still
 * carries the previous passenger (a third of the real ones, lawful under
 * Paragraph 49 Abs. 4 PBefG) has its Standort on that ride's route, and then
 * only the drive from the Zielort to the Abholort remains.
 *
 * The approach is deliberately NOT stored as a ride row. A row would put a
 * journey that carried no passenger into the Fahrtenbuch, whose 18 columns
 * describe passenger rides, and it would enter the counts without a fare and
 * break the cent-exact match of the fares to umsatz, bargeld and trinkgeld.
 * The approach's distance shows up only as the gap, exactly as in the real
 * file. Do not "fix" a short gap by adding rows.
 *
 * Not zero impossible transitions either: the real export has 6 % over
 * 120 km/h (its maximum is 31021 km/h, real files contain nonsense), and a
 * generator without any would be a tell. The spread of the waits aims at that
 * rate, no lower; `approachLeg.test.ts` measures it.
 */
export const DEFAULT_OPTIONS: GeneratorOptions = {
  minShiftMinutes: 270,
  maxShiftMinutes: 360,
  minVehicleGapMinutes: 60,
  minDriverRestMinutes: 11 * 60,
  cancellationShare: 0.02,
  tipShare: 0.12,
  appPaymentShare: 0.69,
  prebookedShare: 0.03,
  repositioningMarginSeconds: 60,
  repositioningMarginPercent: 15,
};

/** The hard limits, restated for the validator: a shift is 4 to 6 hours, at most 3 per vehicle and day. */
export const SHIFT_LIMITS = { minMinutes: 240, maxMinutes: 360, maxPerVehicleDay: 3 } as const;

const MIN_RIDE_BUDGET_SECONDS = 8 * 60;
const CANCELLATION_FEES = [6, 7.2, 7.5] as const;
const TIP_AMOUNTS = [1, 1.5, 2, 3, 5] as const;

export interface PlannedShift {
  vehicle: SimVehicle;
  startMs: number;
  plannedEndMs: number;
  operatingDay: string;
  /**
   * The car must be back at the base by the planned end whatever the company's
   * `returnToBase` setting says (Round 8: part 1 of a two-part duty, whose
   * statutory break is taken at the Betriebssitz). Absent: today's behaviour.
   */
  endAtBase?: boolean;
  /**
   * The car must be at this point by the planned end: the pickup of a fixed ride (a ride typed on a note, or a
   * real trip) that follows this stretch of the duty (28.12.2026). The last drop-off is then one from which the
   * drive there, with a pickup's margin, ends by the planned end. Wins over `endAtBase`. Absent: today's behaviour.
   */
  endAt?: PoolAddress;
  /** Prefer the last generated passenger ride to end at this fixed pickup. */
  finalDropoff?: PoolAddress;
  /** Do not use another passenger destination when this required pickup cannot be reached. */
  finalDropoffRequired?: boolean;
  /**
   * The fixed ride the car leaves when this stretch opens (28.12.2026): the first order reaches the car on its
   * route or after it, and the first drive starts at its drop-off, never at the base. Absent: the car opens at
   * the base, as before.
   */
  after?: FixedRidePlaces;
  /**
   * Instants a driver's note names inside this shift, ascending (owner,
   * 18.12.2026). The shift is steered so a completed ride runs at each: the
   * wait before the next order is shortened, never lengthened, so the ride
   * starts a little before the instant, and a ride that would end just short
   * of it is not chosen. Absent or empty: the shift is drawn exactly as before.
   */
  rideAtMs?: readonly number[];
  /** Exact positions for anchored rides, keyed by the note instant they cover. */
  rideLocations?: readonly { at: number; location: GeoPoint }[];
  /**
   * Times inside this shift in which no ride and no empty drive runs (a must-include
   * breakdown, control or accident note, owner 26.12.2026). The shift is worked in
   * segments around them: the ride before a stop ends by its start, and after it the car
   * stands where it stood and the next order is transmitted after its end. Absent or
   * empty: one segment and the draws of a shift without stops.
   */
  stops?: readonly { startMs: number; endMs: number }[];
  /** Set by `runShift` on a segment after a stop: the duty's own start, whose hour the first drive from the base is asked at. */
  dutyStartMs?: number;
}

/** A fixed ride as the generator sees it: where it starts and ends, and when. */
export interface FixedRidePlaces { pickup: PoolAddress; dropoff: PoolAddress; startMs: number; endMs: number }

/**
 * Where the car must be by the planned end, and whether it arrives there for a pickup: a fixed ride's pickup,
 * the base (the company's rule, or the part's own), or nowhere (null).
 */
function endPoint(ctx: Context, plan: PlannedShift): { point: GeoPoint; pickup: boolean } | null {
  if (plan.endAt) return { point: plan.endAt, pickup: true };
  return ctx.returnToBase === true || plan.endAtBase === true ? { point: ctx.base, pickup: false } : null;
}

export interface Context {
  rng: Rng;
  opts: GeneratorOptions;
  base: GeoPoint;
  pool: readonly PoolAddress[];
  usedTransmits: Set<number>;
  /**
   * Where every drive time comes from (`travelModel.ts`). Absent means the
   * labelled estimate, which is today's model unchanged. With a measured
   * model the pool must be the routed points, and a pair without a route is
   * never used.
   */
  travel?: TravelModel;
  /**
   * The company requires the car back at the base when a shift ends (round 8,
   * decision D8: a company setting, off unless the company turns it on). The
   * last drop-off is then one from which the drive home, with its margin, ends
   * by the shift's planned end, and the shift ends on arrival. Absent or false:
   * the shift ends with its last ride, as before. The weeks generator never sets it.
   */
  returnToBase?: boolean;
  /**
   * The longest wait for the next order after a ride, in seconds. Absent: 100
   * minutes, the weeks generator's tail, unchanged. The calendar month sets 30
   * (owner, 27.11.2026: the shifts are blocks, the next order comes soon). The
   * draw consumes the same randomness either way; only its ceiling moves.
   */
  maxWaitSeconds?: number;
  /**
   * The fare tariff (`fareTariff.ts`). Absent: `STANDARD_FARE_TARIFF`, today's
   * constants unchanged. The calendar month sets the tariff measured from the
   * company's real trips, or the standard one with the reason it fell back.
   * Only the four numbers move; the noise draw is the same one per fare either
   * way, so a ride's times, places and kilometres never depend on the tariff.
   * The weeks generator never sets it.
   */
  fareTariff?: FareTariff;
  /**
   * Spreads pickups over the real near addresses instead of letting the random
   * draw pile them onto a handful (owner, 12.12.2026: "توزيع العناوين أعدل" —
   * every shift's first ride starts at the base, so `choosePickup(base)` drew
   * from the same ~8 preferred-window addresses and the Fahrtenbuch report read
   * the same Abholort over and over). When present, `choosePickup` searches a
   * wider ring of real addresses (`SPREAD_SEARCH`) and picks the least-used of
   * the legitimate candidates, breaking a tie with the same single `rng` draw —
   * so no point is moved, no drive is invented, the 2–5-minute repositioning
   * preference still bounds every chosen leg, and the `rng` stream advances
   * exactly as before (the shift structure is unchanged; only which real
   * address is picked, and so its kilometres and fare, move). The calendar
   * month sets an empty map; the weeks generator never sets it, so its output
   * and every golden over it stay byte-identical.
   */
  pickupUsage?: Map<string, number>;
  /**
   * Without replacement (owner, 14.12.2026: "no address may repeat in the
   * Fahrtenbuch"). When present, no address label is used twice in the month,
   * whatever its role: Abholort, Zielort, the address of a cancelled order, or
   * the stop a car waits at. Every draw takes an unused candidate and widens
   * its search until it finds one; when none is left the month is refused
   * (`exhausted`), never completed with a repeat. The calendar month sets it
   * together with `pickupUsage`; the weeks generator never does, so its draws
   * and every golden over it are untouched.
   */
  addressUse?: AddressUse;
  /**
   * Stretches the median of the wait for the next order (owner, 13.12.2026:
   * the calendar month's fares are the gross the customer paid, reached with
   * fewer and dearer rides). The draw is the same `logNormal` call on the same
   * stream, only its median is multiplied, and the ceiling (`maxWaitSeconds`)
   * stays where it is, so a duty keeps its hours and holds fewer rides. The
   * share of orders reaching the car during a ride thins with it
   * (`duringRideShare`). Absent or 1: the draws are today's, byte for byte. The
   * weeks generator never sets it.
   */
  waitMedianScale?: number;
}

export const travelOf = (ctx: Context): TravelModel => ctx.travel ?? ESTIMATE_TRAVEL_MODEL;

/** An empty drive with the customer found at the end: the one definition of "time to the pickup". */
export function approachSeconds(leg: TravelLeg): number {
  return leg.seconds + PICKUP_HANDLING_SECONDS;
}

export interface ShiftOwner { shiftId: string; vehicle: SimVehicle; driver: SimDriver }

/** Why the ride loop of a shift stopped: the window ran out, or a choice found nothing. */
export type ShiftEnd = 'no_approach' | 'no_budget' | 'no_dropoff';

export interface ShiftRun {
  rides: SimRide[];
  endMs: number;
  /** What the last try found when the shift stopped. */
  endedBy: ShiftEnd;
  /** Every try of a step that found nothing, by what it found: the shift's own rejection log. */
  refusedSteps: Partial<Record<ShiftEnd, number>>;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * The drive from `from` back to the base, asked at the hour of `atMs`: the one
 * definition the generator, the validator and the `to_base` record share. A
 * drop-off at the base itself is a drive of nothing. Null when the model has
 * no route, which is never read as zero.
 */
export function returnDrive(travel: TravelModel, base: GeoPoint, from: GeoPoint, atMs: number): TravelLeg | null {
  if (pointKey(from) === pointKey(base)) return { seconds: 0, km: 0 };
  return travel.drive(from, base, localHour(atMs));
}

/**
 * The month's used labels. `pending` holds what the shift being run has taken
 * and joins `labels` only when the shift is kept, so a shift that is thrown
 * away and drawn again does not use up the pool.
 */
export interface AddressUse {
  labels: Set<string>;
  pending: Set<string>;
  /** Set when a shift was cut short because every address it could still use was taken. */
  exhausted: boolean;
  /** Whether the draw just made found nothing for that reason; read by the shift loop, reset each try. */
  tryExhausted: boolean;
}

export const newAddressUse = (): AddressUse => ({ labels: new Set(), pending: new Set(), exhausted: false, tryExhausted: false });

const addressTaken = (use: AddressUse, label: string, avoid: readonly (string | undefined)[] = []): boolean =>
  use.labels.has(label) || use.pending.has(label) || avoid.includes(label);

/**
 * True when a ride ending at `dropoff` leaves the drive to `target` and its margin room before `dueMs`: the drive
 * home, or (`pickup`) the drive to a fixed ride's pickup, whose margin holds the hand-over too.
 */
function homeInTime(ctx: Context, startMs: number, dueMs: number, target: { point: GeoPoint; pickup: boolean }): (dropoff: PoolAddress, leg: TravelLeg) => boolean {
  return (dropoff, leg) => {
    const endMs = startMs + leg.seconds * 1000;
    const home = returnDrive(travelOf(ctx), target.point, dropoff, endMs);
    if (home === null) return false;
    const needed = target.pickup ? pickupDriveSeconds(home.seconds, ctx.opts) : emptyDriveSeconds(home.seconds, ctx.opts);
    return endMs + needed * 1000 <= dueMs;
  };
}

/** The `count` nearest addresses, nearest first (`byDistance`: the order of a stable sort by distance). */
function nearest(pool: readonly PoolAddress[], to: GeoPoint, count: number): PoolAddress[] {
  const out: PoolAddress[] = [];
  if (count <= 0) return out;
  for (const a of byDistance(pool, to)) {
    out.push(a);
    if (out.length >= count) break;
  }
  return out;
}

/** The `count` nearest addresses nobody has used (the search widens as far as it must), with some further labels kept out. */
function nearestFree(ctx: Context, to: GeoPoint, count: number, avoid: readonly (string | undefined)[] = []): PoolAddress[] {
  const use = ctx.addressUse!;
  const out: PoolAddress[] = [];
  for (const a of byDistance(ctx.pool, to)) {
    if (addressTaken(use, a.label, avoid)) continue;
    out.push(a);
    if (out.length >= count) break;
  }
  return out;
}

/** How far afield a pickup is looked for: the nearest few, and a wider ring for the preferred window. */
const NEAR_PICKUPS = 8;
const PREFERRED_SEARCH = 16;
/**
 * The wider ring `choosePickup` searches only when `ctx.pickupUsage` is set (the
 * calendar month). It enlarges the set of real addresses the 2–5-minute window
 * can draw from — the window still bounds every chosen leg, so a pickup is no
 * further from `from` than before; there are simply more legitimate near
 * addresses to rotate through, which is what spreads the repeated base pickups.
 */
const SPREAD_SEARCH = 48;

type PickupCandidate = { pickup: PoolAddress; leg: TravelLeg };

/**
 * The least-used of the legitimate candidates, tie-broken by the same single
 * `rng` draw `choosePickup` would otherwise make — so the `rng` stream advances
 * identically whether or not spreading is on. Usage is counted per address
 * label (the pool is deduped by label).
 */
function leastUsedCandidate(ctx: Context, candidates: readonly PickupCandidate[]): PickupCandidate {
  const usage = ctx.pickupUsage!;
  const counts = candidates.map(c => usage.get(c.pickup.label) ?? 0);
  const min = Math.min(...counts);
  const leastUsed = candidates.filter((_, i) => counts[i] === min);
  const chosen = ctx.rng.pick(leastUsed);
  usage.set(chosen.pickup.label, min + 1);
  return chosen;
}

/**
 * The candidates the spread may draw from, with one address kept out. The
 * least-used heuristic counts only pickups, so an address that has just been a
 * drop-off has a low pickup count and wins easily; when the car repositions
 * after a ride and then takes an order, that drop-off sits in the ring around
 * the new stand and is picked as the next Abholort — the car picks its
 * passenger up exactly where it set the last one down (`routeCheck`'s
 * `sameAddress`, a zero-length leg). `approachAfterRide` passes the previous
 * drop-off's label here so the spread never manufactures that pair; if removing
 * it empties the set, the candidates are kept unchanged.
 */
function avoidCandidates(candidates: readonly PickupCandidate[], avoidLabel?: string): readonly PickupCandidate[] {
  if (avoidLabel === undefined) return candidates;
  const kept = candidates.filter(c => c.pickup.label !== avoidLabel);
  return kept.length > 0 ? kept : candidates;
}

/**
 * A pickup near `from` that the model can drive to, with the drive. Null when
 * none of the near addresses has a route: the caller then draws again or ends
 * the shift rather than invent a drive.
 *
 * Round 6 asks for repositioning legs of two to five minutes where the pool
 * allows them. That is a preference over real candidates: among the nearest
 * with a route, those whose drive falls inside the window are drawn from; when
 * none does, the nearest eight are, as before. No point is moved and no drive
 * is shortened to land in the window.
 *
 * With `ctx.pickupUsage` set (the calendar month) the ring is widened to
 * `SPREAD_SEARCH` and the pick is the least-used of the candidates rather than a
 * free random draw, so the real near addresses are used evenly instead of a
 * handful repeating — the window still bounds the chosen leg, so no pickup is
 * further afield than before, and the single `rng` draw is kept for the
 * tie-break so nothing downstream shifts. Without it, the weeks generator's
 * behaviour is unchanged to the draw.
 */
/**
 * The unused near addresses with a route, nearest first, up to `SPREAD_SEARCH`.
 * A used address is skipped however near it is, so the ring reaches as far as it
 * must; it is empty, and the try flagged, only when a used address could have
 * been driven to and no unused one can.
 */
function freePickupRing(ctx: Context, from: GeoPoint, hour: number, avoid: readonly (string | undefined)[]): PickupCandidate[] {
  const use = ctx.addressUse!;
  const travel = travelOf(ctx);
  const ring: PickupCandidate[] = [];
  let takenWithRoute = false;
  for (const pickup of byDistance(ctx.pool, from)) {
    const taken = addressTaken(use, pickup.label, avoid);
    if (taken && takenWithRoute) continue;
    const leg = travel.drive(from, pickup, hour);
    if (!leg) continue;
    if (taken) { takenWithRoute = true; continue; }
    ring.push({ pickup, leg });
    if (ring.length >= SPREAD_SEARCH) break;
  }
  if (ring.length === 0 && takenWithRoute) use.tryExhausted = true;
  return ring;
}

function choosePickup(ctx: Context, from: GeoPoint, hour: number, avoidLabel?: string, alsoAvoid?: string): PickupCandidate | null {
  const travel = travelOf(ctx);
  const search = ctx.pickupUsage ? SPREAD_SEARCH : PREFERRED_SEARCH;
  const ring = ctx.addressUse
    ? freePickupRing(ctx, from, hour, [avoidLabel, alsoAvoid])
    : nearest(ctx.pool, from, search)
      .map(pickup => ({ pickup, leg: travel.drive(from, pickup, hour) }))
      .filter((x): x is PickupCandidate => x.leg !== null);
  const preferred = ring.filter(x => isPreferredLeg(x.leg.seconds));
  const candidates = preferred.length > 0 ? preferred : ring.slice(0, NEAR_PICKUPS);
  if (candidates.length === 0) return null;
  if (!ctx.pickupUsage) return ctx.rng.pick(candidates);
  return leastUsedCandidate(ctx, avoidCandidates(candidates, avoidLabel));
}

/** A label for a cancelled order, which keeps no clock time and so needs no route. */
function nearbyAddress(ctx: Context, from: GeoPoint): PoolAddress {
  if (!ctx.addressUse) return ctx.rng.pick(nearest(ctx.pool, from, 8));
  const free = nearestFree(ctx, from, 8);
  if (free.length === 0) ctx.addressUse.exhausted = true;
  return ctx.rng.pick(free.length > 0 ? free : ctx.pool);
}

/** Any unused address but `except`, for the far end of a cancelled order. */
function anyFreeAddress(ctx: Context, except: string): PoolAddress {
  const use = ctx.addressUse;
  if (!use) return ctx.rng.pick(ctx.pool);
  const free = ctx.pool.filter(a => !addressTaken(use, a.label, [except]));
  if (free.length === 0) use.exhausted = true;
  return ctx.rng.pick(free.length > 0 ? free : ctx.pool);
}

function gaussian(rng: Rng): number {
  const u = Math.max(rng.next(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng.next());
}

const logNormal = (rng: Rng, median: number, sigma: number): number => median * Math.exp(sigma * gaussian(rng));

/** The longest ride of the real export is 95.19 km. */
export const MAX_RIDE_KM = 95;

/**
 * Ride length, log-normal and fitted to the real export's quantiles (median
 * 6.1, p25 3.4, p75 11.0, p95 28.9, mean 9.3 km): the middle is the city, the
 * tail is the airport and the neighbouring town.
 */
export function targetRideKm(rng: Rng): number {
  return Math.min(MAX_RIDE_KM, Math.max(0.8, logNormal(rng, 6.1, 0.873)));
}

const TARGET_TRIES = 8;

/**
 * A drop-off near a wanted length that still fits the time left. A length the
 * pool cannot reach, or the shift cannot hold, is drawn again rather than piled
 * onto the pool's edge or onto the shortest ride; only when every draw fails
 * does the shortest ride that fits close the shift.
 */
function chooseDropoff(
  ctx: Context,
  from: PoolAddress,
  budgetSeconds: number,
  hour: number,
  /** A further condition on the drop-off: with return to base, that the drive home still fits. */
  fits?: (dropoff: PoolAddress, leg: TravelLeg) => boolean,
  /** Labels this drop-off must not take besides the used ones: the step's own Abholort and stop. */
  avoid: readonly (string | undefined)[] = [],
): { dropoff: PoolAddress; leg: TravelLeg } | null {
  const travel = travelOf(ctx);
  const use = ctx.addressUse;
  const all: { a: PoolAddress; leg: TravelLeg; km: number }[] = [];
  let takenFits = false;
  for (const a of ctx.pool) {
    if (a === from) continue;
    const leg = travel.ride(from, a, hour);
    if (!leg || leg.km < 0.6 || leg.km > MAX_RIDE_KM || leg.seconds > budgetSeconds) continue;
    if (fits && !fits(a, leg)) continue;
    if (use && addressTaken(use, a.label, [from.label, ...avoid])) { takenFits = true; continue; }
    all.push({ a, leg, km: leg.km });
  }
  if (use && all.length === 0 && takenFits) use.tryExhausted = true;
  const picked = (x: (typeof all)[number]) => ({ dropoff: x.a, leg: x.leg });
  for (let i = 0; i < TARGET_TRIES; i++) {
    const target = targetRideKm(ctx.rng);
    const tolerance = Math.max(0.8, target * 0.2);
    const near = all.filter(x => Math.abs(x.km - target) <= tolerance);
    if (near.length === 0) continue;
    return picked(ctx.rng.pick(near.sort((x, y) => Math.abs(x.km - target) - Math.abs(y.km - target)).slice(0, 5)));
  }
  return all.length === 0 ? null : picked(all.reduce((best, x) => (x.km < best.km ? x : best)));
}

/** `hourMs`: set once a stop was waited out; the hour of an empty drive stays the one the ride before ended in, as every reader of the file asks it. */
interface PrevRide { pickup: PoolAddress; dropoff: PoolAddress; startMs: number; endMs: number; hourMs?: number }

/** Where a vehicle driving from the pickup to the drop-off is at an instant of its ride. */
function positionDuring(ride: PrevRide, ms: number): GeoPoint {
  const span = ride.endMs - ride.startMs;
  return interpolate(ride.pickup, ride.dropoff, span <= 0 ? 1 : (ms - ride.startMs) / span);
}

export function fareFor(rng: Rng, km: number, seconds: number, t: FareTariff = STANDARD_FARE_TARIFF): number {
  const noise = 0.9 + rng.next() * 0.22;
  // The floor comes before the noise: a ride under the floor spreads over
  // minFare x [0.90; 1.12] instead of piling up on one printed fare.
  const linear = t.base + t.perKm * km + t.perMin * (seconds / 60);
  return round2(Math.max(t.minFare, linear) * noise);
}

/** The order time is the key of a ride in the file, so two rides never share one. */
/**
 * A transmission instant no other ride of the month holds.
 *
 * The instant is part of `source_row_key`, so two rides sharing one would
 * hash to one key and the second would be refused as a duplicate on import.
 */
function uniqueTransmit(ctx: Context, ms: number): number {
  let t = ms;
  while (ctx.usedTransmits.has(t)) t += 1;
  ctx.usedTransmits.add(t);
  return t;
}

export type OrderTimes = Pick<SimRide, 'orderReceivedMs' | 'orderTransmittedMs' | 'plannedPickupMs' | 'prebooked'>;

export function orderTimes(ctx: Context, transmitMs: number, startMs: number, orderPosition: GeoPoint, pickup: GeoPoint): OrderTimes {
  const orderTransmittedMs = uniqueTransmit(ctx, transmitMs);
  const nearby = haversineKm(orderPosition, pickup) <= MAX_PREBOOKED_APPROACH_KM;
  const prebooked = nearby && ctx.rng.chance(ctx.opts.prebookedShare);
  if (!prebooked) {
    return { orderTransmittedMs, orderReceivedMs: orderTransmittedMs - 1, plannedPickupMs: null, prebooked };
  }
  const aheadMs = ctx.rng.int(3 * 3600, 30 * 3600) * 1000;
  return {
    orderTransmittedMs,
    orderReceivedMs: orderTransmittedMs - aheadMs - 1,
    plannedPickupMs: Math.ceil(startMs / 300_000) * 300_000,
    prebooked,
  };
}

function cancelledRide(ctx: Context, owner: ShiftOwner, at: number, position: GeoPoint): SimRide {
  const pickup = nearbyAddress(ctx, position);
  ctx.addressUse?.pending.add(pickup.label);
  const dropoff = anyFreeAddress(ctx, pickup.label);
  ctx.addressUse?.pending.add(dropoff.label);
  const orderTransmittedMs = uniqueTransmit(ctx, at);
  return {
    ...owner,
    status: 'cancelled',
    orderReceivedMs: orderTransmittedMs - 1,
    orderTransmittedMs,
    plannedPickupMs: null,
    startMs: null,
    endMs: null,
    vehiclePosition: position,
    pickup,
    dropoff,
    fare: ctx.rng.pick(CANCELLATION_FEES),
    tip: 0,
    km: 0,
    payment: ctx.rng.chance(ctx.opts.appPaymentShare) ? 'App' : 'Bar',
    prebooked: false,
  };
}

function stampsAreUnique(r: SimRide): boolean {
  return [r.orderReceivedMs, r.orderTransmittedMs, r.plannedPickupMs, r.startMs, r.endMs]
    .every(ms => ms === null || isUniqueWallTime(ms));
}

// ── The time between two rides ──────────────────────────────────────────────

/** A third of the real orders reach the car before its previous passenger is out. */
const DURING_RIDE_SHARE = 0.34;

/**
 * The share of next orders that reach the car during the ride, for a month
 * whose wait for the next order is stretched by `waitMedianScale` (4.12.0).
 * Orders reach a car as a stream; a median wait `s` times as long is that
 * stream thinned to `1/s` of its rate, and an order arriving during the ride
 * belongs to the same stream, so it thins too: the chance of none during the
 * ride goes from `0.66` to `0.66^(1/s)`. Left at a third, every third ride's
 * successor skipped the stretched wait and a gross month kept far more rides
 * than its target. Absent or 1: the constant itself, so every other month draws
 * exactly what it drew before (the draw is one `chance` call either way).
 */
export function duringRideShare(waitMedianScale: number | undefined): number {
  if (waitMedianScale === undefined || waitMedianScale === 1) return DURING_RIDE_SHARE;
  return 1 - (1 - DURING_RIDE_SHARE) ** (1 / waitMedianScale);
}
/** The wait for an order after a ride: median 9 minutes, a long tail, none beyond 100 unless the context says less. */
const WAIT_MEDIAN_SECONDS = 540;
const WAIT_SIGMA = 1.5;
const WAIT_MAX_SECONDS = 100 * 60;
/** Slack on top of the drive when the order came during the previous ride. */
const SLACK_MEDIAN_SECONDS = 50;
const SLACK_SIGMA = 1.3;
const SLACK_MAX_SECONDS = 12 * 60;
/** How long before the previous ride's end such an order arrives: median 4.4 minutes. */
const EARLY_MEDIAN_SECONDS = 264;
const EARLY_SIGMA = 0.9;
const STOP_CHOICES = 6;
/** Room kept for the 0 to 40 s of hand-over jitter, so the last ride still gets its full minimum budget. */
const JITTER_MARGIN_MS = 41_000;

/** A booking is only credible when the car is already nearby. */
export const MAX_PREBOOKED_APPROACH_KM = 20;

/** Uber timestamps normally carry a real millisecond remainder; zero is rare. */
function timestampMillis(ctx: Context): number {
  const value = ctx.rng.int(0, 999);
  return value === 0 ? 1 : value;
}

/** Where the car stands, when the order arrives, and when the passenger gets in. */
interface Approach { orderPos: GeoPoint; transmitMs: number; pickup: PoolAddress; startMs: number; stop?: PoolAddress }

const clampSeconds = (value: number, max: number): number => Math.min(max, Math.max(0, Math.round(value)));

/**
 * The first order of a shift comes after an idle lead-in, with the car at the
 * base: the duty starts, the driver waits, the order arrives. The lead-in has
 * the inter-ride wait's shape and cap, and is further capped so the duty keeps
 * room for the drive and one ride. Worked time still counts the planned duty.
 */
function firstApproach(ctx: Context, plan: PlannedShift, targetMs?: number): Approach | null {
  const chosen = choosePickup(ctx, ctx.base, localHour(plan.dutyStartMs ?? plan.startMs));
  if (!chosen) return null;
  const drive = pickupDriveSeconds(chosen.leg.seconds, ctx.opts);
  const room = Math.max(0, Math.floor((plan.plannedEndMs - plan.startMs - JITTER_MARGIN_MS) / 1000 - drive - MIN_RIDE_BUDGET_SECONDS));
  const wait = clampSeconds(logNormal(ctx.rng, WAIT_MEDIAN_SECONDS * (ctx.waitMedianScale ?? 1), WAIT_SIGMA), ctx.maxWaitSeconds ?? WAIT_MAX_SECONDS);
  const leadIn = targetMs === undefined ? Math.min(wait, room) : Math.min(wait, room, untilTarget(targetMs, plan.startMs, drive));
  const transmitMs = plan.startMs + leadIn * 1000 + timestampMillis(ctx);
  // Measured from the order, rounded up to the second, like approachAfterRide.
  const fromOrder = Math.ceil((transmitMs + drive * 1000) / 1000) * 1000;
  return { orderPos: ctx.base, transmitMs, pickup: chosen.pickup, startMs: fromOrder + ctx.rng.int(0, 40) * 1000 };
}

/** The order arrives on the previous ride's route; what is left is the drive from its Zielort to the Abholort. */
function approachDuringRide(ctx: Context, prev: PrevRide, latestStartMs: number, targetMs?: number): Approach | null {
  const { rng } = ctx;
  const chosen = choosePickup(ctx, prev.dropoff, localHour(prev.endMs));
  if (!chosen) return null;
  const { pickup } = chosen;
  const drive = pickupDriveSeconds(chosen.leg.seconds, ctx.opts);
  const room = Math.max(0, (latestStartMs - JITTER_MARGIN_MS - prev.endMs) / 1000 - drive);
  const drawn = Math.min(clampSeconds(logNormal(rng, SLACK_MEDIAN_SECONDS, SLACK_SIGMA), SLACK_MAX_SECONDS), Math.floor(room));
  const slack = (targetMs === undefined ? drawn : Math.min(drawn, untilTarget(targetMs, prev.endMs, drive))) + rng.int(0, 40);
  // Whole milliseconds. This is the one place a ride instant was ever drawn
  // from a continuous distribution, and it was the whole of FB-HIGH-001: a
  // fractional `early` left `orderTransmittedMs` fractional, and the export
  // wrote `25.441.665771484375` for it. Rounded here, where the value is made,
  // rather than only where it is printed — the printer is the second wall.
  const early = Math.round(logNormal(rng, EARLY_MEDIAN_SECONDS, EARLY_SIGMA) * 1000);
  const transmitMs = Math.max(prev.startMs + 60_000, prev.endMs - early) + timestampMillis(ctx);
  return { orderPos: positionDuring(prev, transmitMs), transmitMs, pickup, startMs: prev.endMs + (drive + slack) * 1000 };
}

/**
 * The order arrives after the previous ride ended. The car drives from the
 * Zielort to where it waits (leg one), the order comes, it drives to the
 * Abholort (leg two). The wait is shortened, never the legs, when the shift
 * would otherwise run out.
 *
 * The gap must also hold the direct drive from the Zielort to the Abholort,
 * which is what a route check of the finished file asks: a measured matrix
 * need not obey the triangle inequality, and a pair the model has no direct
 * route for would be unverifiable afterwards, so such a candidate is refused
 * here rather than reported there.
 */
function approachAfterRide(ctx: Context, prev: PrevRide, latestStartMs: number, targetMs?: number, forcedPickup?: PoolAddress): Approach | null {
  const { rng } = ctx;
  if (forcedPickup) {
    const direct = forcedPickup === prev.dropoff ? { seconds: 0, km: 0 } : travelOf(ctx).drive(prev.dropoff, forcedPickup, localHour(prev.endMs));
    if (!direct) return null;
    const earliestStart = prev.endMs + pickupDriveSeconds(direct.seconds, ctx.opts) * 1000;
    if (earliestStart + JITTER_MARGIN_MS > latestStartMs) return null;
    const wait = clampSeconds(logNormal(rng, WAIT_MEDIAN_SECONDS * (ctx.waitMedianScale ?? 1), WAIT_SIGMA), ctx.maxWaitSeconds ?? WAIT_MAX_SECONDS);
    const waitMs = Math.min(wait * 1000, latestStartMs - JITTER_MARGIN_MS - earliestStart);
    const transmitMs = prev.endMs + waitMs + timestampMillis(ctx);
    return { orderPos: prev.dropoff, transmitMs, pickup: forcedPickup, startMs: Math.max(earliestStart + waitMs, transmitMs) };
  }
  const travel = travelOf(ctx);
  const hour = localHour(prev.hourMs ?? prev.endMs);
  const stops = (ctx.addressUse ? nearestFree(ctx, prev.dropoff, STOP_CHOICES) : nearest(ctx.pool, prev.dropoff, STOP_CHOICES))
    .map(stop => ({ stop, leg: travel.drive(prev.dropoff, stop, hour) }))
    .filter((x): x is { stop: PoolAddress; leg: TravelLeg } => x.leg !== null);
  if (stops.length === 0) {
    if (ctx.addressUse && nearestFree(ctx, prev.dropoff, 1).length === 0) ctx.addressUse.tryExhausted = true;
    return null;
  }
  const { stop, leg: toStop } = rng.pick(stops);
  const chosen = choosePickup(ctx, stop, hour, prev.dropoff.label, stop.label);
  if (!chosen) return null;
  const { pickup } = chosen;
  const direct = pickup === prev.dropoff ? { seconds: 0, km: 0 } : travel.drive(prev.dropoff, pickup, hour);
  if (!direct) return null;
  const legOne = emptyDriveSeconds(toStop.seconds, ctx.opts);
  const legTwo = pickupDriveSeconds(chosen.leg.seconds, ctx.opts);
  const earliestStart = prev.endMs + Math.max(legOne + legTwo, pickupDriveSeconds(direct.seconds, ctx.opts)) * 1000;
  if (earliestStart + JITTER_MARGIN_MS > latestStartMs) return null;
  const wait = clampSeconds(logNormal(rng, WAIT_MEDIAN_SECONDS * (ctx.waitMedianScale ?? 1), WAIT_SIGMA), ctx.maxWaitSeconds ?? WAIT_MAX_SECONDS);
  const fitted = Math.min(wait * 1000, latestStartMs - JITTER_MARGIN_MS - earliestStart);
  const waitMs = targetMs === undefined ? fitted : Math.min(fitted, untilTarget(targetMs, earliestStart, 0) * 1000);
  const transmitMs = prev.endMs + legOne * 1000 + waitMs + timestampMillis(ctx);
  // The drive to the Abholort starts when the order comes, so it is measured
  // from the transmission, whose sub-second jitter would otherwise eat into it.
  // Rounded up to the second: a ride's start is printed to the second, and a
  // start the sheet truncates would show a gap a second shorter than it was.
  const fromOrder = Math.ceil((transmitMs + legTwo * 1000) / 1000) * 1000;
  const startMs = Math.max(earliestStart + waitMs, fromOrder) + rng.int(0, 40) * 1000;
  return { orderPos: stop, transmitMs, pickup, startMs, ...(ctx.addressUse ? { stop } : {}) };
}

/**
 * The whole seconds of wait that still leave the ride starting by `targetMs`:
 * from `fromMs`, after a drive of `driveSeconds`, with room for the second of
 * order jitter and the 0 to 40 s of hand-over jitter. Zero when even no wait
 * is too late; the wait is then as short as it can be and the ride may miss.
 */
function untilTarget(targetMs: number, fromMs: number, driveSeconds: number): number {
  return Math.max(0, Math.floor((targetMs - fromMs) / 1000 - driveSeconds) - 42);
}

/**
 * The next order. With `targetMs` (a note's instant less a lead, 18.12.2026)
 * every wait drawn is capped so the ride starts by it; the same random values
 * are drawn in the same order, only clamped.
 */
function nextApproach(ctx: Context, plan: PlannedShift, prev: PrevRide | null, targetMs?: number, noDuring = false, forcedPickup?: PoolAddress): Approach | null {
  if (prev === null) return firstApproach(ctx, plan, targetMs);
  const latestStartMs = plan.plannedEndMs - MIN_RIDE_BUDGET_SECONDS * 1000;
  // After a stop the previous ride is long over: no order can reach the car on its route.
  if (!forcedPickup && !noDuring && ctx.rng.chance(duringRideShare(ctx.waitMedianScale))) return approachDuringRide(ctx, prev, latestStartMs, targetMs);
  return approachAfterRide(ctx, prev, latestStartMs, targetMs, forcedPickup);
}

/** A ride ending this close before a note's instant leaves too little time for the next one to start before it. */
const NOTE_TIME_GAP_MS = 20 * 60_000;
/** How long before a note's instant the steered ride starts: 1 to 5 minutes, drawn per instant. */
const NOTE_TIME_LEAD_SECONDS = [60, 300] as const;

/**
 * How often one step of a shift is drawn again before the shift ends.
 *
 * A step is an approach, a wait and a ride. Until round 6 the first draw that
 * found nothing ended the shift: a long wait clamped to the latest start left
 * a budget no ride from the chosen pickup fitted, and the shift closed with an
 * hour or more of its window unused — and shorter than the 240-minute minimum,
 * which only the read-back noticed (the audit's "S38"). A fresh draw has a
 * fresh wait and a fresh pickup, so the window is used. Bounded, so a window
 * that genuinely holds no further ride ends the shift after a few tries.
 */
export const STEP_TRIES = 6;

/**
 * A shift whose last step found only used addresses ends there, as it does for any
 * step that finds nothing; that is the month's pool being exhausted only when the
 * window it leaves unused is longer than this. A shorter tail is the ordinary end of
 * a shift (with return to base, the few addresses that still fit the way home are
 * the first ones a month uses up), never the reason to refuse the month.
 */
const EXHAUSTED_UNUSED_MS = 60 * 60_000;

/** Share of the pool still unused below which a shift that cannot go on counts as the pool being used up. */
const EXHAUSTED_FREE_SHARE = 0.1;

/**
 * Routes are sparse (each address is routed to its nearest neighbours and a
 * spread of far ones), so a shift can find only used addresses within reach of
 * where it stands while most of the pool is still free. That is a dead end of
 * the shift, which then ends, and not the month's pool being too small.
 */
function poolNearlyUsed(ctx: Context, use: AddressUse): boolean {
  return ctx.pool.length - use.labels.size <= ctx.pool.length * EXHAUSTED_FREE_SHARE;
}

/** What one try of a step found, when it found nothing. */
type StepRefusal = ShiftEnd;

/** One shift, rides back to back. Null when any clock reading in it is not unique. */
export function runShift(ctx: Context, plan: PlannedShift, owner: ShiftOwner): ShiftRun | null {
  const { rng, opts } = ctx;
  const rides: SimRide[] = [];
  // After a fixed ride the car stands at its drop-off (28.12.2026); otherwise at the base, as before.
  let prev: PrevRide | null = plan.after ?? null;
  let endedBy: ShiftEnd = 'no_approach';
  const refusedSteps: Partial<Record<StepRefusal, number>> = {};
  const use = ctx.addressUse;
  use?.pending.clear();
  // A note's instants (18.12.2026): drawn only when there are any, so a shift without one consumes what it always did.
  const anchors = plan.rideAtMs ?? [];
  const leads = anchors.map(() => rng.int(NOTE_TIME_LEAD_SECONDS[0], NOTE_TIME_LEAD_SECONDS[1]) * 1000);
  let nextAnchor = 0;
  // Stops (26.12.2026): the car's state between segments. Without stops none of this is read.
  const stops = [...(plan.stops ?? [])].filter(x => x.startMs < plan.plannedEndMs && x.endMs > plan.startMs).sort((a, b) => a.startMs - b.startMs);
  let stopIdx = 0;
  let standing = (plan.after ?? null) as PrevRide | null;
  let openMs = plan.startMs;
  let afterStop = false;

  for (;;) {
    let ahead: { startMs: number; endMs: number } | undefined;
    let segPlan = plan;
    if (stops.length > 0) {
      const cross = (): void => {
        const stop = stops[stopIdx++];
        const cursor = standing?.endMs ?? openMs;
        // Marked before the early return: a stop of zero minutes at the very end of a ride is crossed too (point 17).
        afterStop = true;
        if (stop.endMs <= cursor) return;
        if (standing) standing = { ...standing, endMs: stop.endMs, hourMs: standing.hourMs ?? standing.endMs };
        else openMs = stop.endMs;
      };
      while (stopIdx < stops.length && (standing?.endMs ?? openMs) >= stops[stopIdx].startMs) cross();
      ahead = stops[stopIdx];
      segPlan = { ...plan, startMs: standing ? plan.startMs : openMs, dutyStartMs: plan.startMs, ...(ahead ? { plannedEndMs: ahead.startMs } : {}) };
    }
    let step: { approach: Approach; chosen: { dropoff: PoolAddress; leg: TravelLeg } } | null = null;
    for (let attempt = 0; attempt < STEP_TRIES && step === null; attempt++) {
      if (use) use.tryExhausted = false;
      // The last two tries of a step are drawn free, so a note's instant never ends a shift that could go on.
      const at = nextAnchor < anchors.length && attempt < STEP_TRIES - 2 && (prev?.endMs ?? plan.startMs) < anchors[nextAnchor]
        ? anchors[nextAnchor] : undefined;
      const forcedPickup = rides.length === 0 && segPlan.after ? segPlan.after.dropoff : undefined;
      const approach = nextApproach(ctx, segPlan, standing, at === undefined ? undefined : at - leads[nextAnchor], afterStop, forcedPickup);
      let refusal: StepRefusal | null = null;
      if (!approach) refusal = 'no_approach';
      else {
        const budget = (segPlan.plannedEndMs - approach.startMs) / 1000;
        if (budget < MIN_RIDE_BUDGET_SECONDS) refusal = 'no_budget';
        else {
          // The way home is asked in the last segment only.
          const target = ahead ? null : endPoint(ctx, plan);
          const home = target ? homeInTime(ctx, approach.startMs, plan.plannedEndMs, target) : undefined;
          const fits = at === undefined ? home : keepsNoteTime(approach.startMs, at, home);
          const requiresFinalDropoff = !ahead && segPlan.finalDropoff !== undefined;
          const forced = requiresFinalDropoff ? (() => {
            const dropoff = segPlan.finalDropoff!;
            const leg = travelOf(ctx).ride(approach.pickup, dropoff, localHour(approach.startMs));
            if (!leg || leg.km < 0.6 || leg.km > MAX_RIDE_KM || leg.seconds > budget || (fits && !fits(dropoff, leg))) return null;
            if (use && addressTaken(use, dropoff.label, [approach.pickup.label, approach.stop?.label])) {
              use.tryExhausted = true;
              return null;
            }
            return { dropoff, leg };
          })() : null;
          const chosen = requiresFinalDropoff && segPlan.finalDropoffRequired
            ? forced
            : forced ?? chooseDropoff(ctx, approach.pickup, budget, localHour(approach.startMs), fits, [approach.stop?.label]);
          if (!chosen) refusal = 'no_dropoff';
          else step = { approach, chosen };
        }
      }
      if (refusal) {
        endedBy = refusal;
        refusedSteps[refusal] = (refusedSteps[refusal] ?? 0) + 1;
      }
    }
    if (step === null && ahead) {
      // Nothing more fits before the stop: the car waits it out and the next segment starts after it.
      const crossing = stops[stopIdx++];
      if (standing) standing = { ...standing, endMs: Math.max(standing.endMs, crossing.endMs), hourMs: standing.hourMs ?? standing.endMs };
      else openMs = Math.max(openMs, crossing.endMs);
      afterStop = true;
      continue;
    }
    if (step === null) {
      if (use?.tryExhausted && plan.plannedEndMs - (prev?.endMs ?? plan.startMs) >= EXHAUSTED_UNUSED_MS && poolNearlyUsed(ctx, use)) use.exhausted = true;
      break;
    }
    const { pickup, startMs, orderPos, transmitMs } = step.approach;
    const { dropoff } = step.chosen;
    if (use) for (const label of [pickup.label, dropoff.label, step.approach.stop?.label]) if (label !== undefined) use.pending.add(label);
    const km = step.chosen.leg.km;
    const endMs = startMs + step.chosen.leg.seconds * 1000;

    rides.push({
      ...owner,
      status: 'completed',
      ...orderTimes(ctx, transmitMs, startMs, orderPos, pickup),
      startMs,
      endMs,
      vehiclePosition: plan.rideLocations?.find(x => startMs <= x.at && x.at <= endMs)?.location ?? orderPos,
      pickup,
      dropoff,
      fare: fareFor(rng, km, (endMs - startMs) / 1000, ctx.fareTariff),
      tip: rng.chance(opts.tipShare) ? rng.pick(TIP_AMOUNTS) : 0,
      km: round2(km),
      payment: rng.chance(opts.appPaymentShare) ? 'App' : 'Bar',
    });
    const ride: PrevRide = { pickup, dropoff, startMs, endMs };
    // An instant this ride runs over is met; one it started after is missed. Either way the next instant is steered for.
    while (nextAnchor < anchors.length && anchors[nextAnchor] <= endMs) nextAnchor += 1;
    if (rng.chance(opts.cancellationShare)) {
      const at = startMs + Math.floor(rng.next() * (endMs - startMs));
      rides.push(cancelledRide(ctx, owner, at, positionDuring(ride, at)));
    }
    prev = ride;
    standing = ride;
    afterStop = false;
  }
  const kept = rides.length > 0 && rides.every(stampsAreUnique);
  if (use) {
    if (kept) for (const label of use.pending) use.labels.add(label);
    use.pending.clear();
  }
  if (!kept) return null;
  return { rides, endMs: shiftEnd(ctx, plan, prev), endedBy, refusedSteps };
}

/**
 * A drop-off for a ride that starts by a note's instant: it runs over the
 * instant, or ends at least `NOTE_TIME_GAP_MS` before it so the next ride can
 * still start in time. A ride that already starts after the instant is not
 * held back. The way home, when the shift must return, is asked as well.
 */
function keepsNoteTime(
  startMs: number,
  atMs: number,
  home: ((dropoff: PoolAddress, leg: TravelLeg) => boolean) | undefined,
): (dropoff: PoolAddress, leg: TravelLeg) => boolean {
  return (dropoff, leg) => {
    if (home && !home(dropoff, leg)) return false;
    const endMs = startMs + leg.seconds * 1000;
    return startMs > atMs || endMs >= atMs || endMs <= atMs - NOTE_TIME_GAP_MS;
  };
}

/** The last ride's end, or the car's arrival where it must be: the base, or a fixed ride's pickup (the drop-off was chosen so it has a route). */
function shiftEnd(ctx: Context, plan: PlannedShift, last: PrevRide | null): number {
  if (!last) return plan.startMs;
  const target = endPoint(ctx, plan);
  if (!target) return last.endMs;
  const home = returnDrive(travelOf(ctx), target.point, last.dropoff, last.endMs);
  return home === null ? last.endMs : last.endMs + home.seconds * 1000;
}

// ── The rules, checked independently of how the rides were made ─────────────

function groupBy<T>(items: readonly T[], key: (t: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) out.set(key(item), [...(out.get(key(item)) ?? []), item]);
  return out;
}

/** The five instants of a ride row, in the order the sheet writes them. */
const RIDE_INSTANT_FIELDS = ['orderReceivedMs', 'orderTransmittedMs', 'plannedPickupMs', 'startMs', 'endMs'] as const;

/**
 * Every instant of every ride is a whole number of milliseconds.
 *
 * The rule is checked here, read back from the output, and not only kept by
 * the one line that draws a sub-millisecond value, because a rule enforced at
 * a single site is lost by the next writer without a sound: a fractional
 * instant printed `18:49:25.441.665771484375`, a timestamp with two decimal
 * points that nothing can parse, and no test and no screen said a word
 * (FB-HIGH-001). SimulatedRidesPage builds no file while this reports
 * anything, so a future producer of a fractional instant fails loudly.
 */
function checkWholeMilliseconds(rides: readonly SimRide[]): string[] {
  return rides.flatMap(ride => RIDE_INSTANT_FIELDS.flatMap(field => {
    const ms = ride[field];
    return ms === null || Number.isInteger(ms)
      ? []
      : [`${ride.shiftId}: ${field} is ${ms}, not a whole number of milliseconds`];
  }));
}

/** The shortest and longest shift a month may hold, in minutes. */
export interface ShiftLengthLimits {
  minMinutes: number;
  maxMinutes: number;
}

function checkShiftLengths(shifts: readonly SimShift[], limits: ShiftLengthLimits): string[] {
  return shifts.flatMap(s => {
    const minutes = (s.endMs - s.startMs) / 60_000;
    return minutes < limits.minMinutes || minutes > limits.maxMinutes
      ? [`${s.id}: shift of ${Math.round(minutes)} minutes is outside ${limits.minMinutes}-${limits.maxMinutes}`]
      : [];
  });
}

function overlaps(key: string, list: readonly SimShift[]): string[] {
  const sorted = [...list].sort((a, b) => a.startMs - b.startMs);
  return sorted.flatMap((s, i) => (i > 0 && s.startMs < sorted[i - 1].endMs ? [`${key}: ${sorted[i - 1].id} and ${s.id} overlap`] : []));
}

function checkVehicleDays(shifts: readonly SimShift[]): string[] {
  const out: string[] = [];
  for (const [key, list] of groupBy(shifts, s => `${s.vehicle.plate}|${s.operatingDay}`)) {
    // The two parts of one duty are one shift of the vehicle's day (Round 8).
    const duties = new Set(list.map(s => s.dutyId ?? s.id)).size;
    if (duties > SHIFT_LIMITS.maxPerVehicleDay) out.push(`${key}: ${duties} shifts in one operating day`);
  }
  for (const [key, list] of groupBy(shifts, s => s.vehicle.plate)) out.push(...overlaps(key, list));
  // By UUID where the shift carries one: two drivers who share a name are two drivers.
  for (const [key, list] of groupBy(shifts, s => s.driver.id ?? `name:${s.driver.name}`)) out.push(...overlaps(key, list));
  return out;
}

/**
 * Nothing about a typed ride's own route is checked: its times and km are the
 * office's. What is checked is the boundary the generator promised. A typed ride
 * without located places stands at the base anchor: a car that leaves a simulated
 * ride for it is at the base in time, and one that leaves it drives from the base.
 * One with located places (28.12.2026) is driven to: the car reaches its pickup in
 * time, with a pickup's margin, and the ride after it starts from its drop-off.
 * Two typed rides side by side hold nothing between them but the office's own times.
 */
function checkNoteBoundary(travel: TravelModel, margins: MarginOptions, base: GeoPoint, shiftId: string, nth: number, prev: SimRide, next: SimRide, gap: number): string[] {
  if (isNoteRide(prev) && isNoteRide(next)) return [];
  const hour = localHour(prev.endMs as number);
  if (isNoteRide(next)) {
    const located = !isAnchoredNoteRide(next, base);
    const leg = travel.drive(prev.dropoff, located ? next.pickup : base, hour);
    if (!leg) {
      return [located
        ? `${shiftId}: no ${travel.source} route from the drop-off to the pickup of the typed ride ${nth}`
        : `${shiftId}: no ${travel.source} route from the drop-off to the base before the typed ride ${nth}`];
    }
    const needed = located ? pickupDriveSeconds(leg.seconds, margins) : emptyDriveSeconds(leg.seconds, margins);
    if (gap >= needed) return [];
    return [located
      ? `${shiftId}: the car reaches the pickup of the typed ride ${nth} ${needed - gap}s late`
      : `${shiftId}: the car is not back at the base ${needed - gap}s before the typed ride ${nth}`];
  }
  // An unlocated typed ride's drop-off is the base's point, so this is the drive from the base, as it always was.
  const located = !isAnchoredNoteRide(prev, base);
  const leg = travel.drive(prev.dropoff, next.pickup, hour);
  if (!leg) {
    return [located
      ? `${shiftId}: no ${travel.source} route from the drop-off of the typed ride ${nth - 1} to the next pickup`
      : `${shiftId}: no ${travel.source} route from the base to the pickup after the typed ride ${nth - 1}`];
  }
  const needed = pickupDriveSeconds(leg.seconds, margins);
  if (gap >= needed) return [];
  return [located
    ? `${shiftId}: ride ${nth} starts ${gap}s after the typed ride, short of the ${needed}s from its drop-off`
    : `${shiftId}: ride ${nth} starts ${gap}s after the typed ride, short of the ${needed}s from the base`];
}

/**
 * The gap between two rides must hold the drive and its safety margin. An
 * order that reached the car after the previous ride ended needs both legs,
 * Zielort to Standort and Standort to Abholort, and cannot have arrived before
 * the first leg was driven; one that came during the previous ride needs
 * Zielort to Abholort. Either way the gap must also hold the direct drive,
 * which is the one a route check of the file asks about.
 */
function checkApproachLegs(travel: TravelModel, margins: MarginOptions, shiftId: string, nth: number, prev: SimRide, next: SimRide, gap: number): string[] {
  const hour = localHour(prev.endMs as number);
  const unrouted = `${shiftId}: no ${travel.source} route for the approach before ride ${nth}`;
  const sameAddress = prev.dropoff.label === next.pickup.label;
  const direct = sameAddress ? { seconds: 0, km: 0 } : travel.drive(prev.dropoff, next.pickup, hour);
  if (!direct) return [unrouted];
  const out: string[] = [];
  const neededDirect = pickupDriveSeconds(direct.seconds, margins);
  if (gap < neededDirect) out.push(`${shiftId}: gap of ${gap}s before ride ${nth} is shorter than the ${neededDirect}s the distance and its margin need`);
  if (next.orderTransmittedMs < (prev.endMs as number)) return out;
  const toStop = travel.drive(prev.dropoff, next.vehiclePosition, hour);
  const toPickup = travel.drive(next.vehiclePosition, next.pickup, hour);
  if (!toStop || !toPickup) return [...out, unrouted];
  const legOne = emptyDriveSeconds(toStop.seconds, margins);
  const legTwo = pickupDriveSeconds(toPickup.seconds, margins);
  if (gap < legOne + legTwo) out.push(`${shiftId}: gap of ${gap}s before ride ${nth} is shorter than the ${legOne + legTwo}s its two legs and their margins need`);
  const arrived = (next.orderTransmittedMs - (prev.endMs as number)) / 1000;
  if (arrived < legOne) out.push(`${shiftId}: the order for ride ${nth} reached the car ${arrived}s after the last ride, before the ${legOne}s drive to its position`);
  const afterOrder = ((next.startMs as number) - next.orderTransmittedMs) / 1000;
  if (afterOrder < legTwo) out.push(`${shiftId}: ride ${nth} starts ${afterOrder}s after its order, short of the ${legTwo}s drive to the Abholort and its margin`);
  return out;
}

/** The first ride of a shift is driven to from the base, and the shift's start must hold that drive. */
function checkOpeningLegs(shifts: readonly SimShift[], rides: readonly SimRide[], base: GeoPoint, travel: TravelModel, margins: MarginOptions): string[] {
  const first = new Map<string, SimRide>();
  for (const r of rides) {
    if (r.status !== 'completed' || r.startMs === null) continue;
    const seen = first.get(r.shiftId);
    if (!seen || (seen.startMs as number) > r.startMs) first.set(r.shiftId, r);
  }
  return shifts.flatMap(s => {
    const ride = first.get(s.id);
    // A typed first ride starts where the office says; the duty opens early enough by construction and `layoutDuty` holds that lead.
    // One with a located pickup (28.12.2026) is driven to from the base: that drive is asked at the ride's own hour, as the layout asks it.
    if (!ride || isAnchoredNoteRide(ride, base)) return [];
    const leg = travel.drive(base, ride.pickup, localHour(isNoteRide(ride) ? ride.startMs as number : s.startMs));
    if (!leg) return [`${s.id}: no ${travel.source} route from the base to the first pickup`];
    const gap = ((ride.startMs as number) - s.startMs) / 1000;
    const needed = pickupDriveSeconds(leg.seconds, margins);
    return gap < needed ? [`${s.id}: the first ride starts ${gap}s after the shift, short of the ${needed}s the drive from the base and its margin need`] : [];
  });
}

/**
 * With return to base, the last drop-off is driven back to the base: the drive
 * has a route, the shift lasts until the car arrives, and the drive with its
 * margin ends by the shift's planned end.
 */
function checkClosingLegs(shifts: readonly SimShift[], rides: readonly SimRide[], base: GeoPoint, travel: TravelModel, margins: MarginOptions): string[] {
  const last = new Map<string, SimRide>();
  for (const r of rides) {
    if (r.status !== 'completed' || r.endMs === null) continue;
    const seen = last.get(r.shiftId);
    if (!seen || (seen.endMs as number) < r.endMs) last.set(r.shiftId, r);
  }
  return shifts.flatMap(s => {
    const ride = last.get(s.id);
    // A typed last ride at the base anchor ends at the base; one with a located drop-off (28.12.2026) is driven home like any other.
    if (!ride || isAnchoredNoteRide(ride, base)) return [];
    const endMs = ride.endMs as number;
    const leg = returnDrive(travel, base, ride.dropoff, endMs);
    if (!leg) return [`${s.id}: no ${travel.source} route from the last drop-off back to the base`];
    const out: string[] = [];
    if (s.endMs < endMs + leg.seconds * 1000) out.push(`${s.id}: the shift ends before the car is back at the base`);
    const due = s.plannedEndMs ?? s.endMs;
    const needed = emptyDriveSeconds(leg.seconds, margins);
    if (endMs + needed * 1000 > due) {
      out.push(`${s.id}: the drive back to the base and its margin need ${needed}s, more than the ${(due - endMs) / 1000}s left of the shift`);
    }
    return out;
  });
}

/** A ride shorter than its own road is the same lie as a gap shorter than the drive; a typed ride keeps the office's own times. */
function checkRideRoute(travel: TravelModel, shiftId: string, ride: SimRide): string[] {
  if (isNoteRide(ride)) return [];
  const leg = travel.ride(ride.pickup, ride.dropoff, localHour(ride.startMs as number));
  if (!leg) return [`${shiftId}: no ${travel.source} route for a ride`];
  const seconds = ((ride.endMs as number) - (ride.startMs as number)) / 1000;
  return seconds < leg.seconds ? [`${shiftId}: a ride of ${seconds}s is shorter than the ${leg.seconds}s its route needs`] : [];
}

function checkRideChain(rides: readonly SimRide[], base: GeoPoint, travel: TravelModel, margins: MarginOptions): string[] {
  const out: string[] = [];
  for (const [shiftId, list] of groupBy(rides.filter(r => r.status === 'completed'), r => r.shiftId)) {
    const sorted = [...list].sort((a, b) => (a.startMs as number) - (b.startMs as number));
    if (!isNoteRide(sorted[0]) && (sorted[0].vehiclePosition.lat !== base.lat || sorted[0].vehiclePosition.lon !== base.lon)) {
      out.push(`${shiftId}: the first ride does not start from the base`);
    }
    for (const ride of sorted) out.push(...checkRideRoute(travel, shiftId, ride));
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const next = sorted[i];
      const gap = ((next.startMs as number) - (prev.endMs as number)) / 1000;
      if (gap < 0) { out.push(`${shiftId}: rides ${i} and ${i + 1} overlap`); continue; }
      out.push(...(isNoteRide(prev) || isNoteRide(next)
        ? checkNoteBoundary(travel, margins, base, shiftId, i + 1, prev, next, gap)
        : checkApproachLegs(travel, margins, shiftId, i + 1, prev, next, gap)));
    }
  }
  return out;
}

/** One stop of a shift read back: one of its rides, or a real trip built into it (28.12.2026). */
type DutyItem =
  | { kind: 'ride'; ride: SimRide; startMs: number; endMs: number }
  | { kind: 'trip'; trip: EmbeddedTrip; startMs: number; endMs: number };

function dutyItems(shift: SimShift, rides: readonly SimRide[]): DutyItem[] {
  const own: DutyItem[] = rides
    .filter(r => r.shiftId === shift.id && r.status === 'completed' && r.startMs !== null && r.endMs !== null)
    .map(ride => ({ kind: 'ride', ride, startMs: ride.startMs as number, endMs: ride.endMs as number }));
  const trips: DutyItem[] = (shift.embedded ?? []).map(trip => ({ kind: 'trip', trip, startMs: trip.startMs, endMs: trip.endMs }));
  return [...own, ...trips].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
}

const itemLabel = (item: DutyItem): string => (item.kind === 'trip' ? `the real trip ${item.trip.tripId}` : 'a ride');
const itemPickup = (item: DutyItem): PoolAddress => (item.kind === 'trip' ? item.trip.pickup : item.ride.pickup);
const itemDropoff = (item: DutyItem): PoolAddress => (item.kind === 'trip' ? item.trip.dropoff : item.ride.dropoff);
const isFixedItem = (item: DutyItem): boolean => item.kind === 'trip' || isNoteRide(item.ride);

/** A real trip lies inside its shift's span, from its start to the planned end. */
function checkTripSpan(shift: SimShift, trip: EmbeddedTrip): string[] {
  const due = shift.plannedEndMs ?? shift.endMs;
  return trip.startMs < shift.startMs || trip.endMs > due ? [`${shift.id}: the real trip ${trip.tripId} lies outside the shift`] : [];
}

/** The drive to a real trip's pickup, or from its drop-off, must fit the gap with a pickup's margin; its own times are the record's. */
function checkTripBoundary(travel: TravelModel, margins: MarginOptions, shiftId: string, prev: DutyItem, next: DutyItem, gap: number): string[] {
  const hour = localHour(prev.endMs);
  const leg = travel.drive(itemDropoff(prev), itemPickup(next), hour);
  if (!leg) {
    return [prev.kind === 'trip'
      ? `${shiftId}: no ${travel.source} route from the drop-off of the real trip ${prev.trip.tripId} to the next pickup`
      : `${shiftId}: no ${travel.source} route from the drop-off to the pickup of the real trip ${(next as { trip: EmbeddedTrip }).trip.tripId}`];
  }
  const needed = pickupDriveSeconds(leg.seconds, margins);
  if (gap >= needed) return [];
  return [next.kind === 'trip'
    ? `${shiftId}: the car reaches the pickup of the real trip ${next.trip.tripId} ${needed - gap}s late`
    : `${shiftId}: the ride after the real trip starts ${gap}s after it, short of the ${needed}s from its drop-off`];
}

function checkDutyPair(travel: TravelModel, margins: MarginOptions, base: GeoPoint, shiftId: string, nth: number, prev: DutyItem, next: DutyItem): string[] {
  const gap = (next.startMs - prev.endMs) / 1000;
  if (gap < 0) return [`${shiftId}: ${itemLabel(prev)} and ${itemLabel(next)} overlap`];
  if (prev.kind === 'ride' && next.kind === 'ride') {
    return isNoteRide(prev.ride) || isNoteRide(next.ride)
      ? checkNoteBoundary(travel, margins, base, shiftId, nth, prev.ride, next.ride, gap)
      : checkApproachLegs(travel, margins, shiftId, nth, prev.ride, next.ride, gap);
  }
  // Two fixed rides side by side hold nothing between them but their own times.
  return isFixedItem(prev) && isFixedItem(next) ? [] : checkTripBoundary(travel, margins, shiftId, prev, next, gap);
}

function checkTripOpening(shift: SimShift, trip: EmbeddedTrip, base: GeoPoint, travel: TravelModel, margins: MarginOptions): string[] {
  const leg = travel.drive(base, trip.pickup, localHour(trip.startMs));
  if (!leg) return [`${shift.id}: no ${travel.source} route from the base to the pickup of the real trip ${trip.tripId}`];
  const gap = (trip.startMs - shift.startMs) / 1000;
  const needed = pickupDriveSeconds(leg.seconds, margins);
  return gap < needed ? [`${shift.id}: the real trip ${trip.tripId} starts ${gap}s after the shift, short of the ${needed}s the drive from the base and its margin need`] : [];
}

function checkTripClosing(shift: SimShift, trip: EmbeddedTrip, base: GeoPoint, travel: TravelModel, margins: MarginOptions): string[] {
  const leg = returnDrive(travel, base, trip.dropoff, trip.endMs);
  if (!leg) return [`${shift.id}: no ${travel.source} route from the drop-off of the real trip ${trip.tripId} back to the base`];
  const out: string[] = [];
  if (shift.endMs < trip.endMs + leg.seconds * 1000) out.push(`${shift.id}: the shift ends before the car is back at the base`);
  const needed = emptyDriveSeconds(leg.seconds, margins);
  const due = shift.plannedEndMs ?? shift.endMs;
  if (trip.endMs + needed * 1000 > due) out.push(`${shift.id}: the drive back to the base and its margin need ${needed}s, more than the ${(due - trip.endMs) / 1000}s left of the shift after the real trip ${trip.tripId}`);
  return out;
}

/**
 * A shift with real trips built into it (28.12.2026) is read back as one time-ordered sequence of its rides and
 * its trips. A trip is a fixed ride: the ride before reaches its pickup in time, the ride after starts from its
 * drop-off, and two fixed rides side by side are not compared. It lies inside the shift and overlaps nothing.
 */
function checkEmbeddedShift(shift: SimShift, rides: readonly SimRide[], base: GeoPoint, travel: TravelModel, margins: MarginOptions, closes: boolean): string[] {
  const items = dutyItems(shift, rides);
  if (items.length === 0) return [];
  const out = (shift.embedded ?? []).flatMap(trip => checkTripSpan(shift, trip));
  const first = items[0];
  const last = items[items.length - 1];
  if (first.kind === 'trip') out.push(...checkTripOpening(shift, first.trip, base, travel, margins));
  else {
    out.push(...checkOpeningLegs([shift], [first.ride], base, travel, margins));
    if (!isNoteRide(first.ride) && (first.ride.vehiclePosition.lat !== base.lat || first.ride.vehiclePosition.lon !== base.lon)) out.push(`${shift.id}: the first ride does not start from the base`);
  }
  for (const item of items) if (item.kind === 'ride') out.push(...checkRideRoute(travel, shift.id, item.ride));
  for (let i = 1; i < items.length; i++) out.push(...checkDutyPair(travel, margins, base, shift.id, i + 1, items[i - 1], items[i]));
  if (closes) out.push(...(last.kind === 'trip' ? checkTripClosing(shift, last.trip, base, travel, margins) : checkClosingLegs([shift], [last.ride], base, travel, margins)));
  return out;
}

/**
 * Every rule of the brief, read back from the output. Empty means the month is
 * physically consistent under `travel` — the model it was built with. Checked
 * against another model it can fail, and that is a finding about the two
 * models, not about the month: `routeCheck.ts` reports it as such.
 */
export function validateRides(
  month: GeneratedMonth,
  base: GeoPoint,
  travel: TravelModel = ESTIMATE_TRAVEL_MODEL,
  margins: MarginOptions = DEFAULT_OPTIONS,
  // The weeks generator keeps 240 to 360; the calendar month passes its own (no floor).
  limits: ShiftLengthLimits = SHIFT_LIMITS,
  /** The company requires the car back at the base (round 8, D8); the calendar month passes its setting. */
  returnToBase = false,
): string[] {
  // A part 1 returns to the base for its break even when the company does not require it.
  const closing = returnToBase ? month.shifts : month.shifts.filter(s => s.endsAtBase === true);
  // A shift with real trips is read back whole by `checkEmbeddedShift`; the walks below never see it.
  const embedded = month.shifts.filter(s => (s.embedded?.length ?? 0) > 0);
  const embeddedIds = new Set(embedded.map(s => s.id));
  const plainShifts = embedded.length === 0 ? month.shifts : month.shifts.filter(s => !embeddedIds.has(s.id));
  const plainRides = embedded.length === 0 ? month.rides : month.rides.filter(r => !embeddedIds.has(r.shiftId));
  const plainClosing = embedded.length === 0 ? closing : closing.filter(s => !embeddedIds.has(s.id));
  const closingIds = new Set(closing.map(s => s.id));
  return [
    ...checkWholeMilliseconds(month.rides),
    ...checkShiftLengths(month.shifts, limits),
    ...checkVehicleDays(month.shifts),
    ...checkOpeningLegs(plainShifts, plainRides, base, travel, margins),
    ...checkRideChain(plainRides, base, travel, margins),
    ...(plainClosing.length > 0 ? checkClosingLegs(plainClosing, plainRides, base, travel, margins) : []),
    ...embedded.flatMap(s => checkEmbeddedShift(s, month.rides, base, travel, margins, closingIds.has(s.id))),
  ];
}
