import { PoolError, cityBoundingBox, isFresh, type AddressPool, type CityBox, type FetchLike } from './addressPool';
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
 */
export const OVERPASS_URL = 'https://overpass-api.de/api/interpreter';
export const MIN_OVERPASS_POOL = 300;
/**
 * More than the routed set needs (`ROUTING_POINTS`), because verification drops
 * some. Capped so the geocoding of the pool, which is paced, stays a one-off
 * of tens of minutes and not hours.
 */
export const OVERPASS_POOL_CAP = 5000;
const OVERPASS_TIMEOUT_SECONDS = 120;

interface OverpassElement {
  type?: string;
  lat?: unknown;
  lon?: unknown;
  center?: { lat?: unknown; lon?: unknown };
  tags?: Record<string, string | undefined>;
}

export function overpassQuery(box: Pick<CityBox, 'south' | 'north' | 'west' | 'east'>): string {
  const area = `(${box.south},${box.west},${box.north},${box.east})`;
  const filter = '["addr:housenumber"]["addr:street"]["addr:postcode"]';
  return `[out:json][timeout:${OVERPASS_TIMEOUT_SECONDS}];(node${filter}${area};way${filter}${area};);out center tags;`;
}

const text = (v: string | undefined): string => (v ?? '').trim();

function position(e: OverpassElement): { lat: number; lon: number } | null {
  const lat = Number(e.type === 'way' ? e.center?.lat : e.lat);
  const lon = Number(e.type === 'way' ? e.center?.lon : e.lon);
  const present = e.type === 'way' ? e.center?.lat !== undefined && e.center?.lon !== undefined : e.lat !== undefined && e.lon !== undefined;
  return present && Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

/** The addressed places of an Overpass answer, labelled and deduped by label (the first one wins). */
export function parseOverpassElements(elements: readonly OverpassElement[], fallbackPlace: string): PoolAddress[] {
  const seen = new Map<string, PoolAddress>();
  for (const e of elements) {
    const street = text(e.tags?.['addr:street']);
    const number = text(e.tags?.['addr:housenumber']);
    const postcode = text(e.tags?.['addr:postcode']);
    const place = text(e.tags?.['addr:city']) || fallbackPlace.trim();
    const at = position(e);
    if (!street || !number || !postcode || !place || !at) continue;
    const label = `${street} ${number}, ${postcode} ${place}, Deutschland`;
    if (!seen.has(label)) seen.set(label, { label, ...at });
  }
  return [...seen.values()];
}

/** FNV-1a, so the cap keeps the same addresses on every run. */
function labelHash(label: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** At most `cap` addresses chosen by a hash of their label: the city's own density, never one end of the list. */
function capped(addresses: PoolAddress[], cap: number): PoolAddress[] {
  if (addresses.length <= cap) return addresses;
  return addresses
    .map(a => ({ a, h: labelHash(a.label) }))
    .sort((x, y) => x.h - y.h || (x.a.label < y.a.label ? -1 : 1))
    .slice(0, cap)
    .map(x => x.a);
}

export interface BuildOverpassOptions {
  fetchFn: FetchLike;
  now?: () => Date;
}

async function overpassElements(fetchFn: FetchLike, box: CityBox): Promise<OverpassElement[]> {
  const url = `${OVERPASS_URL}?data=${encodeURIComponent(overpassQuery(box))}`;
  let response;
  try {
    response = await fetchFn(url);
  } catch (err) {
    throw new PoolError('request_failed', err instanceof Error ? err.message : String(err));
  }
  if (!response.ok) throw new PoolError('request_failed', `Overpass answered ${response.status}`);
  const body = (await response.json()) as { elements?: unknown };
  return Array.isArray(body.elements) ? (body.elements as OverpassElement[]) : [];
}

/** One request for the city's box, one for every addressed place inside it. */
export async function buildOverpassPool(city: string, options: BuildOverpassOptions): Promise<AddressPool> {
  const box = await cityBoundingBox(city, options.fetchFn);
  const addresses = capped(parseOverpassElements(await overpassElements(options.fetchFn, box), city), OVERPASS_POOL_CAP);
  if (addresses.length < MIN_OVERPASS_POOL) {
    throw new PoolError('too_few_addresses', `${addresses.length} addresses found for ${city}, ${MIN_OVERPASS_POOL} needed`);
  }
  return { city, center: box.center, addresses, fetchedAt: (options.now?.() ?? new Date()).toISOString(), requests: 2 };
}

// ── The cache: its own key, so a pool of sixty never stands in for one of thousands ─────────────

const CACHE_PREFIX = 'simulatedRides.pool.overpass.v1:';

export const overpassCacheKey = (city: string): string => `${CACHE_PREFIX}${city.trim().toLowerCase()}`;

export function readCachedOverpassPool(city: string, storage: Pick<Storage, 'getItem'> | null, now: Date = new Date()): AddressPool | null {
  try {
    const raw = storage?.getItem(overpassCacheKey(city));
    if (!raw) return null;
    const pool = JSON.parse(raw) as AddressPool;
    return Array.isArray(pool.addresses) && pool.addresses.length >= MIN_OVERPASS_POOL && isFresh(pool, now) ? pool : null;
  } catch {
    return null;
  }
}

export function writeCachedOverpassPool(pool: AddressPool, storage: Pick<Storage, 'setItem'> | null): void {
  try {
    storage?.setItem(overpassCacheKey(pool.city), JSON.stringify(pool));
  } catch {
    // Storage may be full or refused; the pool is just fetched again next time.
  }
}
