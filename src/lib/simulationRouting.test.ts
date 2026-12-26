import { describe, expect, it } from 'vitest';
import type { RouteBatchAnswer } from '../../supabase/functions/_shared/travel-route-core';
import { haversineKm } from '../utils/simulatedRides/geo';
import { pointKey } from '../utils/simulatedRides/travelModel';
import { expandWithNeighbours, poolWithNeighbours } from '../utils/simulatedRides/addressNeighbours';
import { OVERPASS_URL, buildOverpassPool, readCachedOverpassPool, writeCachedOverpassPool, type StreamFetchLike } from '../utils/simulatedRides/overpassPool';
import { firstLabelsInOrder, orderForVerification, streamChunks } from '../../supabase/functions/_shared/sim-address-order';
import { createMemoryMatrixStore } from './matrixStore';
import type { PoolAddress } from '../utils/simulatedRides/types';
import type { TravelRouter } from '../utils/travelRouting/prefetch';
import type { GeocodeClient } from './geocodeClient';
import {
  ROUTING_NEAR,
  ROUTING_SPREAD,
  ROUTING_CHUNK,
  ROUTING_START_POINTS,
  nextRoutingPoints,
  routingPointsAfterRefusal,
  matrixCacheKey,
  prepareRouting,
  verificationCacheKey,
  type RoutingDeps,
  type RoutingProgress,
} from './simulationRouting';

/**
 * The seam between the simulator and the two services (external audit round 4),
 * run against fakes: invented addresses, a geocoder that finds each one where
 * the pool says it is, a router that is the line times 1.4 at 30 km/h, to a
 * tenth as OSRM answers.
 */
const BASE = { lat: 51.12, lon: 7.05 };
const POOL: PoolAddress[] = Array.from({ length: 80 }, (_, i) => ({
  label: `Teststraße ${i + 1}, 40210 Demostadt, Deutschland`,
  lat: 51.1 + Math.floor(i / 10) * 0.006,
  lon: 7.02 + (i % 10) * 0.007,
}));

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
    keys: () => [...data.keys()],
    data,
  };
}

/** The owner's measured pool size (12.12.2026), on a grid of invented points. */
const POOL_240: PoolAddress[] = Array.from({ length: 240 }, (_, i) => ({
  label: `Testweg ${i + 1}, 40210 Demostadt, Deutschland`,
  lat: 51.08 + Math.floor(i / 20) * 0.005,
  lon: 6.98 + (i % 20) * 0.006,
}));

function setup(options: { locatable?: (a: PoolAddress) => boolean; routable?: (from: string, to: string) => boolean; geocodeDown?: boolean; pool?: PoolAddress[]; storage?: ReturnType<typeof memoryStorage> } = {}) {
  const counts = { geocode: 0, route: 0, routePairs: 0 };
  const byText = new Map((options.pool ?? POOL).map(a => [a.label, a]));
  const geocoder: GeocodeClient = {
    geocode: async batch => {
      counts.geocode += 1;
      if (options.geocodeDown) return { ok: false, reason: 'function_unreachable' };
      return {
        ok: true,
        dataUpdated: '2026-10-01',
        results: batch.map(q => {
          const a = byText.get(q.text)!;
          return options.locatable && !options.locatable(a)
            ? { id: q.id, kind: 'unlocated' as const, reason: 'not_found' as const }
            : { id: q.id, kind: 'located' as const, lat: a.lat, lon: a.lon, precision: 'exact' as const, osm: null };
        }),
      };
    },
  };
  const router: TravelRouter = {
    route: async (pairs): Promise<RouteBatchAnswer> => {
      counts.route += 1;
      counts.routePairs += pairs.length;
      return {
        ok: true,
        dataVersion: null,
        results: pairs.map(p => {
          if (options.routable && !options.routable(pointKey(p.from), pointKey(p.to))) {
            return { id: p.id, kind: 'unavailable' as const, reason: 'no_route' as const };
          }
          const km = haversineKm(p.from, p.to) * 1.4;
          // To a tenth of a second and of a metre, as OSRM answers.
          const tenth = (x: number) => Math.round(x * 10) / 10;
          return { id: p.id, kind: 'route' as const, durationSeconds: tenth((km / 30) * 3600 + 15), distanceMeters: tenth(km * 1000), snapMeters: [3, 3] as const };
        }),
      };
    },
  };
  const storage = options.storage ?? memoryStorage();
  const deps = (): RoutingDeps => ({ geocoder, router, storage, sleep: async () => {}, now: () => new Date('2026-10-29T10:00:00Z'), pauseMs: 0 });
  return { counts, storage, deps };
}

