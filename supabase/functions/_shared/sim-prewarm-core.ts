/**
 * The simulator cache pre-warmer's pure half (19.12.2026, reworked 26.12.2026).
 *
 * The simulator checks every address of a month with our geocoder before it draws a ride,
 * and the gateway allows five requests a second for the whole stack, on purpose. So a
 * city's first run spends most of its time on those checks. Phase B (#541) keeps each
 * geocoder answer in a shared cache on the server (`app_private.sim_geocode_answers`); the
 * pre-warmer asks the same questions ahead of time, so a city's first run finds them
 * answered.
 *
 * It prepares addresses and nothing else. Routing a run's legs is fast since `/table`
 * (40 sources in under a second) and depends on the company's base, so no leg and no
 * routed size is prepared ahead of time any more.
 *
 * It must ask about exactly the labels the page asks about, or the cache it fills is one
 * nobody reads. The list itself comes from `sim-address-order.ts`, the one module the page
 * and the job share (the Overpass query, the label, the neighbours, the order). What stays
 * here is the city list and the two public-service addresses the page uses too;
 * `src/utils/simPrewarm.parity.test.ts` holds those to the browser's own.
 *
 * No Deno, `npm:` or `jsr:` import, so vitest loads it.
 */
import { OVERPASS_URL, overpassCsvQuery, type CityBounds } from './sim-address-order.ts';

/**
 * How many labels of a city one pool step answers, in the page's order. A whole month
 * of about 1,700 rides asks about 6,000 to 9,000; the rest of a large city's list is
 * never reached by a month and is not worth asking about.
 */
export const PREWARM_LABELS = 10_000;

export const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';

export interface PrewarmPoint {
  readonly lat: number;
  readonly lon: number;
}

export interface PrewarmCityBox extends CityBounds {
  readonly center: PrewarmPoint;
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

/** The page's Overpass request for every addressed place in the box, as CSV. */
export function overpassUrl(box: CityBounds): string {
  return `${OVERPASS_URL}?data=${encodeURIComponent(overpassCsvQuery(box))}`;
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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
