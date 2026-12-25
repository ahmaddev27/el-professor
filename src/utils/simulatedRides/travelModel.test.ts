import { describe, expect, it } from 'vitest';
import type { RouteBatchAnswer, RoutePair } from '../../../supabase/functions/_shared/travel-route-core';
import type { TravelRouter } from '../travelRouting/prefetch';
import { driveSeconds, haversineKm, rideSeconds, roadKm } from './geo';
import {
  ESTIMATE_SOURCE,
  ESTIMATE_TRAVEL_MODEL,
  RIDE_HANDLING_SECONDS,
  buildRoutedMatrix,
  layeredTravelModel,
  matrixCoverage,
  matrixTravelModel,
  orderForVerification,
  pointKey,
  selectRoutingPairs,
  selectRoutingPoints,
  type RoutedMatrix,
  type RoutingPair,
} from './travelModel';
import type { GeoPoint, PoolAddress } from './types';

const A: GeoPoint = { lat: 51.1, lon: 7.0 };
const B: GeoPoint = { lat: 51.12, lon: 7.03 };
const C: GeoPoint = { lat: 51.14, lon: 7.01 };

const key = (a: GeoPoint, b: GeoPoint) => `${pointKey(a)}>${pointKey(b)}`;

/** A router that answers every pair from the straight line at 15 km/h, and records what it was asked. */
function slowRouter(options: {
  refuse?: (p: RoutePair) => string | null;
  snap?: (p: RoutePair) => number;
  batchFailure?: number[];
  /** The max_pairs each answer carries, by call number (1-based); absent means the answer says nothing. */
  maxPairs?: (call: number) => number | undefined;
  /** Refuses a call carrying more than this many pairs, as a function that does not run osrm-sim would. */
  refuseAbove?: number;
  /** The `cached` each answer carries, by call number and result count; absent means the answer says nothing. */
  cached?: (call: number, count: number) => number | undefined;
} = {}) {
  const calls: RoutePair[][] = [];
  const router: TravelRouter = {
    route: async (pairs): Promise<RouteBatchAnswer> => {
      calls.push([...pairs]);
      if (options.batchFailure?.includes(calls.length)) return { ok: false, reason: 'function_unreachable' };
      if (options.refuseAbove !== undefined && pairs.length > options.refuseAbove) return { ok: false, reason: 'too_many_pairs' };
      const maxPairs = options.maxPairs?.(calls.length);
      return {
        ok: true,
        dataVersion: '2026-10-02T00:00:00Z',
        ...(maxPairs === undefined ? {} : { maxPairs }),
        ...(options.cached?.(calls.length, pairs.length) === undefined ? {} : { cached: options.cached?.(calls.length, pairs.length) }),
        results: pairs.map(p => {
          const refused = options.refuse?.(p) ?? null;
          if (refused) return { id: p.id, kind: 'unavailable' as const, reason: refused as 'no_route' };
          const km = haversineKm(p.from, p.to) * 1.4;
          return { id: p.id, kind: 'route' as const, durationSeconds: (km / 15) * 3600, distanceMeters: km * 1000, snapMeters: [3, options.snap?.(p) ?? 4] as const };
        }),
      };
    },
  };
  return { router, calls };
}

describe('the estimate model', () => {
  it('is today\'s geo.ts model, labelled as an estimate', () => {
    for (const hour of [3, 8, 13, 17, 23]) {
      expect(ESTIMATE_TRAVEL_MODEL.drive(A, B, hour)).toEqual({ seconds: driveSeconds(roadKm(A, B), hour), km: roadKm(A, B) });
      expect(ESTIMATE_TRAVEL_MODEL.ride(A, B, hour)).toEqual({ seconds: rideSeconds(roadKm(A, B), hour), km: roadKm(A, B) });
    }
    expect(ESTIMATE_TRAVEL_MODEL.source).toBe(ESTIMATE_SOURCE);
    expect(ESTIMATE_TRAVEL_MODEL.measured).toBe(false);
  });
});