describe('prepareRouting', () => {
  it('verifies, routes and reports its provenance, with progress for both phases', async () => {
    const s = setup();
    const seen: RoutingProgress[] = [];
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps(), onProgress: p => seen.push(p) });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.points).toHaveLength(80);
    expect(out.model.measured).toBe(true);
    expect(out.provenance).toMatchObject({ points: 81, addressesChecked: 80, addressesKept: 80, failedPairs: 0, geocoderSource: '2026-10-01' });
    // Each address: its 24 nearest, 24 more across the distances, and the base both ways.
    const pairs = 80 * (ROUTING_NEAR + ROUTING_SPREAD) + 2 * 80;
    expect(out.provenance.routedPairs).toBe(pairs);
    expect(out.cached).toEqual({ verification: false, matrix: false });
    expect(new Set(seen.map(p => p.phase))).toEqual(new Set(['verify', 'route']));
    expect(seen[seen.length - 1]).toMatchObject({ phase: 'route', done: pairs, total: pairs });
    expect(s.counts.geocode).toBe(2);
  });

  it('hands the generator every verified address of a 240-address pool, not a subset of 64', async () => {
    // The defect of 12.12.2026: a full matrix over 64 chosen addresses, so a month
    // of 1,680 rides used 64 Abholorte and 64 Zielorte out of a pool of 240.
    const s = setup({ pool: POOL_240 });
    const out = await prepareRouting({ pool: POOL_240, base: BASE, deps: s.deps() });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.points).toHaveLength(240);
    expect(out.provenance.points).toBe(241);
    expect(out.provenance.routedPairs).toBe(240 * (ROUTING_NEAR + ROUTING_SPREAD) + 2 * 240);
    for (const a of out.points.slice(0, 40)) {
      expect(out.model.drive(BASE, a, 8)).not.toBeNull();
      expect(out.model.drive(a, BASE, 8)).not.toBeNull();
    }
  });

  it('a grown routed set reuses a cached smaller sibling instead of re-routing (15.12.2026)', async () => {
    // The matrix key is the whole point-set, so growing `want` missed the cache
    // and re-routed pairs a smaller run already held. A sibling's successful legs
    // are reused, and the grown result is identical to a from-scratch build.
    const storage = memoryStorage();
    const small = setup({ pool: POOL_240, storage });
    const first = await prepareRouting({ pool: POOL_240, base: BASE, deps: small.deps(), want: 120 });
    expect(first.ok).toBe(true);
    expect(small.counts.routePairs).toBeGreaterThan(0);

    const alone = setup({ pool: POOL_240 });
    const scratch = await prepareRouting({ pool: POOL_240, base: BASE, deps: alone.deps(), want: 240 });
    expect(scratch.ok).toBe(true);
    if (!scratch.ok) return;

    const grown = setup({ pool: POOL_240, storage });
    const reused = await prepareRouting({ pool: POOL_240, base: BASE, deps: grown.deps(), want: 240 });
    expect(reused.ok).toBe(true);
    if (!reused.ok) return;

    expect(grown.counts.routePairs).toBeGreaterThan(0);
    expect(grown.counts.routePairs).toBeLessThan(alone.counts.routePairs);
    expect(reused.provenance.routedPairs).toBe(scratch.provenance.routedPairs);
    expect(reused.provenance.points).toBe(scratch.provenance.points);
    expect(reused.points.map(p => pointKey(p)).sort()).toEqual(scratch.points.map(p => pointKey(p)).sort());
    for (const a of reused.points.slice(0, 20)) {
      expect(reused.model.drive(BASE, a, 8)).toEqual(scratch.model.drive(BASE, a, 8));
    }
  });

  it('keeps the matrix compactly and reads back exactly the legs it measured', async () => {
    const s = setup({ pool: POOL_240 });
    const first = await prepareRouting({ pool: POOL_240, base: BASE, deps: s.deps() });
    const again = await prepareRouting({ pool: POOL_240, base: BASE, deps: s.deps() });
    expect(first.ok && again.ok && again.cached.matrix).toBe(true);
    if (!first.ok || !again.ok) return;
    const stored = s.storage.keys().filter(k => k.startsWith('simulatedRides.matrix.'));
    expect(stored).toHaveLength(1);
    // About 25 characters a leg; the plain form took about 90, a megabyte at this size.
    expect(s.storage.getItem(stored[0])!.length / first.provenance.routedPairs).toBeLessThan(40);
    expect(again.points.map(a => a.label)).toEqual(first.points.map(a => a.label));
    expect(again.provenance).toEqual(first.provenance);
    for (const a of [BASE, ...first.points]) {
      for (const b of first.points.slice(0, 60)) {
        expect(again.model.drive(a, b, 8)).toEqual(first.model.drive(a, b, 8));
        expect(again.model.ride(b, a, 14)).toEqual(first.model.ride(b, a, 14));
      }
    }
  });

  it('removes the matrices nothing can read any more when it keeps a new one, and leaves the rest', async () => {
    const stamped = (storedAt: string) => JSON.stringify({ storedAt, value: { any: 'thing' } });
    const storage = memoryStorage({
      'simulatedRides.matrix.v1:old-64-points': stamped('2026-10-20T10:00:00Z'),
      'simulatedRides.matrix.v2:expired': stamped('2026-06-01T10:00:00Z'),
      'simulatedRides.matrix.v2:corrupt': '{ not json',
      'simulatedRides.verified.v2:kept': stamped('2026-10-20T10:00:00Z'),
      'simulatedRides.pool:Demostadt': '{}',
    });
    const other = setup({ storage: memoryStorage() });
    await prepareRouting({ pool: POOL.slice(0, 40), base: BASE, deps: other.deps() });
    const live = other.storage.keys().find(k => k.startsWith('simulatedRides.matrix.v2:'))!;
    storage.setItem(live, other.storage.getItem(live)!);

    const s = setup({ storage });
    await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    const matrices = storage.keys().filter(k => k.startsWith('simulatedRides.matrix.'));
    expect(matrices).toHaveLength(2);
    expect(matrices).toContain(live);
    expect(storage.getItem('simulatedRides.verified.v2:kept')).not.toBeNull();
    expect(storage.getItem('simulatedRides.pool:Demostadt')).toBe('{}');
  });

  it('a cache hit asks neither service again', async () => {
    const s = setup();
    await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    const asked = { ...s.counts };
    const again = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(again.ok && again.cached).toEqual({ verification: true, matrix: true });
    expect(s.counts).toEqual(asked);
  });

  it('a corrupt cache entry is ignored and the services are asked', async () => {
    const s = setup();
    await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    for (const key of s.storage.keys()) s.storage.setItem(key, '{ not json');
    const before = { ...s.counts };
    const again = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(again.ok && again.cached).toEqual({ verification: false, matrix: false });
    expect(s.counts.geocode).toBeGreaterThan(before.geocode);
    expect(s.counts.route).toBeGreaterThan(before.route);
  });

  it('a cache entry older than 90 days is not used', async () => {
    const s = setup();
    await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    const later = { ...s.deps(), now: () => new Date('2027-02-01T10:00:00Z') };
    const again = await prepareRouting({ pool: POOL, base: BASE, deps: later });
    expect(again.ok && again.cached).toEqual({ verification: false, matrix: false });
  });

  it('refuses when fewer than 8 addresses survive the check, and lists why the others went', async () => {
    const s = setup({ locatable: a => POOL.indexOf(a) < 5 });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out).toMatchObject({ ok: false, reason: 'too_few_addresses', detail: '5' });
    if (out.ok) return;
    expect(out.dropped).toHaveLength(75);
    expect(s.counts.route).toBe(0);
  });

  it('refuses when the geocoder is away, and does not shrink the pool by what the outage covered', async () => {
    const s = setup({ geocodeDown: true });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out).toMatchObject({ ok: false, reason: 'verification_failed', detail: 'function_unreachable', dropped: [] });
    expect(s.storage.keys()).toEqual([]);
  });

  it('refuses when no route is measured at all, and keeps nothing of that answer', async () => {
    const s = setup({ routable: () => false });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out).toMatchObject({ ok: false, reason: 'routing_failed', detail: 'no_route' });
    expect(s.storage.keys().filter(k => k.includes('matrix'))).toEqual([]);
  });

  it('refuses when the base has no route out, even if the rest is fine', async () => {
    const baseKey = pointKey(BASE);
    const s = setup({ routable: (from) => from !== baseKey });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out).toMatchObject({ ok: false, reason: 'base_unroutable' });
  });

  it('refuses when fewer than 8 points have a route in and out', async () => {
    const keep = new Set(POOL.slice(0, 4).map(pointKey));
    const baseKey = pointKey(BASE);
    // Only four pool points (plus the base) can reach each other.
    const s = setup({ routable: (a, b) => (keep.has(a) || a === baseKey) && (keep.has(b) || b === baseKey) });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out.ok).toBe(false);
  });
});

