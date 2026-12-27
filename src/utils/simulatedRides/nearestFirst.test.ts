import { describe, expect, it } from 'vitest';
import { roadKm } from './geo';
import { KEPT_PLACES, byDistance } from './nearestFirst';
import { createRng } from './rng';
import type { GeoPoint, PoolAddress } from './types';

/** The order the generator used before: a stable sort of the whole pool by road distance. */
const stableSort = (pool: readonly PoolAddress[], to: GeoPoint): PoolAddress[] =>
  pool.map(a => ({ a, d: roadKm(to, a) })).sort((x, y) => x.d - y.d).map(x => x.a);

/**
 * A seeded pool of invented addresses on a handful of points, so most distances
 * are equal: the same coordinates under different labels.
 */
function tiedPool(seed: number, size: number): PoolAddress[] {
  const rng = createRng(seed);
  const points = Array.from({ length: Math.max(1, Math.ceil(size / 12)) }, () => ({
    lat: 50 + rng.int(0, 400) / 4000,
    lon: 8 + rng.int(0, 400) / 4000,
  }));
  return Array.from({ length: size }, (_, i) => ({ ...rng.pick(points), label: `Teststraße ${i + 1}, 00000 Musterstadt` }));
}

const placesFor = (pool: readonly PoolAddress[]): GeoPoint[] => [
  { lat: 50.05, lon: 8.05 },
  { lat: pool[0].lat, lon: pool[0].lon },
  { lat: pool[pool.length - 1].lat, lon: pool[pool.length - 1].lon },
  { lat: 49.2, lon: 7.1 },
];

const read = (pool: readonly PoolAddress[], to: GeoPoint): PoolAddress[] => [...byDistance(pool, to)];

/** Reads up to `count` addresses from a reader without closing it. */
function take(reader: Generator<PoolAddress>, count: number): PoolAddress[] {
  const out: PoolAddress[] = [];
  while (out.length < count) {
    const step = reader.next();
    if (step.done) break;
    out.push(step.value);
  }
  return out;
}

describe('byDistance: a pool from the nearest address on', () => {
  it('keeps the order of the stable sort, equal distances in the pool\'s order, from several places', () => {
    for (const [seed, size] of [[11, 1], [12, 2], [13, 60], [14, 3000]] as const) {
      const pool = tiedPool(seed, size);
      for (const place of placesFor(pool)) expect(read(pool, place)).toEqual(stableSort(pool, place));
    }
  });

  it('gives nothing for an empty pool', () => {
    expect(read([], { lat: 50, lon: 8 })).toEqual([]);
  });

  it('serves two readers of one place in turns, and a reader that stops early leaves the next one whole', () => {
    const pool = tiedPool(21, 300);
    const place = { lat: 50.03, lon: 8.07 };
    const want = stableSort(pool, place);
    const first = byDistance(pool, place);
    const second = byDistance(pool, place);
    const a: PoolAddress[] = [];
    const b: PoolAddress[] = [];
    for (let i = 0; i < pool.length; i++) {
      a.push(...take(first, 1));
      b.push(...take(second, 2));
    }
    expect(a).toEqual(want);
    expect(b).toEqual(want);
    for (const nearestOne of byDistance(pool, place)) {
      expect(nearestOne).toBe(want[0]);
      break;
    }
    expect(take(byDistance(pool, place), 5)).toEqual(want.slice(0, 5));
    expect(read(pool, place)).toEqual(want);
  });

  it('goes on correctly when its place is pushed out of the kept places while it reads', () => {
    const pool = tiedPool(31, 500);
    const place = { lat: 50.02, lon: 8.02 };
    const want = stableSort(pool, place);
    const reader = byDistance(pool, place);
    const head = take(reader, 7);
    for (let k = 0; k < KEPT_PLACES + 4; k++) {
      const other = { lat: 50 + k / 100, lon: 8.09 - k / 200 };
      expect(take(byDistance(pool, other), 3)).toEqual(stableSort(pool, other).slice(0, 3));
    }
    expect([...head, ...take(reader, pool.length)]).toEqual(want);
    expect(read(pool, place)).toEqual(want);
  });

  it('gives each of two pools its own order for the same place', () => {
    const one = tiedPool(41, 200);
    const two = tiedPool(42, 150);
    const place = { lat: 50.06, lon: 8.01 };
    const fromOne = byDistance(one, place);
    const fromTwo = byDistance(two, place);
    const headOne = take(fromOne, 10);
    const headTwo = take(fromTwo, 10);
    expect([...headOne, ...take(fromOne, one.length)]).toEqual(stableSort(one, place));
    expect([...headTwo, ...take(fromTwo, two.length)]).toEqual(stableSort(two, place));
    expect(read(two, place)).toEqual(stableSort(two, place));
  });
});
