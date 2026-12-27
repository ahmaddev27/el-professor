import { roadKm } from './geo';
import type { GeoPoint } from './types';

/**
 * A pool's addresses from the nearest to the farthest, found one at a time.
 *
 * Every pickup, stop and cancelled order asks for the few nearest addresses of
 * a pool of thousands, and asks again from the same place whenever a shift is
 * drawn again. Sorting the whole pool for each question was more than half of a
 * month's time. The order is exactly that of a stable sort by
 * `roadKm(to, address)`: equal distances keep the pool's order, so no month
 * changes. A pool is never changed once it is asked: the rankings are kept per
 * pool array.
 */

/** Places whose ranking is kept per pool: the drop-offs of the shift being drawn and of its next tries. */
export const KEPT_PLACES = 16;

interface Ranking {
  readonly km: Float64Array;
  /** The pool indices in their final order, as far as they have been found. */
  readonly ranked: number[];
  /** A binary heap of the pool indices not ranked yet, the nearest on top. */
  readonly heap: Uint32Array;
  size: number;
}

const rankings = new WeakMap<readonly GeoPoint[], Map<string, Ranking>>();

/** Nearer, or as near and earlier in the pool: the stable sort's order. */
const before = (km: Float64Array, a: number, b: number): boolean => km[a] < km[b] || (km[a] === km[b] && a < b);

function sink(r: Ranking, from: number): void {
  const { km, heap, size } = r;
  const moving = heap[from];
  let at = from;
  for (;;) {
    let child = 2 * at + 1;
    if (child >= size) break;
    if (child + 1 < size && before(km, heap[child + 1], heap[child])) child++;
    if (!before(km, heap[child], moving)) break;
    heap[at] = heap[child];
    at = child;
  }
  heap[at] = moving;
}

function newRanking(pool: readonly GeoPoint[], to: GeoPoint): Ranking {
  const km = new Float64Array(pool.length);
  const heap = new Uint32Array(pool.length);
  for (let i = 0; i < pool.length; i++) {
    km[i] = roadKm(to, pool[i]);
    heap[i] = i;
  }
  const r: Ranking = { km, ranked: [], heap, size: pool.length };
  for (let i = (pool.length >> 1) - 1; i >= 0; i--) sink(r, i);
  return r;
}

function rankNext(r: Ranking): void {
  r.ranked.push(r.heap[0]);
  r.size--;
  if (r.size > 0) {
    r.heap[0] = r.heap[r.size];
    sink(r, 0);
  }
}

/** The ranking of `to` in `pool`, kept among the pool's most recently asked places. */
function rankingOf(pool: readonly GeoPoint[], to: GeoPoint): Ranking {
  let places = rankings.get(pool);
  if (!places) {
    places = new Map();
    rankings.set(pool, places);
  }
  const key = `${to.lat},${to.lon}`;
  let r = places.get(key);
  if (r) {
    places.delete(key);
  } else {
    if (places.size >= KEPT_PLACES) {
      const oldest = places.keys().next();
      if (!oldest.done) places.delete(oldest.value);
    }
    r = newRanking(pool, to);
  }
  places.set(key, r);
  return r;
}

/**
 * The pool's addresses from the nearest to `to` on. Readers of one place share
 * its ranking and may be read in turns; one still reading when its place is
 * dropped from the kept ones goes on with the ranking it holds.
 */
export function* byDistance<T extends GeoPoint>(pool: readonly T[], to: GeoPoint): Generator<T, void, undefined> {
  const r = rankingOf(pool, to);
  for (let i = 0; i < pool.length; i++) {
    if (i === r.ranked.length) rankNext(r);
    yield pool[r.ranked[i]];
  }
}