describe('route on demand: no fixed ceiling (14.12.2026)', () => {
  const grid = (n: number): PoolAddress[] => Array.from({ length: n }, (_, i) => ({
    label: `Testallee ${i + 1}, 40210 Demostadt, Deutschland`,
    lat: 51.0 + Math.floor(i / 40) * 0.0012,
    lon: 7.0 + (i % 40) * 0.0016,
  }));

  it('draws only as many addresses as asked for, in whole chunks, and routes only those', async () => {
    const pool = grid(600);
    const s = setup({ pool });
    const out = await prepareRouting({ pool, base: BASE, want: 150, deps: s.deps() });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.points).toHaveLength(2 * ROUTING_CHUNK);
    expect(out.poolSize).toBe(600);
    expect(out.poolDrawnInFull).toBe(false);
    expect(out.provenance.routedPairs).toBe(200 * (ROUTING_NEAR + ROUTING_SPREAD) + 2 * 200);
  });

  it('a bigger month asks for more and verifies only the chunks it had not, the earlier ones read from the cache', async () => {
    const pool = grid(600);
    const s = setup({ pool });
    const small = await prepareRouting({ pool, base: BASE, want: 200, deps: s.deps() });
    const geocodedSmall = s.counts.geocode;
    const big = await prepareRouting({ pool, base: BASE, want: nextRoutingPoints(200), deps: s.deps() });
    expect(small.ok && big.ok).toBe(true);
    if (!small.ok || !big.ok) return;
    expect(big.points.length).toBeGreaterThan(small.points.length);
    const smallLabels = new Set(small.points.map(a => a.label));
    expect(small.points.every(a => big.points.some(b => b.label === a.label))).toBe(true);
    expect(smallLabels.size).toBe(small.points.length);
    // 2 batches a chunk of 100; only the new chunks were geocoded.
    expect(s.counts.geocode - geocodedSmall).toBe(((big.points.length - small.points.length) / ROUTING_CHUNK) * 2);
  });

  it('is not capped at the size a month once needed: a pool beyond the starting size is routed in full on request', async () => {
    const pool = grid(ROUTING_START_POINTS + 200);
    const s = setup({ pool });
    const out = await prepareRouting({ pool, base: BASE, want: pool.length, deps: s.deps() });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.points).toHaveLength(pool.length);
    expect(out.poolDrawnInFull).toBe(true);
  }, 60_000);

  it('says the whole pool is drawn when the city has no more, so the caller can stop asking', async () => {
    const s = setup();
    const out = await prepareRouting({ pool: POOL, base: BASE, want: 5000, deps: s.deps() });
    expect(out.ok && out.poolDrawnInFull).toBe(true);
    expect(out.ok && out.points.length).toBe(80);
  });

  it('keeps the matrix in the given store, not in localStorage, and reads it back from there', async () => {
    const entries = new Map<string, string>();
    const matrixStore = {
      get: async (k: string) => entries.get(k) ?? null,
      set: async (k: string, v: string) => { entries.set(k, v); },
      remove: async (k: string) => { entries.delete(k); },
      keys: async () => [...entries.keys()],
    };
    const s = setup();
    const deps = { ...s.deps(), matrixStore };
    await prepareRouting({ pool: POOL, base: BASE, deps });
    expect([...entries.keys()].filter(k => k.startsWith('simulatedRides.matrix.v2:'))).toHaveLength(1);
    expect(s.storage.keys().filter(k => k.includes('matrix'))).toEqual([]);
    const again = await prepareRouting({ pool: POOL, base: BASE, deps });
    expect(again.ok && again.cached.matrix).toBe(true);
  });

  it('grows the ask geometrically, in whole chunks, never smaller', () => {
    let want = ROUTING_START_POINTS;
    for (let i = 0; i < 6; i++) {
      const next = nextRoutingPoints(want);
      expect(next).toBeGreaterThan(want);
      expect(next % ROUTING_CHUNK).toBe(0);
      want = next;
    }
    expect(want).toBeGreaterThan(10_000);
  });
});

