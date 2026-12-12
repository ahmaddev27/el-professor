import { describe, expect, it } from 'vitest';
import type { RouteBatchAnswer } from '../../supabase/functions/_shared/travel-route-core';
import { haversineKm } from '../utils/simulatedRides/geo';
import { pointKey } from '../utils/simulatedRides/travelModel';
import type { PoolAddress } from '../utils/simulatedRides/types';
import type { TravelRouter } from '../utils/travelRouting/prefetch';
import type { GeocodeClient } from './geocodeClient';
import {
  ROUTING_NEAR,
  ROUTING_SPREAD,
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
  const counts = { geocode: 0, route: 0 };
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
