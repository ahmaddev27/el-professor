/**
 * The simulator cache pre-warmer's pure half (19.12.2026, owner: "the first run of a city
 * must be fast too, but never press the server").
 *
 * The browser's first month in a city geocodes the city's address pool and routes the
 * pool's matrix from nothing. Phase B (#541) keeps both in a shared cache on the server
 * (`app_private.sim_geocode_answers`, `app_private.sim_route_legs`), so the SECOND run of a
 * city is fast. The pre-warmer asks the same questions ahead of time, so the first run
 * finds them answered too.
 *
 * It must ask exactly the questions the browser will ask, or the cache it fills is a cache
 * nobody reads. So every choice here is a twin of the browser's:
 * - the pool (`buildOverpassPool`: one Nominatim search for the city's box, one Overpass
 *   query inside it);
 * - the order the addresses are verified in (by a hash of the label; the browser's
 *   `orderForVerification` for a pool whose addresses each have their own point, see
 *   `orderCandidates` for the known gap);
 * - the verdict on a geocoder answer (`poolVerification`'s `judge`);
 * - the routed set of a size (`prepareRouting`: whole chunks of 100 until enough are kept);
 * - the sizes the browser can land on (`nextRoutingPoints`, from 1200 up);
 * - the pool pairs (`selectRoutingPairs` without its base pairs, which belong to one company).
 * `src/utils/simPrewarm.parity.test.ts` holds each one to the browser's own function.
 *
 * Nothing here writes the cache: the warmer goes through `geocode-address`'s and
 * `travel-route`'s own code (`sim-prewarm-steps.ts`), so a warmed entry is byte for byte the
 * entry a browser would have caused. No Deno, `npm:` or `jsr:` import, so vitest loads it.
 */
import { distanceMeters, INFRASTRUCTURE_REASONS, SAME_PLACE_METERS } from './geocode-core.ts';
import type { GeocodeResult, UnlocatedReason } from './geocode-core.ts';

/** The browser verifies and routes the pool in chunks of this many (`ROUTING_CHUNK`). */
export const PREWARM_CHUNK = 100;
/** The browser's first routed size (`ROUTING_START_POINTS`). */
export const PREWARM_START_POINTS = 1200;
/** Each point's nearest and spread partners (`ROUTING_NEAR`, `ROUTING_SPREAD`). */
export const PREWARM_NEAR = 24;
export const PREWARM_SPREAD = 24;
/** Below this many addresses the browser refuses the Overpass pool (`MIN_OVERPASS_POOL`). */
export const PREWARM_MIN_POOL = 300;
/** The browser never routes fewer than this (`MIN_ROUTED_POINTS`). */
export const PREWARM_MIN_ROUTED = 8;
/**
 * Sources per route call. Each source has at most `PREWARM_NEAR + PREWARM_SPREAD` partners
 * (48), so a slice of 40 sources is at most 1,920 pairs, under the 2,000 a cached route call
 * takes (`routeSimWithCache` routes a bigger call plainly, without the cache).
 */
export const PREWARM_MAX_ROUTE_SOURCES = 40;
const PREWARM_GROWTH = 1.6;

export const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
export const OVERPASS_INTERPRETER_URL = 'https://overpass-api.de/api/interpreter';
const OVERPASS_TIMEOUT_SECONDS = 120;

export interface PrewarmPoint {
  readonly lat: number;
  readonly lon: number;
}

export interface PrewarmAddress extends PrewarmPoint {
  readonly label: string;
  readonly maxMoveMeters?: number;
}

export interface PrewarmPair {
  readonly from: PrewarmPoint;
  readonly to: PrewarmPoint;
}

export interface PrewarmCityBox {
  readonly center: PrewarmPoint;
  readonly south: number;
  readonly north: number;
  readonly west: number;
  readonly east: number;
}

