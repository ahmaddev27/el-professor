import { describe, expect, it } from 'vitest';
import { createIndexedDbMatrixStore, defaultMatrixStore } from '../../lib/matrixStore';
import { createFakeIndexedDb } from '../../test-utils/fakeIndexedDb';
import { overpassCsvQuery } from '../../../supabase/functions/_shared/sim-address-order';
import {
  MIN_OVERPASS_POOL, OVERPASS_URL, buildOverpassPool, forgetLegacyOverpassPools, overpassCacheKey, overpassQuery,
  readCachedOverpassPool, writeCachedOverpassPool, type PoolStore, type StreamFetchLike,
} from './overpassPool';

/*
 * Mutation controls (each applied, the named tests failed, each restored):
 *   - the cache key left at v1                       -> "has its own key ..."
 *   - the legacy sweep removed                      -> "removes the list localStorage held before ..."
 *   - the sweep's prefix widened to `simulatedRides.pool.` -> "removes the list ... and nothing else"
 *   - the write's catch removed                     -> "a store that refuses the write ..."
 *   - a cut answer used instead of refused          -> "refuses an answer Overpass cut short"
 *   - the removal of a stale or unreadable list left out -> "removes a stale list and one it cannot read ..."
 *   - every list removed when read, a fresh one too  -> "removes a stale list and one it cannot read ..."
 *   - the removal's catch left out                   -> "removes a stale list and one it cannot read ..."
 *   - the reader's throw passed on, not turned into request_failed -> "turns a body that breaks off ..."
 */

// Everything is invented: a synthetic town, no real street or coordinate.
const SEP = ',';
const row = (i: number, over: Partial<Record<'street' | 'number' | 'postcode' | 'city', string>> = {}) => {
  const f = { street: `Teststraße ${i % 50}`, number: String(i), postcode: '99999', city: 'Testburg', ...over };
  return [i % 2 ? 'node' : 'way', (50 + i * 0.0001).toFixed(7), (8 + i * 0.0001).toFixed(7), f.street, f.number, f.postcode, f.city, ''].join(SEP);
};
const countLine = (n: number) => ['count', '', '', '', '', '', '', String(n)].join(SEP);
const csv = (lines: string[], count = lines.length) => `${countLine(count)}\n${lines.join('\n')}\n`;
const rows = (n: number) => Array.from({ length: n }, (_, i) => row(i));

const NOMINATIM = [{ lat: '50.5', lon: '8.5', boundingbox: ['50.0', '51.0', '8.0', '9.0'] }];

function server(answer: string, options: { status?: number } = {}): { fetchFn: StreamFetchLike; urls: string[] } {
  const urls: string[] = [];
  const fetchFn: StreamFetchLike = async url => {
    urls.push(url);
    return url.startsWith(OVERPASS_URL)
      ? new Response(answer, { status: options.status ?? 200 })
      : new Response(JSON.stringify(NOMINATIM));
  };
  return { fetchFn, urls };
}

describe('overpassQuery', () => {
  it('is the shared CSV query over the box, south-west-north-east', () => {
    const box = { south: 50, north: 51, west: 8, east: 9 };
    expect(overpassQuery(box)).toBe(overpassCsvQuery(box));
    expect(overpassQuery(box)).toContain('(50,8,51,9)');
    expect(overpassQuery(box)).toContain('[out:csv(');
  });
});