describe('a measured matrix', () => {
  const matrix: RoutedMatrix = {
    source: 'osrm@2026-10',
    computedAt: '2026-10-29T10:00:00.000Z',
    points: [A, B, C],
    legs: { [key(A, B)]: { seconds: 412.4, km: 3.1 }, [key(B, A)]: { seconds: 0, km: 0.2 } },
    failures: { [key(A, C)]: 'no_route' },
  };
  const model = matrixTravelModel(matrix);

  it('answers a measured leg in whole seconds, and a ride with its boarding time', () => {
    expect(model.drive(A, B, 8)).toEqual({ seconds: 413, km: 3.1 });
    expect(model.ride(A, B, 8)).toEqual({ seconds: 413 + RIDE_HANDLING_SECONDS, km: 3.1 });
    expect(model.measured).toBe(true);
    expect(model.source).toBe('osrm@2026-10');
  });

  it('answers no route for a failed pair and for a pair it never asked, never zero', () => {
    expect(model.drive(A, C, 8)).toBeNull();
    expect(model.drive(C, A, 8)).toBeNull();
    expect(model.ride(A, C, 8)).toBeNull();
  });

  it('reads a zero-second route between two distinct points as no route', () => {
    expect(model.drive(B, A, 8)).toBeNull();
  });

  it('is zero only for the same point, and has no ride from a point to itself', () => {
    expect(model.drive(A, { lat: 51.1, lon: 7.0 }, 8)).toEqual({ seconds: 0, km: 0 });
    expect(model.ride(A, A, 8)).toBeNull();
  });

  /**
   * The model keeps each point's key and indexes the legs once (16.12.2026, the
   * month's lookups were two thirds of its time). A point object whose
   * coordinates change between two questions is still answered for where it is
   * now. Mutation control: return the remembered key without comparing the
   * coordinates in `pointKey` and this fails.
   */
  it('answers a point object for its coordinates at the time of the question', () => {
    const moving = { ...A };
    expect(pointKey(moving)).toBe(pointKey(A));
    expect(model.drive(moving, B, 8)).toEqual({ seconds: 413, km: 3.1 });
    moving.lat = B.lat;
    moving.lon = B.lon;
    expect(pointKey(moving)).toBe(pointKey(B));
    expect(model.drive(moving, B, 8)).toEqual({ seconds: 0, km: 0 });
    expect(model.drive(moving, A, 8)).toBeNull();
  });

  it('answers exactly as a lookup by the joined key, for every leg it holds and none it does not', () => {
    const other = matrixTravelModel({ ...matrix, legs: { ...matrix.legs, 'not-a-leg': { seconds: 5, km: 1 }, [`${pointKey(A)}>`]: { seconds: 5, km: 1 } } });
    expect(other.drive(A, B, 8)).toEqual({ seconds: 413, km: 3.1 });
    expect(other.drive(B, A, 8)).toBeNull();
    expect(other.drive(A, C, 8)).toBeNull();
  });
});

describe('two measured models read as one', () => {
  const first = matrixTravelModel({ source: 'osrm@first', computedAt: '2026-12-12T10:00:00.000Z', points: [A, B, C], legs: { [key(A, B)]: { seconds: 300, km: 2 } }, failures: {} });
  const second = matrixTravelModel({ source: 'osrm@second', computedAt: '2026-12-12T10:00:00.000Z', points: [A, B, C], legs: { [key(A, B)]: { seconds: 999, km: 9 }, [key(B, C)]: { seconds: 200, km: 1.5 } }, failures: {} });
  const both = layeredTravelModel(first, second);

  it('answers from the first where it can, from the second only where the first has no route, and nothing where neither has one', () => {
    expect(both.drive(A, B, 8)).toEqual({ seconds: 300, km: 2 });
    expect(both.drive(B, C, 8)).toEqual({ seconds: 200, km: 1.5 });
    expect(both.ride(B, C, 8)).toEqual({ seconds: 200 + RIDE_HANDLING_SECONDS, km: 1.5 });
    expect(both.drive(C, A, 8)).toBeNull();
    expect(both.source).toBe('osrm@first');
    expect(both.measured).toBe(true);
  });

  it('refuses an estimate on either side', () => {
    expect(() => layeredTravelModel(first, ESTIMATE_TRAVEL_MODEL)).toThrow();
    expect(() => layeredTravelModel(ESTIMATE_TRAVEL_MODEL, second)).toThrow();
  });
});

