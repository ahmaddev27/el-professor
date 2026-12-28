import {
  MAX_PAIRS_PER_CALL,
  MAX_SIM_PAIRS_PER_CALL,
  type GeoPoint as RouteGeoPoint,
  type RouteBatchAnswer,
  type RoutePair,
} from '../../../supabase/functions/_shared/travel-route-core';
import { labelHash, orderForVerification } from '../../../supabase/functions/_shared/sim-address-order';
import { MAX_SNAP_METERS, osrmSourceLabel } from '../travelRouting/estimate';
import type { TravelRouter } from '../travelRouting/prefetch';
import { driveSeconds, rideSeconds, roadKm } from './geo';
import type { GeoPoint, PoolAddress } from './types';

/**
 * Where the generator's drive times come from (external audit round 4).
 *
 * ## The defect this exists to fix, measured
 *
 * The generator used to know one model of the road: the straight line times
 * 1.3, at 21, 28 or 36 km/h by the hour (`geo.ts`). An auditor checked a
 * generated month with Nominatim and Valhalla and found 60 transitions where
 * the gap the generator left between two rides of one vehicle was shorter than
 * a routed drive from the previous Zielort to the next Abholort — 2.98 road km
 * that Valhalla needs 717 s for, in a gap of 185 s. Every one of those gaps
 * satisfied the generator's own rule; the rule was the problem. The road in
 * the Bergisches Land is longer than the line, and slower than 28 km/h, on
 * exactly the short urban hops a taxi makes.
 *
 * The owner's decision of 29.10.2026 forbids fixing that by turning the speed
 * constants down until the warnings go away. So the times now come from a
 * routing service, measured once per address pool, and the constants stay
 * what they were: the labelled fallback when no service answered.
 *
 * ## What a model answers, and what it never answers
 *
 * A leg is a measured or estimated drive between two points. `null` means no
 * route is known — the service said `no_route`, timed out, or put a point
 * hundreds of metres from any road — and the generator then does not use that
 * pair at all. It never reads a missing leg as zero: a zero is the one number
 * that makes every gap pass. The same point to itself is a real zero (a
 * passenger picked up where the last one got out), and only that.
 *
 * The routing service has no traffic (OSRM's car profile is free flow), so a
 * measured model ignores the hour. That is a floor and is recorded as such in
 * the workbook's source sheet; it is not dressed up as a rush-hour time.
 */

export interface TravelLeg {
  /** Whole seconds. */
  seconds: number;
  /** Road kilometres. */
  km: number;
}

export interface TravelModel {
  /** `osrm`, `osrm@2026-10`, `estimate:haversine-x1.3`, or a test's own label. Printed on every check. */
  readonly source: string;
  /** True only when every answer comes from a routing service. An estimate is never called a measurement. */
  readonly measured: boolean;
  /** An empty vehicle from `from` to `to`, no handling time. Null when no route is known. */
  drive(from: GeoPoint, to: GeoPoint, hour: number): TravelLeg | null;
  /** A ride with a passenger, boarding and alighting included. Null when no route is known. */
  ride(from: GeoPoint, to: GeoPoint, hour: number): TravelLeg | null;
}

export const ESTIMATE_SOURCE = 'estimate:haversine-x1.3';

/**
 * Today's model, unchanged and labelled: the straight line times 1.3 at a city
 * speed. It is the default so that every caller that passes no model gets the
 * month it got before, ride for ride; `travelModel.test.ts` pins that.
 */
export const ESTIMATE_TRAVEL_MODEL: TravelModel = {
  source: ESTIMATE_SOURCE,
  measured: false,
  drive: (from, to, hour) => {
    const km = roadKm(from, to);
    return { seconds: driveSeconds(km, hour), km };
  },
  ride: (from, to, hour) => {
    const km = roadKm(from, to);
    return { seconds: rideSeconds(km, hour), km };
  },
};

/** Boarding and alighting on top of the routed drive, the 120 s `rideSeconds` has always carried. */
export const RIDE_HANDLING_SECONDS = 120;

