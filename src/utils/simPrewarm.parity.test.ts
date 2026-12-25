import { describe, expect, it } from 'vitest';
import type { GeocodeClient } from '../lib/geocodeClient';
import {
  ROUTING_CHUNK,
  ROUTING_NEAR,
  ROUTING_SPREAD,
  ROUTING_START_POINTS,
  nextRoutingPoints,
  prepareRouting,
} from '../lib/simulationRouting';
import {
  INFRASTRUCTURE_REASONS,
  UNLOCATED_REASONS,
  type GeocodeResult,
} from '../../supabase/functions/_shared/geocode-core';
import type { RouteBatchAnswer, RoutePair } from '../../supabase/functions/_shared/travel-route-core';
import * as core from '../../supabase/functions/_shared/sim-prewarm-core';
import { expandWithNeighbours } from './simulatedRides/addressNeighbours';
import { NOMINATIM_URL } from './simulatedRides/addressPool';
import { MIN_OVERPASS_POOL, OVERPASS_URL, buildOverpassPool, overpassQuery, parseOverpassElements } from './simulatedRides/overpassPool';
import { verifyPool } from './simulatedRides/poolVerification';
import { orderForVerification, pointKey, selectRoutingPairs, selectRoutingPoints } from './simulatedRides/travelModel';
import type { PoolAddress } from './simulatedRides/types';

/**
 * The pre-warmer (`supabase/functions/_shared/sim-prewarm-core.ts`) asks the
 * shared cache for exactly what the browser's first simulator run asks for, so
 * a warmed leg or geocode answer is the one that run would have written. It
 * cannot import the browser's modules (Deno), so it carries twins of the few
 * pure rules involved; this file holds each twin to the browser's own code on
 * the same synthetic data (Teststraße / Testweg, invented coordinates).
 *
 * If a row fails here the warmer warms the wrong addresses or pairs: they are
 * then simply cache misses, routed on demand, never a wrong ride. Fix the twin,
 * never the browser.
 *
 * One gap is known and pinned (25.12.2026): the browser now asks the geocoder
 * about every label and merges two addresses only on the points it answers
 * (`orderForVerification`, `prepareRouting`), so a house-number neighbour,
 * which carries its source's point until then, can reach the routed set. The
 * warmer still merges by the seed point before it asks (`orderCandidates`),
 * so it warms no neighbour and, where two labels share a seed point, its
 * chunks and the browser's part. The parity below holds for a pool whose
 * addresses all have their own point; the gap test says what differs.
 */

/** A small deterministic generator, so the pool is the same on every run. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function syntheticPool(n: number, seed = 7): PoolAddress[] {
  const next = rng(seed);
  const out: PoolAddress[] = [];
  for (let i = 0; i < n; i++) {
    const street = i % 2 === 0 ? 'Teststraße' : 'Testweg';
    out.push({
      label: `${street} ${1 + (i % 97)}, ${10000 + Math.floor(i / 97)} Teststadt, Deutschland`,
      lat: Number((50.9 + next() * 0.2).toFixed(6)),
      lon: Number((6.9 + next() * 0.3).toFixed(6)),
    });
  }
  // Two addresses on one point: the first wins in both orders.
  if (n > 3) out.push({ label: 'Testweg 900, 19999 Teststadt, Deutschland', lat: out[3].lat, lon: out[3].lon });
  return out;
}

/** The same pool with no two addresses on one point: where the warmer and the browser still agree exactly. */
function distinctPool(n: number, seed = 7): PoolAddress[] {
  return syntheticPool(n, seed).filter(a => !a.label.startsWith('Testweg 900,'));
}

const plain = (points: readonly { label: string; lat: number; lon: number }[]) =>
  points.map(p => ({ label: p.label, lat: p.lat, lon: p.lon }));

const pairKey = (p: { from: { lat: number; lon: number }; to: { lat: number; lon: number } }) =>
  `${pointKey(p.from)}>${pointKey(p.to)}`;