describe('building the matrix', () => {
  const points: GeoPoint[] = Array.from({ length: 12 }, (_, i) => ({ lat: 51.1 + i * 0.004, lon: 7.0 + (i % 4) * 0.01 }));
  const noSleep = { sleep: async () => {}, now: () => new Date('2026-10-29T10:00:00Z') };

  it('asks every ordered pair once, at most 100 per call, and labels the source from the data version', async () => {
    const { router, calls } = slowRouter();
    const matrix = await buildRoutedMatrix(points, router, noSleep);
    expect(calls.every(c => c.length <= 100)).toBe(true);
    expect(calls.flat().length).toBe(12 * 11);
    expect(Object.keys(matrix.legs).length).toBe(132);
    expect(matrixCoverage(matrix)).toEqual({ pairs: 132, routed: 132, failed: 0, byReason: {} });
    expect(matrix.source).toBe('osrm@2026-10');
  });

  it('keeps the reason of every pair it could not route, and never a leg for it', async () => {
    const far = points[3];
    const { router } = slowRouter({
      refuse: p => (p.from.lat === Number(far.lat.toFixed(6)) && p.from.lon === Number(far.lon.toFixed(6)) ? 'no_route' : null),
      snap: p => (p.to.lat === Number(points[5].lat.toFixed(6)) && p.to.lon === Number(points[5].lon.toFixed(6)) ? 251 : 4),
    });
    const matrix = await buildRoutedMatrix(points, router, noSleep);
    const model = matrixTravelModel(matrix);
    expect(matrix.failures[key(far, points[0])]).toBe('no_route');
    expect(matrix.failures[key(points[0], points[5])]).toBe('too_far_from_road');
    expect(model.drive(far, points[0], 8)).toBeNull();
    expect(model.drive(points[0], points[5], 8)).toBeNull();
    for (const k of Object.keys(matrix.failures)) expect(matrix.legs[k]).toBeUndefined();
  });

  it('retries a call that failed for an infrastructure reason exactly once', async () => {
    const { router, calls } = slowRouter({ batchFailure: [1] });
    const matrix = await buildRoutedMatrix(points, router, noSleep);
    expect(calls.length).toBe(3); // 132 pairs: calls 1 (failed) and 2, then one retry of the 100 failed
    expect(Object.keys(matrix.failures)).toEqual([]);
  });

  it('asks exactly the pairs it is given, once each, and keeps every point', async () => {
    const { router, calls } = slowRouter();
    const chosen: RoutingPair[] = [
      { from: points[0], to: points[1] }, { from: points[1], to: points[0] }, { from: points[2], to: points[5] },
      { from: points[2], to: points[5] }, { from: points[3], to: points[3] },
    ];
    const matrix = await buildRoutedMatrix(points, router, { ...noSleep, pairs: chosen });
    expect(calls.flat()).toHaveLength(3);
    expect(Object.keys(matrix.legs).sort()).toEqual([key(points[0], points[1]), key(points[1], points[0]), key(points[2], points[5])].sort());
    expect(matrix.points).toHaveLength(12);
  });

  it('leaves a pair failed when the retry fails too', async () => {
    const { router } = slowRouter({ batchFailure: [1, 3] });
    const matrix = await buildRoutedMatrix(points, router, noSleep);
    expect(matrixCoverage(matrix).byReason).toEqual({ function_unreachable: 100 });
  });

  describe('the size of a call follows what the function says it takes (19.12.2026)', () => {
    // 60 points, 3540 ordered pairs: enough for the size to matter.
    const many: GeoPoint[] = Array.from({ length: 60 }, (_, i) => ({ lat: 51.1 + (i % 10) * 0.004, lon: 7.0 + Math.floor(i / 10) * 0.01 }));
    const withoutDate = (m: RoutedMatrix) => ({ ...m, computedAt: '' });

    it('starts at 100, then sends as many as max_pairs allows, and builds the very same matrix', async () => {
      const plain = slowRouter();
      const wide = slowRouter({ maxPairs: () => 2000 });
      const before = await buildRoutedMatrix(many, plain.router, noSleep);
      const after = await buildRoutedMatrix(many, wide.router, noSleep);
      expect(plain.calls.map(c => c.length).every(n => n <= 100)).toBe(true);
      expect(wide.calls.map(c => c.length)).toEqual([100, 2000, 1440]);
      expect(withoutDate(after)).toEqual(withoutDate(before));
      expect(JSON.stringify(Object.keys(after.legs))).toBe(JSON.stringify(Object.keys(before.legs)));
    });

    it('never sends more than the simulator lane can take, whatever an answer claims', async () => {
      const { router, calls } = slowRouter({ maxPairs: () => 1_000_000 });
      await buildRoutedMatrix(many, router, noSleep);
      expect(Math.max(...calls.map(c => c.length))).toBeLessThanOrEqual(2000);
    });

    it('goes back to 100 after an answer that says nothing, and after a failed call', async () => {
      const silent = slowRouter({ maxPairs: call => (call === 1 ? 2000 : undefined) });
      await buildRoutedMatrix(many, silent.router, noSleep);
      expect(silent.calls.map(c => c.length).slice(0, 3)).toEqual([100, 2000, 100]);
      const failing = slowRouter({ maxPairs: () => 2000, batchFailure: [2] });
      await buildRoutedMatrix(many, failing.router, noSleep);
      expect(failing.calls.map(c => c.length).slice(0, 3)).toEqual([100, 2000, 100]);
    });

    it('asks a call the function refused as too big again in calls of 100, so no pair is lost', async () => {
      const plain = await buildRoutedMatrix(many, slowRouter().router, noSleep);
      const { router, calls } = slowRouter({ maxPairs: () => 2000, refuseAbove: 100 });
      const matrix = await buildRoutedMatrix(many, router, noSleep);
      expect(calls[1]).toHaveLength(2000);
      expect(calls.slice(2).every(c => c.length <= 100)).toBe(true);
      expect(matrixCoverage(matrix).failed).toBe(0);
      expect(withoutDate(matrix)).toEqual(withoutDate(plain));
    });
  });

  it('reuses a leg given as known and does not route it again (15.12.2026)', async () => {
    const full = await buildRoutedMatrix(points, slowRouter().router, noSleep);
    const none = slowRouter();
    const reused = await buildRoutedMatrix(points, none.router, { ...noSleep, known: { legs: full.legs, source: full.source } });
    expect(none.calls).toHaveLength(0);
    expect(reused.legs).toEqual(full.legs);
    expect(reused.failures).toEqual(full.failures);
    expect(reused.source).toBe(full.source);
    expect(reused.points).toEqual(full.points);
  });

  it('routes only the pairs a partial known set is missing, and the union equals a full build (15.12.2026)', async () => {
    const full = await buildRoutedMatrix(points, slowRouter().router, noSleep);
    const allKeys = Object.keys(full.legs);
    const half = Object.fromEntries(allKeys.slice(0, 60).map(k => [k, full.legs[k]]));
    const partial = slowRouter();
    const built = await buildRoutedMatrix(points, partial.router, { ...noSleep, known: { legs: half, source: full.source } });
    expect(partial.calls.flat()).toHaveLength(allKeys.length - 60);
    expect(built.legs).toEqual(full.legs);
    expect(built.failures).toEqual(full.failures);
    expect(built.source).toBe(full.source);
  });
});