/**
 * Asking once for a routed set the month can use (16.12.2026). A refused month says how
 * many addresses it used and what share of its planned duty it had reached; the page asks
 * for that estimate with a margin in one step instead of climbing by 1.6 and routing every
 * step from the start. Mutation control: drop the margin and the first case fails.
 */
describe('the ask after a refused month', () => {
  // The sizes the old climb asked for, one step after another from the start.
  const ladder = (top: number) => {
    const rungs = [ROUTING_START_POINTS];
    while (rungs[rungs.length - 1] < top) rungs.push(nextRoutingPoints(rungs[rungs.length - 1]));
    return rungs;
  };

  it('asks at once for the first size of the old climb that holds what the month will use, with a margin', () => {
    const reached = { labels: 1080, plannedShare: 0.23 };
    const estimate = reached.labels / reached.plannedShare;
    const next = routingPointsAfterRefusal(ROUTING_START_POINTS, reached);
    const rungs = ladder(next);
    expect(rungs).toContain(next);
    expect(next).toBeGreaterThanOrEqual(estimate * 1.25);
    expect(rungs[rungs.indexOf(next) - 1]).toBeLessThan(estimate * 1.3);
    expect(next).toBeGreaterThan(nextRoutingPoints(ROUTING_START_POINTS));
  });

  it('asks two runs on one city for the same size, so the second finds the routed set of the first', () => {
    // Measured 16.12.2026 on one synthetic town: two run seeds refused the first set
    // with these figures. A size between the rungs is a point set nothing has routed,
    // and the page draws a fresh seed on every click.
    const first = routingPointsAfterRefusal(ROUTING_START_POINTS, { labels: 1113, plannedShare: 0.2946 });
    const second = routingPointsAfterRefusal(ROUTING_START_POINTS, { labels: 1165, plannedShare: 0.3251 });
    expect(second).toBe(first);
    expect(ladder(first)).toContain(first);
  });

  it('never asks for less than the old step', () => {
    expect(routingPointsAfterRefusal(2000, { labels: 1800, plannedShare: 0.95 })).toBe(nextRoutingPoints(2000));
  });

  it('takes the old step when the refusal says nothing it can use', () => {
    for (const reached of [undefined, { labels: 900, plannedShare: 0 }, { labels: 0, plannedShare: 0.5 }, { labels: 900, plannedShare: Number.NaN }]) {
      expect(routingPointsAfterRefusal(1200, reached)).toBe(nextRoutingPoints(1200));
    }
  });
});

