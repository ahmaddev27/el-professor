import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { rulePinHash } from '../../../src/test-utils/rulePin';
import {
  legKey, legsToStore, mergeCached, parseLookupAnswer, parseProbeVersion, parseStoreAnswer, reportedDataVersion,
  simRouteCacheLabel, SIM_ROUTE_CACHE_RULE, SIM_ROUTE_ENGINE_ID, splitByCache,
} from './sim-route-cache-core';
import { microdegrees, probeUrl, routePairsWithFallback, type RoutePair, type RouteResult } from './travel-route-core';

const pair = (id: string, lat = 51.16, lon = 7.08, toLat = 51.17, toLon = 7.09): RoutePair => ({
  id, from: { lat, lon }, to: { lat: toLat, lon: toLon },
});
const route = (id: string, duration = 100): RouteResult => ({ id, kind: 'route', durationSeconds: duration, distanceMeters: 1234.5678901234567, snapMeters: [1.5, 2.5] });

describe('label and key', () => {
  it('names rule, engine and the engine data version', () => {
    expect(simRouteCacheLabel('2026-12-01T00:00:00Z')).toBe(`osrm-sim|${SIM_ROUTE_CACHE_RULE}|${SIM_ROUTE_ENGINE_ID}|2026-12-01T00:00:00Z`);
    expect(simRouteCacheLabel('x').length).toBeLessThanOrEqual(200 - 2);
  });

  it('keys by whole microdegrees of the exact toFixed(6) text', () => {
    expect(legKey(pair('a', 51.16, 7.08, 51.17, 7.09))).toEqual([7_080_000, 51_160_000, 7_090_000, 51_170_000]);
    expect(microdegrees(-7.0800004)).toBe(-7_080_000);
  });

  it('two points that write the same URL text get the same key', () => {
    expect(legKey(pair('a', 51.1600001, 7.0800001))).toEqual(legKey(pair('b', 51.16, 7.08)));
    expect(legKey(pair('a', 51.1600006))).not.toEqual(legKey(pair('b', 51.16)));
  });

  it('keys stay inside the int4 ranges the table checks', () => {
    const [a, b] = legKey(pair('a', 90, 180, -90, -180));
    expect(Math.abs(a)).toBeLessThanOrEqual(180_000_000);
    expect(Math.abs(b)).toBeLessThanOrEqual(90_000_000);
  });
});

describe('probe', () => {
  it('asks a one-cell /table around the first pair\'s from, lon,lat with six decimals', () => {
    expect(probeUrl('http://osrm-sim:5000', { lat: 51.16, lon: 7.08 }))
      .toBe('http://osrm-sim:5000/table/v1/driving/7.080000,51.160000;7.080000,51.160000?sources=0&destinations=1');
  });

  it('reads data_version, and nothing else turns the cache on', () => {
    expect(parseProbeVersion(200, { code: 'Ok', data_version: '2026-12-01T00:00:00Z' })).toBe('2026-12-01T00:00:00Z');
    expect(parseProbeVersion(200, { code: 'Ok' })).toBeNull();
    expect(parseProbeVersion(200, { code: 'Ok', data_version: '' })).toBeNull();
    expect(parseProbeVersion(200, { code: 'Ok', data_version: 5 })).toBeNull();
    expect(parseProbeVersion(200, { code: 'NoSegment', data_version: 'v' })).toBeNull();
    expect(parseProbeVersion(500, { code: 'Ok', data_version: 'v' })).toBeNull();
    expect(parseProbeVersion(200, null)).toBeNull();
  });
});