describe('choosing the routed points', () => {
  const pool: PoolAddress[] = Array.from({ length: 40 }, (_, i) => ({ label: `Teststraße ${i + 1}, 40210 Demostadt, Deutschland`, lat: 51.1 + i * 0.001, lon: 7.0 }));

  it('is stable for a pool whatever its order, and takes at most max', () => {
    const one = selectRoutingPoints(pool, 16);
    const two = selectRoutingPoints([...pool].reverse(), 16);
    expect(one).toHaveLength(16);
    expect(one.map(a => a.label)).toEqual(two.map(a => a.label));
  });

  it('never routes one point twice', () => {
    const doubled = [...pool, ...pool.map(a => ({ ...a, label: `${a.label} (dup)` }))];
    const picked = selectRoutingPoints(doubled, 80);
    expect(new Set(picked.map(pointKey)).size).toBe(picked.length);
  });
});

describe('the order the pool is verified in (25.12.2026)', () => {
  const pool: PoolAddress[] = Array.from({ length: 40 }, (_, i) => ({ label: `Teststraße ${i + 1}, 40210 Demostadt, Deutschland`, lat: 51.1 + i * 0.001, lon: 7.0 }));

  it('is the routed order exactly for a pool whose labels and points are all distinct', () => {
    expect(orderForVerification(pool)).toEqual(selectRoutingPoints(pool, pool.length));
    expect(orderForVerification([...pool].reverse())).toEqual(selectRoutingPoints(pool, pool.length));
  });

  it('asks about every label, also those that share a seed point, and about each label once', () => {
    const seeded = pool.map(a => ({ ...a, label: a.label.replace('Teststraße', 'Testweg'), maxMoveMeters: 136 }));
    const ordered = orderForVerification([...pool, ...seeded, ...pool]);
    expect(ordered).toHaveLength(80);
    expect(new Set(ordered.map(a => a.label)).size).toBe(80);
    // The first entry of a label wins, so a neighbour keeps its own limit into the check.
    expect(ordered.filter(a => a.label.startsWith('Testweg')).every(a => a.maxMoveMeters === 136)).toBe(true);
  });
});