describe('a transient geocoder blip does not throw the whole run away (15.12.2026)', () => {
  // The catastrophe of 15.12.2026: a month verified for about an hour and a half,
  // then one `function_unreachable` answer from the gateway ended the whole run
  // with nothing kept. Routing already retried such a blip; verification did not.
  function flakyDeps(plan: { reason: 'function_unreachable' | 'server_error' | 'not_authenticated'; failFirst: number }) {
    const counts = { geocode: 0, route: 0 };
    const byText = new Map(POOL.map(a => [a.label, a]));
    const geocoder: GeocodeClient = {
      geocode: async batch => {
        counts.geocode += 1;
        if (counts.geocode <= plan.failFirst) return { ok: false, reason: plan.reason };
        return {
          ok: true,
          dataUpdated: '2026-10-01',
          results: batch.map(q => {
            const a = byText.get(q.text)!;
            return { id: q.id, kind: 'located' as const, lat: a.lat, lon: a.lon, precision: 'exact' as const, osm: null };
          }),
        };
      },
    };
    const router: TravelRouter = {
      route: async (pairs): Promise<RouteBatchAnswer> => {
        counts.route += 1;
        return {
          ok: true,
          dataVersion: null,
          results: pairs.map(p => {
            const km = haversineKm(p.from, p.to) * 1.4;
            const tenth = (x: number) => Math.round(x * 10) / 10;
            return { id: p.id, kind: 'route' as const, durationSeconds: tenth((km / 30) * 3600 + 15), distanceMeters: tenth(km * 1000), snapMeters: [3, 3] as const };
          }),
        };
      },
    };
    const storage = memoryStorage();
    const deps = (): RoutingDeps => ({ geocoder, router, storage, sleep: async () => {}, now: () => new Date('2026-10-29T10:00:00Z'), pauseMs: 0 });
    return { counts, storage, deps };
  }

  it('retries a transient failure and finishes the run instead of aborting', async () => {
    const s = flakyDeps({ reason: 'function_unreachable', failFirst: 1 });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.points).toHaveLength(80);
    // The chunk that blipped was asked again (one extra geocode call), not abandoned.
    expect(s.counts.geocode).toBeGreaterThan(1);
  });

  it('gives up when the geocoder stays away, and still reports the reason', async () => {
    const s = flakyDeps({ reason: 'server_error', failFirst: 1000 });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out).toMatchObject({ ok: false, reason: 'verification_failed', detail: 'server_error' });
    // It tried more than once before giving up.
    expect(s.counts.geocode).toBeGreaterThan(1);
  });

  it('does not retry an authentication refusal: it cannot heal, so it fails on the first answer', async () => {
    const s = flakyDeps({ reason: 'not_authenticated', failFirst: 1000 });
    const out = await prepareRouting({ pool: POOL, base: BASE, deps: s.deps() });
    expect(out).toMatchObject({ ok: false, reason: 'verification_failed', detail: 'not_authenticated' });
    expect(s.counts.geocode).toBe(1);
  });
});

