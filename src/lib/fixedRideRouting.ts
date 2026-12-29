import type { AddressLocator, TravelRouter } from '../utils/travelRouting/prefetch';
import { addressKey, type AddressPoints } from '../utils/simulatedRides/fixedPlaces';
import {
  buildRoutedMatrix, layeredTravelModel, matrixTravelModel, selectFixedRidePairs, type FixedRidePoints, type TravelModel,
} from '../utils/simulatedRides/travelModel';
import type { GeoPoint } from '../utils/simulatedRides/types';

/**
 * The places of a month's fixed rides (28.12.2026): rides typed on a note and real trips, whose
 * generated neighbours drive to the pickup and from the drop-off. Their address texts are located and
 * the drives to and from them routed before the month runs.
 *
 * Both go the Fahrtanalyse's way, because these are passengers' addresses: the locator is the company's
 * own (its address cache first, each address asked once; `useFixedRideLocator`, not behind the
 * Fahrtanalyse's switch since 29.12.2026); the routes are asked on the default lane, which keeps nothing, never on the simulator's lane,
 * whose cache companies share. Nothing here refuses a month: an address not located, a locator that is
 * off or fails, a pair without a road each leave a ride where it stood before (a typed ride at the base
 * anchor), and the month says so.
 */

/** As many routed points each fixed place is joined to, each way: the nearest, and a spread across the rest. */
export const FIXED_ROUTING_NEAR = 16;
export const FIXED_ROUTING_SPREAD = 8;

/** Why no place was located: the owner's switch is off, or the locator failed. */
export type LocateStop = 'locator_off' | 'locator_failed';

export interface LocatedAddresses {
  /** The located point of each address text, by its key. */
  points: AddressPoints;
  /** Distinct address texts asked. */
  asked: number;
  stop: LocateStop | null;
}

/** Locates the texts with the company's locator; null (the switch is off) asks nothing. */
export async function locateFixedAddresses(texts: readonly string[], locator: AddressLocator | null): Promise<LocatedAddresses> {
  const keys = [...new Set(texts.map(addressKey).filter(key => key !== ''))].sort();
  const points = new Map<string, GeoPoint>();
  if (keys.length === 0) return { points, asked: 0, stop: null };
  if (!locator) return { points, asked: keys.length, stop: 'locator_off' };
  const textOf = new Map<string, string>();
  for (const text of texts) if (!textOf.has(addressKey(text)) && addressKey(text) !== '') textOf.set(addressKey(text), text);
  let answers;
  try {
    answers = await locator.locate(keys.map(key => textOf.get(key) as string));
  } catch {
    return { points, asked: keys.length, stop: 'locator_failed' };
  }
  for (const [text, answer] of answers) if (answer.kind === 'located') points.set(addressKey(text), answer.point);
  return { points, asked: keys.length, stop: null };
}

/**
 * The month's model with the fixed rides' drives under it. The routed matrix answers first and is never
 * changed; the fixed legs answer only the pairs it has no route for. Without a measured model (the labelled
 * estimate, which answers every pair) nothing is asked.
 */
export async function routeFixedRides(args: {
  rides: readonly FixedRidePoints[];
  routed: readonly GeoPoint[];
  base: GeoPoint;
  travel: TravelModel | undefined;
  router: TravelRouter;
  sleep?: (ms: number) => Promise<void>;
  pauseMs?: number;
}): Promise<TravelModel | undefined> {
  const { rides, routed, base, travel, router } = args;
  if (!travel || rides.length === 0) return travel;
  const pairs = selectFixedRidePairs(rides, routed, base, { near: FIXED_ROUTING_NEAR, spread: FIXED_ROUTING_SPREAD });
  if (pairs.length === 0) return travel;
  const matrix = await buildRoutedMatrix([...rides.flatMap(r => [r.pickup, r.dropoff]), ...routed, base], router, {
    pairs, ...(args.sleep ? { sleep: args.sleep } : {}), ...(args.pauseMs !== undefined ? { pauseMs: args.pauseMs } : {}),
  });
  return layeredTravelModel(travel, matrixTravelModel(matrix));
}