/** Six decimals, as the browser keys a point (`travelModel.pointKey`). */
export function pointKey(p: PrewarmPoint): string {
  return `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
}

/** FNV-1a over UTF-16 code units, as `travelModel`'s private `labelHash`. */
export function labelHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * The order the warmer verifies a pool in: one address per point (the first wins), sorted
 * by the label's hash, then the label.
 *
 * Known gap (25.12.2026): this is no longer exactly the browser's order. The browser grows
 * the pool with each address's house-number neighbours (`expandWithNeighbours`), asks about
 * every label (`orderForVerification`, deduped by label) and merges two addresses only when
 * the geocoder puts them on one point. A neighbour carries its source's seed point, so this
 * dedupe by point drops every one: the warmer warms no neighbour, and a pool with two labels
 * on one seed point is drawn differently. For a pool whose addresses each have their own
 * point the two orders are the same. A leg the warmer did not warm is a cache miss in the
 * browser, never a wrong ride. The parity test pins both halves.
 */
export function orderCandidates<T extends PrewarmAddress>(pool: readonly T[]): T[] {
  const unique = new Map<string, T>();
  for (const a of pool) if (!unique.has(pointKey(a))) unique.set(pointKey(a), a);
  return [...unique.values()]
    .map(a => ({ a, h: labelHash(a.label) }))
    .sort((x, y) => x.h - y.h || x.a.label.localeCompare(y.a.label))
    .map(x => x.a);
}

/** The browser's next routed size after `want` (`nextRoutingPoints`). */
export function nextRoutingPoints(want: number): number {
  return Math.ceil((want * PREWARM_GROWTH) / PREWARM_CHUNK) * PREWARM_CHUNK;
}

/**
 * Every size the browser can ask for, from the first up to the first that holds `poolSize`
 * addresses. A refused month jumps to one of these and never between two
 * (`routingPointsAfterRefusal`), because the routed matrix is cached by its point set.
 */
export function rungsUpTo(poolSize: number): number[] {
  const rungs = [PREWARM_START_POINTS];
  while (rungs[rungs.length - 1] < poolSize) rungs.push(nextRoutingPoints(rungs[rungs.length - 1]));
  return rungs;
}

const EARTH_RADIUS_KM = 6371.0088;
const ROAD_FACTOR = 1.3;
const toRad = (deg: number): number => (deg * Math.PI) / 180;

/** The browser's ranking distance (`geo.roadKm`): the straight line times 1.3. */
export function roadKm(a: PrewarmPoint, b: PrewarmPoint): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h))) * ROAD_FACTOR;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function nearAndSpread<T>(ranked: readonly T[], near: number, spread: number): T[] {
  const rest = ranked.slice(Math.max(0, near));
  if (rest.length <= spread) return [...ranked];
  const picked = ranked.slice(0, Math.max(0, near));
  for (let i = 0; i < spread; i++) picked.push(rest[Math.floor(((i + 0.5) / spread) * rest.length)]);
  return picked;
}

/**
 * The pool-to-pool pairs the browser routes for a routed set, for the sources `from` to
 * `from + count - 1` in the browser's order (points by key). Slices in a row make the whole
 * list, so a city is routed a slice at a time. The base pairs are left out: they belong to
 * one company's Betriebssitz and are routed on that company's first run.
 */
export function poolPairs(
  points: readonly PrewarmPoint[],
  from: number,
  count: number,
): { pairs: PrewarmPair[]; sourcesTotal: number } {
  const unique = new Map<string, PrewarmPoint>();
  for (const p of points) if (!unique.has(pointKey(p))) unique.set(pointKey(p), p);
  const ordered = [...unique.entries()].sort(([a], [b]) => compareText(a, b)).map(([, p]) => p);
  const pairs: PrewarmPair[] = [];
  const end = Math.min(ordered.length, from + Math.max(0, count));
  for (let i = Math.max(0, from); i < end; i++) {
    const source = ordered[i];
    const ranked = ordered
      .filter(to => to !== source)
      .map(to => ({ to, km: roadKm(source, to), key: pointKey(to) }))
      .sort((x, y) => x.km - y.km || compareText(x.key, y.key))
      .map(x => x.to);
    for (const to of nearAndSpread(ranked, PREWARM_NEAR, PREWARM_SPREAD)) pairs.push({ from: source, to });
  }
  return { pairs, sourcesTotal: ordered.length };
}

export type PrewarmVerdict =
  | { readonly failure: UnlocatedReason | 'not_answered' }
  | { readonly kept: { readonly label: string; readonly lat: number; readonly lon: number } }
  | { readonly dropped: string };

/**
 * The browser's verdict on one geocoder answer (`poolVerification`'s `judge`): no answer
 * or a refusal of the service is a failure that stops the city, a house the geocoder
 * cannot place or places more than `SAME_PLACE_METERS` away is dropped, any other is kept
 * at the geocoder's point.
 */
export function judge(address: PrewarmAddress, result: GeocodeResult | undefined): PrewarmVerdict {
  if (!result) return { failure: 'not_answered' };
  if (result.kind === 'unlocated') {
    if (INFRASTRUCTURE_REASONS.has(result.reason)) return { failure: result.reason };
    return { dropped: result.reason };
  }
  const limit = address.maxMoveMeters ?? SAME_PLACE_METERS;
  if (distanceMeters(address, result) > limit) return { dropped: 'moved' };
  return { kept: { label: address.label, lat: result.lat, lon: result.lon } };
}

/**
 * The routed set of a size, from the kept addresses of each verified chunk in order: whole
 * chunks until `want` are kept (never fewer than eight), as `prepareRouting` draws them.
 * `full` says every chunk was needed, the browser's `poolDrawnInFull`.
 */
export function chosenForRung<T>(
  keptByChunk: readonly (readonly T[])[],
  want: number,
): { chosen: T[]; chunksUsed: number; full: boolean } {
  const target = Math.max(PREWARM_MIN_ROUTED, want);
  const chosen: T[] = [];
  let chunksUsed = 0;
  while (chunksUsed < keptByChunk.length && chosen.length < target) {
    chosen.push(...keptByChunk[chunksUsed]);
    chunksUsed++;
  }
  return { chosen, chunksUsed, full: chunksUsed >= keptByChunk.length };
}

/** A point as the browser sends it: six decimals, as numbers. */
export function asRoutePoint(p: PrewarmPoint): { lat: number; lon: number } {
  return { lat: Number(p.lat.toFixed(6)), lon: Number(p.lon.toFixed(6)) };
}

/** The body the browser's route client sends on the simulator's lane. */
export function routeRequestBody(pairs: readonly PrewarmPair[]): string {
  return JSON.stringify({
    pairs: pairs.map((p, n) => ({ id: String(n), from: asRoutePoint(p.from), to: asRoutePoint(p.to) })),
    lane: 'sim',
  });
}

/** The browser's one Nominatim search for a city's box (`cityBoundingBox`). */
export function nominatimSearchUrl(city: string): string {
  const query = new URLSearchParams({
    format: 'jsonv2', addressdetails: '1', countrycodes: 'de', 'accept-language': 'de', q: city, limit: '1',
  });
  return `${NOMINATIM_SEARCH_URL}?${query.toString()}`;
}

/** The city's centre and box from that search's answer, or null when it names no box. */
export function parseCityBox(found: unknown): PrewarmCityBox | null {
  if (!Array.isArray(found)) return null;
  const home = found[0] as { boundingbox?: unknown; lat?: unknown; lon?: unknown } | undefined;
  if (!home || !Array.isArray(home.boundingbox)) return null;
  const [south, north, west, east] = home.boundingbox.map(Number);
  return { center: { lat: Number(home.lat), lon: Number(home.lon) }, south, north, west, east };
}

/** The browser's Overpass query for every addressed place in the box (`overpassQuery`). */
export function overpassQuery(box: Pick<PrewarmCityBox, 'south' | 'north' | 'west' | 'east'>): string {
  const area = `(${box.south},${box.west},${box.north},${box.east})`;
  const filter = '["addr:housenumber"]["addr:street"]["addr:postcode"]';
  return `[out:json][timeout:${OVERPASS_TIMEOUT_SECONDS}];(node${filter}${area};way${filter}${area};);out center tags;`;
}

export function overpassUrl(box: Pick<PrewarmCityBox, 'south' | 'north' | 'west' | 'east'>): string {
  return `${OVERPASS_INTERPRETER_URL}?data=${encodeURIComponent(overpassQuery(box))}`;
}

interface OverpassElement {
  type?: string;
  lat?: unknown;
  lon?: unknown;
  center?: { lat?: unknown; lon?: unknown };
  tags?: Record<string, string | undefined>;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '').trim();

function position(e: OverpassElement): PrewarmPoint | null {
  const lat = Number(e.type === 'way' ? e.center?.lat : e.lat);
  const lon = Number(e.type === 'way' ? e.center?.lon : e.lon);
  const present = e.type === 'way'
    ? e.center?.lat !== undefined && e.center?.lon !== undefined
    : e.lat !== undefined && e.lon !== undefined;
  return present && Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

/** One element's address, or null when it lacks a street, number, postcode, place or position. */
export function addressOfElement(raw: unknown, fallbackPlace: string): PrewarmAddress | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as OverpassElement;
  const street = text(e.tags?.['addr:street']);
  const number = text(e.tags?.['addr:housenumber']);
  const postcode = text(e.tags?.['addr:postcode']);
  const place = text(e.tags?.['addr:city']) || fallbackPlace.trim();
  const at = position(e);
  if (!street || !number || !postcode || !place || !at) return null;
  return { label: `${street} ${number}, ${postcode} ${place}, Deutschland`, ...at };
}

/** The addressed places of an Overpass answer, labelled and deduped by label (`parseOverpassElements`). */
export function parseOverpassElements(elements: readonly unknown[], fallbackPlace: string): PrewarmAddress[] {
  const seen = new Map<string, PrewarmAddress>();
  for (const raw of elements) {
    const address = addressOfElement(raw, fallbackPlace);
    if (address !== null && !seen.has(address.label)) seen.set(address.label, address);
  }
  return [...seen.values()];
}

/**
 * The cities to warm: each company's city once, trimmed, the first spelling of a name
 * compared without case, in a fixed order so a run that stops picks up where it left off.
 */
export function distinctCities(rows: readonly { city: string | null | undefined }[]): string[] {
  const seen = new Map<string, string>();
  for (const row of rows) {
    const city = typeof row.city === 'string' ? row.city.trim() : '';
    if (city && !seen.has(city.toLowerCase())) seen.set(city.toLowerCase(), city);
  }
  return [...seen.values()].sort(compareText);
}