describe('the cache keys', () => {
  it('the matrix key follows the routed points, not their order', () => {
    const points = POOL.slice(0, 5);
    expect(matrixCacheKey(points)).toBe(matrixCacheKey([...points].reverse()));
  });

  it('moving one routed point changes the matrix key', () => {
    const points = POOL.slice(0, 5);
    const moved = points.map((p, i) => (i === 2 ? { ...p, lat: p.lat + 0.0001 } : p));
    expect(matrixCacheKey(moved)).not.toBe(matrixCacheKey(points));
  });

  it('the matrix key names which point is the base, because the base is routed to and from every point', () => {
    const points = POOL.slice(0, 5);
    expect(matrixCacheKey(points, points[0])).not.toBe(matrixCacheKey(points, points[1]));
  });

  it('adding or dropping a routed point changes the matrix key', () => {
    const points = POOL.slice(0, 5);
    expect(matrixCacheKey(points.slice(0, 4))).not.toBe(matrixCacheKey(points));
  });

  it('the verification key follows the text as well as the point', () => {
    const renamed = POOL.map((a, i) => (i === 0 ? { ...a, label: 'Teststraße 99, 40210 Demostadt, Deutschland' } : a));
    expect(verificationCacheKey(renamed)).not.toBe(verificationCacheKey(POOL));
  });
});

describe('house-number neighbours reach the routed pool (25.12.2026)', () => {
  // Two invented addresses on a street; the expansion adds their house-number neighbours,
  // each seeded on its source's point. The geocoder puts every house where its own number is.
  const REAL: PoolAddress[] = [
    { label: 'Teststrasse 10, 42651 Teststadt, Deutschland', lat: 51.17, lon: 7.08 },
    { label: 'Testweg 4, 42651 Teststadt, Deutschland', lat: 51.171, lon: 7.081 },
  ];
  const STEP = 0.00009; // about 10 m of latitude per house number, inside every neighbour's limit
  const numberOf = (label: string) => Number(/\s(\d+),/.exec(label)![1]);
  const sourceOf = (label: string) => REAL.find(r => r.label.split(' ')[0] === label.split(' ')[0])!;

  /** The geocoder's own house-level point for a label, or null for a house it does not know. */
  function houseAt(label: string, options: { shared?: [string, string]; unknown?: string } = {}) {
    if (label === options.unknown) return null;
    const twin = options.shared && label === options.shared[1] ? options.shared[0] : label;
    const source = sourceOf(twin);
    return { lat: source.lat + (numberOf(twin) - numberOf(source.label)) * STEP, lon: source.lon };
  }

  function neighbourSetup(options: { shared?: [string, string]; unknown?: string } = {}) {
    const base = setup({ pool: REAL });
    const asked: string[] = [];
    const geocoder: GeocodeClient = {
      geocode: async batch => ({
        ok: true,
        dataUpdated: '2026-10-01',
        results: batch.map(q => {
          asked.push(q.text);
          const at = houseAt(q.text, options);
          return at
            ? { id: q.id, kind: 'located' as const, lat: at.lat, lon: at.lon, precision: 'exact' as const, osm: null }
            : { id: q.id, kind: 'unlocated' as const, reason: 'not_found' as const };
        }),
      }),
    };
    const deps = (): RoutingDeps => ({ ...base.deps(), geocoder });
    return { deps, asked };
  }

  it('routes every neighbour the geocoder places, at the geocoder\'s point, not 2 of 78', async () => {
    const pool = expandWithNeighbours(REAL);
    expect(pool).toHaveLength(78);
    const s = neighbourSetup();
    const outcome = await prepareRouting({ pool, base: BASE, deps: s.deps() });
    if (!outcome.ok) throw new Error(outcome.reason);

    expect(new Set(s.asked)).toEqual(new Set(pool.map(a => a.label)));
    expect(outcome.provenance.addressesKept).toBe(78);
    expect(outcome.points).toHaveLength(78);
    for (const p of outcome.points) {
      expect(p).not.toHaveProperty('maxMoveMeters');
      expect({ lat: p.lat, lon: p.lon }).toEqual(houseAt(p.label));
    }
  });

  it('two labels the geocoder puts on one point route once, and a house it does not know is dropped', async () => {
    const pool = expandWithNeighbours(REAL);
    const shared: [string, string] = ['Teststrasse 11, 42651 Teststadt, Deutschland', 'Teststrasse 12, 42651 Teststadt, Deutschland'];
    const unknown = 'Testweg 30, 42651 Teststadt, Deutschland';
    const s = neighbourSetup({ shared, unknown });
    const outcome = await prepareRouting({ pool, base: BASE, deps: s.deps() });
    if (!outcome.ok) throw new Error(outcome.reason);

    expect(outcome.points.map(p => p.label)).not.toContain(unknown);
    expect(outcome.provenance.addressesDroppedByReason).toEqual({ not_found: 1, same_point: 1 });
    expect(Number(outcome.provenance.addressesKept) + 2).toBe(outcome.provenance.addressesChecked);
    const keys = outcome.points.map(p => pointKey(p));
    expect(new Set(keys).size).toBe(keys.length);
    expect(outcome.points.filter(p => shared.includes(p.label))).toHaveLength(1);
    expect(outcome.points).toHaveLength(76);
  });

  it('a neighbour the geocoder places beyond its own limit is dropped as moved, and nothing else is kept in its place', async () => {
    const pool = expandWithNeighbours(REAL).filter(a => a.label.startsWith('Teststrasse'));
    const far = 'Teststrasse 40, 42651 Teststadt, Deutschland';
    const s = neighbourSetup();
    const deps = s.deps();
    const geocoder: GeocodeClient = {
      geocode: async batch => {
        const answer = await deps.geocoder.geocode(batch);
        if (!answer.ok) return answer;
        // 30 numbers on: its limit is 100 + 30 x 18 = 640, capped at 400 m; this answer is about 1 km off.
        return { ...answer, results: answer.results.map((r, n) => (batch[n].text === far && r.kind === 'located' ? { ...r, lat: r.lat + 0.009 } : r)) };
      },
    };
    const outcome = await prepareRouting({ pool, base: BASE, deps: { ...deps, geocoder } });
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.points.map(p => p.label)).not.toContain(far);
    expect(outcome.provenance.addressesDroppedByReason).toEqual({ moved: 1 });
  });
});

