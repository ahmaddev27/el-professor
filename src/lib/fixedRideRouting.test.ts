import { describe, expect, it } from 'vitest';
import type { RouteBatchAnswer } from '../../supabase/functions/_shared/travel-route-core';
import { FIXED_ROUTING_NEAR, FIXED_ROUTING_SPREAD, locateFixedAddresses, routeFixedRides } from './fixedRideRouting';
import { addressKey } from '../utils/simulatedRides/fixedPlaces';
import { haversineKm } from '../utils/simulatedRides/geo';
import {
  buildRoutedMatrix, matrixTravelModel, pointKey, selectFixedRidePairs, selectRoutingPairs, type RoutingPair,
} from '../utils/simulatedRides/travelModel';
import type { AddressLocator, LocatedAddress, TravelRouter } from '../utils/travelRouting/prefetch';
import type { GeoPoint } from '../utils/simulatedRides/types';

/** 28.12.2026: the fixed rides' places, located and routed before the month runs. Invented points and streets. */

const BASE: GeoPoint = { lat: 51.1657, lon: 7.0671 };
const grid = (n: number): GeoPoint[] => Array.from({ length: n }, (_, i) => ({ lat: 51.12 + (i % 10) * 0.009, lon: 7.0 + Math.floor(i / 10) * 0.013 }));
const ROUTED = grid(60);
const noSleep = async (): Promise<void> => {};
const P: GeoPoint = { lat: 51.15, lon: 7.05 };
const D: GeoPoint = { lat: 51.175, lon: 7.08 };
const keyOf = (pair: RoutingPair): string => `${pointKey(pair.from)}>${pointKey(pair.to)}`;

/** A router whose drive time is the straight line at a city speed; it counts the pairs it was asked. */
function lineRouter(): TravelRouter & { asked: number } {
  const r = {
    asked: 0,
    route: async (pairs: readonly { id: string; from: GeoPoint; to: GeoPoint }[]): Promise<RouteBatchAnswer> => {
      r.asked += pairs.length;
      return {
        ok: true, dataVersion: null,
        results: pairs.map(p => {
          const km = haversineKm(p.from, p.to) * 1.35;
          return { id: p.id, kind: 'route' as const, durationSeconds: (km / 18) * 3600 + 20, distanceMeters: km * 1000, snapMeters: [2, 2] as const };
        }),
      };
    },
  };
  return r as TravelRouter & { asked: number };
}

/** A locator that places the texts it knows, and records what it was asked. */
function fakeLocator(known: Record<string, GeoPoint>, fails = false): AddressLocator & { asked: string[][] } {
  const l = {
    asked: [] as string[][],
    locate: async (addresses: readonly string[]): Promise<ReadonlyMap<string, LocatedAddress>> => {
      l.asked.push([...addresses]);
      if (fails) throw new Error('cache read failed');
      return new Map(addresses.map(a => [a, known[a]
        ? { kind: 'located' as const, point: known[a], precision: 'exact' as const }
        : { kind: 'unlocated' as const, reason: 'not_found' }]));
    },
  };
  return l;
}

describe('locating the fixed rides’ addresses', () => {
  const A = 'Teststraße 5, 42651 Teststadt';
  const B = 'Probeweg 12, 42697 Teststadt';

  it('keeps a located text under its key, leaves an unlocated one out, and asks each address once', async () => {
    const locator = fakeLocator({ [A]: { lat: 51.19, lon: 7.03 } });
    const out = await locateFixedAddresses([A, B, 'teststraße 5,  42651 Teststadt', 'Nirgendwo 1', ''], locator);
    expect([...out.points.entries()]).toEqual([[addressKey(A), { lat: 51.19, lon: 7.03 }]]);
    expect(out).toMatchObject({ asked: 3, stop: null });
    expect(locator.asked).toHaveLength(1);
    expect(locator.asked[0]).toHaveLength(3);
  });

  it('asks nothing when the switch is off, and says so', async () => {
    expect(await locateFixedAddresses([A, B], null)).toMatchObject({ asked: 2, stop: 'locator_off' });
    expect((await locateFixedAddresses([A, B], null)).points.size).toBe(0);
  });

  it('a locator that fails gives no place, and says so', async () => {
    const out = await locateFixedAddresses([A], fakeLocator({ [A]: { lat: 51.19, lon: 7.03 } }, true));
    expect(out).toMatchObject({ asked: 1, stop: 'locator_failed' });
    expect(out.points.size).toBe(0);
  });

  it('asks nothing for a month without fixed rides', async () => {
    const locator = fakeLocator({});
    expect(await locateFixedAddresses([], locator)).toMatchObject({ asked: 0, stop: null });
    expect(locator.asked).toEqual([]);
  });
});