/**
 * A point object's key as it was last computed, with the coordinates it was
 * computed from. A calendar month asks for the keys of the same few thousand
 * point objects millions of times, and `toFixed` was a third of its time
 * (16.12.2026). The remembered key is used only while the object still holds
 * those coordinates, so a point that moves is keyed where it is now.
 */
const KEYS = new WeakMap<GeoPoint, { lat: number; lon: number; key: string }>();

/** Six decimals: about 11 cm, finer than any address point, coarse enough to survive a JSON round trip. */
export function pointKey(p: GeoPoint): string {
  const known = KEYS.get(p);
  if (known && known.lat === p.lat && known.lon === p.lon) return known.key;
  const key = `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
  KEYS.set(p, { lat: p.lat, lon: p.lon, key });
  return key;
}

export const legKey = (from: GeoPoint, to: GeoPoint): string => `${pointKey(from)}>${pointKey(to)}`;

/** A routed matrix over a set of points, as it is kept and as it is printed. */
export interface RoutedMatrix {
  source: string;
  /** ISO 8601, when the routes were asked. */
  computedAt: string;
  points: GeoPoint[];
  /** Ordered pairs that have a measured route. `seconds` as the service answered it. */
  legs: Record<string, TravelLeg>;
  /** Ordered pairs that do not, with the reason. A pair is in exactly one of the two. */
  failures: Record<string, string>;
}

/**
 * A model over a measured matrix. A pair outside the matrix has no route —
 * there is no fallback to the estimate inside a measured model, because a
 * month built from two models at once could not say which of its gaps were
 * measured.
 */
export function matrixTravelModel(matrix: RoutedMatrix): TravelModel {
  // The legs by their two point keys, read once: the joined key was built and
  // hashed again on every question. A key's first '>' splits it, because a
  // point key holds none, so a pair is found here exactly when its joined key is
  // in `legs`. The model reads the matrix as it is when the model is made.
  const index = new Map<string, Map<string, TravelLeg>>();
  for (const [key, leg] of Object.entries(matrix.legs)) {
    const cut = key.indexOf('>');
    if (cut < 0) continue;
    const from = key.slice(0, cut);
    let row = index.get(from);
    if (!row) index.set(from, (row = new Map()));
    row.set(key.slice(cut + 1), leg);
  }
  const look = (fromKey: string, toKey: string): TravelLeg | null => {
    if (fromKey === toKey) return { seconds: 0, km: 0 };
    const leg = index.get(fromKey)?.get(toKey);
    if (!leg || !Number.isFinite(leg.seconds) || !Number.isFinite(leg.km) || leg.seconds < 0 || leg.km < 0) return null;
    // A measured route between two distinct points that takes no time is not
    // a route; it is the zero this module exists to keep out.
    if (leg.seconds === 0) return null;
    return { seconds: Math.ceil(leg.seconds), km: leg.km };
  };
  return {
    source: matrix.source,
    measured: true,
    drive: (from, to) => look(pointKey(from), pointKey(to)),
    ride: (from, to) => {
      const fromKey = pointKey(from);
      const toKey = pointKey(to);
      if (fromKey === toKey) return null;
      const leg = look(fromKey, toKey);
      return leg ? { seconds: leg.seconds + RIDE_HANDLING_SECONDS, km: leg.km } : null;
    },
  };
}

/**
 * Two measured models read as one: the first answers where it can, the second
 * only where the first has no route. Both must be measured, so a pair is never
 * answered by an estimate inside a measured model; the label is the first's,
 * because both came from the same service.
 */
export function layeredTravelModel(first: TravelModel, second: TravelModel): TravelModel {
  if (!first.measured || !second.measured) throw new Error('layeredTravelModel: both models must be measured');
  return {
    source: first.source,
    measured: true,
    drive: (from, to, hour) => first.drive(from, to, hour) ?? second.drive(from, to, hour),
    ride: (from, to, hour) => first.ride(from, to, hour) ?? second.ride(from, to, hour),
  };
}

/**
 * The addresses that get routed: `max` of the pool, chosen by a hash of their
 * label.
 *
 * Every ordered pair is one request to a routing service that runs on another
 * product's server behind a 40-a-second gateway, so the matrix cannot cover a
 * pool of three hundred (ninety thousand requests). A hash keeps the choice
 * stable for a pool — the matrix is computed once and reused for every seed —
 * and keeps the pool's own density: points sit where the city's addresses sit,
 * which a "farthest point first" choice would not.
 */
export function selectRoutingPoints(pool: readonly PoolAddress[], max: number): PoolAddress[] {
  const unique = new Map<string, PoolAddress>();
  for (const a of pool) if (!unique.has(pointKey(a))) unique.set(pointKey(a), a);
  return [...unique.values()]
    .map(a => ({ a, h: labelHash(a.label) }))
    .sort((x, y) => x.h - y.h || x.a.label.localeCompare(y.a.label))
    .slice(0, Math.max(0, max))
    .map(x => x.a);
}

/**
 * The order the pool is verified in (25.12.2026): every label once, in
 * `selectRoutingPoints`' hash order, with no merge by point.
 *
 * A house-number neighbour carries its source's point until the geocoder
 * answers for it (`addressNeighbours.ts`), so a merge by point before the
 * check folded every neighbour into its source and none was ever asked about:
 * 78 candidates went in and 2 came out. Points are merged after the check, on
 * the geocoder's own points (`prepareRouting`). For a pool whose labels and
 * points are all distinct this is `selectRoutingPoints(pool, pool.length)`
 * exactly, so its verification chunks, and their cache keys, are unchanged.
 *
 * The rule lives in `supabase/functions/_shared/sim-address-order.ts` (26.12.2026), the
 * one copy the pre-warmer job reads too; it sorts one packed number per label instead
 * of an object per label, with the same output.
 */
export { orderForVerification };

/** One ordered pair to route: from where, to where. */
export interface RoutingPair { from: GeoPoint; to: GeoPoint }

/**
 * The ordered pairs a month over `points` needs measured, when measuring every
 * pair would cost too many calls (12.12.2026).
 *
 * A full matrix grows with the square of the pool, so the screen used to route
 * only 64 of a pool's addresses. A pair outside the matrix has no route and the
 * generator never draws it, so every month drew its rides from those 64: on
 * production a 240-address pool gave a month of 1,680 rides with 64 distinct
 * Abholorte and 64 Zielorte, one of them 48 times.
 *
 * Each point instead gets
 * - its `near` nearest, ranked by the line the generator's own search ranks by,
 *   because the next pickup is searched among the last drop-off's nearest;
 * - `spread` more, taken evenly across the rest by distance rank, because a
 *   drop-off is searched by ride length, from the next street to the next town;
 * - the base, in both directions, because a shift starts and ends there.
 *
 * A pool no bigger than `near + spread + 1` gets every pair, as before. The
 * choice depends on the points and not on their order, so a pool's matrix is
 * computed once and read from the cache after that.
 */
export function selectRoutingPairs(
  points: readonly GeoPoint[],
  base: GeoPoint,
  options: { near: number; spread: number },
): RoutingPair[] {
  const baseKey = pointKey(base);
  const unique = new Map<string, GeoPoint>();
  for (const p of points) if (pointKey(p) !== baseKey && !unique.has(pointKey(p))) unique.set(pointKey(p), p);
  const ordered = [...unique.entries()].sort(([a], [b]) => compareText(a, b)).map(([, p]) => p);

  const pairs: RoutingPair[] = [];
  for (const from of ordered) {
    pairs.push({ from: base, to: from }, { from, to: base });
    const ranked = ordered
      .filter(to => to !== from)
      .map(to => ({ to, km: roadKm(from, to), key: pointKey(to) }))
      .sort((x, y) => x.km - y.km || compareText(x.key, y.key))
      .map(x => x.to);
    for (const to of nearAndSpread(ranked, options.near, options.spread)) pairs.push({ from, to });
  }
  return pairs;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A fixed ride's two located places, and whether its own drive is measured too (a real trip without stored kilometres). */
export interface FixedRidePoints { pickup: GeoPoint; dropoff: GeoPoint; ownLeg?: boolean }

/**
 * The ordered pairs that let a month already routed over `points` drive to and from its fixed rides
 * (28.12.2026): rides typed on a note and real trips whose two addresses were located. A fixed ride gets
 * - the drive from the base to its pickup and from its drop-off to the base, which open, close and break a duty;
 * - the drive to its pickup from its `near` nearest routed points and `spread` more across the rest, because the
 *   ride before it must end where the car can still reach the pickup in time;
 * - the drive from its drop-off to as many, because the ride after it is searched among the drop-off's nearest;
 * - its own drive, when `ownLeg` asks for it.
 * Two fixed rides side by side keep the times they have, so no pair joins two of them. A pair is asked once,
 * and the choice does not depend on the order the rides or the points come in.
 */
export function selectFixedRidePairs(
  rides: readonly FixedRidePoints[],
  points: readonly GeoPoint[],
  base: GeoPoint,
  options: { near: number; spread: number },
): RoutingPair[] {
  const baseKey = pointKey(base);
  const routed = new Map<string, GeoPoint>();
  for (const p of points) if (pointKey(p) !== baseKey && !routed.has(pointKey(p))) routed.set(pointKey(p), p);
  const targets = [...routed.entries()].sort(([a], [b]) => compareText(a, b)).map(([, p]) => p);
  const ranked = (from: GeoPoint): GeoPoint[] => targets
    .filter(to => pointKey(to) !== pointKey(from))
    .map(to => ({ to, km: roadKm(from, to), key: pointKey(to) }))
    .sort((x, y) => x.km - y.km || compareText(x.key, y.key))
    .map(x => x.to);
  const pairs = new Map<string, RoutingPair>();
  const add = (from: GeoPoint, to: GeoPoint): void => {
    if (pointKey(from) === pointKey(to)) return;
    const key = `${pointKey(from)}>${pointKey(to)}`;
    if (!pairs.has(key)) pairs.set(key, { from, to });
  };
  // A place that is already a routed point has all of this in the month's own matrix.
  const isNew = (p: GeoPoint): boolean => pointKey(p) !== baseKey && !routed.has(pointKey(p));
  for (const ride of rides) {
    if (ride.ownLeg) add(ride.pickup, ride.dropoff);
    if (isNew(ride.pickup)) {
      add(base, ride.pickup);
      for (const from of nearAndSpread(ranked(ride.pickup), options.near, options.spread)) add(from, ride.pickup);
    }
    if (isNew(ride.dropoff)) {
      add(ride.dropoff, base);
      for (const to of nearAndSpread(ranked(ride.dropoff), options.near, options.spread)) add(ride.dropoff, to);
    }
  }
  return [...pairs.entries()].sort(([a], [b]) => compareText(a, b)).map(([, pair]) => pair);
}

/** The first `near` of a ranked list and `spread` more at even steps through the rest; all of it when that is no more. */
function nearAndSpread<T>(ranked: readonly T[], near: number, spread: number): T[] {
  const rest = ranked.slice(Math.max(0, near));
  if (rest.length <= spread) return [...ranked];
  const picked = ranked.slice(0, Math.max(0, near));
  for (let i = 0; i < spread; i++) picked.push(rest[Math.floor(((i + 0.5) / spread) * rest.length)]);
  return picked;
}

/** Refusals that say only that the call was too big for the function that took it. */
const TOO_BIG = new Set(['too_many_pairs', 'too_large']);

/**
 * How many pairs the next call carries: what the last answer said the function
 * takes (max_pairs, at most MAX_SIM_PAIRS_PER_CALL), and 100 after an answer that
 * says nothing or a call that failed. A function that does not run osrm-sim, or
 * an older one, never says more than 100, so it never receives more.
 */
const nextCallSize = (answer: RouteBatchAnswer): number =>
  answer.ok && answer.maxPairs !== undefined
    ? Math.max(1, Math.min(Math.floor(answer.maxPairs), MAX_SIM_PAIRS_PER_CALL))
    : MAX_PAIRS_PER_CALL;

/** Reasons that say the service was busy or away, not that the pair has no road. Worth one more try. */
const RETRYABLE = new Set(['timeout', 'unreachable', 'service_error', 'rate_limited', 'function_unreachable', 'server_error', 'bad_answer']);

export interface MatrixOptions {
  now?: () => Date;
  /** Between two calls, so the gateway's budget is not spent at its ceiling. */
  pauseMs?: number;
  /** Before the one retry of the pairs that failed for a retryable reason. */
  retryDelayMs?: number;
  onProgress?: (done: number, total: number) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Route only these ordered pairs (see `selectRoutingPairs`); every ordered pair of `points` when absent. */
  pairs?: readonly RoutingPair[];
  /**
   * Legs already measured, keyed by `legKey`, reused instead of routing them
   * again - the same two points are the same deterministic OSRM drive, so a
   * requested pair found here is not asked of the router and everything else is
   * routed as before. Pass only successful legs. `source` labels the matrix when
   * every requested pair was reused and nothing was routed.
   */
  known?: { legs: Readonly<Record<string, TravelLeg>>; source?: string };
}

const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Every ordered pair of `points`, or the `pairs` given, routed through `router`, one call at a time.
 *
 * A call carries 100 pairs until an answer says the function takes more (the
 * simulator's lane on osrm-sim, answered with /table: 19.12.2026). The size
 * changes how many calls there are and nothing else: pairs are asked and
 * written in the same order, and a call refused as too big is asked again in
 * calls of 100, so the matrix is the same whatever the size.
 *
 * A pair the service answers is a leg; one it refuses, cannot route, or snaps
 * further than `MAX_SNAP_METERS` from a road is a failure with its reason —
 * the same bound the Fahrtanalyse applies, so a point the analysis would not
 * believe is not believed here either. Retryable failures get exactly one
 * more call; what still fails stays a failure and the generator will not use
 * that pair.
 */
export async function buildRoutedMatrix(
  points: readonly GeoPoint[],
  router: TravelRouter,
  options: MatrixOptions = {},
): Promise<RoutedMatrix> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => new Date());
  const pairs = options.pairs ? givenPairs(options.pairs) : everyPair(points);
  const known = options.known?.legs ?? {};

  const legs: Record<string, TravelLeg> = {};
  const failures: Record<string, string> = {};
  // A requested pair already measured is reused, not routed again; the rest is routed.
  const toRoute = pairs.filter(p => {
    const leg = known[p.id];
    if (leg) { legs[p.id] = leg; return false; }
    return true;
  });
  let dataVersion: string | null = null;
  const total = pairs.length;
  let done = total - toRoute.length;
  if (done > 0) options.onProgress?.(done, total);

  let callSize = MAX_PAIRS_PER_CALL;
  // Once a function has refused a call as too big, the rest of the run stays at 100.
  let capped = false;
  // A call the server answered wholly from its shared cache cost the routing engine and the
  // gateway nothing, so the pause that protects them is not owed before the next call.
  let lastWhollyCached = false;
  const askOnce = async (batch: typeof pairs): Promise<RouteBatchAnswer> => {
    const routePairs: RoutePair[] = batch.map((p, n) => ({ id: String(n), from: asRoutePoint(p.from), to: asRoutePoint(p.to) }));
    const answer = await router.route(routePairs);
    lastWhollyCached = answer.ok && answer.cached === answer.results.length && answer.results.length > 0;
    callSize = capped ? MAX_PAIRS_PER_CALL : nextCallSize(answer);
    if (!answer.ok) {
      for (const p of batch) failures[p.id] = answer.reason;
      return answer;
    }
    dataVersion = dataVersion ?? answer.dataVersion;
    const byId = new Map(answer.results.map(r => [r.id, r]));
    batch.forEach((p, n) => {
      const result = byId.get(String(n));
      delete failures[p.id];
      if (!result) { failures[p.id] = 'not_answered'; return; }
      if (result.kind === 'unavailable') { failures[p.id] = result.reason; return; }
      if (result.snapMeters.some(snap => snap > MAX_SNAP_METERS)) { failures[p.id] = 'too_far_from_road'; return; }
      if (!(result.durationSeconds > 0) || !Number.isFinite(result.distanceMeters)) { failures[p.id] = 'bad_answer'; return; }
      legs[p.id] = { seconds: result.durationSeconds, km: result.distanceMeters / 1000 };
    });
    return answer;
  };

  /** Asks `list` in calls of the current size, pausing between calls; `onBatch` after each part of the list is settled. */
  const askAll = async (list: typeof pairs, onBatch?: (count: number) => void): Promise<void> => {
    let i = 0;
    while (i < list.length) {
      if (i > 0 && options.pauseMs && !lastWhollyCached) await sleep(options.pauseMs);
      const batch = list.slice(i, i + callSize);
      const answer = await askOnce(batch);
      // A call the function would not take whole is asked again in calls of 100,
      // each of which it always takes, instead of failing for a reason no retry helps.
      if (!answer.ok && TOO_BIG.has(answer.reason) && batch.length > MAX_PAIRS_PER_CALL) {
        capped = true;
        callSize = MAX_PAIRS_PER_CALL;
        for (let j = 0; j < batch.length; j += MAX_PAIRS_PER_CALL) {
          if (options.pauseMs && !lastWhollyCached) await sleep(options.pauseMs);
          await askOnce(batch.slice(j, j + MAX_PAIRS_PER_CALL));
        }
      }
      i += batch.length;
      onBatch?.(batch.length);
    }
  };

  await askAll(toRoute, count => {
    done += count;
    options.onProgress?.(done, total);
  });

  const retry = toRoute.filter(p => RETRYABLE.has(failures[p.id] ?? ''));
  if (retry.length > 0) {
    await sleep(options.retryDelayMs ?? 5000);
    await askAll(retry);
  }

  return {
    source: dataVersion !== null ? osrmSourceLabel(dataVersion) : (options.known?.source ?? osrmSourceLabel(null)),
    computedAt: now().toISOString(),
    points: points.map(p => ({ lat: p.lat, lon: p.lon })),
    legs,
    failures,
  };
}

type MatrixPair = { id: string; from: GeoPoint; to: GeoPoint };

function everyPair(points: readonly GeoPoint[]): MatrixPair[] {
  const pairs: MatrixPair[] = [];
  points.forEach((from, i) => points.forEach((to, j) => {
    if (i !== j && pointKey(from) !== pointKey(to)) pairs.push({ id: legKey(from, to), from, to });
  }));
  return pairs;
}

/** The pairs as given, each asked once, never a point to itself. */
function givenPairs(given: readonly RoutingPair[]): MatrixPair[] {
  const seen = new Set<string>();
  const pairs: MatrixPair[] = [];
  for (const { from, to } of given) {
    const id = legKey(from, to);
    if (pointKey(from) === pointKey(to) || seen.has(id)) continue;
    seen.add(id);
    pairs.push({ id, from, to });
  }
  return pairs;
}

function asRoutePoint(p: GeoPoint): RouteGeoPoint {
  return { lat: Number(p.lat.toFixed(6)), lon: Number(p.lon.toFixed(6)) };
}

/** How much of a matrix was measured, for the source sheet and the screen. */
export function matrixCoverage(matrix: RoutedMatrix): { pairs: number; routed: number; failed: number; byReason: Record<string, number> } {
  const byReason: Record<string, number> = {};
  for (const reason of Object.values(matrix.failures)) byReason[reason] = (byReason[reason] ?? 0) + 1;
  const routed = Object.keys(matrix.legs).length;
  const failed = Object.keys(matrix.failures).length;
  return { pairs: routed + failed, routed, failed, byReason };
}