describe('split and merge', () => {
  const pairs = [pair('0'), pair('1', 51.2), pair('2', 51.3), pair('3', 51.4)];
  const hits = parseLookupAnswer({ ok: true, hits: [[1, 10, 20, 1, 2], [3, 30, 40, 3, 4]] }, 4);

  it('splits into hits by position and the missing pairs in order', () => {
    const plan = splitByCache(pairs, hits);
    expect(plan.hitCount).toBe(2);
    expect(plan.missing.map((p) => p.id)).toEqual(['0', '2']);
    expect(plan.hitResults[1]).toEqual({ id: '1', kind: 'route', durationSeconds: 10, distanceMeters: 20, snapMeters: [1, 2] });
  });

  it('merges in input order and a hit has the keys, in the order, routePairs gives', () => {
    const plan = splitByCache(pairs, hits);
    const merged = mergeCached(plan, [route('0'), route('2')]);
    expect(merged.map((r) => r.id)).toEqual(['0', '1', '2', '3']);
    expect(Object.keys(merged[1])).toEqual(Object.keys(route('x')));
  });

  it('all hits: nothing to route', () => {
    const all = parseLookupAnswer({ ok: true, hits: [[0, 1, 1, 0, 0], [1, 1, 1, 0, 0]] }, 2);
    const plan = splitByCache(pairs.slice(0, 2), all);
    expect(plan.missing).toEqual([]);
    expect(mergeCached(plan, []).length).toBe(2);
  });
});

describe('strict RPC answers', () => {
  it.each([
    ['not ok', { ok: false, hits: [] }],
    ['no hits array', { ok: true }],
    ['a hit of the wrong length', { ok: true, hits: [[0, 1, 2, 3]] }],
    ['an index outside the keys', { ok: true, hits: [[5, 1, 1, 0, 0]] }],
    ['a duplicate index', { ok: true, hits: [[0, 1, 1, 0, 0], [0, 1, 1, 0, 0]] }],
    ['a negative number', { ok: true, hits: [[0, -1, 1, 0, 0]] }],
    ['a string number', { ok: true, hits: [[0, '1', 1, 0, 0]] }],
    ['a null', null],
  ])('%s reads as no hits', (_name, data) => {
    expect(parseLookupAnswer(data, 2).size).toBe(0);
  });

  it('one bad hit voids all of them', () => {
    expect(parseLookupAnswer({ ok: true, hits: [[0, 1, 1, 0, 0], [1, 'x', 1, 0, 0]] }, 2).size).toBe(0);
  });

  it('reads the store receipt strictly', () => {
    expect(parseStoreAnswer({ ok: true, stored: 3, differing: 1 })).toEqual({ stored: 3, differing: 1 });
    expect(parseStoreAnswer({ ok: true, stored: 3 })).toBeNull();
    expect(parseStoreAnswer({ ok: false, stored: 3, differing: 0 })).toBeNull();
  });
});