describe('buildOverpassPool', () => {
  it('is one request for the city and one for the addresses, read from the CSV stream', async () => {
    const { fetchFn, urls } = server(csv(rows(MIN_OVERPASS_POOL + 5)));
    const pool = await buildOverpassPool('Testburg', { fetchFn, now: () => new Date('2026-12-14T00:00:00Z') });
    expect(urls).toHaveLength(2);
    expect(urls[1].startsWith(OVERPASS_URL)).toBe(true);
    expect(decodeURIComponent(urls[1])).toContain('(50,8,51,9)');
    expect(pool.requests).toBe(2);
    expect(pool.addresses).toHaveLength(MIN_OVERPASS_POOL + 5);
    expect(pool.addresses[1]).toEqual({ label: 'Teststraße 1 1, 99999 Testburg, Deutschland', lat: 50.0001, lon: 8.0001 });
    expect(pool.center).toEqual({ lat: 50.5, lon: 8.5 });
    expect(pool.fetchedAt).toBe('2026-12-14T00:00:00.000Z');
  });

  it('labels a place without addr:city by the searched city, and keeps the first point of a label', async () => {
    const lines = [...rows(MIN_OVERPASS_POOL), row(9000, { city: '' }), row(9000, { city: '' }).replace('50.9000000', '51.0000000')];
    const pool = await buildOverpassPool('Testburg', server(csv(lines)));
    const kept = pool.addresses.filter(a => a.label === 'Teststraße 0 9000, 99999 Testburg, Deutschland');
    expect(kept).toEqual([{ label: 'Teststraße 0 9000, 99999 Testburg, Deutschland', lat: 50.9, lon: 8.9 }]);
  });

  it('refuses a town with too few addresses', async () => {
    await expect(buildOverpassPool('Testburg', server(csv(rows(2)))))
      .rejects.toMatchObject({ name: 'PoolError', reason: 'too_few_addresses' });
  });

  it('turns a refused Overpass call into a named failure', async () => {
    await expect(buildOverpassPool('Testburg', server('', { status: 429 })))
      .rejects.toMatchObject({ name: 'PoolError', reason: 'request_failed' });
  });

  it('refuses an answer Overpass cut short, and one with no count line, rather than use part of it', async () => {
    const whole = csv(rows(MIN_OVERPASS_POOL + 40));
    await expect(buildOverpassPool('Testburg', server(whole.slice(0, Math.floor(whole.length / 2)))))
      .rejects.toMatchObject({ reason: 'request_failed' });
    await expect(buildOverpassPool('Testburg', server(whole.slice(0, whole.length - 4))))
      .rejects.toMatchObject({ reason: 'request_failed' });
    await expect(buildOverpassPool('Testburg', server(`${rows(MIN_OVERPASS_POOL + 40).join('\n')}\n`)))
      .rejects.toMatchObject({ reason: 'request_failed' });
  });

  it('turns a body that breaks off in the middle into request_failed, the page\'s way to the other source', async () => {
    // Until 26.12.2026 such an answer ended on the error screen; now it falls back to Nominatim like a refused call.
    const bytes = new TextEncoder().encode(csv(rows(MIN_OVERPASS_POOL + 40)));
    const fetchFn: StreamFetchLike = async url => {
      if (!url.startsWith(OVERPASS_URL)) return new Response(JSON.stringify(NOMINATIM));
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, Math.floor(bytes.length / 2)));
          controller.error(new TypeError('network error'));
        },
      }));
    };
    await expect(buildOverpassPool('Testburg', { fetchFn })).rejects.toMatchObject({ name: 'PoolError', reason: 'request_failed' });
  });

  it('keeps every address of the city: there is no cap on the pool', async () => {
    const pool = await buildOverpassPool('Testburg', server(csv(rows(6000))));
    expect(pool.addresses).toHaveLength(6000);
  });
});