const NOT_FOUND = UNLOCATED_REASONS.find(r => !INFRASTRUCTURE_REASONS.has(r))!;

/** What our geocoder answers about one address: kept, moved, or not found, by its label. */
function answerFor(address: { label: string; lat: number; lon: number }, id: string): GeocodeResult {
  const h = core.labelHash(address.label) % 10;
  if (h === 0) return { id, kind: 'unlocated', reason: NOT_FOUND };
  if (h === 1) return { id, kind: 'located', lat: address.lat + 0.002, lon: address.lon, precision: 'exact', osm: null };
  return { id, kind: 'located', lat: address.lat + 0.00001, lon: address.lon, precision: 'exact', osm: 'node/1' };
}

function geocoderFor(pool: readonly PoolAddress[]): GeocodeClient {
  const byLabel = new Map(pool.map(a => [a.label, a]));
  return {
    geocode: async batch => ({
      ok: true,
      dataUpdated: '2026-12-01T00:00:00Z',
      results: batch.map(q => answerFor(byLabel.get(q.text)!, q.id)),
    }),
  };
}

describe('the pre-warmer asks for what the browser asks for', () => {
  it('shares the browser constants and service addresses', () => {
    expect(core.PREWARM_CHUNK).toBe(ROUTING_CHUNK);
    expect(core.PREWARM_START_POINTS).toBe(ROUTING_START_POINTS);
    expect(core.PREWARM_NEAR).toBe(ROUTING_NEAR);
    expect(core.PREWARM_SPREAD).toBe(ROUTING_SPREAD);
    expect(core.PREWARM_MIN_POOL).toBe(MIN_OVERPASS_POOL);
    expect(core.NOMINATIM_SEARCH_URL).toBe(NOMINATIM_URL);
    expect(core.OVERPASS_INTERPRETER_URL).toBe(OVERPASS_URL);
  });

  it('keys a point the way the browser does', () => {
    for (const p of syntheticPool(50)) expect(core.pointKey(p)).toBe(pointKey(p));
    expect(core.pointKey({ lat: 51.1234565, lon: 7.0000004 })).toBe(pointKey({ lat: 51.1234565, lon: 7.0000004 }));
  });

  it('draws the candidates in the browser order when every address has its own point', () => {
    const pool = distinctPool(400);
    expect(new Set(pool.map(pointKey)).size).toBe(pool.length);
    expect(plain(core.orderCandidates(pool))).toEqual(plain(orderForVerification(pool)));
    // Unchanged for such a pool by the 25.12 fix: the old merge by point had nothing to merge.
    expect(plain(orderForVerification(pool))).toEqual(plain(selectRoutingPoints(pool, pool.length)));
  });

  it('the known gap: the browser asks about every neighbour and shared-point label, the warmer one address per seed point', () => {
    const pool = syntheticPool(200);
    const expanded = expandWithNeighbours(pool);
    expect(expanded.length).toBeGreaterThan(pool.length);

    // The warmer: the neighbours fold into their source, and so does the second label on a shared point.
    const warmer = core.orderCandidates(expanded);
    expect(plain(warmer)).toEqual(plain(core.orderCandidates(pool)));
    expect(warmer.length).toBe(pool.length - 1);

    // The browser: every label, in the same hash order, merged only on the geocoder's answer.
    const browser = orderForVerification(expanded);
    expect(browser.length).toBe(new Set(expanded.map(a => a.label)).size);
    const warmed = new Set(warmer.map(a => a.label));
    const notWarmed = browser.filter(a => !warmed.has(a.label)).map(a => a.label);
    expect(notWarmed).toContain('Testweg 900, 19999 Teststadt, Deutschland');
    expect(notWarmed.length).toBe(expanded.length - warmer.length);
    // Whatever the warmer draws, the browser draws too, in the same relative order.
    expect(browser.filter(a => warmed.has(a.label)).map(a => a.label)).toEqual(warmer.map(a => a.label));
  });

  it('climbs the same rungs', () => {
    for (const want of [1, 8, 100, 1200, 1234, 2000, 3200, 5200, 8400, 13500]) {
      expect(core.nextRoutingPoints(want)).toBe(nextRoutingPoints(want));
    }
  });

  it('judges a geocoder answer the way the pool verification does', async () => {
    const pool = syntheticPool(130);
    pool.push({ label: 'Teststraße 500, 10000 Teststadt, Deutschland', lat: 51.0, lon: 7.0, maxMoveMeters: 400 });
    const browser = await verifyPool(pool, geocoderFor(pool), { pauseMs: 0 });
    if (!browser.ok) throw new Error(browser.reason);

    const kept: unknown[] = [];
    const dropped: unknown[] = [];
    pool.forEach((a, n) => {
      const verdict = core.judge(a, answerFor(a, String(n)));
      if ('kept' in verdict) kept.push(verdict.kept);
      else if ('dropped' in verdict) dropped.push({ label: a.label, reason: verdict.dropped });
      else throw new Error(verdict.failure);
    });
    expect(kept).toEqual(plain(browser.kept));
    expect(dropped).toEqual(browser.dropped.map(d => ({ label: d.label, reason: d.reason })));
    expect(dropped.length).toBeGreaterThan(0);
  });

  it('fails where the pool verification fails', async () => {
    const pool = syntheticPool(3);
    for (const reason of INFRASTRUCTURE_REASONS) {
      const client: GeocodeClient = {
        geocode: async batch => ({ ok: true, dataUpdated: null, results: batch.map(q => ({ id: q.id, kind: 'unlocated' as const, reason })) }),
      };
      const browser = await verifyPool(pool, client, { pauseMs: 0 });
      expect(browser).toMatchObject({ ok: false, reason });
      expect(core.judge(pool[0], { id: '0', kind: 'unlocated', reason })).toEqual({ failure: reason });
    }
    expect(core.judge(pool[0], undefined)).toEqual({ failure: 'not_answered' });
  });

  it('routes the pool pairs the browser routes, whatever the base, in the same order', () => {
    for (const size of [20, 49, 50, 120]) {
      const chosen = syntheticPool(size);
      const whole = core.poolPairs(chosen, 0, Number.MAX_SAFE_INTEGER);
      for (const base of [{ lat: 51.0, lon: 7.0 }, { lat: 50.95, lon: 7.15 }, { lat: 51.05, lon: 6.95 }]) {
        const bk = pointKey(base);
        const browser = selectRoutingPairs(chosen, base, { near: ROUTING_NEAR, spread: ROUTING_SPREAD })
          .filter(p => pointKey(p.from) !== bk && pointKey(p.to) !== bk);
        expect(whole.pairs.map(pairKey)).toEqual(browser.map(pairKey));
      }
      // Sources in slices make the same list, so the warmer can route a city a slice at a time.
      const sliced = [];
      for (let from = 0; from < whole.sourcesTotal; from += 17) sliced.push(...core.poolPairs(chosen, from, 17).pairs);
      expect(sliced.map(pairKey)).toEqual(whole.pairs.map(pairKey));
      expect(whole.sourcesTotal).toBe(new Set(chosen.map(pointKey)).size);
    }
  });

  it('chooses the routed set of a rung the way prepareRouting does, and warms every pool leg it routes', async () => {
    // A pool with a point per address: two labels on one point are the known gap above.
    const pool = distinctPool(420);
    const base = { lat: 51.0, lon: 7.0 };
    const asked: RoutePair[] = [];
    const router = {
      route: async (pairs: readonly RoutePair[]): Promise<RouteBatchAnswer> => {
        asked.push(...pairs);
        return {
          ok: true,
          dataVersion: '2026-12-01T00:00:00Z',
          results: pairs.map(p => ({ id: p.id, kind: 'route' as const, durationSeconds: 60, distanceMeters: 1000, snapMeters: [1, 1] as [number, number] })),
        };
      },
    };
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };

    // The warmer's side: every chunk judged once, then the rung's choice.
    const ordered = core.orderCandidates(pool);
    const keptByChunk: { label: string; lat: number; lon: number }[][] = [];
    for (let from = 0; from < ordered.length; from += core.PREWARM_CHUNK) {
      keptByChunk.push(ordered.slice(from, from + core.PREWARM_CHUNK).flatMap((a, n) => {
        const verdict = core.judge(a, answerFor(a, String(n)));
        return 'kept' in verdict ? [verdict.kept] : [];
      }));
    }

    for (const want of [150, 10_000]) {
      asked.length = 0;
      store.clear();
      const browser = await prepareRouting({
        pool, base, want,
        deps: { geocoder: geocoderFor(pool), router, storage, sleep: async () => {}, now: () => new Date('2026-12-19T12:00:00Z'), pauseMs: 0 },
      });
      if (!browser.ok) throw new Error(browser.reason);
      const rung = core.chosenForRung(keptByChunk, want);
      expect(plain(rung.chosen)).toEqual(plain(browser.points));
      expect(rung.full).toBe(browser.poolDrawnInFull);

      const bk = pointKey(base);
      const browserPoolLegs = new Set(asked.filter(p => pointKey(p.from) !== bk && pointKey(p.to) !== bk).map(pairKey));
      const warmed = new Set(core.poolPairs(rung.chosen, 0, Number.MAX_SAFE_INTEGER).pairs.map(pairKey));
      expect(warmed).toEqual(browserPoolLegs);
    }
  });

  it('builds the city pool the way the browser does: one Nominatim search, one Overpass query', async () => {
    const box = { boundingbox: ['50.9000000', '51.1000000', '6.9000000', '7.2000000'], lat: '51.0', lon: '7.05' };
    const next = rng(11);
    const elements: unknown[] = [];
    for (let i = 0; i < 340; i++) {
      const tags: Record<string, string> = {
        'addr:street': i % 3 === 0 ? ' Teststraße ' : 'Testweg',
        'addr:housenumber': String(1 + i),
        'addr:postcode': String(10000 + (i % 5)),
      };
      if (i % 7 === 0) tags['addr:city'] = 'Testdorf';
      const lat = 50.9 + next() * 0.2;
      const lon = 6.9 + next() * 0.3;
      elements.push(i % 2 === 0 ? { type: 'node', lat, lon, tags } : { type: 'way', center: { lat, lon }, tags });
    }
    elements.push({ type: 'node', lat: 51, lon: 7, tags: { 'addr:street': 'Testweg', 'addr:housenumber': '1' } });
    elements.push({ type: 'way', tags: { 'addr:street': 'Testweg', 'addr:housenumber': '2', 'addr:postcode': '10000' } });
    elements.push({ type: 'node', lat: 51, lon: 7, tags: { 'addr:street': 'Testweg', 'addr:housenumber': '2', 'addr:postcode': '10001' } });

    const urls: string[] = [];
    const fetchFn = async (url: string) => {
      urls.push(url);
      const body = url.startsWith(NOMINATIM_URL) ? [box] : { elements };
      return { ok: true, status: 200, json: async () => body };
    };
    const browser = await buildOverpassPool('Teststadt', { fetchFn });

    const cityBox = core.parseCityBox([box]);
    expect(cityBox).not.toBeNull();
    expect(urls).toEqual([core.nominatimSearchUrl('Teststadt'), core.overpassUrl(cityBox!)]);
    expect(core.overpassQuery(cityBox!)).toBe(overpassQuery(cityBox!));
    expect(plain(core.parseOverpassElements(elements, 'Teststadt'))).toEqual(plain(browser.addresses));
    expect(plain(core.parseOverpassElements(elements, 'Teststadt'))).toEqual(plain(parseOverpassElements(elements as never, 'Teststadt')));
    expect(core.parseCityBox([])).toBeNull();
    expect(core.parseCityBox([{ lat: '1' }])).toBeNull();
  });
});
