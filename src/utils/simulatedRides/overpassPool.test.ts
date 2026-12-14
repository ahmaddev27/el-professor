import { describe, expect, it } from 'vitest';
import { PoolError, type FetchLike } from './addressPool';
import {
  MIN_OVERPASS_POOL, OVERPASS_POOL_CAP, OVERPASS_URL, buildOverpassPool, overpassCacheKey, overpassQuery,
  parseOverpassElements, readCachedOverpassPool, writeCachedOverpassPool,
} from './overpassPool';

// Everything is invented: a synthetic town, no real street or coordinate.
const tags = (i: number, over: Record<string, string | undefined> = {}) => ({
  'addr:street': `Teststraße ${i % 50}`, 'addr:housenumber': String(i), 'addr:postcode': '99999', 'addr:city': 'Testburg', ...over,
});
const node = (i: number) => ({ type: 'node', id: i, lat: 50 + i * 0.0001, lon: 8 + i * 0.0001, tags: tags(i) });
const way = (i: number) => ({ type: 'way', id: i, center: { lat: 50 + i * 0.0001, lon: 8 + i * 0.0001 }, tags: tags(i) });

function server(elements: unknown[]): { fetchFn: FetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetchFn: FetchLike = async url => {
    urls.push(url);
    const body = url.startsWith(OVERPASS_URL)
      ? { elements }
      : [{ lat: '50.5', lon: '8.5', boundingbox: ['50.0', '51.0', '8.0', '9.0'] }];
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchFn, urls };
}

describe('parseOverpassElements', () => {
  it('reads nodes and ways (centre) into labelled addresses', () => {
    const out = parseOverpassElements([node(1), way(2)], 'Testburg');
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({ label: 'Teststraße 1 1, 99999 Testburg, Deutschland', lat: 50.0001, lon: 8.0001 });
    expect(out[1].label).toBe('Teststraße 2 2, 99999 Testburg, Deutschland');
    expect(out[1].lat).toBeCloseTo(50.0002, 6);
  });

  it('drops elements without street, house number, postcode or a position', () => {
    const bad = [
      { type: 'node', id: 1, lat: 1, lon: 1, tags: tags(1, { 'addr:street': '' }) },
      { type: 'node', id: 2, lat: 1, lon: 1, tags: tags(2, { 'addr:housenumber': undefined }) },
      { type: 'node', id: 3, lat: 1, lon: 1, tags: tags(3, { 'addr:postcode': undefined }) },
      { type: 'way', id: 4, tags: tags(4) },
      { type: 'node', id: 5, lat: 'x', lon: 1, tags: tags(5) },
      { type: 'node', id: 6, lat: 1, lon: 1 },
    ];
    expect(parseOverpassElements(bad as never, 'Testburg')).toEqual([]);
  });

  it('falls back to the searched city when addr:city is missing, and dedupes by label', () => {
    const noCity = { type: 'node', id: 9, lat: 1, lon: 1, tags: tags(9, { 'addr:city': '' }) };
    const out = parseOverpassElements([noCity, noCity, { ...noCity, id: 10, lat: 2 }], 'Testburg');
    expect(out).toHaveLength(1);
    expect(out[0].label).toBe('Teststraße 9 9, 99999 Testburg, Deutschland');
  });
});

describe('overpassQuery', () => {
  it('asks for addressed nodes and ways inside the box, south-west-north-east', () => {
    const q = overpassQuery({ south: 50, north: 51, west: 8, east: 9 });
    expect(q).toContain('(50,8,51,9)');
    expect(q).toContain('node["addr:housenumber"]["addr:street"]["addr:postcode"]');
    expect(q).toContain('way["addr:housenumber"]');
    expect(q).toContain('out center');
  });
});

describe('buildOverpassPool', () => {
  it('is one request for the city and one for the addresses', async () => {
    const { fetchFn, urls } = server(Array.from({ length: MIN_OVERPASS_POOL + 5 }, (_, i) => (i % 2 ? node(i) : way(i))));
    const pool = await buildOverpassPool('Testburg', { fetchFn, now: () => new Date('2026-12-14T00:00:00Z') });
    expect(urls).toHaveLength(2);
    expect(urls[1].startsWith(OVERPASS_URL)).toBe(true);
    expect(decodeURIComponent(urls[1])).toContain('(50,8,51,9)');
    expect(pool.requests).toBe(2);
    expect(pool.addresses).toHaveLength(MIN_OVERPASS_POOL + 5);
    expect(pool.center).toEqual({ lat: 50.5, lon: 8.5 });
    expect(pool.fetchedAt).toBe('2026-12-14T00:00:00.000Z');
  });

  it('refuses a town with too few addresses', async () => {
    await expect(buildOverpassPool('Testburg', server([node(1), node(2)])))
      .rejects.toMatchObject({ name: 'PoolError', reason: 'too_few_addresses' });
  });

  it('turns a refused Overpass call into a named failure', async () => {
    const fetchFn: FetchLike = async url => url.startsWith(OVERPASS_URL)
      ? { ok: false, status: 429, json: async () => ({}) }
      : { ok: true, status: 200, json: async () => [{ lat: '1', lon: '1', boundingbox: ['0', '1', '0', '1'] }] };
    await expect(buildOverpassPool('Testburg', { fetchFn })).rejects.toBeInstanceOf(PoolError);
    await expect(buildOverpassPool('Testburg', { fetchFn })).rejects.toMatchObject({ reason: 'request_failed' });
  });

  it('keeps at most the cap, spread over the whole list rather than cut off', async () => {
    const many = Array.from({ length: OVERPASS_POOL_CAP + 1000 }, (_, i) => node(i));
    const pool = await buildOverpassPool('Testburg', server(many));
    expect(pool.addresses).toHaveLength(OVERPASS_POOL_CAP);
    const lats = pool.addresses.map(a => a.lat);
    expect(Math.max(...lats)).toBeGreaterThan(50 + (OVERPASS_POOL_CAP + 500) * 0.0001);
  });
});

describe('the cache', () => {
  it('has its own key, apart from the Nominatim pool', () => {
    expect(overpassCacheKey(' Testburg ')).toBe('simulatedRides.pool.overpass.v1:testburg');
    expect(overpassCacheKey('x')).not.toContain('simulatedRides.pool.v1:');
  });

  it('round-trips a fresh pool and refuses a stale or small one', async () => {
    const { fetchFn } = server(Array.from({ length: MIN_OVERPASS_POOL + 1 }, (_, i) => node(i)));
    const pool = await buildOverpassPool('Testburg', { fetchFn, now: () => new Date('2026-12-14T00:00:00Z') });
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    writeCachedOverpassPool(pool, storage);
    expect(readCachedOverpassPool('Testburg', storage, new Date('2026-12-20T00:00:00Z'))?.addresses).toHaveLength(MIN_OVERPASS_POOL + 1);
    expect(readCachedOverpassPool('Testburg', storage, new Date('2027-06-01T00:00:00Z'))).toBeNull();
    writeCachedOverpassPool({ ...pool, addresses: pool.addresses.slice(0, 3) }, storage);
    expect(readCachedOverpassPool('Testburg', storage, new Date('2026-12-20T00:00:00Z'))).toBeNull();
  });
});