describe('store selection', () => {
  const missing = [pair('0'), pair('1', 51.2), pair('2', 51.3)];
  const routed: RouteResult[] = [route('0'), { id: '1', kind: 'unavailable', reason: 'no_route' }, route('2')];
  const base = { missing, routed, fallbackAnsweredIds: new Set<string>(), primaryDataVersion: 'v1', probeDataVersion: 'v1' };

  it('keeps routes only, as eight numbers', () => {
    const legs = legsToStore(base);
    expect(legs.length).toBe(2);
    expect(legs[0]).toEqual([7_080_000, 51_160_000, 7_090_000, 51_170_000, 100, 1234.5678901234567, 1.5, 2.5]);
  });

  it('drops a route the fallback (ridy gateway) answered', () => {
    expect(legsToStore({ ...base, fallbackAnsweredIds: new Set(['2']) }).length).toBe(1);
  });

  it('stores nothing when the call\'s primary version differs from the probe, or is missing', () => {
    expect(legsToStore({ ...base, primaryDataVersion: 'v2' })).toEqual([]);
    expect(legsToStore({ ...base, primaryDataVersion: null })).toEqual([]);
  });

  it.each([
    ['a negative duration', { durationSeconds: -1 }],
    ['an infinite distance', { distanceMeters: Number.POSITIVE_INFINITY }],
    ['a NaN snap', { snapMeters: [Number.NaN, 0] as const }],
    ['a figure past the table\'s bound', { durationSeconds: 1e12 }],
  ])('leaves out a leg with %s and keeps the rest, so the batch is not refused whole', (_name, patch) => {
    const bad = { ...route('0'), ...patch } as RouteResult;
    expect(legsToStore({ ...base, routed: [bad, routed[1], routed[2]] }).map((leg) => leg[4])).toEqual([100]);
  });

  it('leaves out a leg whose point is outside the key\'s range', () => {
    const far = { ...pair('0'), to: { lat: 91, lon: 7.09 } };
    expect(legsToStore({ ...base, missing: [far, missing[1], missing[2]] }).length).toBe(1);
  });

  it('stores a leg once', () => {
    const twice = [pair('0'), pair('9')];
    expect(legsToStore({ ...base, missing: twice, routed: [route('0'), route('9')] }).length).toBe(1);
  });

  it('reports the probe version only when something was served from the cache', () => {
    expect(reportedDataVersion('c', 0, 'p')).toBe('c');
    expect(reportedDataVersion(null, 3, 'p')).toBe('p');
    expect(reportedDataVersion(null, 0, 'p')).toBeNull();
  });
});

describe('routePairsWithFallback exposes who answered', () => {
  const okBody = { code: 'Ok', data_version: 'v1', routes: [{ duration: 5, distance: 6 }], waypoints: [{ distance: 1 }, { distance: 2 }] };
  const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) }) as unknown as Response;
  const options = (fetchFn: typeof fetch) => ({
    fetchFn, baseUrl: 'http://primary', fallbackBaseUrl: 'http://fallback', timeoutMs: 100, concurrency: 2, deadlineMs: 1000, now: () => 0,
  });

  it('names the primary version and the ids the fallback answered', async () => {
    const fetchFn = (async (url: string) => {
      if (url.startsWith('http://primary')) return reply(400, { code: 'NoRoute' });
      return reply(200, { ...okBody, data_version: undefined });
    }) as unknown as typeof fetch;
    const outcome = await routePairsWithFallback([pair('a')], options(fetchFn));
    expect(outcome.primaryDataVersion).toBeNull();
    expect([...outcome.fallbackAnsweredIds]).toEqual(['a']);
  });

  it('no fallback asked: empty set, primary version', async () => {
    const fetchFn = (async () => reply(200, okBody)) as unknown as typeof fetch;
    const outcome = await routePairsWithFallback([pair('a')], options(fetchFn));
    expect(outcome.primaryDataVersion).toBe('v1');
    expect(outcome.fallbackAnsweredIds.size).toBe(0);
  });
});

describe('the rule pin', () => {
  // Bump SIM_ROUTE_CACHE_RULE together with this hash whenever the reading of an OSRM answer changes.
  const PINNED = '4463d46df139ef04035d23a3dd213ef9e8ff844e0431515a6aa0936d440f568c';
  const source = readFileSync('supabase/functions/_shared/travel-route-core.ts', 'utf8');
  const MARKERS = [
    'export const coordinate', 'const lonLat', 'export const microdegrees', 'export function routeUrl', 'export function tableUrl',
    'const unavailable', 'function failureForCode(', 'function readRoute(', 'export function interpretOsrmAnswer',
    'function readTableCell(', 'function readTable(', 'function tableBlocks(',
    // the module constants those functions read
    'const isRecord =', 'const isNonNegative =', 'const REJECTED_CODES:', 'const ASK_ROUTE:', 'const tableRow =',
  ];
  it('the functions that read an OSRM answer into a RouteResult are unchanged', () => {
    expect(rulePinHash(source, MARKERS), 'the OSRM reading changed: bump SIM_ROUTE_CACHE_RULE and update this pin').toBe(PINNED);
  });
});