describe('choosing the routed pairs', () => {
  const BASE: GeoPoint = { lat: 51.13, lon: 7.03 };
  /** Scattered without a grid, so no two distances from one point tie. */
  const scattered = (n: number): GeoPoint[] => Array.from({ length: n }, (_, i) => ({
    lat: 51.1 + (((i + 1) * 7919) % 997) / 997 * 0.08,
    lon: 6.98 + (((i + 1) * 104729) % 991) / 991 * 0.12,
  }));
  const keysOf = (pairs: readonly RoutingPair[]) => pairs.map(p => key(p.from, p.to));

  it('is every ordered pair, the base included, while the pool is no bigger than near + spread + 1', () => {
    const points = scattered(9);
    const pairs = selectRoutingPairs(points, BASE, { near: 4, spread: 4 });
    const all = [...points, BASE];
    const full = all.flatMap((a, i) => all.filter((_, j) => j !== i).map(b => key(a, b)));
    expect(pairs).toHaveLength(full.length);
    expect(new Set(keysOf(pairs))).toEqual(new Set(full));
  });

  it('above that, gives each point its nearest, more spread across every distance, and the base both ways', () => {
    const points = scattered(120);
    const pairs = selectRoutingPairs(points, BASE, { near: 10, spread: 10 });
    expect(pairs).toHaveLength(120 * (10 + 10) + 2 * 120);
    expect(new Set(keysOf(pairs)).size).toBe(pairs.length);
    for (const a of points) {
      const targets = new Set(pairs.filter(p => pointKey(p.from) === pointKey(a)).map(p => pointKey(p.to)));
      const byDistance = points.filter(b => b !== a).sort((x, y) => roadKm(a, x) - roadKm(a, y)).map(pointKey);
      for (const b of byDistance.slice(0, 10)) expect(targets.has(b)).toBe(true);
      const farthestTenth = byDistance.slice(Math.floor(byDistance.length * 0.9));
      expect(farthestTenth.some(b => targets.has(b))).toBe(true);
      expect(targets.has(pointKey(BASE))).toBe(true);
      expect(pairs.some(p => pointKey(p.from) === pointKey(BASE) && pointKey(p.to) === pointKey(a))).toBe(true);
    }
  });

  it('is the same set of pairs whatever order the points come in', () => {
    const points = scattered(80);
    const one = keysOf(selectRoutingPairs(points, BASE, { near: 8, spread: 8 }));
    const two = keysOf(selectRoutingPairs([...points].reverse(), BASE, { near: 8, spread: 8 }));
    expect(new Set(two)).toEqual(new Set(one));
  });

  it('never pairs a point with itself or asks one pair twice when the pool repeats a point or holds the base', () => {
    const points = scattered(60);
    const pairs = selectRoutingPairs([...points, { ...points[0] }, { ...BASE }], BASE, { near: 8, spread: 8 });
    expect(pairs.every(p => pointKey(p.from) !== pointKey(p.to))).toBe(true);
    expect(new Set(keysOf(pairs)).size).toBe(pairs.length);
    expect(pairs).toHaveLength(60 * 16 + 2 * 60);
  });
});

describe('the pause between calls', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ lat: 51.1 + i * 0.01, lon: 7.0 + i * 0.01 }));
  const slept = async (cached?: (call: number, count: number) => number | undefined) => {
    const waits: number[] = [];
    const { router, calls } = slowRouter({ maxPairs: () => 10, cached });
    await buildRoutedMatrix(many, router, { pauseMs: 300, sleep: async ms => { waits.push(ms); } });
    return { waits, calls: calls.length };
  };

  it('is kept when the server says nothing (a server without the cache, or the default)', async () => {
    const { waits, calls } = await slept();
    expect(calls).toBeGreaterThan(2);
    expect(waits.filter(ms => ms === 300).length).toBe(calls - 1);
  });

  it('is skipped after a call the server answered wholly from its cache, and only then', async () => {
    const whole = await slept((_c, count) => count);
    expect(whole.waits.filter(ms => ms === 300)).toHaveLength(0);
    const partial = await slept((_c, count) => count - 1);
    expect(partial.waits.filter(ms => ms === 300).length).toBe(partial.calls - 1);
    const zero = await slept(() => 0);
    expect(zero.waits.filter(ms => ms === 300).length).toBe(zero.calls - 1);
  });
});