/*
 * Mutation controls (each applied, the named tests failed, each restored):
 *   - the job's list without the neighbours         -> "asks the geocoder exactly the job's labels ..."
 *   - the page folds labels by seed point first (#586's defect) -> both tests below and the three of 25.12.2026
 *   - the matrix sweep takes every key, not only `simulatedRides.matrix.` -> "the matrix cache's sweep leaves the kept list alone"
 */
describe('the pre-warmer prepares exactly the labels the page asks about (26.12.2026)', () => {
  // An invented city: streets "Testweg<s>" in three postcodes, a few mapped house numbers
  // each (some written oddly), and a geocoder that puts house n of a street at a fixed
  // point n steps along it, so every label it is asked about has a point of its own.
  const STEP = 0.00009;
  const PLACE = 'Musterstadt';
  const streetPoint = (s: number, postcode: string, n: number) => ({
    lat: 51.1 + s * 0.0012 + n * STEP,
    lon: 7.0 + (Number(postcode) - 99000) * 0.012,
  });
  const ODD = ['25a', '07', '73,75,77', '3 b'];

  function cityCsv(): string {
    let seed = 7;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const lines: string[] = [];
    for (let s = 0; s < 70; s++) {
      const postcode = String(99000 + (s % 3));
      for (let k = 0; k < 5; k++) {
        const n = 1 + Math.floor(random() * 150);
        const at = streetPoint(s, postcode, n);
        lines.push(['node', at.lat.toFixed(7), at.lon.toFixed(7), `Testweg${s}`, String(n), postcode, PLACE, ''].join(','));
      }
      if (s % 9 === 0) {
        const odd = ODD[s % ODD.length];
        const at = streetPoint(s, postcode, 200);
        const field = odd.includes(',') ? `"${odd}"` : odd;
        lines.push(['way', at.lat.toFixed(7), (at.lon + 0.0004).toFixed(7), `Testweg${s}`, field, postcode, '', ''].join(','));
      }
    }
    return `${['count', '', '', '', '', '', '', String(lines.length)].join(',')}\n${lines.join('\n')}\n`;
  }

  function recordingGeocoder(real: Map<string, { lat: number; lon: number }>) {
    const asked: string[] = [];
    const geocoder: GeocodeClient = {
      geocode: async batch => ({
        ok: true,
        dataUpdated: '2026-10-01',
        results: batch.map(q => {
          asked.push(q.text);
          const known = real.get(q.text);
          const m = /^Testweg(\d+) (\d+), (\d{5}) Musterstadt, Deutschland$/.exec(q.text);
          const at = known ?? (m ? streetPoint(Number(m[1]), m[3], Number(m[2])) : null);
          return at
            ? { id: q.id, kind: 'located' as const, lat: at.lat, lon: at.lon, precision: 'exact' as const, osm: null }
            : { id: q.id, kind: 'unlocated' as const, reason: 'not_found' as const };
        }),
      }),
    };
    return { geocoder, asked };
  }

  async function pageAndJob() {
    const text = cityCsv();
    const fetchFn: StreamFetchLike = async url => (url.startsWith(OVERPASS_URL)
      ? new Response(text)
      : new Response(JSON.stringify([{ lat: '51.12', lon: '7.05', boundingbox: ['51.0', '51.3', '6.9', '7.2'] }])));
    // The page: the Overpass pool, its neighbours, then prepareRouting from the first rung on.
    const raw = await buildOverpassPool(PLACE, { fetchFn });
    const pool = poolWithNeighbours(raw).addresses;
    const s = setup({ pool });
    const g = recordingGeocoder(new Map(raw.addresses.map(a => [a.label, { lat: a.lat, lon: a.lon }])));
    const deps = (): RoutingDeps => ({ ...s.deps(), geocoder: g.geocoder });
    // The job: the same answer, read as a stream, labels only.
    const job = await firstLabelsInOrder(streamChunks(new Response(text).body!), PLACE, 10_000);
    if (!job.ok) throw new Error(job.reason);
    return { raw, pool, deps, asked: g.asked, job: job.labels };
  }

  it('asks the geocoder exactly the job\'s labels, in its order, on the first rung and the next', async () => {
    const run = await pageAndJob();
    expect(run.raw.addresses.length).toBeGreaterThanOrEqual(300);
    expect(run.job).toHaveLength(Math.min(10_000, run.pool.length));

    const first = await prepareRouting({ pool: run.pool, base: BASE, deps: run.deps(), want: ROUTING_START_POINTS });
    if (!first.ok) throw new Error(first.reason);
    const firstAsked = run.asked.length;
    expect(firstAsked).toBeGreaterThanOrEqual(ROUTING_START_POINTS);
    expect(run.asked).toEqual(run.job.slice(0, firstAsked));

    // A refused month asks for more: the next labels, in the same order, none twice.
    const second = await prepareRouting({ pool: run.pool, base: BASE, deps: run.deps(), want: routingPointsAfterRefusal(ROUTING_START_POINTS, undefined) });
    if (!second.ok) throw new Error(second.reason);
    expect(run.asked.length).toBeGreaterThan(firstAsked);
    expect(run.asked.length).toBeLessThan(run.job.length);
    expect(run.asked).toEqual(run.job.slice(0, run.asked.length));
    expect(new Set(run.asked).size).toBe(run.asked.length);
  }, 60_000);

  it('the list the warmer prepared until 26.12.2026 (mapped addresses only) is not that list', async () => {
    const run = await pageAndJob();
    const first = await prepareRouting({ pool: run.pool, base: BASE, deps: run.deps(), want: ROUTING_START_POINTS });
    if (!first.ok) throw new Error(first.reason);
    const old = orderForVerification(run.raw.addresses).map(a => a.label);
    const covered = run.asked.filter(label => old.includes(label)).length;
    expect(old.slice(0, run.asked.length)).not.toEqual(run.asked);
    expect(covered / run.asked.length).toBeLessThan(0.5);
  }, 60_000);

  it('the matrix cache\'s sweep leaves the kept list alone', async () => {
    const run = await pageAndJob();
    const store = createMemoryMatrixStore();
    await writeCachedOverpassPool(run.raw, store);
    await store.set('simulatedRides.matrix.v1:old', '{"stale":true}');
    const deps = { ...run.deps(), matrixStore: store };
    const outcome = await prepareRouting({ pool: run.pool, base: BASE, deps, want: 200 });
    if (!outcome.ok) throw new Error(outcome.reason);
    const keys = await store.keys();
    expect(keys).not.toContain('simulatedRides.matrix.v1:old');
    expect(keys.some(k => k.startsWith('simulatedRides.matrix.v2:'))).toBe(true);
    expect((await readCachedOverpassPool(PLACE, store, null, new Date()))?.addresses).toEqual(run.raw.addresses);
  }, 60_000);
});