describe('the cache', () => {
  const at = (iso: string) => new Date(iso);
  const built = () => buildOverpassPool('Testburg', { ...server(csv(rows(MIN_OVERPASS_POOL + 1))), now: () => at('2026-12-14T00:00:00Z') });

  function localStorageOf(entries: Record<string, string>) {
    const map = new Map(Object.entries(entries));
    return {
      map,
      get length() { return map.size; },
      key: (i: number) => [...map.keys()][i] ?? null,
      removeItem: (k: string) => { map.delete(k); },
    };
  }

  it('has its own key, apart from the Nominatim pool and from the matrices', () => {
    expect(overpassCacheKey(' Testburg ')).toBe('simulatedRides.pool.overpass.v2:testburg');
    expect(overpassCacheKey('x')).not.toContain('simulatedRides.pool.v1:');
    expect(overpassCacheKey('x').startsWith('simulatedRides.matrix.')).toBe(false);
  });

  it('survives a reload: a second store over the same database reads it, fresh; stale or small is refused', async () => {
    const pool = await built();
    const factory = createFakeIndexedDb();
    expect(await writeCachedOverpassPool(pool, createIndexedDbMatrixStore(factory))).toBe(true);
    const reloaded = createIndexedDbMatrixStore(factory);
    expect((await readCachedOverpassPool('Testburg', reloaded, null, at('2026-12-20T00:00:00Z')))?.addresses).toEqual(pool.addresses);
    expect(await readCachedOverpassPool('Testburg', reloaded, null, at('2027-06-01T00:00:00Z'))).toBeNull();
    await writeCachedOverpassPool({ ...pool, addresses: pool.addresses.slice(0, 3) }, reloaded);
    expect(await readCachedOverpassPool('Testburg', reloaded, null, at('2026-12-20T00:00:00Z'))).toBeNull();
  });

  it('removes a stale list and one it cannot read when it meets them, and a removal that fails changes nothing', async () => {
    const pool = await built();
    const store = createIndexedDbMatrixStore(createFakeIndexedDb());
    const key = overpassCacheKey('Testburg');
    const other = overpassCacheKey('Anderstadt');
    await store.set(other, '{not json');
    expect(await writeCachedOverpassPool(pool, store)).toBe(true);
    expect(await readCachedOverpassPool('Testburg', store, null, at('2026-12-20T00:00:00Z'))).not.toBeNull();
    expect(await store.get(key)).not.toBeNull(); // a fresh list stays
    expect(await readCachedOverpassPool('Testburg', store, null, at('2027-06-01T00:00:00Z'))).toBeNull();
    expect(await store.get(key)).toBeNull(); // a stale one is removed
    const small = JSON.stringify({ ...pool, addresses: pool.addresses.slice(0, 3) });
    for (const unreadable of ['{not json', 'null', '{"addresses":"x"}', small]) {
      await store.set(key, unreadable);
      expect(await readCachedOverpassPool('Testburg', store, null, at('2026-12-20T00:00:00Z'))).toBeNull();
      expect(await store.get(key)).toBeNull();
    }
    expect(await store.get(other)).toBe('{not json'); // only the city asked for
    const refusing: PoolStore = {
      get: async () => '{not json',
      set: async () => {},
      remove: async () => { throw new Error('refused'); },
    };
    expect(await readCachedOverpassPool('Testburg', refusing, null)).toBeNull();
  });

  it('removes the list localStorage held before 26.12.2026 when it meets one, and nothing else', async () => {
    const storage = localStorageOf({
      'simulatedRides.pool.overpass.v1:testburg': '{"stale":true}',
      'simulatedRides.pool.overpass.v1:anderstadt': '{"stale":true}',
      'simulatedRides.pool.v1:testburg': '{"nominatim":true}',
      'simulatedRides.verified.v3:abc': '[]',
    });
    expect(await readCachedOverpassPool('Testburg', createIndexedDbMatrixStore(createFakeIndexedDb()), storage)).toBeNull();
    expect([...storage.map.keys()]).toEqual(['simulatedRides.pool.v1:testburg', 'simulatedRides.verified.v3:abc']);
    expect(() => forgetLegacyOverpassPools(null)).not.toThrow();
  });

  it('a store that refuses the write means only "not kept"', async () => {
    const pool = await built();
    const refusing = createIndexedDbMatrixStore(createFakeIndexedDb({ failWrites: true }));
    expect(await writeCachedOverpassPool(pool, refusing)).toBe(false);
    expect(await readCachedOverpassPool('Testburg', refusing, null)).toBeNull();
    expect(await writeCachedOverpassPool(pool, null)).toBe(false);
    // The page's store falls back to memory for that call: the list still serves this visit.
    const page = defaultMatrixStore(createFakeIndexedDb({ failWrites: true }));
    expect(await writeCachedOverpassPool(pool, page)).toBe(true);
    expect((await readCachedOverpassPool('Testburg', page, null, at('2026-12-20T00:00:00Z')))?.addresses).toHaveLength(MIN_OVERPASS_POOL + 1);
  });
});
