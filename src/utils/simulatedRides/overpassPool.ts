import {
  MIN_MAPPED_ADDRESSES,
  OVERPASS_URL as SHARED_OVERPASS_URL,
  overpassCsvQuery,
  readOverpassPool,
  streamChunks,
} from '../../../supabase/functions/_shared/sim-address-order';
import { PoolError, cityBoundingBox, isFresh, type AddressPool, type CityBox } from './addressPool';
import type { PoolAddress } from './types';

/**
 * Real addresses for the simulated rides from OpenStreetMap through Overpass
 * (14.12.2026, owner: no address may repeat in a simulated Fahrtenbuch).
 *
 * Nominatim's category searches yield about sixty usable addresses for a city,
 * which a month of rides exhausts many times over. Overpass returns every node
 * and building of the city's box that carries a street, a house number and a
 * postcode: thousands, in one request. The label has the shape of the export's
 * Abholort, "Straße HN, PLZ Ort, Deutschland", so `verifyPool` checks it like
 * any other pool address; nothing here skips that check.
 *
 * Since 26.12.2026 the answer is CSV, read as a stream by the shared reader
 * (`supabase/functions/_shared/sim-address-order.ts`, the one the pre-warmer job
 * reads too): a large city is about 10 MB of CSV where it was 68 MB of JSON. An
 * answer Overpass cut short is refused, never used in part (`request_failed`).
 */
export const OVERPASS_URL = SHARED_OVERPASS_URL;
export const MIN_OVERPASS_POOL = MIN_MAPPED_ADDRESSES;
// No cap on the pool (owner, 14.12.2026: no ceiling): every addressed place of the city is kept. Only the addresses the
// month uses are verified and routed, a chunk at a time (`prepareRouting`), so the size of the list costs nothing.

export function overpassQuery(box: Pick<CityBox, 'south' | 'north' | 'west' | 'east'>): string {
  return overpassCsvQuery(box);
}

/** A fetch that hands over the body as a stream (the Overpass answer) and as JSON (Nominatim's box). */
export type StreamFetchLike = (url: string) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  body: ReadableStream<Uint8Array> | null;
}>;

export interface BuildOverpassOptions {
  fetchFn: StreamFetchLike;
  now?: () => Date;
}

const failure = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function overpassAddresses(fetchFn: StreamFetchLike, box: CityBox, place: string): Promise<PoolAddress[]> {
  const url = `${OVERPASS_URL}?data=${encodeURIComponent(overpassQuery(box))}`;
  let response;
  try {
    response = await fetchFn(url);
  } catch (err) {
    throw new PoolError('request_failed', failure(err));
  }
  if (!response.ok || !response.body) throw new PoolError('request_failed', `Overpass answered ${response.status}`);
  let read;
  try {
    read = await readOverpassPool(streamChunks(response.body), place);
  } catch (err) {
    throw new PoolError('request_failed', failure(err));
  }
  if (!read.ok) {
    throw new PoolError('request_failed', `Overpass answer not used (${read.reason}: ${read.elements} of ${read.count ?? 'no'} elements)`);
  }
  return read.addresses;
}

/** One request for the city's box, one for every addressed place inside it. */
export async function buildOverpassPool(city: string, options: BuildOverpassOptions): Promise<AddressPool> {
  const box = await cityBoundingBox(city, options.fetchFn);
  const addresses = await overpassAddresses(options.fetchFn, box, city);
  if (addresses.length < MIN_OVERPASS_POOL) {
    throw new PoolError('too_few_addresses', `${addresses.length} addresses found for ${city}, ${MIN_OVERPASS_POOL} needed`);
  }
  return { city, center: box.center, addresses, fetchedAt: (options.now?.() ?? new Date()).toISOString(), requests: 2 };
}

// ── The cache: its own key, so a pool of sixty never stands in for one of thousands ─────────────

/**
 * Kept in IndexedDB (26.12.2026), in the store the routed matrix uses: a large
 * city's list does not fit the 5 MB `localStorage` gives the whole origin, and a
 * full `localStorage` also starves the verification cache that lives there. Its
 * prefix is outside `simulatedRides.matrix.`, so the matrix cache's own sweep
 * never takes it for a matrix. A store that refuses the write means only that the
 * list is fetched again next time. A list that is stale or cannot be read is removed
 * when the page meets it, so a large city's megabytes do not stay for ever.
 */
const CACHE_PREFIX = 'simulatedRides.pool.overpass.v2:';
/** Where the list lived until 26.12.2026; an entry there is removed when the page meets it. */
const LEGACY_PREFIX = 'simulatedRides.pool.overpass.v1:';

export const overpassCacheKey = (city: string): string => `${CACHE_PREFIX}${city.trim().toLowerCase()}`;

/** The part of the matrix store the list needs (`src/lib/matrixStore.ts`). */
export interface PoolStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

type LegacyStorage = Pick<Storage, 'key' | 'removeItem'> & { readonly length: number };

/** Removes every list `localStorage` still holds from before 26.12.2026. */
export function forgetLegacyOverpassPools(storage: LegacyStorage | null): void {
  try {
    if (!storage) return;
    const old: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(LEGACY_PREFIX)) old.push(key);
    }
    for (const key of old) storage.removeItem(key);
  } catch {
    // Storage refused: nothing to clean.
  }
}

/** The kept list when it is whole and fresh, else null. */
function usableOverpassPool(raw: string, now: Date): AddressPool | null {
  try {
    const pool = JSON.parse(raw) as AddressPool;
    return Array.isArray(pool.addresses) && pool.addresses.length >= MIN_OVERPASS_POOL && isFresh(pool, now) ? pool : null;
  } catch {
    return null;
  }
}

export async function readCachedOverpassPool(
  city: string,
  store: PoolStore | null,
  legacy: LegacyStorage | null,
  now: Date = new Date(),
): Promise<AddressPool | null> {
  forgetLegacyOverpassPools(legacy);
  if (!store) return null;
  const key = overpassCacheKey(city);
  let raw: string | null;
  try {
    raw = await store.get(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  const pool = usableOverpassPool(raw, now);
  if (pool) return pool;
  try {
    await store.remove(key);
  } catch {
    // Not removed: the list is fetched again either way, and the next visit tries the removal again.
  }
  return null;
}

/** Whether the list was kept; false only means it is fetched again next time. */
export async function writeCachedOverpassPool(pool: AddressPool, store: PoolStore | null): Promise<boolean> {
  if (!store) return false;
  try {
    await store.set(overpassCacheKey(pool.city), JSON.stringify(pool));
    return true;
  } catch {
    return false;
  }
}