describe('the pairs a fixed ride is routed with', () => {
  const opts = { near: 5, spread: 3 };

  it('the base to the pickup, routed points to the pickup, the drop-off to routed points and to the base', () => {
    const pairs = selectFixedRidePairs([{ pickup: P, dropoff: D }], ROUTED, BASE, opts);
    const keys = new Set(pairs.map(keyOf));
    expect(keys.has(`${pointKey(BASE)}>${pointKey(P)}`)).toBe(true);
    expect(keys.has(`${pointKey(D)}>${pointKey(BASE)}`)).toBe(true);
    const into = pairs.filter(p => pointKey(p.to) === pointKey(P) && pointKey(p.from) !== pointKey(BASE)).map(p => pointKey(p.from));
    const outOf = pairs.filter(p => pointKey(p.from) === pointKey(D) && pointKey(p.to) !== pointKey(BASE)).map(p => pointKey(p.to));
    expect(into).toHaveLength(8);
    expect(outOf).toHaveLength(8);
    const nearestTo = (x: GeoPoint): string[] => [...ROUTED].sort((a, b) => haversineKm(x, a) - haversineKm(x, b)).slice(0, 5).map(pointKey);
    for (const k of nearestTo(P)) expect(into).toContain(k);
    for (const k of nearestTo(D)) expect(outOf).toContain(k);
    // Nothing the ride does not need: no drive from the pickup, none into the drop-off, not its own unless asked.
    expect(pairs.filter(p => pointKey(p.from) === pointKey(P))).toEqual([]);
    expect(pairs.filter(p => pointKey(p.to) === pointKey(D))).toEqual([]);
    expect(pairs).toHaveLength(2 + 8 + 8);
  });

  it('its own drive only when asked, a pair asked once, and nothing between two fixed rides', () => {
    const P2: GeoPoint = { lat: 51.155, lon: 7.06 };
    const D2: GeoPoint = { lat: 51.16, lon: 7.07 };
    const pairs = selectFixedRidePairs([{ pickup: P, dropoff: D, ownLeg: true }, { pickup: P, dropoff: D }, { pickup: P2, dropoff: D2 }], ROUTED, BASE, opts);
    const keys = pairs.map(keyOf);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain(`${pointKey(P)}>${pointKey(D)}`);
    expect(keys).not.toContain(`${pointKey(P2)}>${pointKey(D2)}`);
    const fixed = new Set([P, D, P2, D2].map(pointKey));
    expect(pairs.filter(p => fixed.has(pointKey(p.from)) && fixed.has(pointKey(p.to))).map(keyOf)).toEqual([`${pointKey(P)}>${pointKey(D)}`]);
  });

  it('asks nothing for a place that is already a routed point or the base', () => {
    expect(selectFixedRidePairs([{ pickup: ROUTED[3], dropoff: BASE }], ROUTED, BASE, opts)).toEqual([]);
  });

  it('does not depend on the order the rides or the points come in', () => {
    const rides = [{ pickup: P, dropoff: D }, { pickup: D, dropoff: P }];
    const one = selectFixedRidePairs(rides, ROUTED, BASE, opts).map(keyOf);
    const two = selectFixedRidePairs([...rides].reverse(), [...ROUTED].reverse(), BASE, opts).map(keyOf);
    expect(two).toEqual(one);
  });
});

describe('routing the fixed rides under the month model', () => {
  it('the month model answers what it answered before, and the fixed ride is reachable from the base and its neighbours', async () => {
    const router = lineRouter();
    const main = matrixTravelModel(await buildRoutedMatrix([...ROUTED, BASE], router, { sleep: noSleep, pairs: selectRoutingPairs(ROUTED, BASE, { near: 8, spread: 4 }) }));
    expect(main.drive(BASE, P, 10)).toBeNull();
    const before = router.asked;
    const travel = (await routeFixedRides({ rides: [{ pickup: P, dropoff: D }], routed: ROUTED, base: BASE, travel: main, router, sleep: noSleep }))!;
    expect(router.asked - before).toBe(2 * (1 + FIXED_ROUTING_NEAR + FIXED_ROUTING_SPREAD));
    expect(travel.drive(BASE, P, 10)).not.toBeNull();
    expect(travel.drive(D, BASE, 10)).not.toBeNull();
    const nearest = (x: GeoPoint): GeoPoint => [...ROUTED].sort((a, b) => haversineKm(x, a) - haversineKm(x, b))[0];
    expect(travel.drive(nearest(P), P, 10)).not.toBeNull();
    expect(travel.drive(D, nearest(D), 10)).not.toBeNull();
    for (const [a, b] of [[ROUTED[0], ROUTED[1]], [BASE, ROUTED[7]], [ROUTED[12], BASE]] as const) expect(travel.drive(a, b, 10)).toEqual(main.drive(a, b, 10));
    expect(travel.source).toBe(main.source);
  });

  it('asks nothing without a located ride, and nothing for the labelled estimate (which answers every pair)', async () => {
    const router = lineRouter();
    const main = matrixTravelModel(await buildRoutedMatrix([...ROUTED.slice(0, 5), BASE], router, { sleep: noSleep }));
    const asked = router.asked;
    expect(await routeFixedRides({ rides: [], routed: ROUTED, base: BASE, travel: main, router, sleep: noSleep })).toBe(main);
    expect(await routeFixedRides({ rides: [{ pickup: P, dropoff: D }], routed: ROUTED, base: BASE, travel: undefined, router, sleep: noSleep })).toBeUndefined();
    expect(router.asked).toBe(asked);
  });
});
